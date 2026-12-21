// Live's loop, in the content script: on each video frame it samples the picture (the gate), runs the card detector
// when something has settled, reads the cards it follows and reports what it is sure of. One request at a time,
// and nothing while the video or page is paused, or a scan session is open.
import { t } from '../../shared/i18n';
import { LIVE, LIVE_EFFORTS, type LiveEffort, type LiveProgress, type LiveSighting, type LiveStats, type LiveStatus, type LiveStopReason } from '../../shared/live';
import type { LiveQueryReply, LiveStartReply, sendToBackground } from '../../shared/messages';
import { encodeFrame, grabVideoFrame, type CanvasFactory, type VideoFrameGrab } from '../capture';
import type { Rect } from '../geometry';
import { liveCrop, toFrameNorm, toNativeBoxes } from './crop';
import { recordPromotion, type PromotionCrop } from './promotion-crops';
import { GATE, createThumbSampler, createZones, detectReason, type NormBox } from './gate';
import { createRate } from './rate';
import { createTracker, TRACK, type Track } from './tracker';
import { eligible, normPointOf, pageKey, pickLiveVideo, viewportRectOf } from './video';
import { readOf, settle, type Read } from './vote';

export interface LiveDeps {
  doc: Document;
  send: typeof sendToBackground;
  /** Wall clock in ms (performance.now): costs of the steps. */
  now(): number;
  createCanvas?: CanvasFactory;
  onView(v: LiveView): void;
  toast(message: string): void;
  /** The video can't be read (DRM, a tainted canvas): Live stopped itself here (Live check holds off the page). */
  onBlocked?(): void;
}

/** What the page shows of Live: the label on the video (Task 7). */
export interface LiveView {
  running: boolean;
  paused: boolean;
  count: number;
  showLabel: boolean;
  video: HTMLVideoElement | null;
  /** A detection answered in this run, so the engine is loaded: until then the pill says Live is getting ready. */
  ready: boolean;
  /**
   * The cards to outline on the video: tracks seen in the last detection that are still voting or promoted (cardId and
   * imageId only once promoted). Empty when Live is not running, a scan is open or the label is off.
   */
  /** `unsure`: no sure read, but its last two reads named the same card (`score`: the last's): shown as "Not sure". */
  cards: { trackId: number; state: 'voting' | 'promoted'; cardId?: number; imageId?: number; unsure?: true; score?: number; box: NormBox }[];
}

export interface LiveController {
  /** `video`: the one to read (Live check's pointed video, arm.ts) when it can still be read; else pickLiveVideo's. */
  start(opts: { effort: LiveEffort; showLabel: boolean; video?: HTMLVideoElement | null }): Promise<LiveStartReply>;
  /** Ends the run; `quiet` ends it without telling the background (a restart on another page, an orphaned script). */
  stop(reason: LiveStopReason, quiet?: boolean): void;
  setSettings(opts: { effort: LiveEffort; showLabel: boolean }): void;
  /** Seeks the video to `videoTime` minus LIVE.seekLeadS: the running video, or the last run's after a stop while the page is still that page. */
  seek(videoTime: number): void;
  /** A scan session hides the label and reads no frames. */
  setScanOpen(open: boolean): void;
  /**
   * A trusted pointer move at (`x`, `y`), viewport px. Over the picture it steers the reading (HOVER): the card under
   * it is read first, even while its zones move, and an unknown spot there is searched, at most every HOVER.gapMs.
   */
  pointer(x: number, y: number): void;
  /** The pointer left the page, or the page lost the focus: nothing is pointed at. */
  pointerGone(): void;
  query(): LiveQueryReply;
  /**
   * Where the card box opens for `cardId`: the viewport rect of a live track settled on it (its video-normalised box
   * through the video's content box), else a 1x1 rect at the video's top-right corner, 12 px in.
   */
  anchorFor(cardId: number): Rect;
}

/** How far inside the video's corner the box opens when no track holds its card (CSS px). */
const CORNER_INSET = 12;

const STATS_KEEP = 200;
const VIDEO_EVENTS = ['pause', 'play', 'playing', 'seeking', 'seeked', 'ended', 'emptied', 'error', 'loadeddata'] as const;
/** How often a run checks that its video is still on the page and decoding (a removed element fires no frames). */
const WATCH_MS = 1000;
/** Watchdog ticks of readyState < 2 in a row before a stalled video counts as unusable. */
const STALL_TICKS = 2;
/** The pointer's pull on the loop: while it moved in the last activeMs over a card still being read, or over a spot
 *  last searched staleMs ago or more, a cycle comes sooner than the rate's: gapMs after the last one started at the
 *  soonest, and only once that cycle's cost and then the pull's own (the last pulled cycle's, else the last read's)
 *  have passed, so a slow computer's engine is busy half the time at most. A card the pointer comes to is read at once
 *  instead (gapMs after the last cycle started, so as soon as that one ends), for its first freshReads reads there: a
 *  vote needs two (vote.ts), and the user waits on that card. A pulled cycle reads only the pointed card, so it costs
 *  one read, and the other cards wait for the rate's cycle. A spot searched with nothing found there is not searched
 *  again for emptyMs unless the pointer moves `near` (of the picture) or more away from it. A detection also looks closer
 *  around the pointer when no card it found is there (offscreen/handler.ts analyzeFrame: a card too small for a weak
 *  computer's look at the whole frame); a spot where that found nothing is not looked at again for lookEmptyMs, unless
 *  the pointer moves `near` or more away or the picture changes (a seek, a new source, a scene cut). A visit's checks
 *  of a listed card (checkDue) are at most checksPerVisit tries, and at most checkReads reads in all. An empty read of
 *  a newer frame within coverMs of the visit's first sure read of another card is no try: a hand passing over the
 *  card, as an empty read is no try of a vote. Later ones are, so that a hand that stays, or a slow computer's reads,
 *  cost what three tries do. */
export const HOVER = { activeMs: 10_000, gapMs: 250, staleMs: 500, emptyMs: 2000, lookEmptyMs: 10_000, near: 0.03, freshReads: 2, checksPerVisit: 3, checkReads: 8, coverMs: 2000 } as const;

/** How soon a still frame that could not be read (busy, off screen, no frame yet) is tried again (ms). */
const STILL_RETRY_MS = 250;
/** A replacement video must be at least this share of the lost video's area. */
const REPLACE_MIN_AREA = 0.25;

interface Run {
  video: HTMLVideoElement;
  /** pageKey of the page Live started on. */
  key: string;
  stopListening(): void;
  stopWatching(): void;
  handle: number;
  /** A cycle of this run is waiting on the background: one request at a time, per run. */
  busy: boolean;
}

/** The pointer's visit to a track: its reads, its checks (all, and the tries among them: HOVER.checksPerVisit), when
 *  its checks first read another card sure (HOVER.coverMs), when it began, whether the track was stale then and its
 *  verifiedAt then (checkDue). */
interface Visit {
  track: Track;
  reads: number;
  checks: number;
  tries: number;
  sureAt?: number;
  at: number;
  stale: boolean;
  seen: number;
}

export function createLiveController(deps: LiveDeps): LiveController {
  const win = deps.doc.defaultView ?? window;
  let run: Run | null = null;
  /** The last run's video and page key, kept after a stop: the panel's times still seek it. */
  let lastRun: { video: HTMLVideoElement; key: string } | null = null;
  const sampleThumb = createThumbSampler(deps.createCanvas);
  let effort: LiveEffort = 'balanced';
  let showLabel = true;
  let scanOpen = false;
  let paused = false;
  /** The video is unusable (a player error, emptied, no size or no decoded frame): nothing is read and nothing outlined. */
  let broken = false;
  /** An `emptied` or `error` event fired and no frame has loaded since. */
  let failed = false;
  /** Watchdog ticks in a row that saw readyState < 2: a stall counts as broken only once it holds (STALL_TICKS). */
  let stallTicks = 0;
  /** Bumped when the video's state changes under a cycle (broken, recovered, another video): a cycle started before drops its results. */
  let epoch = 0;
  /** The area of the followed video's box (CSS px), kept to refuse a much smaller replacement. */
  let videoArea = 0;
  /** The status last sent to the background. */
  let reported: LiveStatus | null = null;
  let rate = createRate(effort);
  let zones = createZones();
  let tracker = createTracker();
  /** The list's entry count, as the background last answered (the pill shows it). */
  let count = 0;
  /** Whether the last gate sample was (nearly) black: with a DRM video, a protected picture. */
  let lastBlack = false;
  let stats: LiveStats = { thumbMs: [], encodeMs: [], cropMs: [] };
  /** E2E builds only: the crop of the read that promoted each track (promotion-crops.ts). */
  const promotions: PromotionCrop[] = [];
  /** E2E builds: every detection and read of the run, for test/e2e/live-real.ts's diagnosis (last 400). */
  const trail: NonNullable<LiveQueryReply['trail']> = [];
  const note = (e: NonNullable<LiveQueryReply['trail']>[number]) => {
    if (!__DUEL_LENS_E2E__) return;
    trail.push(e);
    if (trail.length > 400) trail.shift();
  };
  let frames = 0; // frame callbacks seen (E2E trace)
  /** No cycle has finished yet: the first one also waits for the card reader to load, so its cost says nothing of the pace. */
  let cold = true;
  /** A zone settled while cards waited to be read: the detection it asks for comes after GATE.detectGapMs. */
  let settleWaiting = false;
  /** A paused video gives no frame callbacks: its still frame is read on a timer (readStill). */
  let stillTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the last still-frame cycle started (the pointer's pull waits HOVER.gapMs after it). */
  let stillCycleAt = -Infinity;
  /** The still frame has had its detection; reads follow until no card on it waits. */
  let stillDetected = false;
  /** Reading a paused video's still frame: the status says watching until it is done. */
  let stillReading = false;
  /** The pointer came to a spot of the still frame where no card is known: the next still cycle searches the picture
   *  again, with the closer look there (stillLooks). On a playing video onFrame's refresh does this; a paused one
   *  has no frames to do it on, and Light's look at the whole frame misses a small card (LIVE_EFFORTS detectSide). */
  let stillLook = false;
  /** The pointer's look on a still frame has its own timer (stillLookTick): the rate's pending reads (stillTimer) keep
   *  their time while the pointer moves about. */
  let lookTimer: ReturnType<typeof setTimeout> | null = null;
  /** Detections answered in this run: tells a still cycle that read nothing (off screen, no frame) from one that did. */
  let detections = 0;
  /** Where the pointer last was on the picture (0-1), and when it moved there (deps.now); null off the picture. */
  let pointedAt: { x: number; y: number } | null = null;
  let pointerMovedAt = -Infinity;
  /** The rVFC time of the last cycle's start; what the last cycle cost, the last one the pointer pulled, and the last
   *  read (ms): a pull waits the last cycle's cost plus its own after that start (pulledCostMs, else one read's). */
  let cycleAt = -Infinity;
  let lastCostMs = 0;
  let pulledCostMs = 0;
  let readCostMs = 0;
  /** The track the pointer is on, and how many reads it had since the pointer came to it (HOVER.freshReads). */
  let reached: Visit | null = null;
  /** Where and when (rVFC time) the pointer last asked for a search. */
  let searchedAt: { x: number; y: number; at: number } | null = null;
  /** The pointer's spot where a detection's closer look found nothing (HOVER.lookEmptyMs), and the video time of the
   *  frame it looked at: on a paused video the mark holds for that frame alone, however long (lookedHere). */
  let lookedAt: { x: number; y: number; at: number; media: number } | null = null;
  let dueAt = 0;
  let waitMs = 0;
  let first = true;
  let lastDetectAt = 0;
  let src = '';
  /** The last gate sample, for the media-time jump check; null after a pause (the next sample compares nothing). */
  let last: { now: number; media: number } | null = null;

  const lap = (list: number[], ms: number) => {
    list.push(ms);
    if (list.length > STATS_KEEP) list.shift();
  };
  const idle = (v: HTMLVideoElement) => v.paused || v.ended || v.seeking || deps.doc.hidden;

  function view() {
    const shown = run !== null && showLabel && !scanOpen;
    deps.onView({ running: run !== null, paused, count, showLabel: shown, video: run?.video ?? null, ready: detections > 0, cards: shown && !broken ? cardsOf() : [] });
  }

  function cardsOf(): LiveView['cards'] {
    const cards: LiveView['cards'] = [];
    for (const tr of tracker.tracks()) {
      if (tr.misses > 0) continue;
      if (tr.state === 'voting' || tr.state === 'rejected') {
        // One sure read (and no other card read sure here): the box shows it now; the list waits for the vote.
        const sure = tr.reads.filter((r) => r.confident && r.cardId !== null && r.imageId !== null);
        const one = sure.length > 0 && sure.every((r) => r.cardId === sure[0].cardId) ? sure[sure.length - 1] : null;
        // None sure, but the last two reads named the same card: shown as "Not sure", as a scan shows it (never listed).
        const named = tr.reads.filter((r) => r.cardId !== null && r.imageId !== null);
        const [a, b] = named.slice(-2);
        const unsure = !one && sure.length === 0 && a && b && a.cardId === b.cardId ? b : null;
        if (tr.state === 'rejected' && !unsure) continue; // given up on, with nothing to show
        if (one) cards.push({ trackId: tr.id, state: 'voting', box: { ...tr.box }, cardId: one.cardId as number, imageId: one.imageId as number });
        else if (unsure) cards.push({ trackId: tr.id, state: 'voting', box: { ...tr.box }, cardId: unsure.cardId as number, imageId: unsure.imageId as number, unsure: true, ...(unsure.score === undefined ? {} : { score: unsure.score }) });
        else cards.push({ trackId: tr.id, state: 'voting', box: { ...tr.box } });
      }
      else if (tr.state === 'promoted') {
        const v = settle(tr.reads);
        if (v.cardId !== undefined && v.imageId !== undefined) cards.push({ trackId: tr.id, state: 'promoted', cardId: v.cardId, imageId: v.imageId, box: { ...tr.box } });
      }
    }
    return cards;
  }

  function report(p: Partial<LiveProgress> & { status: LiveStatus }) {
    reported = p.status;
    deps
      .send({ type: 'live-progress', progress: { voting: tracker.voting(), sightings: [], ...p } })
      .then((reply) => {
        if (run && typeof reply?.count === 'number' && reply.count !== count) {
          count = reply.count;
          view();
        }
      })
      .catch(() => undefined); // the page outlived the extension: nothing to tell
  }

  /** The status the loop reports now. */
  const status = (): LiveStatus => ((paused && !stillReading) || broken ? 'paused' : rate.slow ? 'slow' : 'watching');

  function rebase() {
    zones.rebase();
    last = null;
  }

  function cut() {
    epoch++; // a cycle in flight holds boxes from before the cut
    settleWaiting = false;
    zones.cut();
    tracker.reset();
    lookAgainNow();
    view();
  }

  /** A new picture (a seek, a new source, a scene cut): its first decoded frame is searched at once, no settling. */
  function lookAgainNow() {
    first = true;
    dueAt = 0;
    searchedAt = null;
    lookedAt = null;
  }

  function stop(reason: LiveStopReason, quiet = false) {
    const r = run;
    if (!r) return;
    run = null;
    lastRun = { video: r.video, key: r.key };
    r.stopListening();
    r.stopWatching();
    r.video.cancelVideoFrameCallback(r.handle);
    if (stillTimer !== null) clearTimeout(stillTimer);
    stillTimer = null;
    if (lookTimer !== null) clearTimeout(lookTimer);
    lookTimer = null;
    stillReading = false;
    stillLook = false;
    if (!quiet) report({ status: 'stopped', stopReason: reason, voting: 0 });
    view();
  }

  /** After an extension update the old script lives on without its extension: chrome.runtime has lost its id. */
  function orphaned(): boolean {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime && !chrome.runtime.id;
    } catch {
      return true;
    }
  }

  function block() {
    deps.toast(t('content_video_blocked'));
    stop('blocked');
    deps.onBlocked?.();
  }

  const unusable = (v: HTMLVideoElement) => failed || !v.videoWidth || !v.videoHeight || (v.readyState < 2 && stallTicks >= STALL_TICKS);
  const areaOf = (v: HTMLVideoElement) => {
    const b = v.getBoundingClientRect();
    return b.width * b.height;
  };

  /** Tells the background the status if it changed since the last report. */
  function announce() {
    if (status() !== reported) report({ status: status(), intervalMs: waitMs || undefined });
  }

  /** The watchdog's tick: ends a run whose page changed, counts a stall, then checks the video. */
  function watch() {
    const r = run;
    const v = r?.video;
    if (!r || !v) return;
    // The page changed: seen here too, not only on a frame. A page may play its next video on a new player element and
    // keep the old one, paused (YouTube going to another video): no frame comes from it, and the old run would stay,
    // its pill up and every new start refused, until Live check is switched off and on.
    if (pageKey(deps.doc.location.href) !== r.key) return stop('left');
    stallTicks = v.isConnected && v.readyState < 2 ? stallTicks + 1 : 0;
    checkVideo();
  }

  /** Follows `video` (listeners and frame callback) in place of the run's video. */
  function follow(r: Run, video: HTMLVideoElement) {
    r.stopListening();
    r.video.cancelVideoFrameCallback(r.handle);
    const onEvent = (e: Event) => {
      if (e.type === 'seeking') cut();
      if (e.type === 'pause' || e.type === 'seeked' || e.type === 'loadeddata') readStillSoon(); // a new still frame, if the video stays paused
      if (e.type === 'emptied' || e.type === 'error') failed = true;
      if (e.type === 'loadeddata' || e.type === 'playing') {
        failed = false;
        stallTicks = 0; // recovered: a new stall gets its grace again
      }
      checkVideo();
      onVideoState();
    };
    for (const type of VIDEO_EVENTS) video.addEventListener(type, onEvent);
    r.stopListening = () => {
      for (const type of VIDEO_EVENTS) video.removeEventListener(type, onEvent);
    };
    r.video = video;
    r.handle = video.requestVideoFrameCallback(onFrame);
    epoch++;
    stallTicks = 0;
    videoArea = areaOf(video);
  }

  /** The run's video left the page (another is picked, else Live stops) or stopped or resumed decoding. */
  function checkVideo() {
    const r = run;
    if (!r) return;
    if (!r.video.isConnected) {
      if (pageKey(deps.doc.location.href) !== r.key) return stop('left');
      const next = pickLiveVideo(deps.doc);
      if (!next || typeof next.requestVideoFrameCallback !== 'function' || areaOf(next) < videoArea * REPLACE_MIN_AREA) {
        deps.toast(t('content_live_no_video'));
        return stop('no-video');
      }
      follow(r, next);
      failed = false;
      broken = unusable(next);
      src = next.currentSrc;
      paused = idle(next);
      cut();
      first = true;
      last = null;
      announce();
      return;
    }
    videoArea = areaOf(r.video) || videoArea;
    const bad = unusable(r.video);
    if (bad === broken) return;
    broken = bad;
    paused = idle(r.video);
    epoch++;
    if (bad) {
      tracker.reset();
      zones.cut();
      rebase();
    } else {
      rebase();
      first = true;
    }
    view();
    announce();
  }

  /** The page was hidden or shown again: a paused video's frame is read once it shows. */
  function onVisibility() {
    onVideoState();
    if (!deps.doc.hidden) readStillSoon();
  }

  /** The video or page paused, resumed or sought. */
  function onVideoState() {
    if (!run) return;
    const now = idle(run.video);
    if (now === paused) return;
    paused = now;
    if (!paused) rebase();
    view();
    announce();
  }

  /** How often the gate samples: GATE.sampleMs, or slower when a sample costs more than 1/GATE.thumbShare of that. */
  function sampleEvery(): number {
    const recent = stats.thumbMs.slice(-10);
    const mean = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
    return Math.min(GATE.maxSampleMs, Math.max(GATE.sampleMs, mean * GATE.thumbShare));
  }

  /** The gate's sample of the picture, at most every sampleEvery() ms. Returns false when the frame can't be read. */
  function sample(video: HTMLVideoElement, now: number, media: number): boolean {
    if (last && now - last.now < sampleEvery()) return true;
    const t0 = deps.now();
    let thumb: Uint8Array;
    try {
      const taken = sampleThumb(video);
      thumb = taken.grey;
      lastBlack = taken.black;
    } catch {
      block();
      return false;
    }
    lap(stats.thumbMs, deps.now() - t0);
    const jumped = last !== null && Math.abs(media - last.media - ((now - last.now) / 1000) * (video.playbackRate || 1)) > LIVE.jumpS;
    if (video.currentSrc !== src || jumped) {
      src = video.currentSrc;
      cut();
    }
    if (zones.sample(thumb) === 'cut') {
      epoch++; // a cycle in flight holds boxes or reads from before the cut
      tracker.reset();
      lookAgainNow();
      view();
    }
    last = { now, media };
    return true;
  }

  function onFrame(now: number, metadata: VideoFrameCallbackMetadata) {
    const r = run;
    if (!r) return;
    frames++;
    if (orphaned()) return stop('left', true); // nobody to tell, and the pill must go
    r.handle = r.video.requestVideoFrameCallback(onFrame);
    if (pageKey(deps.doc.location.href) !== r.key) return stop('left');
    if (broken !== unusable(r.video)) checkVideo();
    if (broken || scanOpen || idle(r.video)) return;
    if (!sample(r.video, now, metadata.mediaTime)) return;
    if (r.busy) return;
    // The pointer on a card still being read, or on a spot not searched lately: come sooner than the rate's wait.
    const pointed = pointedTrack();
    const hover = pointerActive() && (pointed ? wantsRead(pointed) : now - lastDetectAt >= HOVER.staleMs && !searchedHere(now));
    reach();
    const fresh = !!reached && reached.reads < HOVER.freshReads;
    const pullAt = cycleAt + (fresh ? HOVER.gapMs : Math.max(HOVER.gapMs, lastCostMs + (pulledCostMs || readCostMs)));
    if (now < (hover ? Math.min(dueAt, pullAt) : dueAt)) return;
    const pulled = now < dueAt; // before the rate's time: the pointer's cycle, for its card alone

    const settled = zones.takeSettled() || settleWaiting;
    settleWaiting = false;
    let reason = detectReason({ first, settled, sinceDetectMs: now - lastDetectAt });
    if (hover && !pointed && pointedAt) {
      reason ??= 'refresh'; // an unknown spot under the pointer: search the picture now
      searchedAt = { ...pointedAt, at: now };
    }
    const quiet = (tr: Track) => tr === pointed || zones.quiet(tr.box); // the pointed card is read even while it moves
    // Cards are waiting to be read and no known card's spot changed: read them now, find the cards again a little later.
    if (reason === 'settled' && now - lastDetectAt < GATE.detectGapMs && tracker.toRead(quiet).length > 0 && !tracker.tracks().some(movedHere)) {
      reason = null;
      settleWaiting = true;
    }
    const may = reason === 'refresh' ? () => true : quiet;
    // A cycle with only the pointed listed card's check to read runs as a pull: it never takes the rate's cycle, so the
    // detection a settle asks for keeps its time (checkDue).
    const asPull = pulled || (!reason && readList(may, false).every((t) => t.state !== 'voting'));
    if (!reason && readList(may, asPull).length === 0) return;
    if (asPull && !pulled && now < pullAt) return; // paced as a pull too (the rate's due time does not move for it)
    r.busy = true;
    cycleAt = now;
    const t0 = deps.now();
    cycle(r, now, metadata.mediaTime, reason, may, asPull)
      .catch((e) => {
        console.error('Duel Lens: Live cycle failed', e);
        if (run !== r) return;
        paced(now, deps.now() - t0, asPull); // a failing cycle waits like any other
      })
      .finally(() => (r.busy = false));
  }

  /** What a cycle started at `now` cost: when the next comes. A pulled one never brings the rate's cycle sooner. */
  function paced(now: number, costMs: number, pulled: boolean) {
    lastCostMs = costMs;
    if (pulled) pulledCostMs = costMs;
    waitMs = rate.next(cold ? 0 : costMs, pointerActive());
    cold = false;
    if (!pulled) dueAt = now + waitMs; // a pulled cycle leaves the rate's own cycle where it was
  }

  /** One detect cycle (`reason`) or read cycle (null): grab the frame, find the cards, read some (`pulled`: only the
   *  pointed one), report. */
  async function cycle(r: Run, now: number, media: number, reason: ReturnType<typeof detectReason>, may: (t: Track) => boolean, pulled = false, additive = false) {
    const t0 = deps.now();
    const ep = epoch;
    // A paused video's frame does not move: its reads are never "moving" (the gate's zones hold what moved before the
    // pause), so an empty read of a still picture is a try at it and its vote ends on VOTE.readLimit reads, not 12.
    const still = r.video.paused && !r.video.seeking;
    const grab = grabVideoFrame(r.video, { createCanvas: deps.createCanvas, view: win });
    if (!grab) return; // off screen: the next frame tries again
    try {
      if (!grab.canvas) {
        if (r.video.readyState >= 2) block(); // a decoded frame that can't be read
        return;
      }
      const sightings: LiveSighting[] = [];
      const grabbedAt = zones.sampleIndex();
      /** Tracks read with this cycle's detection (live-analyze): not read again in this cycle. */
      const readInDetection = new Set<Track>();
      if (reason) {
        // A protected (DRM) video draws black on a canvas without throwing: nothing here can be read.
        if (r.video.mediaKeys && lastBlack) return block();
        const e0 = deps.now();
        // The cards are cut from this frame in the engine: sharper than the detector alone needs (LIVE.analyzeMaxSide).
        const frame = encodeFrame(grab, { w: win.innerWidth, h: win.innerHeight }, deps.createCanvas, {
          maxSide: LIVE.analyzeMaxSide,
          quality: LIVE.analyzeQuality,
        });
        const encodeMs = deps.now() - e0;
        lap(stats.encodeMs, encodeMs);
        const d0 = deps.now();
        // One message: the engine finds the cards and reads up to readsPerCycle of them from this same frame (the
        // pointed one first), skipping the ones already listed. Saves a round trip and an image per card.
        const speed = effort === 'best' ? { thorough: true } : effort === 'light' ? { light: true } : {};
        // Cards in sight that a read wouldn't count for (listed, or given up on: only a voting card's read votes),
        // and the pointer, in the frame's fractions: the frame holds only the picture's visible part.
        // The pointed listed card, when a check of it is due (checkDue), is read with them.
        const pointedNow = pointedTrack();
        const asked = pointedNow && checkDue(pointedNow) ? pointedNow : null;
        const askedVisit = asked ? reached : null;
        const settled = tracker.tracks().filter((t) => t.state !== 'voting' && t.misses === 0 && t !== asked).map((t) => toFrameNorm(grab, frame, t.box));
        const pointer = pointedAt && toFrameNorm(grab, frame, pointedAt);
        const p = pointedAt;
        const look = !!p && !lookedHere(now);
        const res = await deps
          // A slow computer reads one card with the detection (as its read cycles do, LIVE.readBudgetMs), a fast one up to readsPerCycle.
          .send({ type: 'live-analyze', dataUrl: frame.dataUrl, max: readCostMs > LIVE.readBudgetMs ? 1 : LIVE_EFFORTS[effort].readsPerCycle, budgetMs: LIVE.readBudgetMs, skip: settled, pointer, look, detectSide: LIVE_EFFORTS[effort].detectSide, ...speed })
          .catch((e) => {
            console.warn('Duel Lens: Live detection failed', e);
            return null;
          });
        if (run !== r || ep !== epoch) return;
        lastDetectAt = now;
        // Only an answered detection makes the run ready (the pill's "getting ready" goes) and ends the first look.
        if (res && !res.detection.error) {
          first = false;
          detections++;
        }
        // A failed detection says nothing about the cards: keep the tracks as they are.
        if (__DUEL_LENS_E2E__ && res) {
          const b = res.detection.boxes;
          note({ at: Math.round(media * 100) / 100, kind: 'detect', ms: Math.round(deps.now() - d0), engineMs: res.detection.ms, faceUp: b.filter((x) => x.kind === 'face-up').length, other: b.filter((x) => x.kind !== 'face-up').length, frame: `${frame.width}x${frame.height}`, encodeMs: Math.round(encodeMs), steps: res.detection.steps, error: res.detection.error });
        }
        if (res && !res.detection.error) {
          const native = toNativeBoxes(grab, frame, res.detection.boxes);
          // `additive`: the pointer's look at a part of the still frame already searched (stillLooks): a card it finds
          // joins the tracks, and the ones outside its part are not missed (they are still on the unchanged picture).
          tracker.update(native, { width: grab.videoWidth, height: grab.videoHeight }, additive);
          readAgainWhereMoved();
          reach(); // a card this detection found under the pointer: its visit starts with these reads
          if (look && p) lookedAt = trackAt(p) ? null : { ...p, at: now, media }; // the spot asked about, wherever the pointer is now
          // The reads that came with the detection count now, each for the track that took its box.
          res.reads.forEach((result, i) => {
            if (!result) return;
            const track = tracker.tracks().find((t) => t.card === native[i]);
            if (!track) return;
            readInDetection.add(track); // the engine read it: it counts against the cycle's budget, whatever its vote
            if (track.state !== 'voting' && track !== asked) return; // a check asked for counts even if the pointer left
            let read = readOf({ result } as Parameters<typeof readOf>[0]); // readOf reads the result alone
            if (!still && !zones.quiet(track.box)) read = { cardId: read.cardId, imageId: read.imageId, confident: read.confident, moving: true };
            // A check counts for the visit that asked for it alone (askedVisit); a vote's read, as in 0.10.2.
            if (track.state !== 'voting' ? askedVisit !== null && askedVisit === reached : reached?.track === track) reached!.reads++;
            if (__DUEL_LENS_E2E__) note({ at: Math.round(media * 100) / 100, kind: 'read', track: track.id, ms: Math.round(res.detection.ms), cardId: read.cardId, score: read.score, second: result.candidates[1]?.score, confident: read.confident, quiet: zones.quiet(track.box), box: track.box, crop: 'frame', error: result.error, path: `${result.best?.hypothesis ?? '-'}|${Object.entries(result.timings ?? {}).map(([k, v]) => `${k}:${Math.round(v as number)}`).join(',')}|${result.truncated ? 'cut' : ''}` });
            const sighting = vote(track, read, media, grabbedAt, null, track === asked ? askedVisit : reached);
            if (sighting) sightings.push(sighting);
          });
          const n = res.reads.filter(Boolean).length;
          if (n > 0) readCostMs = Math.max(0, deps.now() - d0 - res.detection.ms) / n; // a read's share of the round trip
          view(); // the outlines move to the new boxes, with the cards just read
        }
      }
      const queue = readList(may, pulled);
      const done = new Set<Track>(readInDetection);
      // The detection's own reads may have spent the cycle's budget already: the rest wait for the next cycle.
      const spent = readInDetection.size > 0 && deps.now() - t0 >= LIVE.readBudgetMs;
      for (let track = spent ? undefined : nextRead(queue, done, pulled); track; track = nextRead(queue, done, pulled)) {
        done.add(track);
        const r0 = deps.now();
        const check = track.state !== 'voting' ? (reached?.track === track ? reached : null) : undefined; // a check's visit
        const sighting = await readTrack(grab, track, media, grabbedAt, still);
        if (run !== r || ep !== epoch) return;
        readCostMs = deps.now() - r0;
        // A check counts for the visit that asked for it alone; a vote's read, as in 0.10.2.
        if (check !== undefined ? check !== null && check === reached : reached?.track === track) reached!.reads++;
        if (track === pointedTrack()) view(); // its box now, not after the rest of the round
        if (sighting) sightings.push(sighting);
        if (deps.now() - t0 >= LIVE.readBudgetMs) break; // a slow computer: the rest wait for the next cycle
      }
      view(); // a promotion happens on a read cycle
      paced(now, deps.now() - t0, pulled);
      report({ status: status(), intervalMs: waitMs, sightings });
    } finally {
      if (grab.canvas) grab.canvas.width = grab.canvas.height = 0;
    }
  }

  /**
   * A promoted or rejected track whose zones moved after its last read and are quiet again may hold another card (one
   * put on the same spot is matched to it by overlap): it votes afresh, outline dashed and unnamed until confirmed.
   */
  function readAgainWhereMoved() {
    for (const tr of tracker.tracks()) {
      if (!movedHere(tr)) continue;
      if (tr.state !== 'voting') tr.prevCardId = tr.state === 'promoted' ? settle(tr.reads).cardId : undefined;
      tr.state = 'voting'; // a voting track's old votes go too: they may be of the card that was replaced
      tr.reads = [];
      tr.checks = undefined;
      uncheck(tr);
    }
  }

  /** Whether `r`'s video shows a still frame Live may read: paused (not seeking or ended), decoded, on a shown page. */
  function stillFrame(r: Run): boolean {
    const v = r.video;
    return !broken && !scanOpen && v.paused && !v.seeking && !v.ended && !deps.doc.hidden && v.readyState >= 2;
  }

  /** The video paused, sought while paused, or Live started on a paused one: read the still frame from scratch. */
  function readStillSoon() {
    stillDetected = false;
    if (stillTimer !== null) clearTimeout(stillTimer);
    stillTimer = setTimeout(readStill, 0);
  }

  /**
   * One cycle on a paused video's still frame (no frame callbacks come while it is paused): a detection first, then
   * reads of every card on it, at the rate's pace, until none waits; then nothing until a seek or play.
   */
  function readStill() {
    stillTimer = null;
    const r = run;
    const all = () => true;
    // The pointer's look (stillLookTick): its spot still unknown and not looked at on this frame, the pointer at rest.
    const look = stillLook && stillLooks() && deps.now() - pointerMovedAt >= HOVER.gapMs;
    if (!r || !stillFrame(r) || (stillDetected && !look && readList(all, false).length === 0)) {
      if (!r || !stillFrame(r)) stillLook = false;
      if (stillReading) {
        stillReading = false;
        announce();
      }
      return;
    }
    if (r.busy) {
      stillTimer = setTimeout(readStill, STILL_RETRY_MS); // a cycle from before the pause is finishing
      return;
    }
    if (look) stillLook = false;
    if (!stillReading) {
      stillReading = true;
      announce();
    }
    const ep = epoch;
    const t0 = deps.now();
    stillCycleAt = t0;
    const seen = detections;
    r.busy = true;
    // A look is a search of the still frame already searched: additive (the cards found before stay).
    cycle(r, t0, r.video.currentTime, stillDetected && !look ? null : 'refresh', all, false, look && stillDetected)
      .catch((e) => {
        console.error('Duel Lens: Live cycle failed', e);
        if (run === r) waitMs = rate.next(deps.now() - t0);
      })
      .finally(() => {
        r.busy = false;
        if (run !== r) return;
        if (ep !== epoch) return readStillSoon(); // a seek, a new video or a break: start over (or end, if no longer still)
        // No detection (the video off screen, no frame yet): try again a little later, not at once.
        if (!stillDetected && detections === seen) return void (stillTimer = setTimeout(readStill, Math.max(waitMs, STILL_RETRY_MS)));
        stillDetected = true;
        stillTimer = setTimeout(readStill, stillPulls() ? stillPullWait() : waitMs);
      });
  }

  /** The look's timer (pointer): once the pointer has rested HOVER.gapMs on an unknown spot, a still cycle with the look
   *  there, now (the rate's pending reads come with it) or as soon as the cycle in flight ends. */
  function stillLookTick() {
    lookTimer = null;
    const r = run;
    if (!r || !stillFrame(r) || !stillLooks()) return void (stillLook = false);
    if (r.busy || !stillDetected) return void (lookTimer = setTimeout(stillLookTick, STILL_RETRY_MS));
    if (stillTimer !== null) clearTimeout(stillTimer);
    readStill();
  }

  /**
   * The pointer rests on a spot of the still frame where no card is known, not looked at closer lately (HOVER.lookEmptyMs,
   * HOVER.near): the next still cycle is a search with the closer look there, as a playing video's refresh would be
   * (onFrame). The UK Open VOD at 1:04:24, paused at Light: a 105-px card the whole frame's look misses, under the
   * pointer for 15 s and never found. Once per rest spot: a look that finds nothing marks the spot (lookedAt) for as
   * long as the video stays on that frame; a new picture (a seek, a scene cut) clears the marks (lookAgainNow).
   */
  function stillLooks(): boolean {
    return pointedAt !== null && !pointedTrack() && !lookedHere(deps.now());
  }
  /** When the pointer's look cycle may start: HOVER.gapMs after the pointer came to rest (a pass asks for nothing), and
   *  paced as a pull of the playing loop is (the last cycle's cost plus a pull's own, HOVER.gapMs at least). */
  const stillLookWait = () => Math.max(0, pointerMovedAt + HOVER.gapMs - deps.now(), stillCycleAt + Math.max(HOVER.gapMs, lastCostMs + (pulledCostMs || readCostMs)) - deps.now());

  /** The pointer is near the spot where a detection's closer look found nothing: less than HOVER.lookEmptyMs ago on a
   *  playing video; on a paused one, on this very frame (the picture cannot change under a paused video, and does
   *  change when it plays on to another frame and pauses again, within lookEmptyMs or not). */
  function lookedHere(now: number): boolean {
    const l = lookedAt;
    const p = pointedAt;
    if (!l || !p || Math.abs(p.x - l.x) >= HOVER.near || Math.abs(p.y - l.y) >= HOVER.near) return false;
    const v = run?.video;
    return v?.paused ? l.media === v.currentTime : now - l.at < HOVER.lookEmptyMs;
  }

  /**
   * On a still frame no frame callback comes to pull a cycle (onFrame's HOVER pull): the pointer on a card not read
   * enough yet (its first HOVER.freshReads reads) brings the next still cycle forward, which reads that card first.
   * Without it, that card waited for the rate's next cycle: 3 to 8 s at Light in Firefox (live-real --rest lille).
   */
  function stillPulls(): boolean {
    const p = pointedTrack();
    return !!p && wantsRead(p) && reached?.track === p && reached.reads < HOVER.freshReads;
  }
  const stillPullWait = () => Math.max(0, stillCycleAt + HOVER.gapMs - deps.now());

  /** The pointer is near where it last asked for a search, which found no card there, less than HOVER.emptyMs ago. */
  function searchedHere(now: number): boolean {
    const s = searchedAt;
    const p = pointedAt;
    return !!s && !!p && now - s.at < HOVER.emptyMs && Math.abs(p.x - s.x) < HOVER.near && Math.abs(p.y - s.y) < HOVER.near;
  }

  /** The pointer moved over the picture within HOVER.activeMs, or rests on a card still being read (until it settles). */
  function pointerActive(): boolean {
    if (pointedAt === null) return false;
    return deps.now() - pointerMovedAt < HOVER.activeMs || pointedTrack()?.state === 'voting';
  }

  /** Whether the pointed card `tr` wants a read: still being read, or listed with a check of it due (checkDue). */
  function wantsRead(tr: Track): boolean {
    return tr.state === 'voting' || checkDue(tr);
  }

  /**
   * A check of the pointed listed card `tr` is due (at `at`, now by default): another card may lie there now. A listed
   * card is read again once its zones settle (readAgainWhereMoved), but a pile beside a hand that keeps moving never
   * settles, and pointing back at it showed the card put on it before (YCS Dortmund 2022 at 1:24 and 1:30). So when
   * the pointer comes back to rest on it (HOVER.gapMs: passing over checks nothing) and its zones moved since its last
   * read while the pointer was elsewhere (reached.stale) and still move, it is read once, on a frame newer than its last check (a still
   * frame is checked once); a check that reads another card sure is confirmed by more checks (vote), within that
   * visit: up to HOVER.checksPerVisit that name a card, and HOVER.checkReads in all (an empty read of a newer frame is
   * a hand passing over it, no try). Checks are reads of the visit (paced as its other reads). Motion while the pointer
   * rests there, and a card given up on, are left as before.
   */
  function checkDue(tr: Track, at = deps.now()): boolean {
    if (tr.state !== 'promoted' || tr.misses > 0 || reached?.track !== tr) return false;
    // A still spot is read again at the next detection, as in 0.10.2 (readAgainWhereMoved): checks are for a moving one.
    if (zones.quiet(tr.box)) return false;
    if (tr.checks) {
      // After an empty check, a paused video's frame is read again only if it is later than the one read (a still frame
      // says nothing new). The video time tells, not the gate's samples: none is taken of the frame a pause stops on.
      const v = run?.video;
      if (tr.checks.at(-1)?.cardId === null && v?.paused && tr.checkedMedia !== undefined && v.currentTime <= tr.checkedMedia) return false;
      return reached.tries < HOVER.checksPerVisit && reached.checks < HOVER.checkReads;
    }
    if (reached.checks > 0 || at - reached.at < HOVER.gapMs) return false;
    if (tr.verifiedAt !== reached.seen) return false; // read again during this visit (its zones settled): no check
    // A frame newer than its last check's: while paused, by the video time (no gate sample is taken of the frame a pause
    // stops on); while playing, by the gate's samples.
    const video = run?.video;
    if (video?.paused ? tr.checkedMedia !== undefined && video.currentTime <= tr.checkedMedia : tr.checkedAt !== undefined && zones.sampleIndex() <= tr.checkedAt) return false;
    return reached.stale;
  }

  /** `tr` is read afresh: its visit's checks no longer count among its reads, so the new vote is paced as in 0.10.2. */
  function uncheck(tr: Track) {
    if (reached?.track !== tr) return;
    reached.reads = Math.max(0, reached.reads - reached.checks);
    reached.checks = 0;
    reached.tries = 0;
    reached.sureAt = undefined;
  }

  /** The track seen in the last detection whose box holds the pointer (the smallest, where boxes overlap). */
  function pointedTrack(): Track | null {
    return trackAt(pointedAt);
  }

  /** The track seen in the last detection whose box holds `p` (the smallest, where boxes overlap). */
  function trackAt(p: { x: number; y: number } | null): Track | null {
    if (!p) return null;
    let best: Track | null = null;
    for (const tr of tracker.tracks()) {
      const b = tr.box;
      if (tr.misses > 0 || p.x < b.x || p.x > b.x + b.w || p.y < b.y || p.y > b.y + b.h) continue;
      if (!best || b.w * b.h < best.box.w * best.box.h) best = tr;
    }
    return best;
  }

  /** A new visit when the pointer is on another track than `reached`'s (or on none): no reads there yet. */
  function reach() {
    const p = pointedTrack();
    if (reached?.track !== p) {
      if (reached) reached.track.checks = undefined; // checks end with their visit (checkDue)
      // `stale`: a listed card whose zones moved since its last read while the pointer was elsewhere (checkDue).
      reached = p ? { track: p, reads: 0, checks: 0, tries: 0, at: deps.now(), stale: p.state === 'promoted' && p.misses === 0 && zones.movedSince(p.box, p.verifiedAt), seen: p.verifiedAt } : null;
    }
  }

  /** The tracks to read this cycle: the pointed card first, when it is still being read and `may` allows it; a cycle
   *  the pointer pulled reads it alone. */
  function readList(may: (t: Track) => boolean, pulled: boolean): Track[] {
    const p = pointedTrack();
    const mine = !!p && wantsRead(p) && p.misses === 0 && may(p);
    if (pulled) return mine ? [p] : [];
    const list = tracker.toRead(may);
    if (!mine) return list;
    return [p, ...list.filter((t) => t !== p)].slice(0, LIVE_EFFORTS[effort].readsPerCycle);
  }

  /**
   * The next card a cycle reads: the one the pointer went to meanwhile, when it is still being read and this cycle has
   * not read it (read even while its zones move, as the pointed card always is), else the next of `queue`. A pulled
   * cycle reads its own card only. At most TRACK.readsPerCycle, plus the pointed card.
   */
  function nextRead(queue: readonly Track[], done: ReadonlySet<Track>, pulled: boolean): Track | undefined {
    if (pulled) return queue.find((t) => !done.has(t));
    const p = pointedTrack();
    if (p && wantsRead(p) && p.misses === 0 && !done.has(p)) return p;
    if (done.size >= LIVE_EFFORTS[effort].readsPerCycle) return undefined;
    return queue.find((t) => !done.has(t) && t.state === 'voting');
  }

  /** Whether a read track's zones moved after its last read and are quiet again: the card there may be another one. */
  function movedHere(tr: Track): boolean {
    if (tr.misses > 0 || (tr.state === 'voting' && tr.reads.length === 0)) return false;
    return zones.movedSince(tr.box, tr.verifiedAt) && zones.quiet(tr.box);
  }

  /** One recognize of a tracked card from its last box (`still`: of a paused video's frame, which never moves); the
   *  sighting when this read promotes it. */
  async function readTrack(grab: VideoFrameGrab, track: Track, media: number, grabbedAt: number, still: boolean): Promise<LiveSighting | null> {
    const visit = reached?.track === track ? reached : null; // the visit this read is for (a check counts for it alone)
    let read: Read;
    let sent: { dataUrl: string; width: number; height: number } | null = null;
    try {
      const c0 = deps.now();
      const speed = effort === 'best' ? { thorough: true } : effort === 'light' ? { light: true } : {};
      const crop = { ...liveCrop(grab, track.card, deps.createCanvas), ...speed };
      lap(stats.cropMs, deps.now() - c0);
      if (__DUEL_LENS_E2E__) sent = { dataUrl: crop.dataUrl, width: crop.width, height: crop.height };
      const context = { pageUrl: deps.doc.location.href, pageTitle: deps.doc.title, videoTime: media };
      const r0 = deps.now();
      const answer = await deps.send({ type: 'recognize', crop, context, record: false });
      read = readOf(answer);
      if (__DUEL_LENS_E2E__) {
        const res = 'result' in answer ? answer.result : null;
        note({ at: Math.round(media * 100) / 100, kind: 'read', track: track.id, ms: Math.round(deps.now() - r0), cardId: read.cardId, score: read.score, second: res?.candidates[1]?.score, confident: read.confident, quiet: zones.quiet(track.box), box: track.box, crop: `${crop.width}x${crop.height}`, error: res?.error, path: `${res?.best?.hypothesis ?? '-'}|${Object.entries(res?.timings ?? {}).map(([k, v]) => `${k}:${Math.round(v as number)}`).join(',')}|${res?.countBadge ? 'badge' : ''}${res?.truncated ? 'cut' : ''}` });
      }
      // A card whose zones move (a hand, a card being swapped) is read when the pointer is on it: such a read never
      // promotes alone, however clear; it needs a second one that agrees. A still frame's reads never move.
      if (!still && !zones.quiet(track.box)) read = { cardId: read.cardId, imageId: read.imageId, confident: read.confident, moving: true };
    } catch (e) {
      read = readOf({ error: e instanceof Error ? e.message : String(e) });
    }
    return vote(track, read, media, grabbedAt, sent, visit);
  }

  /** A read of `track` counts: its vote, and the sighting when it promotes the track. */
  function vote(track: Track, read: Read, media: number, grabbedAt: number, sent: { dataUrl: string; width: number; height: number } | null, visit: Visit | null = null): LiveSighting | null {
    if (track.state !== 'voting') {
      // A check of the pointed listed card (checkDue). It keeps its name until the checks, from the first sure read of
      // another card on (from the last, if they read two others sure), settle on that card as a vote would (two
      // agreeing sure reads, or one clear read of a still spot): one misread while a hand passes over it changes nothing. A sure read of its own card verifies it (another
      // print of it shows that print); a check that says nothing leaves it as it was, so it is still read again once its
      // zones settle (readAgainWhereMoved).
      // An empty read of a newer frame than the last check's, within HOVER.coverMs of the visit's first sure read of
      // another card, is no try: something passed over the card. One of the same frame is (a still frame says the
      // same again), and so are later ones (a hand that stays, or a slow computer's reads).
      const newer = track.checkedMedia === undefined || media > track.checkedMedia;
      track.checkedAt = grabbedAt;
      track.checkedMedia = media;
      // Its visit still going on: a read that comes back after the pointer left starts or extends no checks.
      const live = !!visit && visit === reached && visit.track === track;
      if (live) {
        visit.checks++;
        const covered = read.cardId === null && newer && visit.sureAt !== undefined && deps.now() - visit.sureAt <= HOVER.coverMs;
        if (!covered) visit.tries++;
      }
      const held = settle(track.reads);
      if (read.confident && read.cardId !== null && read.cardId === held.cardId) {
        track.checks = undefined;
        track.verifiedAt = grabbedAt;
        if (read.imageId !== null && read.imageId !== held.imageId) track.reads.push(read);
        return null;
      }
      if (!live || (!track.checks && !(read.confident && read.cardId !== null))) return null;
      if (!track.checks) visit.sureAt = deps.now(); // the first sure read of another card: the checks to confirm it start
      // A sure read of yet another card than the one the checks read sure, after an empty read (a hand over the pile):
      // the pile changed again behind the hand (YCS Dortmund 2022 at 1:28, a third card put on it during the checks).
      // The checks start over from it, so the older one no longer makes the vote ambiguous, and that card needs two
      // agreeing reads: its score goes, so that one read is never clear (its motion is judged when it comes back, after
      // its frame was grabbed). Back to back, two sure cards may be a misread: as in a vote, they stay ambiguous.
      const pending = track.checks?.find((c) => c.confident && c.cardId !== null);
      const again = read.confident && read.cardId !== null && !!pending && pending.cardId !== read.cardId && track.checks?.at(-1)?.cardId === null;
      if (again) visit.sureAt = deps.now();
      const checks = again ? [{ cardId: read.cardId, imageId: read.imageId, confident: read.confident, moving: read.moving }] : [...(track.checks ?? []), read];
      const verdict = settle(checks);
      if (verdict.state !== 'promoted') {
        track.checks = verdict.state === 'rejected' ? undefined : checks; // given up on: the name stays
        return null;
      }
      // Another card lies there now: the track takes it, as the vote of these checks (no new sighting if it is the card
      // the track was promoted to before, prevCardId).
      track.prevCardId = held.cardId;
      track.checks = undefined;
      track.reads = checks.slice(0, -1);
      track.state = 'voting';
      uncheck(track);
    }
    track.reads.push(read);
    track.verifiedAt = grabbedAt;
    const verdict = settle(track.reads);
    track.state = verdict.state;
    if (verdict.state !== 'promoted') return null;
    if (verdict.cardId === track.prevCardId) return null; // the same card again after a re-read: the list entry stays as it is
    track.prevCardId = undefined;
    if (sent) recordPromotion(promotions, { cardId: verdict.cardId as number, trackId: track.id, videoTime: media, ...sent });
    return { cardId: verdict.cardId as number, imageId: verdict.imageId as number, videoTime: media };
  }

  function setSettings(opts: { effort: LiveEffort; showLabel: boolean }) {
    effort = opts.effort;
    showLabel = opts.showLabel;
    rate.setEffort(effort);
    view();
  }

  return {
    async start(opts) {
      if (run) {
        if (run.key === pageKey(deps.doc.location.href)) {
          // Already running here: take the settings, and say where things stand so the panel leaves "starting".
          setSettings(opts);
          report({ status: status(), intervalMs: waitMs || undefined });
          return { ok: true, pageKey: run.key };
        }
        stop('left', true); // the page changed under the run: a fresh start on this one (the background starts its log afresh)
      }
      const asked = opts.video;
      const video = asked && asked.isConnected && eligible(asked, win) ? asked : pickLiveVideo(deps.doc);
      if (!video || typeof video.requestVideoFrameCallback !== 'function') return { ok: false, reason: 'no-video' };
      effort = opts.effort;
      showLabel = opts.showLabel;
      rate = createRate(effort);
      zones = createZones();
      tracker = createTracker();
      count = 0;
      lastBlack = false;
      stats = { thumbMs: [], encodeMs: [], cropMs: [] };
      dueAt = waitMs = lastDetectAt = detections = 0; // a new run is not ready until its own first detection
      first = true;
      last = null;
      src = video.currentSrc;
      broken = failed = false;
      stallTicks = 0;
      reported = null;
      cold = true;
      settleWaiting = false;
      pointedAt = searchedAt = lookedAt = null;
      stillLook = false;
      pointerMovedAt = cycleAt = -Infinity;
      reached = null;
      lastCostMs = pulledCostMs = readCostMs = 0;
      deps.doc.addEventListener('visibilitychange', onVisibility);
      const timer = setInterval(watch, WATCH_MS);
      run = {
        video,
        key: pageKey(deps.doc.location.href),
        stopListening: () => undefined,
        stopWatching: () => {
          clearInterval(timer);
          deps.doc.removeEventListener('visibilitychange', onVisibility);
        },
        handle: 0,
        busy: false,
      };
      follow(run, video);
      paused = idle(video);
      stillDetected = stillReading = false;
      view();
      if (paused) report({ status: 'paused' });
      readStillSoon();
      return { ok: true, pageKey: run.key };
    },
    stop,
    setSettings,
    seek(videoTime) {
      const target = run ?? lastRun;
      if (!target || !target.video.isConnected || pageKey(deps.doc.location.href) !== target.key) return;
      target.video.currentTime = Math.max(0, videoTime - LIVE.seekLeadS);
    },
    pointerGone() {
      pointedAt = null;
      reach();
    },
    pointer(x, y) {
      const video = run?.video;
      pointedAt = video ? normPointOf(video, x, y, win) : null;
      if (pointedAt) pointerMovedAt = deps.now();
      reach();
      const r = run;
      if (r && stillTimer !== null && !r.busy && stillDetected && stillFrame(r) && stillPulls()) {
        clearTimeout(stillTimer);
        stillTimer = setTimeout(readStill, stillPullWait());
      } else if (r && reached && !r.busy && stillDetected && stillFrame(r) && checkDue(reached.track, reached.at + HOVER.gapMs)) {
        // A listed card on a still frame whose spot changed before the pause: its check, once the pointer rests there.
        if (stillTimer !== null) clearTimeout(stillTimer);
        stillTimer = setTimeout(readStill, Math.max(stillPullWait(), reached.at + HOVER.gapMs - deps.now()));
      } else if (r && stillFrame(r) && stillLooks()) {
        // A spot of the still frame where no card is known: searched with the closer look once the pointer rests there
        // (its own timer: the rate's pending reads keep their time while the pointer moves).
        stillLook = true;
        if (lookTimer !== null) clearTimeout(lookTimer);
        lookTimer = setTimeout(stillLookTick, stillLookWait());
      }
    },
    setScanOpen(open) {
      if (scanOpen === open) return;
      scanOpen = open;
      if (!open) {
        rebase();
        readStillSoon(); // a video left paused under the scan is read now
      }
      view();
    },
    anchorFor(cardId) {
      const video = run?.video;
      if (!video) return { x: CORNER_INSET, y: CORNER_INSET, w: 1, h: 1 };
      const held = tracker.tracks().find((tr) => tr.state === 'promoted' && settle(tr.reads).cardId === cardId);
      const at = held && viewportRectOf(video, held.box, win);
      if (at) return at;
      const r = video.getBoundingClientRect();
      return { x: r.right - CORNER_INSET, y: r.top + CORNER_INSET, w: 1, h: 1 };
    },
    query: () => ({ running: run !== null, pageKey: pageKey(deps.doc.location.href), stats: { thumbMs: [...stats.thumbMs], encodeMs: [...stats.encodeMs], cropMs: [...stats.cropMs] }, ...(__DUEL_LENS_E2E__ ? { promotions: [...promotions], flags: { paused, broken, failed, stallTicks, busy: !!run?.busy, hidden: deps.doc.hidden, frames }, trail: [...trail] } : {}) }),
  };
}
