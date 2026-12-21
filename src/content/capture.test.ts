// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameBoxToShot } from '../background/frame-detect';
import {
  cropDetectedCard,
  CLICK_CROP_MARGIN,
  cropSelection,
  decodeScreenshot,
  encodeFrame,
  FRAME_JPEG_QUALITY,
  frameForDetection,
  grabVideoFrames,
  isEssentiallyBlack,
  type CanvasLike,
  type VideoFrameGrab,
} from './capture';

// ---------- fakes ----------
interface FakeCanvas extends CanvasLike {
  draws: unknown[][];
}

/** A canvas double: records drawImage calls; getImageData returns `fill` or throws when tainted. */
function fakeCanvas(w: number, h: number, opts: { tainted?: boolean; fill?: number } = {}): FakeCanvas {
  const draws: unknown[][] = [];
  const canvas: FakeCanvas = {
    width: w,
    height: h,
    draws,
    getContext: () => ({
      drawImage: (...args: unknown[]) => {
        draws.push(args);
      },
      getImageData: (_x: number, _y: number, gw: number, gh: number) => {
        if (opts.tainted) throw new DOMException('The canvas has been tainted by cross-origin data.', 'SecurityError');
        return { width: gw, height: gh, data: new Uint8ClampedArray(gw * gh * 4).fill(opts.fill ?? 128) };
      },
    }),
    toDataURL: (type = 'image/png') => `data:${type};base64,FAKE-${canvas.width}x${canvas.height}`,
  };
  return canvas;
}

function cropFactory(fill = 128) {
  const made: FakeCanvas[] = [];
  const createCanvas = (w: number, h: number) => {
    const c = fakeCanvas(w, h, { fill });
    made.push(c);
    return c;
  };
  return { made, createCanvas };
}

/** 1920x1080 video letterboxed in a 1000x800 element at the viewport origin. */
function videoGrab(readable: boolean): VideoFrameGrab & { canvas: FakeCanvas } {
  return {
    canvas: fakeCanvas(1920, 1080),
    currentTime: 12.5,
    videoWidth: 1920,
    videoHeight: 1080,
    contentBox: { x: 0, y: 118.75, w: 1000, h: 562.5 },
    readable,
  };
}

// A 1000x800 CSS px viewport captured at devicePixelRatio 2.
const SHOT = { width: 2000, height: 1600 } as unknown as ImageBitmap;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

// ---------- cropSelection ----------
describe('cropSelection', () => {
  it('crops native video pixels when the box is over a readable video', async () => {
    const grab = videoGrab(true);
    const { made, createCanvas } = cropFactory();
    // (100,218.75,50,75) -> x1.92 -> (192,192,96,144) -> +4% -> (188.16,186.24,103.68,155.52) -> whole px
    const out = await cropSelection({ x: 100, y: 218.75, w: 50, h: 75 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });

    expect(made).toHaveLength(1);
    expect(made[0].draws[0]).toEqual([grab.canvas, 188, 186, 104, 156, 0, 0, 104, 156]);
    expect(out.crop).toEqual({
      dataUrl: 'data:image/png;base64,FAKE-104x156',
      width: 104,
      height: 156,
      source: 'video',
      videoHeight: 1080,
      inner: { x: 4, y: 6, w: 96, h: 144 }, // the box itself: (192,192) minus the crop origin (188,186)
    });
    expect(out.videoTime).toBe(12.5);
    expect(out.overVideo).toBe(true);
    expect(out.videoReadable).toBe(true);
  });

  it('falls back to the screenshot when the video frame is tainted', async () => {
    const grab = videoGrab(false);
    const { made, createCanvas } = cropFactory();
    // (100,218.75,50,75) -> x2 -> (200,437.5,100,150) -> +4% -> (196,431.5,108,162) -> whole px
    const out = await cropSelection({ x: 100, y: 218.75, w: 50, h: 75 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });

    expect(made[0].draws[0]).toEqual([SHOT, 196, 431, 108, 163, 0, 0, 108, 163]);
    expect(out.crop.inner).toEqual({ x: 4, y: 6.5, w: 100, h: 150 }); // box (200,437.5) - origin (196,431)
    expect(out.crop.source).toBe('screenshot');
    expect(out.crop.videoHeight).toBeUndefined();
    expect([out.crop.width, out.crop.height]).toEqual([108, 163]);
    // Still over the video, so the moment in the video is kept for the history link.
    expect(out.overVideo).toBe(true);
    expect(out.videoTime).toBe(12.5);
    // The video itself could not be read (DRM/cross-origin taint): a black result here
    // is a real block, not a dark moment in playback.
    expect(out.videoReadable).toBe(false);
  });

  it('falls back to the screenshot when the box is outside the video picture (black bar)', async () => {
    const grab = videoGrab(true);
    const { made, createCanvas } = cropFactory();
    // (100,20,50,60) -> x2 -> (200,40,100,120) -> +4% -> (196,35.2,108,129.6) -> whole px
    const out = await cropSelection({ x: 100, y: 20, w: 50, h: 60 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });

    expect(made[0].draws[0]).toEqual([SHOT, 196, 35, 108, 130, 0, 0, 108, 130]);
    expect(out.crop.source).toBe('screenshot');
    expect(out.overVideo).toBe(false);
    expect(out.videoTime).toBeUndefined();
  });

  it('clamps the 4% margin at the frame edge and reports where the box sits (screenshot)', async () => {
    const { made, createCanvas } = cropFactory();
    const out = await cropSelection({ x: 0, y: 0, w: 50, h: 50 }, SHOT, [], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([SHOT, 0, 0, 104, 104, 0, 0, 104, 104]);
    // No margin above or left of the box: it starts at the crop's corner.
    expect(out.crop.inner).toEqual({ x: 0, y: 0, w: 100, h: 100 });
  });

  it('reports the box inside a crop clamped at the video frame edges', async () => {
    const grab = videoGrab(true);
    // Top-left corner of the picture: (0,118.75) -> video (0,0); the margin is clipped above and left.
    const tl = cropFactory();
    const a = await cropSelection({ x: 0, y: 118.75, w: 50, h: 75 }, SHOT, [grab], { viewportWidth: 1000, createCanvas: tl.createCanvas });
    expect(tl.made[0].draws[0]).toEqual([grab.canvas, 0, 0, 100, 150, 0, 0, 100, 150]);
    expect(a.crop.inner).toEqual({ x: 0, y: 0, w: 96, h: 144 });
    // Bottom-right corner: video (1824,936)-(1920,1080); the margin is clipped below and right.
    const br = cropFactory();
    const b = await cropSelection({ x: 950, y: 606.25, w: 50, h: 75 }, SHOT, [grab], { viewportWidth: 1000, createCanvas: br.createCanvas });
    expect(br.made[0].draws[0]).toEqual([grab.canvas, 1820, 930, 100, 150, 0, 0, 100, 150]);
    expect(b.crop.inner).toEqual({ x: 4, y: 6, w: 96, h: 144 });
  });

  it('clips the reported box to the crop when it spills into the letterbox bar', async () => {
    const grab = videoGrab(true);
    // (100,100,50,75): centre inside the picture, top 18.75 px above it -> video y -36.
    const { made, createCanvas } = cropFactory();
    const out = await cropSelection({ x: 100, y: 100, w: 50, h: 75 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([grab.canvas, 188, 0, 104, 114, 0, 0, 104, 114]);
    expect(out.crop.inner).toEqual({ x: 4, y: 0, w: 96, h: 108 });
  });

  it('downscales a huge box so its long side is at most 1600 px', async () => {
    const shot = { width: 3840, height: 2160 } as unknown as ImageBitmap;
    const { made, createCanvas } = cropFactory();
    const out = await cropSelection({ x: 0, y: 0, w: 1920, h: 1080 }, shot, [], { viewportWidth: 1920, createCanvas });
    expect(made[0].draws[0]).toEqual([shot, 0, 0, 3840, 2160, 0, 0, 1600, 900]);
    expect([out.crop.width, out.crop.height]).toEqual([1600, 900]);
    expect(out.crop.inner).toEqual({ x: 0, y: 0, w: 1600, h: 900 }); // in crop pixels, after scaling
  });

  it('flags a crop that is essentially all black (DRM video)', async () => {
    const black = cropFactory(0);
    const out = await cropSelection({ x: 100, y: 218.75, w: 50, h: 75 }, SHOT, [videoGrab(false)], {
      viewportWidth: 1000,
      createCanvas: black.createCanvas,
    });
    expect(out.black).toBe(true);
    expect(out.videoReadable).toBe(false); // the unreadable video is why this is a DRM block, not a dark frame

    const normal = cropFactory(128);
    const ok = await cropSelection({ x: 100, y: 218.75, w: 50, h: 75 }, SHOT, [videoGrab(false)], {
      viewportWidth: 1000,
      createCanvas: normal.createCanvas,
    });
    expect(ok.black).toBe(false);
  });

  // Review (content copy): a real fade-to-black moment in a readable video is not DRM -
  // it must go through normal recognition ("nothing found"), not "blocks screenshots".
  it('flags a black crop from a READABLE video as such, distinct from an unreadable one', async () => {
    const black = cropFactory(0);
    const out = await cropSelection({ x: 100, y: 218.75, w: 50, h: 75 }, SHOT, [videoGrab(true)], {
      viewportWidth: 1000,
      createCanvas: black.createCanvas,
    });
    expect(out.black).toBe(true);
    expect(out.overVideo).toBe(true);
    expect(out.videoReadable).toBe(true);
  });
});

// ---------- cropDetectedCard (click to scan) ----------
// The detector's box comes in screenshot pixels, so it is cropped from the screenshot directly
// (no round trip through CSS pixels); a readable video under it still wins, as for a drag.
describe('cropDetectedCard', () => {
  it("crops the card's bounds plus the 4% margin straight from the screenshot, and reports the card inside the crop", async () => {
    const { made, createCanvas } = cropFactory();
    // (400,300,200,300) +4% -> (392,288,216,324), whole pixels already.
    const out = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([SHOT, 392, 288, 216, 324, 0, 0, 216, 324]);
    expect(out.crop).toEqual({
      dataUrl: 'data:image/png;base64,FAKE-216x324',
      width: 216,
      height: 324,
      source: 'screenshot',
      inner: { x: 8, y: 12, w: 200, h: 300 },
    });
    expect(out.overVideo).toBe(false);
    expect(out.videoTime).toBeUndefined();
  });

  it('clips the margin at the screenshot edges', async () => {
    const br = cropFactory();
    // Bottom-right corner of the 2000x1600 screenshot: no margin below or right of the card.
    const a = await cropDetectedCard({ x: 1900, y: 1500, w: 100, h: 100 }, SHOT, [], { viewportWidth: 1000, createCanvas: br.createCanvas });
    expect(br.made[0].draws[0]).toEqual([SHOT, 1896, 1496, 104, 104, 0, 0, 104, 104]);
    expect(a.crop.inner).toEqual({ x: 4, y: 4, w: 100, h: 100 });

    const tl = cropFactory();
    const b = await cropDetectedCard({ x: 0, y: 0, w: 100, h: 150 }, SHOT, [], { viewportWidth: 1000, createCanvas: tl.createCanvas });
    expect(tl.made[0].draws[0]).toEqual([SHOT, 0, 0, 104, 156, 0, 0, 104, 156]);
    expect(b.crop.inner).toEqual({ x: 0, y: 0, w: 100, h: 150 });
  });

  it('clips a card that runs off the screenshot, and the reported card with it', async () => {
    const { made, createCanvas } = cropFactory();
    // x -20..80: the part left of the screenshot is gone. y 100..240 +4% -> 94.4..245.6 -> whole px 94..246.
    const out = await cropDetectedCard({ x: -20, y: 100, w: 100, h: 140 }, SHOT, [], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([SHOT, 0, 94, 84, 152, 0, 0, 84, 152]);
    expect(out.crop.inner).toEqual({ x: 0, y: 6, w: 80, h: 140 });
  });

  it("reads the box in the detection's pixels when that image isn't the decoded screenshot's size", async () => {
    const { made, createCanvas } = cropFactory();
    // Measured on a 1000 px wide image; the decoded screenshot is 2000 px wide: x2 -> (400,300,200,300).
    const out = await cropDetectedCard({ x: 200, y: 150, w: 100, h: 150 }, SHOT, [], { viewportWidth: 1000, shotWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([SHOT, 392, 288, 216, 324, 0, 0, 216, 324]);
    expect(out.crop.inner).toEqual({ x: 8, y: 12, w: 200, h: 300 });
  });

  it('crops native video pixels when the card is over a readable video, like a drag', async () => {
    const grab = videoGrab(true);
    const { made, createCanvas } = cropFactory();
    // Screenshot (200,437.5,100,150) = CSS (100,218.75,50,75) -> x1.92 video px -> (192,192,96,144) -> +4% -> whole px.
    const out = await cropDetectedCard({ x: 200, y: 437.5, w: 100, h: 150 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([grab.canvas, 188, 186, 104, 156, 0, 0, 104, 156]);
    expect(out.crop).toMatchObject({ source: 'video', videoHeight: 1080, inner: { x: 4, y: 6, w: 96, h: 144 } });
    expect(out.videoTime).toBe(12.5);
    expect(out.overVideo).toBe(true);
    expect(out.videoReadable).toBe(true);
  });

  it("falls back to the screenshot's own pixels when the video under the card can't be read", async () => {
    const grab = videoGrab(false);
    const { made, createCanvas } = cropFactory();
    // (200,437.5,100,150) +4% -> (196,431.5,108,162) -> whole px (196,431,108,163).
    const out = await cropDetectedCard({ x: 200, y: 437.5, w: 100, h: 150 }, SHOT, [grab], { viewportWidth: 1000, createCanvas });
    expect(made[0].draws[0]).toEqual([SHOT, 196, 431, 108, 163, 0, 0, 108, 163]);
    expect(out.crop.source).toBe('screenshot');
    expect(out.crop.inner).toEqual({ x: 4, y: 6.5, w: 100, h: 150 });
    expect(out.overVideo).toBe(true);
    expect(out.videoTime).toBe(12.5);
    expect(out.videoReadable).toBe(false);
  });

  describe("the card's outline, for the engine to straighten the card from (click-regression-report.md)", () => {
    it('cuts a clicked card with CLICK_CROP_MARGIN around its bounds, not a drag\'s CROP_MARGIN: room for the engine to fit the outline to the card (overframe2-engine.md)', async () => {
      const { createCanvas } = cropFactory();
      const shotPts: [number, number][] = [
        [400, 300],
        [600, 300],
        [600, 600],
        [400, 600],
      ];
      // 12% of 200 and of 300: the crop starts at (376, 264); the outline's bounds are the inner box.
      expect(CLICK_CROP_MARGIN).toBe(0.12);
      const out = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas, shotPts });
      expect(out.crop).toMatchObject({ width: 248, height: 372, inner: { x: 24, y: 36, w: 200, h: 300 } });
      expect(out.crop.outline).toEqual([
        [24, 36],
        [224, 36],
        [224, 336],
        [24, 336],
      ]);
      // Over a readable video the margin is the same share, in native video pixels.
      const video = await cropDetectedCard({ x: 200, y: 437.5, w: 100, h: 150 }, SHOT, [videoGrab(true)], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas, shotPts: [[200, 437.5], [300, 437.5], [300, 587.5], [200, 587.5]] });
      // The 100×150 CSS box is 96×144 native px there: 12% is 11.5 and 17.3, from a whole-pixel origin.
      expect(video.crop).toMatchObject({ source: 'video', inner: { x: 12, y: 18, w: 96, h: 144 } });
    });

    it('sends its corners in the crop\'s pixels, in their order, with a crop cut from the screenshot', async () => {
      const { createCanvas } = cropFactory();
      // A turned card: its bounds are (400,300,200,300), cut from (376,264) (CLICK_CROP_MARGIN: 24 and 36).
      const shotPts: [number, number][] = [
        [450, 300],
        [600, 350],
        [550, 600],
        [400, 550],
      ];
      const out = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas, shotPts });
      expect(out.crop.outline).toEqual([
        [74, 36],
        [224, 86],
        [174, 336],
        [24, 286],
      ]);
    });

    it('maps them as the crop is: into native video pixels over a readable video, and scaled with a shrunk crop', async () => {
      const grab = videoGrab(true);
      const video = await cropDetectedCard({ x: 200, y: 437.5, w: 100, h: 150 }, SHOT, [grab], {
        viewportWidth: 1000,
        createCanvas: cropFactory().createCanvas,
        shotPts: [
          [200, 437.5],
          [300, 437.5],
          [300, 587.5],
          [200, 587.5],
        ],
      });
      // CSS (100,218.75)..(150,293.75) -> video px (192,192)..(288,336), cut from (180,174) (12%: 11.5 and 17.3, whole pixels).
      expect(video.crop.outline).toEqual([
        [12, 18],
        [108, 18],
        [108, 162],
        [12, 162],
      ]);
      // Measured on a 1000 px wide image (x2 on the decoded screenshot), then a crop over 1600 px shrunk by 1600/1984.
      const big = await cropDetectedCard({ x: 100, y: 0, w: 800, h: 780 }, SHOT, [], {
        viewportWidth: 1000,
        shotWidth: 1000,
        createCanvas: cropFactory().createCanvas,
        shotPts: [
          [100, 0],
          [900, 0],
          [900, 780],
          [100, 780],
        ],
      });
      // (200,0,1600,1560) +12% (192, 187), clipped to the screenshot -> cut from (8,0), 1984x1600, its long side shrunk to 1600.
      const s = 1600 / 1984;
      const r3 = (v: number) => Math.round(v * 1000) / 1000;
      expect(big.crop.outline).toEqual([
        [r3(192 * s), 0],
        [r3(1792 * s), 0],
        [r3(1792 * s), r3(1560 * s)],
        [r3(192 * s), r3(1560 * s)],
      ]);
    });

    it('sends none for a drag, nor for a click without corners', async () => {
      const drag = await cropSelection({ x: 200, y: 150, w: 100, h: 150 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas });
      expect('outline' in drag.crop).toBe(false);
      const click = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas });
      expect('outline' in click.crop).toBe(false);
    });
  });

  describe("the click's own point (click-stack-report.md): where on the page the card was clicked, in the crop's pixels", () => {
    it('maps it as the crop is: from the screenshot, into native video pixels, and scaled with a shrunk crop', async () => {
      // The crop cut from (392,288) of the screenshot (x2 the CSS px): CSS (250,225) is (500,450) there.
      const shot = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas, click: [250, 225] });
      expect(shot.crop.click).toEqual([108, 162]);
      // Over a readable video, cut from (188,186) of its native frame: CSS (125,256.25) is video px (240,264).
      const video = await cropDetectedCard({ x: 200, y: 437.5, w: 100, h: 150 }, SHOT, [videoGrab(true)], {
        viewportWidth: 1000,
        createCanvas: cropFactory().createCanvas,
        click: [125, 256.25],
      });
      expect(video.crop.click).toEqual([52, 78]);
      // A crop cut from (136,0) and shrunk by 1600/1728: CSS (500,390) is (1000,780) on the screenshot.
      const big = await cropDetectedCard({ x: 100, y: 0, w: 800, h: 780 }, SHOT, [], { viewportWidth: 1000, shotWidth: 1000, createCanvas: cropFactory().createCanvas, click: [500, 390] });
      const s = 1600 / 1728;
      const r3 = (v: number) => Math.round(v * 1000) / 1000;
      expect(big.crop.click).toEqual([r3(864 * s), r3(780 * s)]);
    });

    it("clamps it into the crop: a click on the hit area's rim past a small card's crop still counts (click-stack-review.md M1)", async () => {
      // A 20×28 CSS px card at (200,150), 40×56 on the screenshot: its crop (4% out) is (398,297), 44×62.
      const small = (click: [number, number]) =>
        cropDetectedCard({ x: 400, y: 300, w: 40, h: 56 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas, click });
      // 2.5 CSS px left of its edge (on its 3 px outline): x = -3 in the crop, clamped to 0.
      expect((await small([197.5, 164])).crop.click).toEqual([0, 31]);
      // Past its bottom-right corner: (45, 61) in the crop, clamped to its width.
      expect((await small([221.5, 179])).crop.click).toEqual([44, 61]);
      // Inside, as it is.
      expect((await small([210, 164])).crop.click).toEqual([22, 31]);
    });

    it('sends none for a drag, nor for a card picked without one (the keyboard)', async () => {
      const drag = await cropSelection({ x: 200, y: 150, w: 100, h: 150 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas });
      expect('click' in drag.crop).toBe(false);
      const keyed = await cropDetectedCard({ x: 400, y: 300, w: 200, h: 300 }, SHOT, [], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas });
      expect('click' in keyed.crop).toBe(false);
    });
  });
});

// ---------- isEssentiallyBlack ----------
describe('isEssentiallyBlack', () => {
  const px = (n: number, rgb: [number, number, number]) => {
    const d = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) d.set([...rgb, 255], i * 4);
    return d;
  };

  it('is true for pure black and for black with compression noise', () => {
    expect(isEssentiallyBlack(px(1000, [0, 0, 0]))).toBe(true);
    expect(isEssentiallyBlack(px(1000, [14, 9, 18]))).toBe(true);
  });

  it('is false for a dark but real image or a mid-grey one', () => {
    const d = px(1000, [0, 0, 0]);
    for (let i = 0; i < 50; i++) d.set([200, 180, 90, 255], i * 4); // 5% bright pixels
    expect(isEssentiallyBlack(d)).toBe(false);
    expect(isEssentiallyBlack(px(1000, [128, 128, 128]))).toBe(false);
  });
});

// ---------- grabVideoFrames ----------
describe('grabVideoFrames', () => {
  function addVideo(o: { w: number; h: number; t: number; rect: [number, number, number, number]; readyState?: number }) {
    const v = document.createElement('video');
    Object.defineProperty(v, 'readyState', { value: o.readyState ?? 4 });
    Object.defineProperty(v, 'videoWidth', { value: o.w });
    Object.defineProperty(v, 'videoHeight', { value: o.h });
    Object.defineProperty(v, 'currentTime', { value: o.t });
    const [x, y, w, h] = o.rect;
    v.getBoundingClientRect = () =>
      ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON() {} }) as DOMRect;
    document.body.append(v);
    return v;
  }

  it('draws every visible video with a frame at native size and notes whether it is readable', () => {
    const main = addVideo({ w: 1920, h: 1080, t: 12.5, rect: [0, 0, 1000, 800] });
    addVideo({ w: 1280, h: 720, t: 3, rect: [0, window.innerHeight + 100, 640, 360] }); // scrolled out of view
    addVideo({ w: 0, h: 0, t: 0, rect: [0, 0, 300, 200] }); // no frame yet
    const crossOrigin = addVideo({ w: 640, h: 360, t: 7, rect: [100, 100, 320, 180] });

    const made: FakeCanvas[] = [];
    const grabs = grabVideoFrames({
      createCanvas: (w, h) => {
        const c = fakeCanvas(w, h, { tainted: w === 640 });
        made.push(c);
        return c;
      },
    });

    expect(grabs).toHaveLength(2);
    expect(grabs[0]).toMatchObject({
      currentTime: 12.5,
      videoWidth: 1920,
      videoHeight: 1080,
      contentBox: { x: 0, y: 118.75, w: 1000, h: 562.5 },
      readable: true,
    });
    expect(made[0].draws[0]).toEqual([main, 0, 0, 1920, 1080]);
    expect(grabs[1]).toMatchObject({ videoWidth: 640, readable: false, contentBox: { x: 100, y: 100, w: 320, h: 180 } });
    expect(made[1].draws[0][0]).toBe(crossOrigin);
  });
});

describe('grabVideoFrames without a decoded frame', () => {
  it('treats a video that has metadata but no current frame as unreadable (no false "blocks screenshots")', () => {
    const v = document.createElement('video');
    Object.defineProperty(v, 'readyState', { value: 1 }); // HAVE_METADATA
    Object.defineProperty(v, 'videoWidth', { value: 1920 });
    Object.defineProperty(v, 'videoHeight', { value: 1080 });
    v.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, toJSON() {} }) as DOMRect;
    document.body.append(v);
    const made: FakeCanvas[] = [];
    const grabs = grabVideoFrames({ createCanvas: (w, h) => (made.push(fakeCanvas(w, h)), made[made.length - 1]) });
    expect(grabs).toHaveLength(1);
    expect(grabs[0].readable).toBe(false);
    expect(grabs[0].canvas).toBeNull();
    expect(made).toHaveLength(0); // nothing drawn
  });
});

// ---------- decodeScreenshot ----------
describe('decodeScreenshot', () => {
  it('decodes the data URL locally (no fetch, so no page CSP applies)', async () => {
    const seen: Blob[] = [];
    vi.stubGlobal('createImageBitmap', async (b: Blob) => {
      seen.push(b);
      return { width: 1, height: 1 };
    });
    await decodeScreenshot('data:image/png;base64,AAEC');
    expect(seen[0].type).toBe('image/png');
    expect([...new Uint8Array(await seen[0].arrayBuffer())]).toEqual([0, 1, 2]);
  });
});

// ---------- full resolution: the frame the detector also sees (background/frame-detect.ts) ----------
describe('frameForDetection', () => {
  /** A readable 1080p frame whose picture is `box` (CSS px). */
  const grab = (box: { x: number; y: number; w: number; h: number }, size: [number, number] = [1920, 1080], readable = true): VideoFrameGrab => ({
    canvas: readable ? fakeCanvas(size[0], size[1]) : null,
    currentTime: 3,
    videoWidth: size[0],
    videoHeight: size[1],
    contentBox: box,
    readable,
  });
  // The user's page (overnight-p6-T3.md): 1728x1000 CSS px at devicePixelRatio 2, the player's picture 1205x678.
  const PAGE = { w: 1728, h: 1000, dpr: 2 };
  const PLAYER = { x: 16, y: 68, w: 1205, h: 678 };

  it("takes a 1080p frame on the user's page: the detector sees the picture 1.8x wider in it", () => {
    const g = grab(PLAYER);
    expect(frameForDetection([g], PAGE)).toBe(g);
  });

  it('takes a 720p frame too (1.4x), but not a 480p one, which gives the detector nothing the screenshot lacks', () => {
    expect(frameForDetection([grab(PLAYER, [1280, 720])], PAGE)).toBeDefined();
    expect(frameForDetection([grab(PLAYER, [854, 480])], PAGE)).toBeUndefined();
  });

  it('takes a full-screen 1080p frame on a 1080p display (the screenshot is shrunk to 1280, the frame to 1600)', () => {
    expect(frameForDetection([grab({ x: 0, y: 0, w: 1920, h: 1080 })], { w: 1920, h: 1080, dpr: 1 })).toBeDefined();
  });

  it('takes none when the screenshot already shows the detector the whole frame, or the video is unreadable', () => {
    // A 720p video full screen on a 1280x720 display at devicePixelRatio 1: the screenshot is the frame.
    expect(frameForDetection([grab({ x: 0, y: 0, w: 1280, h: 720 }, [1280, 720])], { w: 1280, h: 720, dpr: 1 })).toBeUndefined();
    expect(frameForDetection([grab(PLAYER, [1920, 1080], false)], PAGE)).toBeUndefined();
    expect(frameForDetection([], PAGE)).toBeUndefined();
  });

  it('picks the readable video with the most picture in view', () => {
    const preview = grab({ x: 1300, y: 100, w: 400, h: 225 });
    const main = grab(PLAYER);
    const scrolledAway = grab({ x: 0, y: 2000, w: 1600, h: 900 });
    expect(frameForDetection([preview, scrolledAway, main], PAGE)).toBe(main);
  });
});

describe('encodeFrame', () => {
  it('hands over the native frame as a JPEG, with its size, the picture box and the viewport width', () => {
    const g = videoGrab(true);
    const toDataURL = vi.spyOn(g.canvas, 'toDataURL');
    const f = encodeFrame(g, { w: 1000, h: 800 });
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', FRAME_JPEG_QUALITY);
    expect(f).toEqual({ dataUrl: 'data:image/jpeg;base64,FAKE-1920x1080', width: 1920, height: 1080, box: { x: 0, y: 118.75, w: 1000, h: 562.5 }, viewportWidth: 1000 });
  });

  it('honours maxSide and quality', () => {
    const { made, createCanvas } = cropFactory();
    const f = encodeFrame(videoGrab(true), { w: 1000, h: 800 }, createCanvas, { maxSide: 1280, quality: 0.85 });
    expect(f.width).toBe(1280);
    expect(f.height).toBe(720);
    expect(made).toHaveLength(1);
    const toDataURL = vi.spyOn(made[0], 'toDataURL');
    encodeFrame(videoGrab(true), { w: 1000, h: 800 }, () => made[0], { maxSide: 1280, quality: 0.85 });
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', 0.85);
  });

  it('scales a 4K frame down to 1920 px first, and frees the copy', () => {
    const g: VideoFrameGrab = { ...videoGrab(true), canvas: fakeCanvas(3840, 2160), videoWidth: 3840, videoHeight: 2160 };
    const { made, createCanvas } = cropFactory();
    const f = encodeFrame(g, { w: 1000, h: 800 }, createCanvas);
    expect(f.width).toBe(1920);
    expect(f.height).toBe(1080);
    expect(f.dataUrl).toBe('data:image/jpeg;base64,FAKE-1920x1080');
    expect(made[0].draws[0]).toEqual([g.canvas, 0, 0, 3840, 2160, 0, 0, 1920, 1080]);
    expect(made[0].width).toBe(0);
  });

  it('object-fit: cover: hands over only the part of the picture the element shows, with that part\'s box', () => {
    // A 1920x1080 picture covering a 600x600 element at (100, 100): 1066.67x600 CSS px, centred, so 233.33 px cut off each side.
    const g: VideoFrameGrab = { ...videoGrab(true), contentBox: { x: -400 / 3, y: 100, w: 3200 / 3, h: 600 }, elementBox: { x: 100, y: 100, w: 600, h: 600 } };
    const { made, createCanvas } = cropFactory();
    const f = encodeFrame(g, { w: 1000, h: 800 }, createCanvas);
    // video px per CSS px: 1.8; the element's left edge is video x 420, its right edge 1500
    expect(made[0].draws[0]).toEqual([g.canvas, 420, 0, 1080, 1080, 0, 0, 1080, 1080]);
    expect([f.width, f.height]).toEqual([1080, 1080]);
    expect(f.box.x).toBeCloseTo(100, 4);
    expect(f.box.w).toBeCloseTo(600, 4);
    expect(f.box).toMatchObject({ y: 100, h: 600 });
  });

  it('a picture partly scrolled out of view: hands over its visible part only, and throws when none is in view', () => {
    const g: VideoFrameGrab = { ...videoGrab(true), contentBox: { x: 0, y: -281.25, w: 1000, h: 562.5 }, elementBox: { x: 0, y: -281.25, w: 1000, h: 562.5 } };
    const { made, createCanvas } = cropFactory();
    const f = encodeFrame(g, { w: 1000, h: 800 }, createCanvas);
    expect(made[0].draws[0]).toEqual([g.canvas, 0, 540, 1920, 540, 0, 0, 1920, 540]);
    expect(f.box).toEqual({ x: 0, y: 0, w: 1000, h: 281.25 });
    const away: VideoFrameGrab = { ...g, contentBox: { x: 0, y: 900, w: 1000, h: 562.5 }, elementBox: { x: 0, y: 900, w: 1000, h: 562.5 } };
    expect(() => encodeFrame(away, { w: 1000, h: 800 })).toThrow();
    expect(frameForDetection([away], { w: 1000, h: 800, dpr: 2 })).toBeUndefined();
  });

  it('throws for a grab without pixels', () => {
    expect(() => encodeFrame({ ...videoGrab(false), canvas: null }, { w: 1000, h: 800 })).toThrow();
  });
});

describe("a card found on the frame: clicking its outline crops exactly the frame's card (the click's re-detect and the drag guard read these corners)", () => {
  it('maps frame px -> screenshot px (frame-detect.ts) -> back into the same frame px (cropDetectedCard)', async () => {
    // The 1000x800 CSS px page at devicePixelRatio 2 (SHOT, 2000x1600), the 1920x1080 picture letterboxed in it (videoGrab).
    const g = videoGrab(true);
    const framePts: [number, number][] = [
      [1000, 500],
      [1040, 505],
      [1035, 560],
      [995, 555],
    ];
    const frame = encodeFrame(g, { w: 1000, h: 800 });
    const onShot = frameBoxToShot({ cx: 1017.5, cy: 530, w: 40, h: 56, angle: 0.1, conf: 0.6, kind: 'face-up', pts: framePts }, frame, SHOT.width);
    const xs = onShot.pts.map(([x]) => x);
    const ys = onShot.pts.map(([, y]) => y);
    const shotRect = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    const out = await cropDetectedCard(shotRect, SHOT, [g], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas, shotPts: onShot.pts });
    expect(out.crop.source).toBe('video');
    // The card's bounds in the frame are (995,500)..(1040,560): with the 12% click margin (5.4, 7.2), the crop is cut from (989,492).
    expect(out.crop.outline).toEqual(framePts.map(([x, y]) => [x - 989, y - 492]));
  });

  it('and so with object-fit: cover, where the frame handed over is the element\'s part of the picture', async () => {
    const g: VideoFrameGrab = { ...videoGrab(true), contentBox: { x: -400 / 3, y: 100, w: 3200 / 3, h: 600 }, elementBox: { x: 100, y: 100, w: 600, h: 600 } };
    const frame = encodeFrame(g, { w: 1000, h: 800 }, cropFactory().createCanvas);
    // A card at (500..540, 400..456) in the handed-over frame is at (920..960, 400..456) in the native one.
    const pts: [number, number][] = [
      [500, 400],
      [540, 400],
      [540, 456],
      [500, 456],
    ];
    const onShot = frameBoxToShot({ cx: 520, cy: 428, w: 40, h: 56, angle: 0, conf: 0.6, kind: 'face-up', pts }, frame, SHOT.width);
    const xs = onShot.pts.map(([x]) => x);
    const ys = onShot.pts.map(([, y]) => y);
    const shotRect = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    const out = await cropDetectedCard(shotRect, SHOT, [g], { viewportWidth: 1000, createCanvas: cropFactory().createCanvas, shotPts: onShot.pts });
    expect(out.crop.source).toBe('video');
    // native corners (920,400)..(960,456); the 12% click margin (4.8, 6.7) puts the crop's origin at (915, 393)
    out.crop.outline!.forEach(([x, y], i) => {
      expect(x).toBeCloseTo(pts[i][0] + 420 - 915, 2);
      expect(y).toBeCloseTo(pts[i][1] - 393, 2);
    });
  });
});
