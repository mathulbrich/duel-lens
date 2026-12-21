// Duel Lens "Live" on real YouTube footage (docs/superpowers/plans/2026-10-30-live-real-test.md): loads the E2E build
// into Chrome, the Opera build (in Chromium) or Firefox, opens one test URL, starts Live on that tab through the
// debug hook and records what it does: the log, a crop of the page at each new listing, the outlines every 2 s, a
// screenshot every 30 s, the step costs, long tasks and statuses. Ends with a contact sheet (crop | official picture
// | name | first video time | appearances) rendered to sheet.png by the same browser.
//
// Run: npm run e2e:live-real -- --url 'https://www.youtube.com/watch?v=gYmgyzpjitM&t=4748' --minutes 6 --name r1
//   --browser chrome|opera|firefox   (default chrome; opera = Opera's build loaded in Chromium)
//   --url <watch url with t=>        (required; only the two test pages of the plan)
//   --minutes N                      recording time after Live starts (default 6)
//   --effort balanced|light          Live's effort (default balanced)
//   --script                         scripted events at +2:00 pause 10 s, +3:00 seek back 30 s, +4:00 switch effort
//   --script-early                   the same events inside YouTube's first ~45 s in automation: +14 s pause 6 s, +26 s, +34 s
//   --name <id>                      the run's folder name (default: browser-effort-<time>)
//   --headful (default) | --headless a visible window (headless YouTube playback is less reliable; the container
//                                    has no display, so low-end/run.sh passes --headless)
//   --no-build                       load the existing build
//   --out <dir>                      write there instead of test/e2e/out/live-real/<name>/
// Environment: DUEL_LENS_E2E_DIST (build folder), FIREFOX_BIN, DUEL_LENS_E2E_CHROME / _NO_GPU (low-end.ts).
// YouTube rules for this tool: a consent page gets "Reject all" and nothing else; a bot check, sign-in wall or captcha
// STOPS the run (status 'bot-check', a screenshot, exit code 3); it is never worked around. Nothing is clicked while an
// ad plays; the ad periods are marked in the report.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import puppeteer, { type Browser, type Page, type WebWorker } from 'puppeteer';
import { grantConsent, langArgs, quantile, settleInstall } from './harness';
import { lowEnd, lowEndLaunch } from './low-end';

const root = path.resolve(import.meta.dirname, '../..');
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (name: string) => argv.includes(name);

const browserName = (opt('--browser') ?? 'chrome') as 'chrome' | 'opera' | 'firefox';
if (!['chrome', 'opera', 'firefox'].includes(browserName)) throw new Error(`--browser: chrome, opera or firefox, not ${browserName}`);
const url = opt('--url');
if (!url) throw new Error('--url <youtube url with t=> is required');
const ALLOWED = new Set(['gYmgyzpjitM', 'Amj2Z7EuMaA', 'X0K_25CVXm8', 'Ud2FG43ZUbM', 'aZ-gD7vXVz0', 'GoAep09CfEY']); // the user's: a 5-card hand (2026-11-06), YCS Lille 2024 day 2, a Firefox test (2026-11-07) and the UK Open VOD (overframe, 2026-12-20)
{
  const u = new URL(url);
  if (!/(^|\.)youtube\.com$/.test(u.hostname) || u.pathname !== '/watch' || !ALLOWED.has(u.searchParams.get('v') ?? '')) {
    throw new Error('--url: only the test pages of docs/superpowers/plans/2026-10-30-live-real-test.md (youtube.com/watch?v=gYmgyzpjitM)');
  }
}
const minutes = Number(opt('--minutes') ?? 6);
/** --rest lille: rest the pointer on each card of YCS Lille 2024 day 2 at 6:21:25 (paused), restS each. Points are the
 *  cards' centres as fractions of the video, from the 1080p frame; `expect` is what the engine read there offline
 *  (tools/diag-frame, 2026-11-07): sure, unsure (the reader's guess under the sure line) or none. */
const REST_SETS: Record<string, { name: string; fx: number; fy: number; expect: string }[]> = {
  lille: [
    [444, 184, 'Humid Winds', 'sure'], [313, 189, 'Therion "King" Regulus', 'sure'], [578, 185, 'Ragnaraika Bloom?', 'unsure'],
    [157, 327, 'Therion Discolosseum?', 'unsure'], [718, 343, 'Aromaseraphy Jasmine?', 'unsure'], [859, 340, 'Invocation - "Grail"?', 'unsure'],
    [572, 340, 'Xyz (black frame)', 'none'], [201, 483, 'Lonefire Blossom', 'sure'], [736, 499, 'Benghalancer the Resurgent', 'sure'],
  ].map(([zx, zy, name, expect]) => ({ name: name as string, expect: expect as string, fx: (205 + ((zx as number) * 595) / 1204 - 13) / 975, fy: (85 + ((zy as number) * 490) / 992 - 57) / 548 })),
  // UK Open VOD (aZ-gD7vXVz0; overframe2-video.md): card centres from the 1920x1080 corners of
  // data/debug/overframe-uk/real-overframe-uk.json; `expect` is the ledger's offline box read (v3b).
  uk204: [[1111.5, 205.9, 'Light and Darkness Ritual (standard, inverted)', 'sure']].map(([x, y, name, expect]) => ({ name: name as string, expect: expect as string, fx: (x as number) / 1920, fy: (y as number) / 1080 })),
  uk3864: [
    [815.7, 536.5, 'Borrelend Dragon (EA, inverted)', 'sure'], [506.9, 381.1, 'Trisborrel Dragon (ctrl)', 'sure'],
    [1273.3, 399, 'Rokket Synchron (ctrl)', 'sure'], [1418, 708.8, 'Ghost Ogre & Snow Rabbit (ctrl)', 'sure'],
  ].map(([x, y, name, expect]) => ({ name: name as string, expect: expect as string, fx: (x as number) / 1920, fy: (y as number) / 1080 })),
  // The user's regression report (overframe2-regression.md): GoAep09CfEY paused at 565, a hand of 4 cards at the bottom.
  // --rest-points "fx,fy;fx,fy;..." overrides these points (the first run finds where the cards lie).
  hand565: (process.env.REST_POINTS ?? '0.36,0.88;0.46,0.88;0.56,0.88;0.66,0.88').split(';').map((pt, i) => {
    const [fx, fy] = pt.split(',').map(Number);
    return { name: `hand card ${i + 1}`, expect: 'sure', fx, fy };
  }),
};
/** --rest sets on a VOD: seek the paused player to this video time before the pointer rests (the url's t= only starts playback there). */
const REST_SEEK: Record<string, number> = { uk204: 204, uk3864: 3866, hand565: 565 };
/** --quality <label>: the YouTube quality asked of the player (default hd1080; large = 480p). */
const QUALITY_H: Record<string, number> = { hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480, medium: 360, small: 240 };
const qualityLabel = opt('--quality') ?? 'hd1080';
const qualityH = QUALITY_H[qualityLabel];
if (!qualityH) throw new Error(`--quality: one of ${Object.keys(QUALITY_H).join(', ')}`);
/** --scan-click: after the rests, Scan (the debug hook's startScan = Alt+Shift+Y) and click each rest card; the popover host's state is recorded. */
const scanClick = flag('--scan-click');
const restSet = opt('--rest') ? REST_SETS[opt('--rest') as string] : null;
if (opt('--rest') && !restSet) throw new Error(`--rest: one of ${Object.keys(REST_SETS).join(', ')}`);
const restS = Number(opt('--rest-s') ?? 6);
const effort0 = (opt('--effort') ?? 'balanced') as 'balanced' | 'light' | 'best';
if (!['balanced', 'light', 'best'].includes(effort0)) throw new Error('--effort: balanced, light or best');
if (!(minutes > 0)) throw new Error('--minutes must be positive');
const early = flag('--script-early');
const scripted = flag('--script') || early;
// When each scripted event fires (s after the start): the late set needs a player that lives 6 min.
const AT = early ? { pause: 14, play: 20, seek: 26, effort: 34 } : { pause: 120, play: 130, seek: 180, effort: 240 };
// Control runs for a YouTube player error: no Live (the page is only watched), or no quality request.
const noLive = flag('--no-live');
const noQuality = flag('--no-quality');
const headful = !flag('--headless');
const name = opt('--name') ?? `${browserName}-${effort0}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
const outDir = path.resolve(root, opt('--out') ?? path.join('test/e2e/out/live-real', name));
const target = browserName === 'firefox' ? ['--target', 'firefox'] : browserName === 'opera' ? ['--target', 'opera'] : [];
const dist = process.env.DUEL_LENS_E2E_DIST
  ? path.resolve(root, process.env.DUEL_LENS_E2E_DIST)
  : path.join(root, browserName === 'firefox' ? 'dist-firefox-e2e' : browserName === 'opera' ? 'dist-opera-e2e' : 'dist-e2e');
const FIREFOX_ID = 'duel-lens@mathulbrich.github.io';
const FIREFOX_UUID = '0d1e2f30-1111-4222-8333-444455556666';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const mkdir = (p: string) => mkdirSync(p, { recursive: true });
const cropsDir = path.join(outDir, 'crops');
const shotsDir = path.join(outDir, 'shots');

type Rect = { x: number; y: number; w: number; h: number };
type Outline = { state: 'reading' | 'promoted'; rect: Rect; name?: string };
interface LogEntry {
  cardId: number;
  imageId: number;
  firstVideoTime: number;
  lastVideoTime: number;
  appearances: number;
}
interface Log {
  status: string;
  stopReason?: string;
  intervalMs?: number;
  voting?: number;
  entries: LogEntry[];
}
interface PageState {
  t: number;
  w: number;
  h: number;
  paused: boolean;
  ad: boolean;
  ready: number;
  hidden: boolean;
  src: string;
  sx: number;
  sy: number;
  rect: Rect | null;
  quality: string | null;
  /** YouTube's player error screen ("Something went wrong") is showing. */
  err: boolean;
}

/** A tiny server on 127.0.0.1: a blank page (Firefox's bridge content script runs on 127.0.0.1) and the run's folder (the sheet). */
function serve(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (u === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Duel Lens live-real bridge</title><body>bridge</body>');
    const file = path.join(outDir, path.normalize(u));
    if (!file.startsWith(outDir) || !existsSync(file) || !statSync(file).isFile()) return void res.writeHead(404).end();
    const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.png') ? 'image/png' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function firefoxBin(): string | undefined {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  const mac = '/Applications/Firefox.app/Contents/MacOS/firefox';
  if (process.platform === 'darwin' && existsSync(mac)) return mac;
  try {
    return execFileSync('which', ['firefox'], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const report: Record<string, any> = {
  name,
  browser: browserName,
  url,
  effortStart: effort0,
  minutes,
  scripted,
  headful,
  status: 'error',
  consent: { seen: false, clicked: false },
  ads: [] as { fromS: number; toS: number | null }[],
  quality: [] as { s: number; w: number; h: number; ad: boolean }[],
  srcChanges: 0,
  entries: [] as any[],
  events: [] as any[],
  outlines: [] as { s: number; outlines: Outline[] }[],
  shots: [] as { s: number; file: string }[],
  trace: [] as any[],
  statusesSeen: [] as string[],
  errors: [] as string[],
};

mkdir(outDir);
mkdir(cropsDir);
mkdir(shotsDir);
const writeReport = () => writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));

if (!flag('--no-build')) {
  execFileSync('node', ['build.mjs', '--e2e', ...target, '--out', dist], { cwd: root, stdio: 'inherit' });
}
const server = await serve();
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let browser: Browser | undefined;
let exit = 0;
try {
  // ---------- launch with the extension, a fresh profile ----------
  let call: (fn: string, ...args: unknown[]) => Promise<unknown>;
  let page: Page;
  const viewport = { width: 1600, height: 1000 };
  if (browserName === 'firefox') {
    const executablePath = firefoxBin();
    if (!executablePath) throw new Error('No Firefox found: install it, or set FIREFOX_BIN to its executable.');
    browser = await puppeteer.launch({
      browser: 'firefox',
      executablePath,
      headless: !headful,
      defaultViewport: viewport,
      extraPrefsFirefox: { 'extensions.webextensions.uuids': JSON.stringify({ [FIREFOX_ID]: FIREFOX_UUID }) },
    });
    await browser.installExtension(dist);
    await sleep(1500);
    // The bridge tab (a local page the E2E build's content script listens on) stays open; YouTube gets its own tab.
    const bridge = await browser.newPage();
    await bridge.goto(origin, { waitUntil: 'load' });
    await sleep(500);
    call = async (fn, ...args) => {
      const r = (await bridge.evaluate(
        `new Promise((res, rej) => { const id = Math.random(); const on = (e) => { if (e.data && e.data.duelLensE2e === 'reply' && e.data.id === id) { removeEventListener('message', on); e.data.error ? rej(new Error(e.data.error)) : res(e.data.value); } }; addEventListener('message', on); postMessage({ duelLensE2e: 'call', id, fn: ${JSON.stringify(fn)}, args: ${JSON.stringify(args)} }, '*'); setTimeout(() => rej(new Error('no answer from the bridge to ${fn}')), 120000); })`,
      )) as { ok: boolean; value?: unknown; error?: string } | undefined;
      if (!r?.ok) throw new Error(`${fn}: ${r?.error ?? 'no answer'}`);
      return r.value;
    };
    await call('grantConsent');
    page = await browser.newPage();
  } else {
    const launch = lowEndLaunch(lowEnd());
    browser = await puppeteer.launch({
      headless: !headful,
      pipe: true,
      enableExtensions: [dist],
      defaultViewport: viewport,
      ...(launch.executablePath ? { executablePath: launch.executablePath } : {}),
      args: ['--window-size=1600,1100', '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--mute-audio', ...langArgs(), ...launch.args],
    });
    page = await browser.newPage();
    const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 30000 });
    const worker = (await sw.worker()) as WebWorker;
    await settleInstall(browser, page);
    await grantConsent(worker);
    call = (fn, ...args) => worker.evaluate((f, a) => (globalThis as any).duelLensDebug[f](...a), fn, args);
  }
  report.browserVersion = await browser.version();
  console.log(`${browserName} ${report.browserVersion}, ${headful ? 'headful' : 'headless'}, effort ${effort0}, ${minutes} min -> ${outDir}`);

  // ---------- the page ----------
  // Long tasks of the page (YouTube's own scripts included), from the document's first moment.
  await page.evaluateOnNewDocument(`window.__lt = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push(e.duration); }).observe({ type: 'longtask', buffered: true }); } catch (e) {}`);
  const ev = async <T>(expr: string, fallback: T): Promise<T> => {
    try {
      return (await page.evaluate(expr)) as T;
    } catch {
      return fallback; // a navigation destroyed the context
    }
  };
  const shot = async (file: string, clip?: Rect): Promise<boolean> => {
    try {
      await page.screenshot({ path: file as `${string}.png`, ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h } } : {}) });
      return true;
    } catch (e) {
      report.errors.push(`screenshot ${path.basename(file)}: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  };
  const BOT = `(() => { const t = document.body ? document.body.innerText : ''; return /confirm you.{0,3}re not a bot|unusual traffic from your computer|verify you are not a robot/i.test(t) || location.pathname.startsWith('/sorry') || !!document.querySelector('iframe[src*="recaptcha"], #captcha-form'); })()`;
  const botCheck = async (): Promise<boolean> => ev<boolean>(BOT, false);
  const stopForBot = async (where: string): Promise<never> => {
    await shot(path.join(outDir, 'bot-check.png'));
    report.status = 'bot-check';
    report.botCheckAt = where;
    report.botCheckUrl = page.url();
    console.error(`BOT CHECK (${where}): stopped, screenshot in bot-check.png. Not worked around.`);
    exit = 3;
    throw new Error('bot-check');
  };

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.bringToFront();
  await sleep(2500);
  // The consent page ("Before you continue"): its most private choice, nothing else.
  for (let i = 0; i < 3; i++) {
    const onConsent = await ev<boolean>(`location.hostname.startsWith('consent.') || /Before you continue/i.test(document.body ? document.body.innerText : '')`, false);
    if (!onConsent) break;
    report.consent.seen = true;
    await shot(path.join(outDir, 'consent.png'));
    const clicked = await ev<boolean>(
      `(() => { const els = [...document.querySelectorAll('button, [role=button], ytd-button-renderer, form button')]; const b = els.find((e) => /^\\s*reject all\\s*$/i.test(e.innerText || e.textContent || '') || /reject all/i.test(e.getAttribute('aria-label') || '')); if (!b) return false; (b.querySelector('button') || b).click(); return true; })()`,
      false,
    );
    report.consent.clicked ||= clicked;
    if (!clicked) {
      report.errors.push('consent page without a "Reject all" button');
      break;
    }
    await sleep(4000);
  }
  if (await botCheck()) await stopForBot('after load');

  // Wait until the video plays (muted); mark ads, never click on them.
  const state = (): Promise<PageState | null> =>
    ev<PageState | null>(
      `(() => { const v = document.querySelector('video.html5-main-video') || document.querySelector('video'); if (!v) return null; const p = document.getElementById('movie_player'); const r = v.getBoundingClientRect(); let q = null; try { q = p && p.getPlaybackQuality ? p.getPlaybackQuality() : null; } catch (e) {} return { t: v.currentTime, w: v.videoWidth, h: v.videoHeight, paused: v.paused, ad: !!(p && p.classList.contains('ad-showing')), ready: v.readyState, hidden: document.hidden, src: (v.currentSrc || '').slice(-40), sx: window.scrollX, sy: window.scrollY, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, quality: q, err: !!(p && p.querySelector('.ytp-error:not([style*="display: none"])')) }; })()`,
      null,
    );
  const prep = `(() => { const v = document.querySelector('video.html5-main-video') || document.querySelector('video'); if (v) { v.muted = true; if (v.paused) v.play().catch(() => {}); } })()`;
  const wantQuality = noQuality ? `0` : `(() => { const p = document.getElementById('movie_player'); try { if (p && p.setPlaybackQualityRange) p.setPlaybackQualityRange(${JSON.stringify(qualityLabel)}, ${JSON.stringify(qualityLabel)}); if (p && p.setPlaybackQuality) p.setPlaybackQuality(${JSON.stringify(qualityLabel)}); } catch (e) {} })()`;
  let playing = false;
  for (let i = 0; i < 90 && !playing; i++) {
    await ev(prep, null);
    const s = await state();
    playing = !!s && !s.paused && s.ready >= 3 && s.t > 0;
    if (!playing) {
      if (i % 5 === 4 && (await botCheck())) await stopForBot('waiting for playback');
      await sleep(1000);
    }
  }
  if (!playing) {
    await shot(path.join(outDir, 'not-playing.png'));
    if (await botCheck()) await stopForBot('video would not play');
    throw new Error('the video never played (not-playing.png)');
  }
  await ev(wantQuality, null);
  // Give the quality a few seconds to come up (not during an ad: nothing is touched then).
  for (let i = 0; i < 15; i++) {
    const s = await state();
    if (s && !s.ad && s.h >= qualityH && (qualityH >= 1080 || s.h <= qualityH)) break;
    await sleep(1000);
    if (s && !s.ad && i % 4 === 3) await ev(wantQuality, null);
  }

  // ---------- start Live ----------
  const tabId = (await call('tabIdByUrl', 'youtube.com/watch')) as number | null;
  if (tabId === null) throw new Error('the debug hook found no YouTube tab');
  await call('setLiveEffort', effort0);
  await page.bringToFront();
  await ev(prep, null);
  const t0 = Date.now();
  report.startedAt = new Date(t0).toISOString();
  report.noLive = noLive;
  report.noQuality = noQuality;
  if (!noLive) {
    await call('toggleLive', tabId);
    // Live's log must exist within 10 s; if not, note it and start once more (R7 of the first matrix saw no log at all).
    let started = false;
    for (let i = 0; i < 20 && !started; i++) {
      started = !!(await call('liveLog').catch(() => null));
      if (!started) await sleep(500);
    }
    if (!started) {
      report.errors.push('Live left no log within 10 s of the start; started again');
      report.liveRestartedAtStart = true;
      await call('toggleLive', tabId);
    }
  }
  /**
   * The crop from the video's native frame: the video drawn to a canvas at videoWidth x videoHeight, the outline's viewport
   * rect mapped into video pixels through the picture's content box (object-fit: contain, as the extension does). Null when
   * the canvas is tainted or the rect misses the picture.
   */
  const nativeCrop = async (r: Rect, pad: number): Promise<{ png: Buffer; w: number; h: number } | null> => {
    const res = await ev<{ data: string; w: number; h: number } | null>(
      `(() => { try { const v = document.querySelector('video.html5-main-video') || document.querySelector('video'); if (!v || !v.videoWidth) return null;
        const b = v.getBoundingClientRect(); const k = Math.min(b.width / v.videoWidth, b.height / v.videoHeight); const cw = v.videoWidth * k, ch = v.videoHeight * k;
        const ox = b.x + (b.width - cw) / 2, oy = b.y + (b.height - ch) / 2; const r = ${JSON.stringify(r)}; const pad = ${pad};
        let x0 = (r.x - ox) / k - pad, y0 = (r.y - oy) / k - pad, x1 = (r.x + r.w - ox) / k + pad, y1 = (r.y + r.h - oy) / k + pad;
        x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(v.videoWidth, Math.ceil(x1)); y1 = Math.min(v.videoHeight, Math.ceil(y1));
        if (x1 - x0 < 4 || y1 - y0 < 4) return null;
        const c = document.createElement('canvas'); c.width = x1 - x0; c.height = y1 - y0; const g = c.getContext('2d'); g.drawImage(v, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
        return { data: c.toDataURL('image/png'), w: c.width, h: c.height }; } catch (e) { return null; } })()`,
      null,
    );
    return res ? { png: Buffer.from(res.data.split(',')[1], 'base64'), w: res.w, h: res.h } : null;
  };
  if (restSet) {
    // The pointer rests on each card of a paused frame for restS: when the box shows (any state), and what it shows.
    const seekT = opt('--seek') !== undefined ? Number(opt('--seek')) : REST_SEEK[opt('--rest') as string]; // --seek <s> overrides the preset's video time
    if (seekT !== undefined) {
      await ev(`(() => { const p = document.getElementById("movie_player"); p.seekTo(${seekT}, true); })()`, null);
      for (let i = 0; i < 20; i++) {
        const st = await state();
        if (st && Math.abs(st.t - seekT) < 1.5 && st.ready >= 2) break;
        await sleep(500);
      }
    }
    // --rest-playing: the video keeps playing under the resting pointer (Live takes no new frame of a paused picture).
    const restPlaying = flag('--rest-playing');
    if (!restPlaying) await ev('document.querySelector("video.html5-main-video").pause()', null);
    // Live warm: its log says watching/slow (models loaded) before the pointer rests; up to 30 s.
    for (let i = 0; i < 60; i++) {
      const lg = (await call('liveLog').catch(() => null)) as Log | null;
      if (lg && ['watching', 'slow'].includes(lg.status)) break;
      await sleep(500);
    }
    report.restLiveStatus = { log: await call('liveLog').catch(() => null), flags: await call('liveFlags').catch(() => null), stats: await call('liveStats').catch(() => null) };
    console.log(`Live before the rest: ${JSON.stringify(report.restLiveStatus.log)}`);
    if (restPlaying && seekT !== undefined) await ev(`(() => { const p = document.getElementById("movie_player"); p.seekTo(${seekT}, true); p.playVideo(); })()`, null);
    await sleep(restPlaying ? 1500 : 4000); // the first look at the still frame
    report.restVideo = await state();
    report.restPlaying = restPlaying;
    console.log(`rest frame: video ${report.restVideo?.t} s, ${report.restVideo?.w}x${report.restVideo?.h}, quality ${report.restVideo?.quality}`);
    await shot(path.join(outDir, 'rest-frame.png'));
    const vr = await ev<{ x: number; y: number; w: number; h: number }>('(() => { const r = document.querySelector("video.html5-main-video").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()', { x: 0, y: 0, w: 0, h: 0 });
    report.rest = [];
    report.restCards = restSet.map((c, i) => ({ i, card: c.name, x: round(vr.x + c.fx * vr.w), y: round(vr.y + c.fy * vr.h) }));
    for (const c of restSet) {
      const x = vr.x + c.fx * vr.w, y = vr.y + c.fy * vr.h;
      await page.mouse.move(x - 40, y - 40);
      await sleep(300);
      await page.mouse.move(x, y, { steps: 3 });
      const at = Date.now();
      const seen: { ms: number; shows?: string; name?: string }[] = [];
      let lastKey = '';
      while (Date.now() - at < restS * 1000) {
        const outs = ((await call('liveOutlines').catch(() => null)) as { shows?: string; name?: string }[] | null) ?? [];
        const o = outs.find((q) => q.shows || q.name);
        const key = o ? `${o.shows ?? ''}|${o.name ?? ''}` : '';
        if (key !== lastKey) seen.push({ ms: Date.now() - at, shows: o?.shows, name: o?.name });
        lastKey = key;
        if (Date.now() - at > 1000) await page.mouse.move(x + ((Date.now() / 1000) % 2 > 1 ? 1 : 0), y); // a resting hand's jitter
        await sleep(150);
      }
      const first = (f: (q: { shows?: string; name?: string }) => boolean) => seen.find((q) => (q.shows || q.name) && f(q))?.ms ?? null;
      const row = { card: c.name, expect: c.expect, boxMs: first(() => true), unsureMs: first((q) => q.shows === 'unsure'), sureMs: first((q) => q.shows === 'sure' || (!q.shows && !!q.name)), last: seen.at(-1) ?? null, seen, hoverBox: await call('liveHoverBox').catch(() => null), flags: await call('liveFlags').catch(() => null), stats: await call('liveStats').catch(() => null), allOutlines: await call('liveOutlines').catch(() => null), trail: await call('liveTrail').catch(() => null), log: await call('liveLog').catch(() => null) };
      report.rest.push(row);
      console.log(`rest ${c.name}: box ${row.boxMs} ms, unsure ${row.unsureMs}, sure ${row.sureMs}, last ${row.last?.shows ?? ''} ${row.last?.name ?? ''}`);
      // the frame the extension sees around the pointer (native video pixels, a card and a half wide) and the page there
      const k = vr.w / 1920;
      const r = { x: x - 90 * k, y: y - 120 * k, w: 180 * k, h: 240 * k };
      const i = report.rest.length;
      const nc = await nativeCrop(r, 0);
      if (nc) writeFileSync(path.join(outDir, `rest-${i}-native.png`), nc.png);
      await shot(path.join(outDir, `rest-${i}-page.png`), r);
      await page.mouse.move(vr.x + vr.w / 2, vr.y + vr.h + 60); // off the picture between cards
      await sleep(1500);
    }
    if (scanClick) {
      // Scan + click on each card, as a viewer would with Alt+Shift+Y: the popover host's state/card/confident over 10 s.
      const hostState = () => ev<{ state: string | null; card: string | null; confident: string | null } | null>('(() => { const h = document.getElementById("duel-lens-host"); return h ? { state: h.getAttribute("data-duel-lens-state"), card: h.getAttribute("data-duel-lens-card"), confident: h.getAttribute("data-duel-lens-confident") } : null; })()', null);
      report.scanClick = [];
      for (const c of restSet) {
        const x = vr.x + c.fx * vr.w, y = vr.y + c.fy * vr.h;
        await page.keyboard.press('Escape');
        await sleep(500);
        await call('startScan', tabId);
        await sleep(800);
        await page.mouse.move(x - 30, y - 30);
        await sleep(200);
        await page.mouse.click(x, y);
        const at = Date.now();
        const seen: { ms: number; state: string | null; card: string | null; confident: string | null }[] = [];
        let lastKey = '';
        while (Date.now() - at < 10000) {
          const h = await hostState();
          const key = h ? `${h.state}|${h.card}|${h.confident}` : 'none';
          if (key !== lastKey) seen.push({ ms: Date.now() - at, ...(h ?? { state: null, card: null, confident: null }) });
          lastKey = key;
          if (h && h.state && !/scan|read|load|wait|busy/i.test(h.state) && Date.now() - at > 1500) break;
          await sleep(200);
        }
        const final = seen.at(-1) ?? null;
        const names = final?.card && /^\d+$/.test(final.card) ? await nameOf([Number(final.card)]) : {};
        const row = { card: c.name, expect: c.expect, final, finalName: final?.card ? (names[Number(final.card)] ?? null) : null, seen };
        report.scanClick.push(row);
        await shot(path.join(outDir, `scan-${report.scanClick.length}.png`));
        console.log(`scan+click ${c.name}: ${final ? `${final.state} card=${final.card} (${row.finalName ?? ''}) confident=${final.confident}` : 'no popover host'}`);
        await page.keyboard.press('Escape');
        await sleep(500);
      }
    }
  }
  const T = () => (Date.now() - t0) / 1000;
  const readLog = async (): Promise<Log | null> => {
    try {
      return (await call('liveLog')) as Log | null;
    } catch (e) {
      report.errors.push(`liveLog: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };
  const readOutlines = async (): Promise<Outline[]> => {
    try {
      return ((await call('liveOutlines')) as Outline[] | null) ?? [];
    } catch {
      return [];
    }
  };
  // A function declaration: the rest rows (above) call it before this point in the file.
  async function nameOf(ids: number[]): Promise<Record<number, string>> {
    try {
      return (await call('cardNames', ids)) as Record<number, string>;
    } catch {
      return {};
    }
  }


  // ---------- the recording loop ----------
  const known = new Set<number>();
  const intervals: number[] = [];
  const statuses = new Set<string>();
  const cropOf: Record<number, string> = {};
  /** The crop of the read that promoted each card (E2E build: what Live saw). */
  const sawOf: Record<number, string> = {};
  let adStart: number | null = null;
  let lastSrc = '';
  let nextOutlines = 0;
  let nextShot = 0;
  let nextQuality = 10;
  let effort = effort0;
  let firstWatchingS: number | null = null;
  let lastBotCheck = 0;
  const pendingAfter: { ev: any; due: number }[] = [];
  const events = [
    { at: AT.pause, name: 'pause', fn: () => ev('document.querySelector("video.html5-main-video").pause()', null) },
    { at: AT.play, name: 'play', fn: () => ev('document.querySelector("video.html5-main-video").play()', null) },
    {
      at: AT.seek,
      name: 'seek-back-30',
      fn: () => ev(`(() => { const p = document.getElementById("movie_player"); const v = document.querySelector("video.html5-main-video"); p.seekTo(Math.max(0, v.currentTime - ${early ? 10 : 30}), true); })()`, null), // as the progress bar does; early: back into what already played (in automation YouTube fetches nothing new after ~45 s)
    },
    {
      at: AT.effort,
      name: 'switch-effort',
      fn: async () => {
        effort = effort === 'balanced' ? 'light' : 'balanced';
        await call('setLiveEffort', effort);
      },
    },
  ].map((e) => ({ ...e, done: false }));
  let last: Log | null = null;
  let lastGoodT = 0;
  let errPolls = 0;
  let reloaded = false;
  const end = minutes * 60;
  /** Test robustness: YouTube's player broke; load the page again once at the same video time, and start Live again if it stopped. */
  const recoverPlayer = async (s: number): Promise<void> => {
    reloaded = true;
    const rec: any = { atS: round(s), lastGoodVideoTime: round(lastGoodT), before: last?.status ?? null };
    report.reloads ??= [];
    report.reloads.push(rec);
    await shot(path.join(outDir, `shots/error-${Math.round(s)}.png`));
    const u = new URL(url);
    u.searchParams.set('t', String(Math.max(0, Math.floor(lastGoodT))));
    try {
      await page.goto(u.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      rec.error = String(e);
    }
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      await ev(prep, null);
      const st = await state();
      ok = !!st && !st.paused && st.ready >= 3 && st.t > 0 && !st.err;
      if (!ok) await sleep(1000);
    }
    await ev(wantQuality, null);
    rec.playedAgain = ok;
    await sleep(2000);
    const cur = await readLog();
    rec.afterStatus = cur?.status ?? null;
    if (cur && (cur.status === 'stopped' || cur.stopReason)) {
      await call('toggleLive', tabId).catch((e: unknown) => (rec.restartError = String(e)));
      rec.restartedLive = true;
    }
    rec.doneS = round(T());
  };

  while (T() < end) {
    const s = T();
    const ps = await state();
    last = (await readLog()) ?? last;
    if (last) {
      statuses.add(last.status);
      if (last.intervalMs !== undefined) intervals.push(last.intervalMs);
      if (firstWatchingS === null && ['watching', 'slow'].includes(last.status)) firstWatchingS = round(s);
    }
    // the player's error state: three polls in a row (or the picture gone after playing) is one reload
    if (ps) {
      if (!ps.err && ps.h > 0 && !ps.ad) lastGoodT = ps.t;
      errPolls = ps.err || (ps.w === 0 && ps.h === 0 && lastGoodT > 0) ? errPolls + 1 : 0;
    }
    // ads and quality
    if (ps) {
      if (ps.ad && adStart === null) {
        adStart = s;
        report.ads.push({ fromS: round(s), toS: null });
      } else if (!ps.ad && adStart !== null) {
        report.ads[report.ads.length - 1].toS = round(s);
        adStart = null;
      }
      if (lastSrc && ps.src && ps.src !== lastSrc) report.srcChanges++;
      if (ps.src) lastSrc = ps.src;
      if (s >= nextQuality) {
        nextQuality = s + 10;
        report.quality.push({ s: round(s), w: ps.w, h: ps.h, ad: ps.ad });
        if (!ps.ad && ps.h !== qualityH) await ev(wantQuality, null);
      }
    }
    report.trace.push({ s: round(s), status: last?.status ?? null, intervalMs: last?.intervalMs ?? null, voting: last?.voting ?? 0, listed: last?.entries.length ?? 0, stopReason: last?.stopReason ?? null, videoTime: ps ? round(ps.t) : null, paused: ps?.paused ?? null, hidden: ps?.hidden ?? null, ready: ps?.ready ?? null, ad: ps?.ad ?? null, size: ps ? `${ps.w}x${ps.h}` : null, playerError: ps?.err ?? null });
    if (ps?.err && report.playerErrorFromS === undefined) {
      report.playerErrorFromS = round(s);
      console.error(`[+${round(s)}s] YouTube's player shows an error screen (see shots/); recording goes on`);
    }

    // outlines every 2 s (and at a new listing)
    const fresh = (last?.entries ?? []).filter((e) => !known.has(e.cardId));
    let outlines: Outline[] | null = null;
    if (s >= nextOutlines || fresh.length) {
      outlines = await readOutlines();
      if (s >= nextOutlines) {
        nextOutlines = s + 2;
        report.outlines.push({ s: round(s), outlines, flags: await call('liveFlags').catch(() => null) } as any);
      }
    }
    // each new entry: a crop of the page at the card's outline
    if (fresh.length) {
      const names = await nameOf(fresh.map((e) => e.cardId));
      let promos: { cardId: number; trackId: number; videoTime: number; dataUrl: string; width: number; height: number }[] = [];
      try {
        promos = ((await call('livePromotions')) as typeof promos | null) ?? [];
      } catch (err) {
        report.errors.push(`livePromotions: ${err instanceof Error ? err.message : err}`);
      }
      for (const e of fresh) {
        known.add(e.cardId);
        const n = report.entries.length + 1;
        const nm = names[e.cardId] ?? null;
        const o = outlines?.find((x) => x.state === 'promoted' && x.name && x.name === nm) ?? null;
        const r = o?.rect ?? ps?.rect ?? null;
        const file = `crops/${n}-${e.cardId}.png`;
        const shotFile = `crops/${n}-${e.cardId}-shot.png`;
        let saved = false;
        let native: { w: number; h: number } | null = null;
        if (r && r.w > 1 && r.h > 1) {
          const pad = o ? 3 : 0;
          const clip = { x: Math.max(0, r.x - pad + (ps?.sx ?? 0)), y: Math.max(0, r.y - pad + (ps?.sy ?? 0)), w: r.w + 2 * pad, h: r.h + 2 * pad };
          saved = await shot(path.join(outDir, shotFile), clip);
          // The sheet's crop: the video's native pixels (no gold outline on them), a margin of 4 video px around the card.
          const nc = await nativeCrop(r, 4);
          if (nc) {
            writeFileSync(path.join(outDir, file), nc.png);
            native = { w: nc.w, h: nc.h };
            cropOf[e.cardId] = file;
          } else if (saved) {
            writeFileSync(path.join(outDir, file), readFileSync(path.join(outDir, shotFile)));
            cropOf[e.cardId] = file;
          }
        }
        const pr = promos.find((x) => x.cardId === e.cardId);
        if (pr) {
          const sawFile = `crops/${n}-${e.cardId}-saw.png`;
          writeFileSync(path.join(outDir, sawFile), Buffer.from(pr.dataUrl.split(',')[1], 'base64'));
          sawOf[e.cardId] = sawFile;
        }
        const cropKind = native ? 'native' : saved ? 'screenshot' : 'none';
        report.entries.push({ n, cardId: e.cardId, imageId: e.imageId, name: nm, listedAtS: round(s), firstVideoTime: e.firstVideoTime, videoTimeNow: ps ? round(ps.t) : null, adShowing: ps?.ad ?? null, cropSource: o ? 'outline' : 'video', cropKind, sawFile: sawOf[e.cardId] ?? null, sawSize: pr ? `${pr.width}x${pr.height}` : null, nativeSize: native, cropFile: cropOf[e.cardId] ?? null, shotFile: saved ? shotFile : null, outlineRect: o?.rect ?? null });
        console.log(`[+${round(s)}s] listed #${n} ${nm ?? e.cardId} (video ${round(e.firstVideoTime)} s)${ps?.ad ? ' DURING AN AD' : ''}`);
      }
    }
    // a full screenshot every 30 s
    if (s >= nextShot) {
      nextShot = s + 30;
      const f = `shots/${String(Math.round(s)).padStart(4, '0')}.png`;
      if (await shot(path.join(outDir, f))) report.shots.push({ s: round(s), file: f });
    }
    // scripted events
    if (scripted) {
      for (const e of events) {
        if (e.done || s < e.at) continue;
        e.done = true;
        const rec: any = { name: e.name, atS: round(s), videoTime: ps ? round(ps.t) : null, ad: ps?.ad ?? null, before: { status: last?.status ?? null, intervalMs: last?.intervalMs ?? null, listed: last?.entries.length ?? 0 } };
        if (ps?.ad && e.name !== 'play') rec.note = 'an ad was showing; the event was still run';
        try {
          await e.fn();
        } catch (err) {
          rec.error = String(err);
        }
        if (e.name === 'switch-effort') rec.effortNow = effort;
        report.events.push(rec);
        pendingAfter.push({ ev: rec, due: s + 2.5 });
      }
      for (const p of [...pendingAfter]) {
        if (s < p.due) continue;
        pendingAfter.splice(pendingAfter.indexOf(p), 1);
        const cur = last;
        p.ev.after = { status: cur?.status ?? null, intervalMs: cur?.intervalMs ?? null, listed: cur?.entries.length ?? 0, videoTime: (await state())?.t ?? null };
      }
    }
    if (errPolls >= 3 && !reloaded) {
      if (await botCheck()) await stopForBot(`at +${round(s)} s`);
      await recoverPlayer(s);
      errPolls = 0;
      continue;
    }
    if (s - lastBotCheck >= 10) {
      lastBotCheck = s;
      if (await botCheck()) await stopForBot(`at +${round(s)} s`);
    }
    const spent = T() - s;
    await sleep(Math.max(50, 1000 - spent * 1000));
  }

  // ---------- the end ----------
  last = (await readLog()) ?? last;
  const stats = (await call('liveStats').catch(() => null)) as { thumbMs: number[]; encodeMs: number[]; cropMs: number[] } | null;
  const lt = await ev<number[]>('window.__lt || []', []);
  const stepStats = (v: number[] | undefined) => (v?.length ? { n: v.length, p50: round(quantile(v, 0.5)), p95: round(quantile(v, 0.95)), max: round(Math.max(...v)) } : null);
  report.liveStartToWatchingS = firstWatchingS;
  report.statusesSeen = [...statuses];
  report.intervalMs = { samples: intervals.length, median: intervals.length ? quantile(intervals, 0.5) : null, p95: intervals.length ? quantile(intervals, 0.95) : null, max: intervals.length ? Math.max(...intervals) : null };
  report.steps = stats && { thumbMs: stepStats(stats.thumbMs), encodeMs: stepStats(stats.encodeMs), cropMs: stepStats(stats.cropMs) };
  report.longTasks = { count: lt.length, over50ms: lt.filter((d) => d > 50).length, longestMs: lt.length ? round(Math.max(...lt)) : 0, note: 'the whole page, YouTube included' };
  report.finalStatus = last?.status ?? null;
  const ids = (last?.entries ?? []).map((e) => e.cardId);
  report.duplicateCardIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  const finalNames = await nameOf(ids);
  report.finalLog = (last?.entries ?? []).map((e) => ({ ...e, name: finalNames[e.cardId] ?? null }));
  report.entriesDuringAds = report.entries.filter((e: any) => e.adShowing).map((e: any) => e.name);
  const sizes = report.quality as { w: number; h: number }[];
  report.maxVideoSize = sizes.length ? `${Math.max(...sizes.map((q) => q.w))}x${Math.max(...sizes.map((q) => q.h))}` : null;
  (report as any).trail = await call('liveTrail').catch(() => null); // every detection and read (E2E builds)
  report.engineEnv = await call('engineEnv').catch((e: unknown) => `error: ${e}`); // where the models ran (Firefox: the engine's page)
  if (!noLive) await call('toggleLive', tabId).catch((e: unknown) => report.errors.push(`stop: ${e}`));
  await sleep(500);
  report.statusAfterStop = (await readLog())?.status ?? null;

  // ---------- the contact sheet ----------
  const rows = [...(last?.entries ?? [])].sort((a, b) => a.firstVideoTime - b.firstVideoTime);
  const clock = (sec: number) => {
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const PER = 40;
  report.sheets = [] as string[];
  const sheetPage = await browser.newPage();
  await sheetPage.setViewport({ width: 900, height: 800 });
  for (let k = 0, sheet = 1; k < Math.max(rows.length, 1); k += PER, sheet++) {
    const chunk = rows.slice(k, k + PER);
    const html = `<!doctype html><meta charset="utf-8"><title>${esc(name)} sheet ${sheet}</title><style>
body{font:14px system-ui,sans-serif;margin:12px;background:#fff;color:#111}h1{font-size:16px;margin:0 0 8px}
table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:4px 8px;vertical-align:middle;text-align:left}
img{display:block;height:200px;width:auto}.c img{max-width:300px;object-fit:contain}.none{color:#a00;width:100px}</style>
<h1>${esc(name)} (${browserName}, ${effort0}), sheet ${sheet}: ${chunk.length} of ${rows.length} listed</h1>
<table><tr><th>#</th><th>What Live saw (the promoting read's crop)</th><th>Video crop (native, context)</th><th>Official picture</th><th>Name</th><th>First video time</th><th>Appearances</th></tr>
${chunk
  .map((e, i) => {
    const nm = finalNames[e.cardId] ?? `card ${e.cardId}`;
    const crop = cropOf[e.cardId];
    const saw = sawOf[e.cardId];
    return `<tr><td>${k + i + 1}</td><td class="c">${saw ? `<img src="/${saw}">` : '<span class="none">no crop</span>'}</td><td class="c">${crop ? `<img src="/${crop}">` : '<span class="none">no crop</span>'}</td><td><img src="https://images.ygoprodeck.com/images/cards_small/${e.imageId}.jpg"></td><td>${esc(nm)}</td><td>${clock(e.firstVideoTime)}</td><td>${e.appearances}</td></tr>`;
  })
  .join('\n')}</table>`;
    const htmlName = sheet === 1 ? 'sheet.html' : `sheet-${sheet}.html`;
    const pngName = sheet === 1 ? 'sheet.png' : `sheet-${sheet}.png`;
    writeFileSync(path.join(outDir, htmlName), html);
    await sheetPage.goto(`${origin}/${htmlName}`, { waitUntil: 'load' });
    await sheetPage.evaluate(`Promise.all([...document.images].map((i) => i.complete ? 1 : new Promise((r) => { i.onload = i.onerror = r; setTimeout(r, 15000); })))`);
    await sheetPage.screenshot({ path: path.join(outDir, pngName) as `${string}.png`, fullPage: true });
    report.sheets.push(pngName);
  }
  report.status = 'ok';
} catch (e) {
  if (!(e instanceof Error && e.message === 'bot-check')) {
    report.errors.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
    report.status = report.status === 'bot-check' ? 'bot-check' : 'error';
    console.error(e);
    exit ||= 1;
  }
} finally {
  writeReport();
  await browser?.close().catch(() => {});
  server.close();
}
console.log(`status: ${report.status}; ${report.entries.length} entries; report: ${path.join(outDir, 'report.json')}`);
process.exitCode = exit;
