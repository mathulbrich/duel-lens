// Recognition engine (spec §3; real-world addendum): find the card in the crop, cut artwork
// hypotheses from it and from the user's box, embed them, search the index and decide. The card is
// found by the card detector (the one click to scan outlines with; detect-cards.ts), and the one
// the user drew around is straightened by its 4 corners; a clicked card comes with its own outline (replaced by
// the card found in its crop only when that is plainly the same card, boxed another way: CLICK_REDETECT).
// Without a detector, or when it finds no card there, the hypotheses come from the user's box alone.
// A dragged box drawn around a card mostly covered by the one picked never gets a confident answer (COVERED).
// When nothing clears the floor: the rescue path (a card cut by the picture's edge), the count-badge
// reading (a simulator's pile count over the art), then suggestions for a face-up card; never confident.
// A "Not sure" read from the user's box alone, its first card barely ahead, is labelled a low match too.
// Live's card cut by the picture's edge is read from the frame detector's outline first (liveCutReadings); one the next
// card covers too, as in a simulator's hand, from its visible part (VISIBLE, visible.ts).
import type { LoadedIndex } from '../shared/index-format';
import type { DetectedCardBox } from '../shared/messages';
import { LIVE_CUT_VOTE } from '../shared/live';
import type { EmbeddingModelSpec } from '../shared/models';
import { resizeRGBA, type RGBAImage } from '../shared/preprocess';
import { decide, mergeCandidates, topKByCard } from '../shared/search';
import { CARD_BACK_ID, type Candidate, type CropPayload, type RecognitionResult, type Rotation } from '../shared/types';
import { CARD_H, CARD_W } from '../shared/card-layout';
import type { CardDetector } from './detect-cards';
import { elapsedMs as ms } from './elapsed';
import { boundsOf, boxCorners, insideShare, iou, pickBox, PICK_MIN_IOU, polygonIou, signedArea, warpQuad, type Point, type Quad, type Rect, type ScoredBox } from './geometry';
import { buildHypotheses, CLICK_SELECTION_MARGIN, SELECTION_MARGIN, userBox, type Hypothesis, type HypothesisOptions } from './hypotheses';
import { findBadge, inpaint } from './badge';
import { fillUnseen, frameSides, inset, padSides, sidesReached, warpQuadMasked } from './truncation';
import { orientationOf } from './layout-check';
import { estimateTilt, REFINE, refineCard } from './detector/refine';
import { COVER, coveredCard, hideRight, type CoverOptions, type CoveredCard } from './visible';

export interface Embedder {
  modelId: string;
  /** One L2-normalised vector per image, in order. */
  embed(images: RGBAImage[]): Promise<Float32Array[]>;
}

export interface EngineDeps {
  embedder: Embedder;
  index: LoadedIndex;
  spec: EmbeddingModelSpec;
  /**
   * The card detector click to scan uses (detect-cards.ts), for every scan: it finds the cards in the
   * crop, pickBox takes the one the user drew around, and its 4 corners straighten it (a keystone
   * quad under a tilted camera too). Optional: without one (a --no-detector build, or a detector that
   * failed to load), the hypotheses come from the user's box alone.
   */
  detector?: CardDetector | null;
  /**
   * The rescue path's settings (RESCUE), or false to leave it out (the engine as it was before it: the
   * tools measure it both ways).
   */
  rescue?: Partial<RescueOptions> | false;
  /** The suggestions' settings (SUGGEST), or false to leave them out (the engine as it was before them). */
  suggest?: Partial<SuggestOptions> | false;
  /** False leaves out the count-badge reading (badge.ts; the engine as it was before it). */
  badge?: false;
  /** The low-match label's settings (LOW_MATCH), or false to leave it out (the engine as it was before it). */
  lowMatch?: Partial<LowMatchOptions> | false;
  /** The click re-detect's settings (CLICK_REDETECT), or false to leave it out (a click reads its outline, as before). */
  clickRedetect?: Partial<ClickRedetectOptions> | false;
  /** The covered-card check's settings for a dragged box (COVERED), or false to leave it out (the engine as it was before it). */
  covered?: Partial<CoveredOptions> | false;
  /**
   * The visible-part reading's settings for a Live card that the picture's edge cuts and the next card covers (VISIBLE),
   * or false to leave it out (the engine as it was before it).
   */
  visible?: Partial<VisibleOptions> | false;
  /**
   * False leaves out the layout check's orientation call (layout-check.ts; the engine as it was before it): a face-up
   * card whose text box shows it lies upside down is read turned 180° first (accuracy-report.md).
   */
  orientation?: false;
  /**
   * False reads a straightened card's views (STRAIGHTEN) all at once, as before. By default they are read in turn:
   * the first (corners) alone, and the others only when it isn't sure, merged with it as before. No view is ever
   * confidently wrong on its own, so a sure first view is the answer: on the real sets (realset 120 cards and 70
   * negatives, realset2 399 and 127) every answer is the same, for a third of the embedding. That is about
   * 1.2 s less a scan on a slow computer's WASM (test/e2e/low-end/README.md).
   */
  viewsInTurn?: false;
}

/** The user's box inside the crop, in crop pixels (CropPayload.inner). */
export type UserBox = NonNullable<CropPayload['inner']>;

/** A clicked card's 4 corners inside the crop, in crop pixels (CropPayload.outline). */
export type Outline = NonNullable<CropPayload['outline']>;

/** Where a pointer clicked the card, in crop pixels (CropPayload.click). */
export type ClickPoint = NonNullable<CropPayload['click']>;

/** Per crop: `detected`, the box is the card detector's own box for the card (Live), not one the user drew. */
export interface RecognizeOptions {
  detected?: boolean;
  /** Every view of a straightened card read at once (CropPayload.thorough), not the first alone while it is sure. */
  thorough?: boolean;
}

export interface Engine {
  /**
   * `inner` is the user's box inside `img` (crop.inner); without it a 4% margin is assumed. `outline` is a
   * clicked card's 4 corners in `img` (crop.outline): the card is straightened from them (straightenOutline),
   * unless the crop searched again shows it plainly boxed another way (CLICK_REDETECT). `click` is where it was
   * clicked (crop.click): that card must hold it; a point that isn't 2 finite numbers inside `img` is dropped (the
   * outline's centre then decides, as for a card picked with the keys).
   */
  recognize(img: RGBAImage, inner?: UserBox | null, outline?: Outline | null, click?: ClickPoint | null, opts?: RecognizeOptions): Promise<RecognitionResult>;
  /**
   * The warm-up still worth doing: one step running the embedding model once, unless it already
   * ran, so that a scan doesn't pay its first-run cost (the card detector warms up at the shortcut,
   * when the handler runs it for click to scan). Steps never throw. Like a scan, each must run
   * alone on the engine's work queue; the offscreen handler runs them only while no scan is waiting
   * (a waiting scan goes first).
   */
  primeSteps(): (() => Promise<void>)[];
  /** The index currently searched (the bundled index merged with the local delta so far). */
  getIndex(): LoadedIndex;
  /** Swaps the index recognize() searches from the next scan on: the self-updating index's write side. */
  setIndex(index: LoadedIndex): void;
}

/** Crops are shrunk to this long side before detection. */
export const MAX_SIDE = 1600;
/** Candidates kept per hypothesis and after merging. */
const TOP_K = 10;
/**
 * Grayscale standard deviation under which a crop is blank (a DRM black frame, a flat
 * fill). Any model maps such a crop somewhere, often near dark artworks, so it is
 * answered with "nothing found" without embedding.
 */
const BLANK_STD = 4;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A small, non-blank image for a priming run (the embedder resizes it to the model's input). */
function primeImage(): RGBAImage {
  const size = 32;
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) data.set([(i * 8) % 256, (i >> 2) % 256, 128, 255], i * 4);
  return { data, width: size, height: size };
}

/** `candidates` marked as the embedding matcher's (every candidate is, now). */
const tagged = (candidates: readonly Candidate[]): Candidate[] => candidates.map((c) => ({ ...c, source: 'embedding' }));

/** Candidate lists without the card back. */
const withoutCardBack = (lists: readonly Candidate[][]): Candidate[][] => lists.map((l) => l.filter((c) => c.cardId !== CARD_BACK_ID));

/** The hypothesis (of `hyps`, read into `lists`, each card turned `turns` from the selection) that gave `cardId` its best score. */
function bestIn(hyps: readonly Hypothesis[], lists: readonly Candidate[][], turns: readonly Rotation[], cardId: number): Best {
  let winner = 0;
  let winnerScore = -Infinity;
  lists.forEach((list, i) => {
    const hit = list.find((c) => c.cardId === cardId);
    if (hit && hit.score > winnerScore) {
      winnerScore = hit.score;
      winner = i;
    }
  });
  const h = hyps[winner];
  return { hypothesis: h.id, rotation: ((h.rotation + turns[winner]) % 360) as Rotation };
}

/**
 * Whether the rescue path's readings (`lists`) give an answer: their best card, the card back aside, clears
 * the rescue floor and leads the next card by the rescue's lead (a near-tie is a guess).
 */
function rescueAnswers(lists: readonly Candidate[][], opts: Pick<RescueOptions, 'floor' | 'lead'>): boolean {
  const [first, second] = mergeCandidates(withoutCardBack(lists), 2);
  return !!first && first.score >= opts.floor && first.score - (second?.score ?? 0) >= opts.lead;
}

function shrinkTo(img: RGBAImage, maxSide: number): RGBAImage {
  const long = Math.max(img.width, img.height);
  if (long <= maxSide) return img;
  const s = maxSide / long;
  return resizeRGBA(img, Math.max(1, Math.round(img.width * s)), Math.max(1, Math.round(img.height * s)));
}

function isBlank(img: RGBAImage): boolean {
  const n = img.width * img.height;
  const step = Math.max(1, Math.floor(n / 65536));
  const d = img.data;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 4;
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += g;
    sumSq += g * g;
    count++;
  }
  const mean = sum / count;
  return Math.sqrt(Math.max(0, sumSq / count - mean * mean)) < BLANK_STD;
}

/** `inner` scaled from `from`'s pixels to `to`'s (images of the same crop). */
function scaleBox(inner: UserBox | null | undefined, from: RGBAImage, to: RGBAImage): UserBox | null {
  if (!inner) return null;
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  return { x: inner.x * sx, y: inner.y * sy, w: inner.w * sx, h: inner.h * sy };
}

/** `outline`'s points scaled from `from`'s pixels to `to`'s, left as they are when it isn't a list of points (straightenOutline refuses it). */
function scaleOutline(outline: unknown, from: RGBAImage, to: RGBAImage): unknown {
  if (!Array.isArray(outline) || (to.width === from.width && to.height === from.height)) return outline;
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  return outline.map((p) => (Array.isArray(p) && p.length === 2 ? [p[0] * sx, p[1] * sy] : p));
}

/** A click's point (CropPayload.click) in `from`'s pixels, scaled to `to`'s: null unless it is 2 finite numbers inside `from`. */
function clickIn(click: unknown, from: RGBAImage, to: RGBAImage): Point | null {
  if (!Array.isArray(click) || click.length !== 2) return null;
  const [x, y] = click;
  if (!(typeof x === 'number' && typeof y === 'number' && x >= 0 && y >= 0 && x <= from.width && y <= from.height)) return null;
  return { x: (x * to.width) / from.width, y: (y * to.height) / from.height };
}

/** An answer before the model id and timings are added. */
type Answer = Omit<RecognitionResult, 'modelId' | 'timings'>;

/** Which crop hypothesis gave a card its score, and how far the selection turns to it. */
type Best = NonNullable<RecognitionResult['best']>;

/**
 * How a scan straightens the card the detector picked (its outline comes fitted to the image:
 * detectInCrop, refine.ts). Each view is warped to CARD_W×CARD_H and gives its own `quad` hypotheses
 * (upright and turned 180°), a view the same as an earlier one being skipped. With a face-up card
 * picked, these are the only hypotheses; with a face-down pick, or no card, the user's box is read as
 * drawn (hypotheses.ts):
 * - corners: the card's 4 fitted corners (a keystone quad under a tilted camera straightens square);
 * - box: the oriented box through those corners (a rectangle: kinder to a corner the fit misplaced);
 * - grown: that box grown by `grow` about its centre (the fitted outline runs a little inside the
 *   card's edge: about 5% per side against the labels in detector-report.md §4.1).
 * On the real set (120 cards, 70 non-card boxes; a4-report.md) the corners alone give 114 right, 112
 * confident; the three views 116 right, 115 confident, and the best score on 34 cards comes from the
 * grown box. None of them is ever confidently wrong, and none answers confidently on a non-card box.
 */
export const STRAIGHTEN = {
  views: ['corners', 'box', 'grown'] as const,
  grow: 1.08,
};

/**
 * The rescue path (partial-report.md): more readings, ONLY when the normal ones matched nothing (no
 * candidate above the model's floor), of a card that runs off the edge of the picture. Every scan that
 * has an answer today, sure or not, never reaches it; its own answers are never confident: "Not sure",
 * with the alternatives the popover already shows.
 *
 * The normal path straightens a cut card's visible part as if it were the whole card (or, when the
 * detector guesses the rest, fills it black). The rescue pads the crop with the detector's grey past the
 * picture's edges the card reaches, so that the detector, trained on frames padded so with their cards
 * labelled whole when at least half shows, outlines the WHOLE card; it is straightened from the crop, the
 * part outside the picture filled from the picture's border ('edge') or with the seen art's mean colour.
 *
 * Measured on the real set's 120 cards with their frame cut 25/40/55% on each side, the 70 non-card boxes
 * cut and covered the same way, and real cut cards (partial-report.md §3, §5): among the scans that found
 * nothing, it names about 1 cut card in 6 (nearly always the right one, and more than half of those cut
 * by a quarter), and no non-card box gets an answer. Readings of a covered card with part of its art
 * painted over rescued under 1% of covered cards, with wrong answers too: they are left out.
 */
export interface RescueOptions {
  /**
   * A card is cut by the picture's edge when one of its corners is this close to a crop side that is the
   * picture's own edge (truncation.frameSides), or past it: a share of the crop's short side, at least 2 px.
   */
  reach: number;
  /** The crop is padded past those edges by this share of its long side, in the detector's padding grey... */
  pad: number;
  padFill: number;
  /** ...and the detector's face-up card there is read in these of its views (STRAIGHTEN; the grown one adds nothing)... */
  views: readonly (typeof STRAIGHTEN.views)[number][];
  /** ...each with the part outside the picture filled these ways. */
  fills: readonly ('edge' | 'art-mean')[];
  /** Rescue readings need a top score this high to give an answer (the normal path's floor is the model's, 0.74)... */
  floor: number;
  /** ...and their first card must lead the next by this much. */
  lead: number;
}

export const RESCUE: RescueOptions = {
  reach: 0.02,
  pad: 1,
  padFill: 114,
  views: ['corners', 'box'],
  fills: ['edge', 'art-mean'],
  floor: 0.72,
  lead: 0.03,
};

/**
 * The visible-part reading (visible.ts): a Live card cut by the picture's edge (liveCutReadings) that the next card
 * covers, as a simulator's hand at the bottom of the picture is, is read from where it would lie whole (coveredCard,
 * COVER), its covered strip and the part past the picture filled with its art's mean colour, before the rescue's way.
 * The frame detector's outline of such a card is too small for the rescue's way (its art comes out zoomed in toward
 * its top-left, the next card's edge along its right side), which never names it. Its answer counts only when it is
 * confident by the model's own thresholds and its first card leads the next by `lead`: it is then confident (a Live
 * vote), and otherwise the card is read as before.
 */
export interface VisibleOptions extends CoverOptions {
  /** The first card must lead the next (the card back aside) by this much, as well as be confident by the model's thresholds. */
  lead: number;
}

export const VISIBLE: VisibleOptions = { ...COVER, lead: 0.1 };

/**
 * The count-badge reading (diag-t950-report.md): when no reading clears the model's floor (and the rescue path
 * gives no answer), a face-up card whose straightened views show a simulator's pile-count badge over the art
 * (badge.ts: a big white number at the card's centre) is read again with the badge painted out, upright first,
 * then turned 180° when that isn't sure. Its readings decide alone, with the model's own thresholds; its answer is
 * never confident ("Not sure", flagged `countBadge`) until footage from simulators backs it. On the t950 stream it
 * reads the three failing pile tops right at 0.91–0.96; it runs, at no embedding cost, only on scans with nothing
 * else to show.
 *
 * Suggestions (click-regression-report.md): when no reading clears the model's floor (and the rescue path
 * gives no answer) but the scan picked a FACE-UP card, a card is there that the matcher reads weakly (an
 * unusual print, a colour cast, a small or soft card): its closest cards are offered as "Not sure", marked
 * `suggested`, instead of nothing. Never confident. A face-down pick, or no card found in the box (a sleeve,
 * the mat's art, an empty zone), still reads nothing, and so does a scan whose best reading is the card back.
 * Every scan with an answer today, sure or not, never reaches them.
 */
export interface SuggestOptions {
  /**
   * A suggested card scores at least this (the default model's floor is 0.74)... A model whose scores sit elsewhere
   * carries its own (EmbeddingModelSpec.suggestFloor, calibrated on real footage like its thresholds).
   */
  floor: number;
  /** ...and within this of the first suggestion... */
  margin: number;
  /** ...and at most this many are offered (the popover shows the first and three more). */
  max: number;
  /**
   * The detector's confidence in the face-up card it picked in a dragged box must reach this (false picks on the
   * mat's art or an empty zone come low). A clicked card's outline is the user's own pick: it always counts.
   */
  pickConf: number;
}

/**
 * Calibrated on the default model (click-regression-report.md: the real set, its negatives, the partial study's
 * 5,987 cut and covered scans, the user's cases), replaying the engine's own suggestions() on each scan's list:
 * - floor 0.66 (recalibrated 2026-10-30 on dinov2-small-duel-v3b, data/debug/suggest-floor/table.md: realset,
 *   realset2 and their non-card boxes, the partial study, the glare harvest, the user's cases): against 0.68 it shows
 *   16 more real-footage cards (5 of realset2, 11 frames of Debris Dragon), each with the right card first, and no
 *   wrong list on any real card; 2 clicks on card-shaped logo markers (of 1,718 non-card scans that read nothing)
 *   get a one-card list. At 0.64 a real card gets a wrong list and non-card clicks reach 3 of 28; below, real
 *   cards' wrong lists jump to 11;
 * - pickConf 0.70: every false face-up pick measured on a non-card box (mat art, an empty zone, a sleeved token,
 *   cut or covered) came at 0.614 or less; with it, none of the non-card drags gets a list;
 * - margin 0.08 and max 4: the lists stay short (the popover shows the first and three more).
 */
export const SUGGEST: SuggestOptions = {
  floor: 0.66,
  margin: 0.08,
  max: 4,
  pickConf: 0.7,
};

/**
 * The cards offered for a face-up card no reading matched (SuggestOptions), from the scan's merged
 * candidates: none when the best reading is the card back or scores under the floor.
 */
export function suggestions(merged: readonly Candidate[], opts: Pick<SuggestOptions, 'floor' | 'margin' | 'max'>): Candidate[] {
  const top = merged[0];
  if (!top || top.cardId === CARD_BACK_ID || !(top.score >= opts.floor)) return [];
  return merged.filter((c) => c.cardId !== CARD_BACK_ID && c.score >= opts.floor && c.score >= top.score - opts.margin).slice(0, opts.max);
}

/**
 * A low match (diag-overframe-report.md, "R3", soft): a "Not sure" from the normal readings (not the rescue path's,
 * the badge reading's or suggestions) is labelled `suggested` when its first card got its best score from the user's
 * box read as drawn (`whole`, `fit` or `art`: no face-up card was straightened, as the detector found none, or only a
 * face-down one) and leads the next card shown by less than `lead`. The popover then says "Low match", as for
 * suggestions: the same cards, never confident. Nothing else changes, and the card back is never labelled.
 * Such a reading is weak evidence: an overframe print (art over the whole card, which the detector takes for a
 * face-down card) read as a sideways box gave a wrong "Not sure" in all 37 scans, 36 of them leading by less than
 * 0.07; on the real set no answer is such a one (0 of 309 scans).
 */
export interface LowMatchOptions {
  /** The first card must lead the next one shown (the card back is no alternative) by this much, or it is a low match. */
  lead: number;
}

export const LOW_MATCH: LowMatchOptions = { lead: 0.07 };

/** The readings of the user's box as drawn (hypotheses.ts), as opposed to a straightened card's (`quad`). */
const BOX_READINGS: ReadonlySet<Hypothesis['id']> = new Set(['whole', 'fit', 'art']);

/** The user's card, straightened to CARD_W×CARD_H portrait (upright or upside down), one image per view. */
export interface StraightenedCard {
  /** The detection pickBox took for the user's box. */
  pick: DetectedCardBox;
  /** Each view's corners in the image (the card's top-left, top-right, bottom-right, bottom-left)... */
  quads: Quad[];
  /** ...and the card straightened from them; empty when no view can be straightened (a degenerate quad). */
  cards: RGBAImage[];
  /** Clockwise turn from the selection to the cards (the quad hypotheses' rotations are relative to the card): the first view's. */
  rotation: Rotation;
  /** The same per view (`quads[i]`): a clicked outline's fit can cross a quarter-turn boundary its own views do not. */
  rotations: Rotation[];
  /** A clicked outline's corners as sent (cardCorners order), when the views are its fit's: the rescue's edge check holds both. */
  outline?: Quad;
}

/** A detection in pickBox's terms: its corners as points, its confidence spelled out. */
const scored = (b: DetectedCardBox): ScoredBox => ({
  cx: b.cx,
  cy: b.cy,
  w: b.w,
  h: b.h,
  angle: b.angle,
  confidence: b.conf,
  corners: b.pts.map(([x, y]) => ({ x, y })) as Quad,
});

const isQuad = (b: DetectedCardBox) => Array.isArray(b.pts) && b.pts.length === 4 && b.pts.every((p) => p.length === 2 && p.every(Number.isFinite));

const sideLength = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * `q` as the straightened card's top-left, top-right, bottom-right and bottom-left corners: clockwise
 * on screen, starting at a short side (a card is portrait). DetectedCardBox's corners already come so
 * (clockwise from the box's own top-left, w ≤ h); this also takes them in any other order. Starting at
 * the wrong short side gives an upside-down card, which the 180° quad hypothesis reads.
 */
function cardCorners(q: Quad): Quad {
  const [a, b, c, d] = signedArea(q) < 0 ? [q[0], q[3], q[2], q[1]] : q;
  // Its first and third sides are the long ones: start one corner earlier (the card turned 90° clockwise).
  return sideLength(a, b) + sideLength(c, d) > sideLength(b, c) + sideLength(d, a) ? [d, a, b, c] : [a, b, c, d];
}

/** The clockwise turn, in quarter turns, from the selection to the card whose top edge runs from `tl` to `tr`. */
function turnTo(tl: Point, tr: Point): Rotation {
  const quarters = Math.round(-Math.atan2(tr.y - tl.y, tr.x - tl.x) / (Math.PI / 2));
  return ((((quarters % 4) + 4) % 4) * 90) as Rotation;
}

/** `q` cycled (its order kept) so that its first corner is the one nearest `ref`'s first: the same card corners in the same order. */
function alignedTo(q: Quad, ref: Quad): Quad {
  let best = 0;
  let bestD = Infinity;
  for (let s = 0; s < 4; s++) {
    let d = 0;
    for (let k = 0; k < 4; k++) d += sideLength(q[(k + s) % 4], ref[k]);
    if (d < bestD) [best, bestD] = [s, d];
  }
  return [0, 1, 2, 3].map((k) => q[(k + best) % 4]) as Quad;
}

/** `q` grown by `k` about its centroid. */
function grown(q: Quad, k: number): Quad {
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  return q.map((p) => ({ x: cx + (p.x - cx) * k, y: cy + (p.y - cy) * k })) as Quad;
}

/** Whether two quads' corners are all within half a pixel (the same view: no second warp). */
const sameQuad = (a: Quad, b: Quad) => a.every((p, k) => sideLength(p, b[k]) < 0.5);

/**
 * The card the user drew around, among a card detector's `boxes` in `img`: the one pickBox takes
 * for `user` (the containment rule: a loose box picks the card it holds, a tight one its card over
 * the neighbours in the margin), straightened in every STRAIGHTEN view. A face-up card is picked
 * first; a face-down detection (a sleeve, a pile, or a face-up card the detector misread) only when
 * no face-up one is picked: the embedding model still decides what it is. Null when no detection
 * counts for the box.
 */
export function straightenPick(img: RGBAImage, boxes: readonly DetectedCardBox[], user: Rect): StraightenedCard | null {
  const views = pickViews(boxes, user);
  if (!views) return null;
  const cards = views.quads.map((q) => warpQuad(img, q, CARD_W, CARD_H)).filter((c): c is RGBAImage => c !== null);
  return { pick: views.pick, quads: views.quads, cards, rotation: views.rotation, rotations: views.quads.map(() => views.rotation) };
}

/** A pick and its STRAIGHTEN views, not yet straightened (`names[i]` is `quads[i]`'s view). */
type PickViews = Omit<StraightenedCard, 'cards' | 'rotations' | 'outline'> & { names: (typeof STRAIGHTEN.views)[number][] };

/** straightenPick's pick and its views, not yet straightened. */
function pickViews(boxes: readonly DetectedCardBox[], user: Rect): PickViews | null {
  const usable = boxes.filter(isQuad);
  const pickOf = (kind: (b: DetectedCardBox) => boolean): DetectedCardBox | null => {
    const candidates = usable.filter(kind);
    const asScored = candidates.map(scored);
    const picked = pickBox(asScored, user, PICK_MIN_IOU);
    return picked && candidates[asScored.indexOf(picked)];
  };
  const pick = pickOf((b) => b.kind !== 'face-down') ?? pickOf((b) => b.kind === 'face-down');
  return pick ? viewsOf(pick) : null;
}

/**
 * How far past the crop a clicked card's outline may reach (crop pixels) and still be its pick. An outline
 * comes inside its crop (the crop is its bounds plus a margin), unless the picture's edge clipped the crop:
 * a card cut by that edge is then found in the crop as for a drag, where the rescue path knows it.
 */
const OUTLINE_SLACK = 1;

/**
 * A clicked card straightened from its outline (CropPayload.outline: the detector's 4 corners on the
 * screenshot, mapped into the crop), in every STRAIGHTEN view, as a pick of the crop's own detections is.
 * Its box is the rectangle with the outline's mean side lengths, turned as its mean top and bottom edges,
 * about its centroid (the outline itself when it is a rectangle, as the detector's outlines are). The outline
 * is the pick, not a detection in the crop: cut tight around a small card on a dark mat, the detector can take
 * the artwork and text box for the card (click-regression-report.md); the click re-detect (CLICK_REDETECT) takes
 * the crop's own card only when it is plainly the same card, tilted otherwise. A face-up pick: only face-up
 * cards are outlined. Null when the outline isn't 4 finite corners inside the crop, or no view can be straightened.
 */
export function straightenOutline(img: RGBAImage, outline: unknown): StraightenedCard | null {
  const pick = outlinePick(img, outline);
  return pick && straightenFitted(img, pick);
}

/** A clicked outline as a pick (see straightenOutline), not yet fitted or straightened; null when it isn't 4 finite corners inside the crop. */
export function outlinePick(img: RGBAImage, outline: unknown): DetectedCardBox | null {
  if (!Array.isArray(outline) || outline.length !== 4) return null;
  const inside = (v: unknown, size: number) => typeof v === 'number' && Number.isFinite(v) && v >= -OUTLINE_SLACK && v <= size + OUTLINE_SLACK;
  if (!outline.every((p) => Array.isArray(p) && p.length === 2 && inside(p[0], img.width) && inside(p[1], img.height))) return null;
  const pts = (outline as [number, number][]).map(([x, y]): [number, number] => [x, y]);
  const pick: DetectedCardBox = {
    ...meanBox(pts),
    conf: 1, // the user picked it
    kind: 'face-up',
    pts,
  };
  if (!(Math.abs(signedArea(scored(pick).corners)) >= 1) || !(pick.w >= 1)) return null;
  return pick;
}

/**
 * A clicked outline's pick straightened in the STRAIGHTEN views of its fit to the card (fitOutline) and then in its own,
 * as sent: eval-straighten.ts's "merged" rule, which reads every view and keeps the best (and in turn, the first alone
 * while it is sure: deps.viewsInTurn). The fit alone (overframe2-engine.md's design A) lost confidence where the fit
 * snaps to other edges, on overframe art: with the d7-ea2 candidate 4 UK overframe clicks were lost and 7 went from sure
 * to "Not sure"; read both, every row of the shipped detector stays and the candidate's lost Graveyard clicks come back
 * (2 of 3). Null when no view can be straightened.
 */
function straightenFitted(img: RGBAImage, pick: DetectedCardBox): StraightenedCard | null {
  const fitted = fitOutline(img, pick);
  if (fitted === pick) return straightenCard(img, pick);
  const views = viewsOf(fitted);
  const own = viewsOf(pick);
  const quads = [...views.quads];
  const rotations = views.quads.map(() => views.rotation);
  for (const q of own.quads) {
    if (quads.some((v) => sameQuad(v, q))) continue;
    quads.push(q);
    rotations.push(own.rotation);
  }
  const warped = quads.map((q) => warpQuad(img, q, CARD_W, CARD_H));
  const kept = warped.map((card, i) => i).filter((i) => warped[i] !== null);
  if (kept.length === 0) return null;
  return {
    pick: fitted,
    quads: kept.map((i) => quads[i]),
    cards: kept.map((i) => warped[i]!),
    rotation: views.rotation,
    rotations: kept.map((i) => rotations[i]),
    outline: own.quads[0],
  };
}

/**
 * A clicked outline fitted to the card's edges in `img` (refine.ts: the tilt from the gradients inside the box, then
 * each side as the strong edge nearest it), as a drag's pick is by the detector's detectInCrop. The outline comes from
 * the whole screenshot, where the detector sees the card small, and its box can run 4-6% tight or loose on a card lying
 * on a pile: three Graveyard clicks read nothing from a candidate detector's outlines of the right card so
 * (overframe2-engine.md), where the same cards dragged, fitted first, were read. Only a fit of all 4 sides counts
 * ('quad'): a tilt alone would trade the model's corners (a keystone under a tilted camera) for a rectangle of the same
 * size, and a wrong-way outline is the click re-detect's case. The fitted corners keep the outline's order (cardCorners,
 * then alignedTo): which short side is the card's top comes from the outline, as before, and the 180° quad hypothesis
 * covers the other. The outline as sent otherwise.
 */
export interface ClickFitOptions {
  /** refine.ts's settings for a clicked outline's fit (REFINE's by default). */
  refine: typeof REFINE;
  /**
   * A fit whose corner moved more than this share of the outline's long side is dropped (the outline is read as sent):
   * on a column or pile card with a close neighbour the side search can run onto it. Null: never dropped.
   */
  maxMove: number | null;
  /** A fit with a corner within this many pixels of the crop's border (where the outline's own was not) is dropped. Null: never. */
  borderPx: number | null;
}

/** The click fit as shipped: refine.ts's own settings, no fit dropped (overframe2-engine.md "Fit tuning" measured the alternatives). */
export const CLICK_FIT: ClickFitOptions = { refine: REFINE, maxMove: null, borderPx: null };

export function fitOutline(img: RGBAImage, pick: DetectedCardBox, opts: ClickFitOptions = CLICK_FIT): DetectedCardBox {
  const r = refineCard(img, pick, opts.refine);
  if (r.refined !== 'quad') return pick;
  const own = cardCorners(scored(pick).corners);
  const q = alignedTo(cardCorners(r.pts.map(([x, y]) => ({ x, y })) as Quad), own);
  if (opts.maxMove !== null) {
    const limit = opts.maxMove * Math.max(pick.w, pick.h);
    if (q.some((p, k) => sideLength(p, own[k]) > limit)) return pick;
  }
  if (opts.borderPx !== null) {
    const nearBorder = (p: Point) => p.x < opts.borderPx! || p.y < opts.borderPx! || p.x > img.width - opts.borderPx! || p.y > img.height - opts.borderPx!;
    if (q.some((p, k) => nearBorder(p) && !nearBorder(own[k]))) return pick;
  }
  const pts = q.map((p): [number, number] => [p.x, p.y]);
  return { ...pick, ...meanBox(pts), pts };
}

/** `pick` straightened in every STRAIGHTEN view (the part outside `img` black); null when no view can be straightened. */
function straightenCard(img: RGBAImage, pick: DetectedCardBox): StraightenedCard | null {
  const views = viewsOf(pick);
  const cards = views.quads.map((q) => warpQuad(img, q, CARD_W, CARD_H)).filter((card): card is RGBAImage => card !== null);
  return cards.length > 0 ? { pick, quads: views.quads, cards, rotation: views.rotation, rotations: views.quads.map(() => views.rotation) } : null;
}

/**
 * The rectangle with a quad's mean side lengths, turned as its mean top and bottom edges, about its centroid, as a
 * portrait box (w ≤ h; `angle` turns its own x axis, as DetectedCardBox's does). `pts` go round the quad in order.
 */
function meanBox(pts: readonly [number, number][]): Pick<DetectedCardBox, 'cx' | 'cy' | 'w' | 'h' | 'angle'> {
  const [a, b, c, d] = pts;
  const length = (p: readonly number[], q: readonly number[]) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  let w = (length(a, b) + length(d, c)) / 2;
  let h = (length(a, d) + length(b, c)) / 2;
  let angle = Math.atan2(b[1] - a[1] + (c[1] - d[1]), b[0] - a[0] + (c[0] - d[0]));
  if (w > h) [w, h, angle] = [h, w, angle + Math.PI / 2];
  return { cx: (a[0] + b[0] + c[0] + d[0]) / 4, cy: (a[1] + b[1] + c[1] + d[1]) / 4, w, h, angle };
}

/** How far apart two portrait boxes' tilts are (their `angle`s, radians), in degrees from 0 to 90: a card is the same turned 180°. */
function tiltApart(a: number, b: number): number {
  let d = (a - b) % Math.PI;
  if (d > Math.PI / 2) d -= Math.PI;
  else if (d <= -Math.PI / 2) d += Math.PI;
  return (Math.abs(d) * 180) / Math.PI;
}

/** Whether `p` lies inside the convex quad `q` (either winding), its edges included. */
function insideQuad(p: Point, q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const s = Math.sign((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
    if (s === 0) continue;
    if (sign !== 0 && s !== sign) return false;
    sign = s;
  }
  return true;
}

/**
 * The click re-detect (click-stack-report.md). A clicked card's outline comes from the whole screenshot, where the
 * detector sees the card small, and a card lying on others can get a box tilted the wrong way: at bBbjafm1u2Q t=7770
 * the top card of a stack of three got an outline at about −18° against its +26°, and a click on it read nothing. So
 * the click's own crop is searched again as a drag's is (detectInCrop: the card fills the crop, and its outline is
 * fitted to the image), and a face-up card found there replaces the outline only when it is plainly the same card,
 * boxed another way: it holds the point the user clicked (CropPayload.click; without one, a card picked with the keys,
 * the outline's centre), it overlaps the outline by at least `minIoU` (polygon IoU), and its tilt differs from the
 * outline's by more than `minTilt` degrees. So a click on a covered card's art, inside the outline of the card lying on
 * it, never reads the top card. Otherwise the outline stays the pick, as before: in a crop cut tight around a small
 * card on a dark mat, the crop's own detection can be the card's art and text box, at the outline's own tilt (Debris
 * Dragon, click-regression-report.md). And when the crop also shows the outline's own card, the outline is right: a
 * card there tilted otherwise lies under it (clickRedetectPick).
 */
export interface ClickRedetectOptions {
  /** The card found must overlap the outline by at least this (polygon IoU)... */
  minIoU: number;
  /** ...and be tilted more than this many degrees away from it (within it, it is the outline's own card). */
  minTilt: number;
}

/**
 * Calibrated on 1,307 clicks with an outline on real footage (the real set, realset2, the user targets, foils, cut,
 * covered and overframe cards; the screenshot at the user's scale and at the E2E harness's) and 124 on the stack's 11
 * frames, every in-crop card's reading replayed (click-stack-report.md):
 * - minTilt 20: at the user's scale the stack's top card differs from its outline by 29.8–41.3°, and all 11 clicks on
 *   it then read it, sure; no card found holding another click's outline centre differs by more than 16.5°. At 10°,
 *   15 other clicks would change pick for no better answer: one foil lost its sure answer, one non-card box got a
 *   "Not sure";
 * - minIoU 0.5: the stack's top card overlaps its outline by 0.57–0.65; from 0.6, half of those clicks read nothing again.
 */
export const CLICK_REDETECT: ClickRedetectOptions = { minIoU: 0.5, minTilt: 20 };

/**
 * The card among `boxes` (a click's crop searched again, in the detector's order) that a click takes instead of its
 * outline `clicked` (CLICK_REDETECT): the first that qualifies, or null to keep the outline. `at`: where it was
 * clicked, the point the card must hold (without it, the outline's centre). Null too when the crop also shows the
 * outline's own card (overlapping it by `minIoU` or more, within `minTilt` of it): the outline is then right, and a
 * card tilted otherwise is one lying under it (an Xyz material, a pile dropped at angles), not the card clicked.
 */
export function clickRedetectPick(
  clicked: DetectedCardBox,
  boxes: readonly DetectedCardBox[],
  opts: ClickRedetectOptions,
  at?: Point | null,
): DetectedCardBox | null {
  if (!isQuad(clicked)) return null;
  const outline = scored(clicked).corners;
  const held = at ?? { x: (outline[0].x + outline[1].x + outline[2].x + outline[3].x) / 4, y: (outline[0].y + outline[1].y + outline[2].y + outline[3].y) / 4 };
  const tilt = meanBox(clicked.pts).angle;
  const faceUp = boxes.filter((b) => b.kind !== 'face-down' && isQuad(b));
  const overlaps = (b: DetectedCardBox) => polygonIou(scored(b).corners, outline) >= opts.minIoU;
  const apart = (b: DetectedCardBox) => tiltApart(meanBox(b.pts).angle, tilt) > opts.minTilt;
  if (faceUp.some((b) => overlaps(b) && !apart(b))) return null;
  return faceUp.find((b) => insideQuad(held, scored(b).corners) && overlaps(b) && apart(b)) ?? null;
}

/**
 * A box dragged around a covered card (click-stack-report.md). The detector barely sees a card mostly hidden under
 * the one lying on it (its detection falls under the detector's confidence cut), so a box drawn around it picks the
 * card on top, which the box only partly holds: read as usual, that names the top card, sure, for a box the user drew
 * around another card (t=7770: a box around the middle card of the stack named the top card, sure, on 2 frames of 3).
 * A face-up pick is still read, but its answer is never confident ("Not sure", the same cards) when a weak detection
 * (under the cut) fits the user's box much better than the pick does:
 * - the weak detection's bounds overlap the user's box by at least `minFit` (IoU)...
 * - ...and by at least `lead` more than the pick's bounds do...
 * - ...and the pick lies mostly outside it (at most `maxPickInside` of the pick's bounds inside the weak detection's:
 *   a larger box around the same card, a sleeve or the pile it lies on, is no other card).
 */
export interface CoveredOptions {
  /** The weak detection's bounds overlap the user's box by at least this (IoU)... */
  minFit: number;
  /** ...by at least this much more than the pick's bounds do... */
  lead: number;
  /** ...and hold at most this share of the pick's bounds. */
  maxPickInside: number;
}

/**
 * Calibrated on 1,035 dragged boxes of real footage (the real set, realset2, the user targets' tight, zone, loose and
 * art boxes, foils, cut, covered and overframe cards) and the stack's 11 frames (click-stack-report.md): a face-up pick
 * with any weak face-up detection is rare (6 boxes), and every value from minFit 0.5–0.7, lead 0.15–0.25 and
 * maxPickInside 0.7–0.9 caps none of those boxes and all 9 sure answers naming the top card for a box around the
 * middle one (weak fit 0.79–0.90, lead 0.34–0.46, the pick 43–61% inside the weak detection).
 */
export const COVERED: CoveredOptions = { minFit: 0.6, lead: 0.2, maxPickInside: 0.8 };

/** The weak detection (COVERED) that says the user's box `user` was drawn around another card than `pick`, or null. */
export function coveredBy(pick: DetectedCardBox, weak: readonly DetectedCardBox[], user: Rect, opts: CoveredOptions): DetectedCardBox | null {
  if (pick.kind === 'face-down' || !isQuad(pick)) return null;
  const pickBounds = boundsOf(scored(pick).corners);
  const pickFit = iou(pickBounds, user);
  return (
    weak.find((w) => {
      if (w.kind === 'face-down' || !isQuad(w)) return false;
      const bounds = boundsOf(scored(w).corners);
      const fit = iou(bounds, user);
      return fit >= opts.minFit && fit - pickFit >= opts.lead && insideShare(pickBounds, bounds) <= opts.maxPickInside;
    }) ?? null
  );
}

/** `pick`'s STRAIGHTEN views: its corners, its oriented box, and that box grown (the same view once). */
function viewsOf(pick: DetectedCardBox): PickViews {
  const corners = cardCorners(scored(pick).corners);
  const box = alignedTo(cardCorners(boxCorners(pick.cx, pick.cy, pick.w, pick.h, pick.angle)), corners);
  const quads: Quad[] = [];
  const names: (typeof STRAIGHTEN.views)[number][] = [];
  for (const view of STRAIGHTEN.views) {
    const q = view === 'corners' ? corners : view === 'box' ? box : grown(box, STRAIGHTEN.grow);
    if (!quads.some((v) => sameQuad(v, q))) {
      quads.push(q);
      names.push(view);
    }
  }
  return { pick, quads, names, rotation: turnTo(corners[0], corners[1]) };
}

/**
 * Which of the user's box's own readings join the straightened card's (`found`: straightenPick's card,
 * null when none; `looked`: the card detector answered for this crop). With a face-up card, none: the
 * box's crops read that card less well and only add competing scores. A face-down pick (a sleeve, a
 * pile, or a face-up card the detector misread) is read with the box as drawn, and the embedding model
 * decides. With no card, the box as drawn; once the detector has looked and found no card there, a
 * card-shaped box is read as a whole card only (not as the artwork alone: a sleeve's or the mat's art).
 */
export function hypothesisOptions(found: StraightenedCard | null, looked: boolean, margin = SELECTION_MARGIN): HypothesisOptions {
  return { userBoxWithCard: found?.pick.kind === 'face-down', artOfCardShapedBox: !looked, margin };
}

/** Throws unless `index` holds `spec`'s vectors. */
function checkIndex(index: LoadedIndex, spec: EmbeddingModelSpec): void {
  const want = spec.indexOf ?? spec.id; // a student searches its teacher's index
  if (index.meta.modelId !== want) {
    throw new Error(`The index was built for model "${index.meta.modelId}", not "${want}"`);
  }
  if (index.meta.dim !== spec.dim) {
    throw new Error(`The index has ${index.meta.dim}-dimensional vectors; model "${spec.id}" makes ${spec.dim}`);
  }
}

export function createEngine(deps: EngineDeps): Engine {
  const { embedder, spec } = deps;
  let index = deps.index;
  const detector = deps.detector ?? null;
  const rescue: RescueOptions | null = deps.rescue === false ? null : { ...RESCUE, ...deps.rescue };
  const suggest: SuggestOptions | null =
    deps.suggest === false ? null : { ...SUGGEST, ...(spec.suggestFloor !== undefined ? { floor: spec.suggestFloor } : {}), ...deps.suggest };
  const badge = deps.badge !== false;
  const lowMatch: LowMatchOptions | null = deps.lowMatch === false ? null : { ...LOW_MATCH, ...deps.lowMatch };
  const redetect: ClickRedetectOptions | null = deps.clickRedetect === false ? null : { ...CLICK_REDETECT, ...deps.clickRedetect };
  const covered: CoveredOptions | null = deps.covered === false ? null : { ...COVERED, ...deps.covered };
  const visible: VisibleOptions | null = deps.visible === false ? null : { ...VISIBLE, ...deps.visible };
  const orientation = deps.orientation !== false;
  const viewsInTurn = deps.viewsInTurn !== false;
  checkIndex(index, spec);
  if (embedder.modelId !== spec.id) throw new Error(`The embedder runs model "${embedder.modelId}", not "${spec.id}"`);
  // Hypothesis crops only need to be comfortably larger than the model's input.
  const hypothesisMax = 3 * spec.inputSize;

  /** Whether the embedding model has run at least once (priming skips it then). */
  let warm = false;

  async function embed(images: RGBAImage[]): Promise<Float32Array[]> {
    const vectors = await embedder.embed(images);
    warm = true;
    return vectors;
  }

  /**
   * The card to read: a clicked card from its outline (straightenOutline; the detector already looked, on
   * the screenshot), or from the card found in the click's crop when the click re-detect takes it (CLICK_REDETECT),
   * else the card the user drew around, from the card detector's detections in the crop (straightenPick). `found` is
   * null when there is no detector, it picks no card for the box, the pick can't be straightened, or it fails;
   * `looked` says whether the detector answered (without failing); `covered`, that a weak detection says the dragged
   * box was drawn around a card the pick lies on (COVERED). `click`: where the outlined card was clicked, if known.
   */
  async function findCard(
    img: RGBAImage,
    user: Rect,
    outline: unknown,
    click: Point | null,
    timings: Record<string, number>,
    detected = false,
  ): Promise<{ found: StraightenedCard | null; looked: boolean; clicked?: boolean; covered?: boolean }> {
    let t = performance.now();
    const outlined = outline != null ? outlinePick(img, outline) : null;
    if (outlined) {
      // Live's box is read as it was (one view while sure, no fit): the fit and its views are a clicked scan's (weak PCs).
      const picked = detected ? straightenCard(img, outlined) : straightenFitted(img, outlined);
      if (picked) {
        timings.straighten = ms(t);
        // Live's box is the detector's own, from the whole frame: looking again in the crop costs a detector run (about a
        // sixth of a read on a slow computer) for a box it already has. The outline as sent is what the card found is
        // held against (CLICK_REDETECT was calibrated on it), not its fit.
        const again = redetect && !detected ? await redetectClick(img, outlined, click, redetect, timings) : null;
        return { found: again ?? picked, looked: true, clicked: true };
      }
    }
    if (!detector) return { found: null, looked: false };
    t = performance.now();
    let boxes: DetectedCardBox[];
    let weak: DetectedCardBox[] = [];
    try {
      // The scan holds the work queue, so the detector's runs go straight on, unscheduled.
      if (covered && !detected && detector.detectInCropWithWeak) ({ cards: boxes, weak } = await detector.detectInCropWithWeak(img));
      else boxes = await (detector.detectInCrop ? detector.detectInCrop(img) : detector.detect(img));
    } catch (e) {
      console.warn("[DuelLens] the card detector failed on this crop; matching the user's box as drawn", e);
      return { found: null, looked: false };
    } finally {
      timings.cardDetect = ms(t);
    }
    if (!Array.isArray(boxes)) return { found: null, looked: false };
    t = performance.now();
    const found = straightenPick(img, boxes, user);
    if (found) timings.straighten = ms(t);
    if (!found || found.cards.length === 0) return { found: null, looked: true };
    // A detector's own box for the card (Live) is not a box drawn around something else: no covered check.
    const under = !detected && covered && Array.isArray(weak) && coveredBy(found.pick, weak, user, covered);
    return { found, looked: true, ...(under ? { covered: true } : {}) };
  }

  /**
   * The click re-detect (CLICK_REDETECT): the clicked card straightened from the card the detector finds in the
   * click's crop, when that card qualifies against `clicked`, the outline as sent (holding `at`, where it was clicked, when
   * known); null keeps the outline
   * (also with no detector, or when it fails).
   */
  async function redetectClick(
    img: RGBAImage,
    clicked: DetectedCardBox,
    at: Point | null,
    opts: ClickRedetectOptions,
    timings: Record<string, number>,
  ): Promise<StraightenedCard | null> {
    if (!detector) return null;
    const t = performance.now();
    let boxes: DetectedCardBox[];
    try {
      boxes = await (detector.detectInCrop ? detector.detectInCrop(img) : detector.detect(img));
    } catch (e) {
      console.warn("[DuelLens] the card detector failed on a click's crop; reading the clicked outline", e);
      return null;
    } finally {
      timings.cardDetect = ms(t);
    }
    if (!Array.isArray(boxes)) return null;
    const better = clickRedetectPick(clicked, boxes, opts, at);
    // Straightened as a drag's pick is: a corner may run a little past the crop, which was cut around the outline
    // (the stack's top card, on 8 of its 11 frames). Still the user's own pick, as the clicked outline is.
    return better ? straightenCard(img, { ...better, conf: 1, kind: 'face-up' }) : null;
  }

  /**
   * The rescue path's readings (RESCUE) of a card in `img` the normal readings matched to nothing, each with
   * the clockwise turn from the selection to its card, and whether the card runs off the picture's edge.
   * The whole card is read upright first, and turned 180° only when that gives no answer.
   */
  async function rescueReadings(
    img: RGBAImage,
    source: RGBAImage,
    innerImg: UserBox | null,
    user: Rect,
    found: StraightenedCard | null,
    opts: RescueOptions,
    margin = SELECTION_MARGIN,
  ): Promise<{ hyps: Hypothesis[]; lists: Candidate[][]; turns: Rotation[]; truncated: boolean }> {
    const out = { hyps: [] as Hypothesis[], lists: [] as Candidate[][], turns: [] as Rotation[], truncated: false };
    // The picture edges the card (or, with no card, the user's box) reaches (`margin`: the content script's around the
    // box, a click's being wider): none, no rescue.
    const sides = frameSides(img.width, img.height, innerImg, margin);
    if (sides.length === 0 || !detector) return out;
    const tol = Math.max(2, opts.reach * Math.min(img.width, img.height));
    const userQuad: Point[] = [
      { x: user.x, y: user.y },
      { x: user.x + user.w, y: user.y },
      { x: user.x + user.w, y: user.y + user.h },
      { x: user.x, y: user.y + user.h },
    ];
    // A clicked outline's fit can pull in from an edge the outline as sent touched: either touching counts.
    const quads = found ? [found.quads[0], ...(found.outline ? [found.outline] : [])] : [userQuad];
    const reached = [...new Set(quads.flatMap((q) => sidesReached(q, img.width, img.height, sides, tol)))];
    if (reached.length === 0) return out;
    if (found && found.pick.kind !== 'face-down') out.truncated = true;
    // The crop padded past those edges: the detector's face-up card there, whole.
    const padded = padSides(img, reached, opts.pad * Math.max(img.width, img.height), opts.padFill);
    let boxes: DetectedCardBox[];
    try {
      boxes = await (detector.detectInCrop ? detector.detectInCrop(padded.image) : detector.detect(padded.image));
    } catch (e) {
      console.warn('[DuelLens] the card detector failed on the padded crop', e);
      return out;
    }
    if (!Array.isArray(boxes)) return out;
    const views = pickViews(
      boxes.filter((b) => b.kind !== 'face-down'),
      { x: user.x + padded.dx, y: user.y + padded.dy, w: user.w, h: user.h },
    );
    if (!views) return out;
    return { ...(await wholeReadings(img, source, views, { x: padded.dx, y: padded.dy }, opts)), truncated: true };
  }

  /**
   * The rescue's readings of a WHOLE card's outline (`views`, offset by `shift` from `img`) that runs off the picture:
   * straightened from `img` itself, the part outside the picture filled; read upright first, and turned 180° only
   * when that gives no answer.
   */
  async function wholeReadings(
    img: RGBAImage,
    source: RGBAImage,
    views: PickViews,
    shift: { x: number; y: number },
    opts: RescueOptions,
  ): Promise<{ hyps: Hypothesis[]; lists: Candidate[][]; turns: Rotation[] }> {
    const out = { hyps: [] as Hypothesis[], lists: [] as Candidate[][], turns: [] as Rotation[] };
    const cards: RGBAImage[] = [];
    for (const fill of opts.fills) {
      views.quads.forEach((q, i) => {
        if (!opts.views.includes(views.names[i])) return;
        const w = warpQuadMasked(img, q.map((p) => ({ x: p.x - shift.x, y: p.y - shift.y })) as Quad, CARD_W, CARD_H, fill === 'edge' ? 'edge' : 'black');
        if (w) cards.push(fill === 'edge' ? w.image : fillUnseen(w, 'art-mean'));
      });
    }
    const hyps = buildHypotheses(source, cards, null, { userBoxWithCard: false });
    for (const stage of [hyps.filter((h) => h.rotation !== 180), hyps.filter((h) => h.rotation === 180)]) {
      if (stage.length === 0) continue;
      const vectors = await embed(stage.map((h) => h.image));
      if (vectors.length !== stage.length) throw new Error(`The embedder returned ${vectors.length} vectors for ${stage.length} images`);
      out.hyps.push(...stage);
      out.lists.push(...vectors.map((v) => topKByCard(v, index, TOP_K)));
      out.turns.push(...stage.map(() => views.rotation));
      if (rescueAnswers(out.lists, opts)) break;
    }
    return out;
  }

  /**
   * A Live crop's card cut by the picture's edge (CropPayload.detected, its outline past a side of the crop that is
   * the picture's edge; LIVE_CUT): the frame's detector already outlined it whole, as the rescue path's padded crop
   * has the detector do, so it is read at once the rescue's way from that outline. That skips the detector in the
   * crop, the normal readings of its seen part as if it were whole, which a cut card mostly fails (all their views and
   * the 180° stage), and the padded crop's detector run: a cut hand card took 560-1,130 ms on a Ryzen 5 1400 so.
   * A card the next one covers too (a hand: VISIBLE) is read from its visible part first; a sure answer there is
   * returned `sure`. Undefined when the crop holds no such card, null when these readings give no answer that is a Live
   * vote (LIVE_CUT_VOTE): the normal path reads it then.
   */
  async function liveCutReadings(
    img: RGBAImage,
    source: RGBAImage,
    innerImg: UserBox | null,
    outline: unknown,
    opts: RescueOptions,
    timings: Record<string, number>,
  ): Promise<{ hyps: Hypothesis[]; lists: Candidate[][]; turns: Rotation[]; sure?: boolean } | null | undefined> {
    if (!Array.isArray(outline) || outline.length !== 4) return undefined;
    if (!outline.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v)))) return undefined;
    const pts = (outline as [number, number][]).map(([x, y]): [number, number] => [x, y]);
    const sides = frameSides(img.width, img.height, innerImg);
    const past = sides.filter((side) => pts.some(([x, y]) => inset({ x, y }, side, img.width, img.height) < -OUTLINE_SLACK));
    if (past.length === 0) return undefined;
    const pick: DetectedCardBox = { ...meanBox(pts), conf: 1, kind: 'face-up', pts };
    if (!(Math.abs(signedArea(scored(pick).corners)) >= 1) || !(pick.w >= 1)) return undefined;
    if (visible) {
      // Covered by the next card too (a hand): its visible part first, read where the card would lie whole.
      const t = performance.now();
      const corners = cardCorners(scored(pick).corners);
      const seen = coveredCard(img, corners, estimateTilt(img, pick), visible);
      timings.cover = ms(t);
      if (seen) {
        const read = await visibleReadings(img, source, seen, turnTo(corners[0], corners[1]));
        timings.visible = ms(t);
        const merged = mergeCandidates(withoutCardBack(read.lists), TOP_K);
        const lead = (merged[0]?.score ?? 0) - (merged[1]?.score ?? 0);
        if (decide(merged, spec.thresholds).confident && lead >= visible.lead) return { ...read, sure: true };
      }
    }
    const read = await wholeReadings(img, source, viewsOf(pick), { x: 0, y: 0 }, opts);
    if (!rescueAnswers(read.lists, opts)) return null;
    // An answer only when it is a Live vote (LIVE_CUT_VOTE): a weaker one would stand in for the normal readings,
    // which may name the card confidently.
    const [top, next] = mergeCandidates(withoutCardBack(read.lists), TOP_K);
    return top && top.score >= LIVE_CUT_VOTE.score && top.score - (next?.score ?? 0) >= LIVE_CUT_VOTE.lead ? read : null;
  }

  /**
   * The visible-part readings (VISIBLE) of a covered card (`seen`: coveredCard's), each straightened from where it would
   * lie whole, its covered strip and every part outside `img` filled with the seen art's mean colour (fillUnseen), upright
   * only (`rotation`: the turn from the selection to the card).
   */
  async function visibleReadings(img: RGBAImage, source: RGBAImage, seen: CoveredCard, rotation: Rotation): Promise<{ hyps: Hypothesis[]; lists: Candidate[][]; turns: Rotation[] }> {
    const cards: RGBAImage[] = [];
    seen.quads.forEach((q, i) => {
      const w = warpQuadMasked(img, q, CARD_W, CARD_H);
      if (w) cards.push(fillUnseen(hideRight(w, seen.visible[i]), 'art-mean'));
    });
    const hyps = cards.length > 0 ? buildHypotheses(source, cards, null, { userBoxWithCard: false }).filter((h) => h.rotation === 0) : [];
    const vectors = hyps.length > 0 ? await embed(hyps.map((h) => h.image)) : [];
    if (vectors.length !== hyps.length) throw new Error(`The embedder returned ${vectors.length} vectors for ${hyps.length} images`);
    return { hyps, lists: vectors.map((v) => topKByCard(v, index, TOP_K)), turns: hyps.map(() => rotation) };
  }

  /**
   * The count-badge readings (badge.ts) of the picked card's straightened views: each view with a badge, painted
   * out, cut as the quad hypotheses are, upright first and turned 180° only when those aren't sure. Null when no
   * view shows a badge (nothing is embedded then).
   */
  async function badgeReadings(source: RGBAImage, found: StraightenedCard): Promise<{ hyps: Hypothesis[]; lists: Candidate[][]; turns: Rotation[] } | null> {
    const masked: RGBAImage[] = [];
    for (const card of found.cards) {
      const b = findBadge(card);
      if (b) masked.push(inpaint(card, b.mask));
    }
    if (masked.length === 0) return null;
    const out = { hyps: [] as Hypothesis[], lists: [] as Candidate[][], turns: [] as Rotation[] };
    const hyps = buildHypotheses(source, masked, null, { userBoxWithCard: false });
    for (const stage of [hyps.filter((h) => h.rotation !== 180), hyps.filter((h) => h.rotation === 180)]) {
      if (stage.length === 0) continue;
      const vectors = await embed(stage.map((h) => h.image));
      if (vectors.length !== stage.length) throw new Error(`The embedder returned ${vectors.length} vectors for ${stage.length} images`);
      out.hyps.push(...stage);
      // A face-up card's readings: never the card back.
      out.lists.push(...vectors.map((v) => topKByCard(v, index, TOP_K).filter((c) => c.cardId !== CARD_BACK_ID)));
      out.turns.push(...stage.map(() => found.rotation));
      if (decide(mergeCandidates(out.lists, TOP_K), spec.thresholds).confident) break;
    }
    return out;
  }

  /**
   * The embedding matcher on `img` (the crop, shrunk to MAX_SIDE): its answer (null when nothing clears the
   * floor), and whether the rescue path found the card running off the picture's edge.
   */
  async function matchEmbedding(
    img: RGBAImage,
    input: RGBAImage,
    inner: UserBox | null | undefined,
    outline: unknown,
    click: unknown,
    timings: Record<string, number>,
    detected = false,
    thorough = false,
  ): Promise<{ answer: Answer | null; truncated: boolean }> {
    const innerImg = scaleBox(inner, input, img);
    // The margin the content script put around the box: a clicked outline's CLICK_CROP_MARGIN, Live's and a drag's the usual.
    const margin = outline != null && !detected ? CLICK_SELECTION_MARGIN : SELECTION_MARGIN;
    const user = userBox(img, innerImg, margin);
    if (detected && rescue) {
      // A Live card cut by the picture's edge: read the rescue's way from the frame detector's whole outline first.
      const t0 = performance.now();
      const cut = await liveCutReadings(img, shrinkTo(img, hypothesisMax), innerImg, scaleOutline(outline, input, img), rescue, timings);
      if (cut !== undefined) timings.cut = ms(t0);
      if (cut) {
        // As a rescue answer: never confident (but a sure visible-part reading, VISIBLE), never the card back.
        const lists = withoutCardBack(cut.lists);
        const merged = mergeCandidates(lists, TOP_K);
        const answer: Answer = { candidates: tagged(merged), confident: cut.sure === true, faceDown: false, recognizer: 'embedding', best: bestIn(cut.hyps, lists, cut.turns, merged[0].cardId) };
        return { answer, truncated: true };
      }
    }
    const { found, looked, clicked, covered: isCovered } = await findCard(img, user, scaleOutline(outline, input, img), clickIn(click, input, img), timings, detected);
    // Clockwise turn from the selection to the found card (quad rotations are relative to the card).
    const cardRotation: Rotation = found?.rotation ?? 0;

    let t = performance.now();
    const source = shrinkTo(img, hypothesisMax);
    const hypotheses = buildHypotheses(source, found?.cards ?? null, scaleBox(inner, input, source), hypothesisOptions(found, looked, margin));
    timings.crop = ms(t);

    // Two stages: try the upright reading first (0°, plus 90°/270° for a sideways/defense
    // selection, as before) and only pay for the 180° (upside-down) hypotheses when stage 1
    // isn't confident. Upright crops are the common case, and merging in the 180°
    // hypotheses unconditionally both doubles the embedding work and costs a little
    // accuracy on them (stream A's benchmark). A straightened face-up card comes out upside down about half the time
    // (its corners can start at either short side), so the layout check says which way up it lies (layout-check.ts: its
    // text box against the same band turned 180°): one that lies upside down is read turned 180° first, and upright
    // only when that isn't sure, the two then merged as before (accuracy-report.md).
    let flip = false;
    if (orientation && found && found.pick.kind !== 'face-down' && found.cards.length > 0) {
      t = performance.now();
      flip = orientationOf(found.cards[0]).orientation === 'upside-down';
      timings.layout = ms(t);
    }
    const stage1 = hypotheses.filter((h) => (h.rotation === 180) === flip);
    const stage2 = hypotheses.filter((h) => (h.rotation === 180) !== flip);
    const embedHypotheses = async (hs: Hypothesis[]): Promise<Float32Array[]> => {
      const vectors = await embed(hs.map((h) => h.image));
      if (vectors.length !== hs.length) throw new Error(`The embedder returned ${vectors.length} vectors for ${hs.length} images`);
      return vectors;
    };

    // A clicked card lying sideways: its outline comes from the whole screenshot, where the detector's angle wraps
    // at ±90° and either short side can come out as the card's top. Its first reading, when sure only by the second
    // rule (under the main score), is read turned 180° too before it answers (a synthetic covered card was read
    // wrong otherwise). Upright cards, and drags, keep the stages as they were.
    const sideways = clicked && (found?.rotations ?? [cardRotation]).some((r) => r === 90 || r === 270);
    const sureOf = (m: ReturnType<typeof mergeCandidates>) =>
      decide(m, sideways ? { ...spec.thresholds, second: undefined } : spec.thresholds).confident;
    // A straightened card's views in turn (deps.viewsInTurn): the first alone, the others only when it isn't sure.
    const first = viewsInTurn && !thorough && stage1.length > 1 && stage1.every((h) => h.id === 'quad') ? stage1.slice(0, 1) : stage1;

    t = performance.now();
    const vectors = await embedHypotheses(first);
    timings.embed = ms(t);

    t = performance.now();
    let hyps = first;
    let lists = vectors.map((v) => topKByCard(v, index, TOP_K));
    let merged = mergeCandidates(lists, TOP_K);
    let decision = decide(merged, spec.thresholds);
    timings.search = ms(t);

    timings.views = 0;
    if (first.length < stage1.length && !sureOf(merged)) {
      t = performance.now();
      const more = await embedHypotheses(stage1.slice(first.length));
      hyps = stage1;
      lists = [...lists, ...more.map((v) => topKByCard(v, index, TOP_K))];
      merged = mergeCandidates(lists, TOP_K);
      decision = decide(merged, spec.thresholds);
      timings.views = ms(t);
    }

    timings.stage2 = 0;
    const sure = sureOf(merged);
    if (!sure && stage2.length > 0) {
      t = performance.now();
      const vectors2 = await embedHypotheses(stage2);
      hyps = [...stage1, ...stage2];
      lists = [...lists, ...vectors2.map((v) => topKByCard(v, index, TOP_K))];
      merged = mergeCandidates(lists, TOP_K);
      decision = decide(merged, spec.thresholds);
      timings.stage2 = ms(t);
    }
    // Clockwise turn from the selection to each hypothesis's card (quad rotations are relative to it).
    let turns: Rotation[] = hyps.map((h) => (h.id === 'quad' ? (found?.rotations[h.view ?? 0] ?? cardRotation) : 0));
    let truncated = false;
    let rescued = false;
    let badged = false;
    let suggested = false;
    if (decision.nothing) {
      // Nothing above the model's floor: the rescue path, when the detector looked at the crop.
      if (rescue && looked) {
        t = performance.now();
        // A clicked card's crop has the wider CLICK_CROP_MARGIN around its outline (Live's, `detected`, the usual one).
        const more = await rescueReadings(img, source, innerImg, user, found, rescue, margin);
        timings.rescue = ms(t);
        truncated = more.truncated;
        // An answer only when the rescue's own readings clear its floor, and made of them alone: the normal
        // readings, all under the model's floor, never head it. It reads a face-up card: never the card back.
        if (rescueAnswers(more.lists, rescue)) {
          hyps = more.hyps;
          lists = withoutCardBack(more.lists);
          turns = more.turns;
          merged = mergeCandidates(lists, TOP_K);
          decision = decide(merged, { ...spec.thresholds, floor: rescue.floor });
          rescued = true;
        }
      }
      const faceUp = !!found && found.pick.kind !== 'face-down';
      if (!rescued && badge && faceUp) {
        // A simulator's count badge over the art: read again with it painted out, on those readings alone.
        t = performance.now();
        const more = await badgeReadings(source, found!);
        timings.badge = ms(t);
        const mergedBadge = more ? mergeCandidates(more.lists, TOP_K) : [];
        const decided = decide(mergedBadge, spec.thresholds);
        if (more && !decided.nothing) {
          hyps = more.hyps;
          lists = more.lists;
          turns = more.turns;
          merged = mergedBadge;
          decision = decided;
          badged = true;
        }
      }
      if (!rescued && !badged) {
        // Still nothing, but a face-up card was picked (a click, or the detector's card in the box): its
        // closest cards, as suggestions (SUGGEST), from the normal readings.
        const offered = suggest && faceUp && found!.pick.conf >= suggest.pickConf ? suggestions(merged, suggest) : [];
        if (offered.length === 0) return { answer: null, truncated };
        merged = offered;
        suggested = true;
      }
    }

    const top = merged[0];
    const faceDown = top.cardId === CARD_BACK_ID;
    const best = bestIn(hyps, lists, turns, top.cardId);
    // The card back is an answer only when it wins; as an alternative it is noise.
    const shown = faceDown ? merged : merged.filter((c) => c.cardId !== CARD_BACK_ID);
    // A low match (LOW_MATCH): a normal "Not sure" read from the user's box alone, its first card barely ahead.
    if (lowMatch && !decision.confident && !rescued && !badged && !suggested && !faceDown && BOX_READINGS.has(best.hypothesis)) {
      suggested = shown[0].score - (shown[1]?.score ?? 0) < lowMatch.lead;
    }
    return {
      answer: {
        candidates: tagged(shown),
        // A rescue answer, a count-badge reading's or suggestions are never confident: "Not sure", with the alternatives.
        // Nor is the card on top of the one a dragged box was drawn around (COVERED).
        confident: decision.confident && !rescued && !badged && !suggested && !isCovered,
        faceDown,
        recognizer: 'embedding',
        best,
        ...(badged ? { countBadge: true } : {}),
        ...(suggested ? { suggested: true } : {}),
      },
      truncated,
    };
  }

  async function recognize(input: RGBAImage, inner?: UserBox | null, outline?: Outline | null, click?: ClickPoint | null, opts: RecognizeOptions = {}): Promise<RecognitionResult> {
    const start = performance.now();
    const timings: Record<string, number> = {};
    const result = (r: Answer): RecognitionResult => ({
      ...r,
      modelId: spec.id,
      timings: { ...timings, total: ms(start) },
    });
    const nothing = () => result({ candidates: [], confident: false, faceDown: false });
    try {
      if (!(input.width >= 1 && input.height >= 1) || input.data.length < input.width * input.height * 4) {
        throw new Error(`The crop is empty or malformed (${input.width}×${input.height})`);
      }
      const img = shrinkTo(input, MAX_SIDE);
      if (isBlank(img)) return nothing();
      const { answer, truncated } = await matchEmbedding(img, input, inner, outline, click, timings, opts.detected === true, opts.thorough === true);
      // `truncated` is only ever known on the rescue path, so every other answer stays as it was.
      const cut = truncated ? { truncated: true } : {};
      return answer ? result({ ...answer, ...cut }) : result({ candidates: [], confident: false, faceDown: false, ...cut });
    } catch (e) {
      return { ...nothing(), error: errorText(e) };
    }
  }

  function primeSteps(): (() => Promise<void>)[] {
    if (warm) return [];
    return [
      async () => {
        if (warm) return; // a scan ran it meanwhile
        try {
          await embed([primeImage()]);
        } catch (e) {
          console.debug(`[DuelLens] priming failed: ${errorText(e)}`, e);
        }
      },
    ];
  }

  return {
    recognize,
    primeSteps,
    getIndex: () => index,
    setIndex: (next) => {
      checkIndex(next, spec);
      index = next;
    },
  };
}
