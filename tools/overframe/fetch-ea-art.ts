// Maps the extended-art prints (data/overframe/ea-prints.json, from list-ea-prints.ts) to YGOPRODeck ids and
// ygoresources cids, finds which Konami artwork is the extended art, and downloads its render:
//   data/overframe/art/<ygoprodeck-id>.png         the extended-art render (Konami's Neuron render, 256x372: the whole
//                                                  card, art full-bleed, name bar / stars / attribute / empty text box
//                                                  drawn over it; NOT an art crop)
//   data/overframe/art-normal/<id>.png             the normal-frame render of the same card, for comparison
//   data/overframe/art-all/<cid>_<artId>.png       every artwork fetched while deciding
//   data/overframe/ea-cards.json                   one record per card (tools/overframe/lib.ts EaCard)
//
// Which artwork is the extended art (artwork id 2 usually, but VERIFIED per card): Konami's renders are whole cards, so
// an extended art is the render whose frame margins hold picture instead of the flat frame colour. Each artwork's
// "border activity" is the mean gradient energy in the frame margins (the strips left and right of the art window and
// the band between the art window and the text box, where a normal frame is a plain texture); the extended art is the
// artwork with the highest activity, provided it clears a floor and beats the others by a margin. As a cross-check
// every artwork is also compared with the card's YGOPRODeck render (images.ygoprodeck.com/images/cards/<id>.jpg, the
// normal print): the extended art is expected to be the one furthest from it. Both numbers are kept in `evidence`.
// Cards with a single artwork have no extended art yet (missing: "one artwork only").
//
// Rules followed: ygoresources artworks-index README option 1 (single renders on demand, paths from manifest.json,
// never guessed); one request a second across all hosts; identifying User-Agent; everything cached under
// data/overframe/raw/ so a re-run makes no request. Never Yugipedia images (D-OF1).
//
// Usage: npx tsx tools/overframe/fetch-ea-art.ts [--refresh-manifest] [--only <name substring>]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { ArtworksManifest, ManifestArtwork } from '../lib/alt-artworks';
import { isRushArtwork } from '../lib/alt-artworks';
import {
  ART_ALL_DIR,
  ART_DIR,
  ART_NORMAL_DIR,
  ARTWORKS_MANIFEST,
  CARDS_FILE,
  CARDS_JSON,
  fetchBytes,
  fetchJson,
  HttpError,
  nameKey,
  PRINTS_FILE,
  readJson,
  ROOT,
  writeJson,
  YGOPRODECK_CARD,
  YGORESOURCES_NAMES,
  type EaCard,
  type EaPrint,
} from './lib';

const refreshManifest = process.argv.includes('--refresh-manifest');
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? process.argv[onlyIdx + 1].toLowerCase() : undefined;

interface LocalCard {
  id: number;
  name: string;
  konamiId?: number;
  imageIds: number[];
}

// Render geometry (256x372 Neuron renders; measured in tools/overframe/measure-ea-layout.ts). The frame margins where a
// normal card shows only the frame texture and an extended art shows picture.
const W = 256;
const H = 372;
const MARGINS: { left: number; top: number; width: number; height: number }[] = [
  { left: 4, top: 70, width: 20, height: 190 }, // left strip beside the art window
  { left: 232, top: 70, width: 20, height: 190 }, // right strip beside the art window
  { left: 24, top: 262, width: 208, height: 14 }, // band between the art window and the text box
];

/**
 * Two measures of the frame margins. `border`: mean gradient energy (0..255 scale) of the grey image; a frame texture
 * scores 10-25 (Synchro and Pendulum frames the most), picture 20-50. `chroma`: the standard deviation of the colour
 * (R-G, B-G) over the margins; a frame is one hue (low), picture is many (high).
 */
async function marginStats(png: Buffer): Promise<{ border: number; chroma: number }> {
  const { data, info } = await sharp(png).resize(W, H, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const grey = (i: number) => (data[i * ch] * 299 + data[i * ch + 1] * 587 + data[i * ch + 2] * 114) / 1000;
  let sum = 0;
  let n = 0;
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  for (const m of MARGINS)
    for (let y = m.top; y < m.top + m.height - 1; y++)
      for (let x = m.left; x < m.left + m.width - 1; x++) {
        const i = y * info.width + x;
        sum += Math.abs(grey(i) - grey(i + 1)) + Math.abs(grey(i) - grey(i + info.width));
        const a = data[i * ch] - data[i * ch + 1];
        const b = data[i * ch + 2] - data[i * ch + 1];
        sa += a;
        sb += b;
        saa += a * a;
        sbb += b * b;
        n++;
      }
  const va = saa / n - (sa / n) ** 2;
  const vb = sbb / n - (sb / n) ** 2;
  return { border: sum / n, chroma: Math.sqrt(Math.max(0, va) + Math.max(0, vb)) };
}

/** Mean absolute difference (0..255) between two card images at 32x46 greyscale. */
async function distance(a: Buffer, b: Buffer): Promise<number> {
  const small = (buf: Buffer) => sharp(buf).resize(32, 46, { fit: 'fill' }).greyscale().blur(0.6).raw().toBuffer();
  const [x, y] = await Promise.all([small(a), small(b)]);
  let s = 0;
  for (let i = 0; i < x.length; i++) s += Math.abs(x[i] - y[i]);
  return s / x.length;
}

const renderUrl = (a: ManifestArtwork) => {
  // Prefer the clean English Neuron render; otherwise bestArt (another language's Neuron render, or a database copy).
  const en = (a.idx?.en ?? []).find((s) => s.source === 'neuron_high')?.path;
  const p = en ?? a.bestArt;
  if (!p) return undefined;
  return p.startsWith('//') ? `https:${p}` : p.startsWith('http') ? p : `https://artworks.ygoresources.com${p.startsWith('/') ? '' : '/'}${p}`;
};
const sourceOf = (a: ManifestArtwork, url: string) => Object.values(a.idx ?? {}).flat().find((s) => url.endsWith(s.path.replace(/^\/\//, '')))?.source ?? '?';

async function main() {
  const prints = readJson<EaPrint[]>(PRINTS_FILE);
  const local = readJson<{ cards: LocalCard[] }>(CARDS_JSON).cards;
  const localByKey = new Map<string, LocalCard[]>();
  for (const c of local) {
    const k = nameKey(c.name);
    localByKey.set(k, [...(localByKey.get(k) ?? []), c]);
  }
  const names = await fetchJson<Record<string, number[]>>(YGORESOURCES_NAMES, { cache: 'ygoresources/name-en.json' });
  const cidByKey = new Map<string, number[]>();
  for (const [n, cids] of Object.entries(names)) cidByKey.set(nameKey(n), cids);
  const manifest = await fetchJson<ArtworksManifest>(ARTWORKS_MANIFEST, { cache: 'ygoresources/manifest.json', refresh: refreshManifest });

  // Prints -> cards (by name).
  const byName = new Map<string, EaPrint[]>();
  for (const p of prints) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);

  const cards: EaCard[] = [];
  for (const [name, ps] of byName) {
    if (only && !name.toLowerCase().includes(only)) continue;
    const key = nameKey(name);
    const locals = localByKey.get(key) ?? [];
    const id = locals.length === 1 ? locals[0].id : locals.length > 1 ? Math.min(...locals.map((c) => c.id)) : null;
    const cids = cidByKey.get(key) ?? [];
    const konami = locals[0]?.konamiId;
    const cid = cids.length === 1 ? cids[0] : cids.length > 1 ? (konami && cids.includes(konami) ? konami : cids[0]) : (konami ?? null);
    const card: EaCard = {
      id,
      name,
      cid,
      artId: null,
      sets: ps.map((p) => ({ code: p.code, region: p.region, rarity: p.rarity, set: p.set, releaseDate: p.releaseDate })),
      released: ps.some((p) => p.released),
      releasedTcg: ps.some((p) => p.region === 'TCG' && p.released),
    };
    cards.push(card);
    // No id in the local cards.json (a card newer than the snapshot) is noted but doesn't stop the art: the file is
    // then named by cid (data/overframe/art/cid<cid>.png) until the cards.json refresh gives it an id.
    const problems: string[] = [];
    if (id === null) problems.push('not in extension/data/cards.json');
    if (cid === null) problems.push('not in the ygoresources name index');
    const arts = cid === null ? undefined : manifest.cards[String(cid)];
    if (cid !== null && !arts) problems.push(`cid ${cid} not in the artworks manifest`);
    if (problems.length) {
      card.missing = problems.join('; ');
      if (!arts) {
        console.log(`- ${name}: ${card.missing}`);
        continue;
      }
      console.log(`  ${name}: ${card.missing} (art fetched by cid)`);
    }
    const candidates = Object.entries(arts!).filter(([, a]) => !isRushArtwork(a));
    if (candidates.length < 2) {
      card.missing = 'one artwork only (no extended art render yet)';
      console.log(`- ${name}: ${card.missing}`);
      continue;
    }

    // The YGOPRODeck render of the normal print, when the card has an id (upcoming cards may 404).
    let ygo: Buffer | undefined;
    if (id !== null) {
      try {
        ygo = await fetchBytes(YGOPRODECK_CARD(id), { cache: `ygoprodeck/${id}.jpg` });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        console.log(`  ${name}: YGOPRODeck render ${err.status}`);
      }
    }

    // Every artwork: fetch (cached), score.
    const evidence: NonNullable<EaCard['evidence']> = {};
    const renders = new Map<string, Buffer>();
    for (const [artId, a] of candidates) {
      const url = renderUrl(a);
      if (!url) continue;
      let png: Buffer;
      try {
        png = await fetchBytes(url, { cache: `artworks/${cid}_${artId}.png` });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        console.log(`  ${name}: artwork ${artId} ${err.status} (${url})`);
        continue;
      }
      renders.set(artId, png);
      mkdirSync(ART_ALL_DIR, { recursive: true });
      writeFileSync(path.join(ART_ALL_DIR, `${cid}_${artId}.png`), png);
      const stats = await marginStats(png);
      evidence[artId] = {
        border: +stats.border.toFixed(2),
        chroma: +stats.chroma.toFixed(2),
        vsYgoprodeck: ygo ? +(await distance(png, ygo)).toFixed(2) : null,
        source: sourceOf(a, url),
      };
    }
    card.evidence = evidence;
    // The decision. Candidate: the artwork with the highest combined score of margin energy and distance to the
    // YGOPRODeck normal render (each relative to the card's maximum). Accepted when its margins are picture rather
    // than frame: energy above the floor and 15% ahead of the runner-up; or, when the energies are close (Pendulum and
    // Link frames have busy margins of their own), when it is clearly further from the YGOPRODeck render (1.5x) and
    // still above the floor. `chroma` is recorded for review only: the margins include the card's outer border, which
    // is colourful on every render, so it proved uninformative. Flat margins everywhere (all below the floor) mean the
    // extended art is not in Konami's renders yet (an alternate artwork of an upcoming print).
    const entries = Object.entries(evidence);
    if (entries.length < 2) {
      card.missing = 'fewer than two artwork renders fetched';
      console.log(`- ${name}: ${card.missing}`);
      continue;
    }
    const maxBorder = Math.max(...entries.map(([, v]) => v.border));
    const maxYgo = Math.max(...entries.map(([, v]) => v.vsYgoprodeck ?? 0));
    const score = (v: (typeof entries)[number][1]) => v.border / maxBorder + (v.vsYgoprodeck !== null && maxYgo > 0 ? v.vsYgoprodeck / maxYgo : 0);
    const ranked = entries.sort((a, b) => score(b[1]) - score(a[1]));
    const [best, second] = ranked;
    const FLOOR = 12;
    const byEnergy = best[1].border >= FLOOR && best[1].border >= second[1].border * 1.15;
    const byDistance =
      best[1].border >= FLOOR &&
      best[1].border >= second[1].border * 0.9 &&
      best[1].vsYgoprodeck !== null &&
      second[1].vsYgoprodeck !== null &&
      best[1].vsYgoprodeck >= second[1].vsYgoprodeck * 1.5;
    const summary = ranked.map(([k, v]) => `${k}: border ${v.border} ygo ${v.vsYgoprodeck ?? '-'}`).join(' | ');
    if (!byEnergy && !byDistance) {
      card.missing = `no artwork clearly extended (${summary})`;
      console.log(`- ${name}: ${card.missing}`);
      continue;
    }
    const votes = [byEnergy, byDistance];
    const artId = best[0];
    card.artId = artId;
    card.artUrl = renderUrl(arts![artId]);
    const png = renders.get(artId)!;
    const meta = await sharp(png).metadata();
    card.artSize = [meta.width ?? 0, meta.height ?? 0];
    // The normal artwork for comparison: the artwork closest to the YGOPRODeck render, else the lowest-numbered other one.
    const normal =
      ranked
        .filter(([k]) => k !== artId)
        .sort((a, b) => (a[1].vsYgoprodeck ?? 1e9) - (b[1].vsYgoprodeck ?? 1e9) || Number(a[0]) - Number(b[0]))[0]?.[0] ?? null;
    const fileId = id ?? `cid${cid}`;
    mkdirSync(ART_DIR, { recursive: true });
    mkdirSync(ART_NORMAL_DIR, { recursive: true });
    const artFile = path.join(ART_DIR, `${fileId}.png`);
    writeFileSync(artFile, png);
    card.artFile = path.relative(ROOT, artFile);
    if (normal) {
      const nf = path.join(ART_NORMAL_DIR, `${fileId}.png`);
      writeFileSync(nf, renders.get(normal)!);
      card.normalArtFile = path.relative(ROOT, nf);
    }
    const flag = artId !== '2' ? ` (artId ${artId}, not 2)` : '';
    console.log(`+ ${name}: art ${artId}${flag} by ${votes[0] ? 'energy' : 'distance'} (${summary})`);
  }

  writeJson(CARDS_FILE, cards);
  const found = cards.filter((c) => c.artId);
  console.log(`\n${cards.length} cards, ${found.length} with an extended-art render, ${cards.filter((c) => c.missing).length} missing -> ${CARDS_FILE}`);
  console.log(`art files: ${existsSync(ART_DIR) ? ART_DIR : '(none)'}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
