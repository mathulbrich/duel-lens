// Measures, on Konami's 256x372 Neuron renders, where the extended-art card keeps the normal card's overlays: for a
// few cards, the normal render (art 1) and the extended-art render (art 2) are compared pixel by pixel, and the frame
// geometry (art window, text box, name bar) is read off the normal render's edge profiles. Output: numbers on stdout
// for the report, and data/overframe/layout/<cid>-{diff,montage}.png to look at (left: normal, middle: extended art,
// right: |difference|, with the measured boxes drawn). Reads the renders fetch-ea-art.ts cached; no request.
//
// Usage: npx tsx tools/overframe/measure-ea-layout.ts [cid:artNormal:artEa ...]   (default: three monsters and a spell)
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { DATA, RAW } from './lib';

const W = 256;
const H = 372;
const OUT = path.join(DATA, 'layout');
const DEFAULT = ['22976:1:2', '14952:1:2', '22690:1:2', '7445:1:2']; // Magician of Dark Chaos, Red-Eyes Dark Dragoon, DM the Pharaoh's Servant, Super Polymerization

type Grey = { data: Buffer; width: number; height: number };

async function grey(file: string): Promise<Grey> {
  const { data, info } = await sharp(file).resize(W, H, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const px = (g: Grey, x: number, y: number) => g.data[y * g.width + x];

/** Row (axis 'y') or column (axis 'x') profile of gradient energy across the given span of the other axis. */
function profile(g: Grey, axis: 'x' | 'y', from: number, to: number): number[] {
  const n = axis === 'x' ? g.width : g.height;
  const out = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++)
    for (let j = from; j < to; j++) {
      const a = axis === 'x' ? px(g, i, j) : px(g, j, i);
      const b = axis === 'x' ? px(g, i - 1, j) : px(g, j, i - 1);
      out[i] += Math.abs(a - b);
    }
  return out.map((v) => v / (to - from));
}

/** Local maxima above a threshold, strongest first, at least `gap` apart. */
function peaks(p: number[], threshold: number, gap = 4): number[] {
  const idx = p.map((v, i) => [v, i] as const).filter(([v, i]) => v >= threshold && v >= (p[i - 1] ?? 0) && v >= (p[i + 1] ?? 0)).sort((a, b) => b[0] - a[0]);
  const out: number[] = [];
  for (const [, i] of idx) if (out.every((o) => Math.abs(o - i) >= gap)) out.push(i);
  return out.sort((a, b) => a - b);
}

/** Share of pixels in a box where the two renders agree within `tol` grey levels, and the mean absolute difference. */
function agreement(a: Grey, b: Grey, box: [number, number, number, number], tol = 12) {
  const [x0, y0, x1, y1] = box;
  let same = 0;
  let n = 0;
  let sum = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const d = Math.abs(px(a, x, y) - px(b, x, y));
      sum += d;
      if (d <= tol) same++;
      n++;
    }
  return { same: +(same / n).toFixed(2), mad: +(sum / n).toFixed(1) };
}

function meanIn(g: Grey, box: [number, number, number, number]) {
  const [x0, y0, x1, y1] = box;
  let s = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) (s += px(g, x, y)), n++;
  return s / n;
}

async function measure(spec: string) {
  const [cid, an, ae] = spec.split(':');
  const nf = path.join(RAW, 'artworks', `${cid}_${an}.png`);
  const ef = path.join(RAW, 'artworks', `${cid}_${ae}.png`);
  if (!existsSync(nf) || !existsSync(ef)) {
    console.log(`${cid}: renders not cached (${nf}, ${ef}); run fetch-ea-art.ts first`);
    return;
  }
  const n = await grey(nf);
  const e = await grey(ef);

  // Frame geometry from the normal render: each frame edge is the strongest straight edge inside a window where it is
  // known to lie (a full-width straight edge beats the picture's own edges once averaged over 170+ columns).
  const cols = profile(n, 'x', 110, 240);
  const rows = profile(n, 'y', 40, 216);
  const strongest = (p: number[], from: number, to: number) => {
    let best = from;
    for (let i = from; i < to; i++) if (p[i] > p[best]) best = i;
    return best;
  };
  console.log(`\n== cid ${cid} (normal art ${an}, extended art ${ae})`);
  console.log(`column edge peaks (x): ${peaks(cols, 18).join(' ')}`);
  console.log(`row edge peaks (y):    ${peaks(rows, 14).join(' ')}`);

  // Boxes (x0, y0, x1, y1) on the 256x372 render.
  const artX0 = strongest(cols, 14, 44);
  const artX1 = strongest(cols, 212, 244);
  const artY0 = strongest(rows, 52, 90);
  const artY1 = strongest(rows, 250, 285);
  const textY0 = strongest(rows, artY1 + 3, 300);
  const textY1 = strongest(rows, 338, 364);
  const nameY0 = strongest(rows, 4, 22);
  const nameY1 = strongest(rows, nameY0 + 8, 48);
  const art: [number, number, number, number] = [artX0, artY0, artX1, artY1];
  const text: [number, number, number, number] = [artX0 - 6, textY0, artX1 + 6, textY1];
  const name: [number, number, number, number] = [artX0 - 6, nameY0, artX1 + 6, nameY1];
  console.log(`art window   x ${artX0}-${artX1} (${artX1 - artX0} px = ${((artX1 - artX0) / W * 100).toFixed(1)}% of width), y ${artY0}-${artY1} (${artY1 - artY0} px)`);
  console.log(`text box     y ${textY0}-${textY1} (${((textY0 / H) * 100).toFixed(1)}%-${((textY1 / H) * 100).toFixed(1)}% of height)`);
  console.log(`name bar     y ${nameY0}-${nameY1}`);

  // Where the extended art keeps the normal card's pixels.
  const zones: Record<string, [number, number, number, number]> = {
    'outer border 0-4px': [0, 0, W, 4],
    'name bar (whole)': name,
    'name text area (left 3/4)': [name[0], name[1], Math.round(name[0] + (name[2] - name[0]) * 0.75), name[3]],
    'attribute icon (right end of name bar)': [name[2] - 24, name[1], name[2], name[3]],
    'star row': [name[0], name[3] + 2, name[2], name[3] + 20],
    'left margin beside art': [4, artY0, artX0, artY1],
    'right margin beside art': [artX1, artY0, W - 4, artY1],
    'art window': art,
    'band art->text box': [artX0, artY1, artX1, textY0],
    'text box': text,
    'ATK/DEF line (bottom of text box)': [text[0], text[3] - 16, text[2], text[3]],
    'copyright strip': [0, H - 12, W, H - 2],
  };
  for (const [k, box] of Object.entries(zones)) {
    const a = agreement(n, e, box);
    console.log(`  ${k.padEnd(40)} same ${(a.same * 100).toFixed(0).padStart(3)}%  mean|diff| ${a.mad}`);
  }
  // Text-box translucency: how much lighter the extended art is inside the text box than in the band just above it
  // (both are picture on the extended art; only the box has the white wash).
  const above = meanIn(e, [text[0] + 8, textY0 - 12, text[2] - 8, textY0 - 2]);
  const inside = meanIn(e, [text[0] + 8, textY0 + 6, text[2] - 8, text[3] - 18]);
  console.log(`  extended art mean grey: just above text box ${above.toFixed(0)}, inside text box ${inside.toFixed(0)} -> white wash alpha ~ ${Math.max(0, Math.min(1, (inside - above) / (255 - above))).toFixed(2)} (rough)`);

  // Pictures: montage normal | extended | diff with the boxes drawn.
  mkdirSync(OUT, { recursive: true });
  const diff = Buffer.alloc(W * H);
  for (let i = 0; i < diff.length; i++) diff[i] = Math.min(255, Math.abs(n.data[i] - e.data[i]) * 3);
  const rect = (b: [number, number, number, number], color: string) =>
    `<rect x="${b[0]}" y="${b[1]}" width="${b[2] - b[0]}" height="${b[3] - b[1]}" fill="none" stroke="${color}" stroke-width="1"/>`;
  const svg = Buffer.from(`<svg width="${W}" height="${H}">${rect(art, '#00ff00')}${rect(text, '#00ffff')}${rect(name, '#ffff00')}</svg>`);
  const scale = 3;
  const tiles = await Promise.all(
    [sharp(nf).resize(W, H, { fit: 'fill' }), sharp(ef).resize(W, H, { fit: 'fill' }), sharp(diff, { raw: { width: W, height: H, channels: 1 } })].map((s) =>
      s.composite([{ input: svg }]).png().resize(W * scale, H * scale, { kernel: 'nearest' }).toBuffer(),
    ),
  );
  await sharp({ create: { width: (W * scale + 8) * 3, height: H * scale, channels: 3, background: '#333' } })
    .composite(tiles.map((t, i) => ({ input: t, left: i * (W * scale + 8), top: 0 })))
    .png()
    .toFile(path.join(OUT, `${cid}-montage.png`));
  // The name bar and the text box of the extended art, 6x, to see how the text is drawn over the picture.
  await sharp(ef).extract({ left: 0, top: 0, width: W, height: 70 }).resize(W * 6, 70 * 6, { kernel: 'lanczos3' }).png().toFile(path.join(OUT, `${cid}-ea-top.png`));
  await sharp(ef).extract({ left: 0, top: 250, width: W, height: H - 250 }).resize(W * 6, (H - 250) * 6, { kernel: 'lanczos3' }).png().toFile(path.join(OUT, `${cid}-ea-bottom.png`));
  console.log(`  pictures: ${path.join(OUT, `${cid}-montage.png`)} (+ -ea-top.png, -ea-bottom.png)`);
}

async function main() {
  const specs = process.argv.slice(2).filter((a) => /^\d+:\d+:\d+$/.test(a));
  for (const s of specs.length ? specs : DEFAULT) await measure(s);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
