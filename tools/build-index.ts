// Builds the artwork-embedding index for one model:
//   data/artworks/<imageId>.jpg (+ data/card-back.jpg) → extension/data/index-<model>.bin/.meta.json
//
// Usage: npx tsx tools/build-index.ts --model <id> [--limit N] [--threads N] [--out-dir DIR] [--ea FILE | --no-ea]
//   --out-dir  write somewhere other than extension/data (e.g. for experiments)
//   --ea       the extended-art list to add faces from (default data/overframe/ea-cards.json when it exists);
//   --no-ea    leave the extended-art faces out
// It builds YGOPRODeck's artworks, the card back, then one extended-art face per EA card (tools/lib/ea-artworks.ts,
// entries tagged print 'ea'). When the index it overwrites also holds the artworks YGOPRODeck lacks (Konami's
// renders, tools/add-alt-artworks.ts), it warns, before and after, with the command that adds them back.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dropPlaceholders } from '../src/offscreen/placeholder-art';
import { isAltArtwork } from '../src/shared/alt-artwork';
import type { IndexEntry, IndexMeta } from '../src/shared/index-format';
import { DEFAULT_MODEL_ID, getModel } from '../src/shared/models';
import type { RGBAImage } from '../src/shared/preprocess';
import { CARD_BACK_ID, type CardRecord } from '../src/shared/types';
import { listArtworks } from './lib/artworks';
import { cutFaceArtBox, EA_CARDS_FILE, EA_VIA, listExtendedArt, type EaCardRecord } from './lib/ea-artworks';
import { loadRGBA } from './lib/image';
import { buildIndexArtefacts } from './lib/index-builder';
import { createNodeEmbedder } from './lib/ort-node';

const root = path.resolve(import.meta.dirname, '..');
const CARDS = path.join(root, 'extension/data/cards.json');
const ARTWORKS = path.join(root, 'data/artworks');
const CARD_BACK = path.join(root, 'data/card-back.jpg');
const OUT_DIR = path.join(root, 'extension/data');
const CHUNK = 32;

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

interface Item {
  entry: IndexEntry;
  file: string;
  /** A whole-card face (an extended-art print): embed its art box, as the engine does a straightened card. */
  face?: boolean;
}

async function decode(items: Item[]): Promise<{ entry: IndexEntry; img: RGBAImage }[]> {
  const out = await Promise.all(
    items.map(async ({ entry, file, face }) => {
      try {
        const img = await loadRGBA(file);
        return { entry, img: face ? cutFaceArtBox(img) : img };
      } catch (err) {
        console.warn(`skipping ${path.relative(root, file)}: ${(err as Error).message}`);
        return undefined;
      }
    }),
  );
  return out.filter((x) => x !== undefined);
}

/** The warning for an overwritten index that held the artworks YGOPRODeck lacks; null when it held none. */
async function extrasWarning(dir: string, modelId: string): Promise<string | null> {
  const target = path.join(dir, `index-${modelId}.meta.json`);
  if (!existsSync(target)) return null;
  const meta = JSON.parse(await readFile(target, 'utf8')) as IndexMeta;
  const extras = meta.entries.filter((e) => isAltArtwork(e.imageId)).length;
  if (extras === 0) return null;
  const elsewhere = path.resolve(dir) !== path.resolve(OUT_DIR);
  const rel = path.relative(root, dir) || '.';
  return (
    `WARNING: ${path.relative(root, target)} holds ${extras} artworks YGOPRODeck lacks (from Konami's renders); this rebuild ` +
    `drops them. Add them back afterwards (needs the renders in data/alt-artworks, docs/DEVELOPMENT.md "Data"):\n` +
    `  npx tsx tools/add-alt-artworks.ts --models ${modelId}${elsewhere ? ` --in-dir ${rel}` : ''}` +
    (elsewhere && modelId !== DEFAULT_MODEL_ID
      ? `\n  (it decides with ${DEFAULT_MODEL_ID}'s index, which must be in ${rel} too; or add --decide-with ${modelId})`
      : '')
  );
}

async function main() {
  const spec = getModel(arg('--model') ?? DEFAULT_MODEL_ID);
  const dir = path.resolve(arg('--out-dir') ?? OUT_DIR);
  const warning = await extrasWarning(dir, spec.id);
  if (warning) console.warn(warning);
  const { dbVersion, cards } = JSON.parse(await readFile(CARDS, 'utf8')) as { dbVersion: string; cards: CardRecord[] };
  const refs = listArtworks(cards);
  let items: Item[] = refs
    .map((a) => ({ entry: { imageId: a.imageId, cardId: a.cardId }, file: path.join(ARTWORKS, `${a.imageId}.jpg`) }))
    .filter((it) => existsSync(it.file));
  const missing = refs.length - items.length;
  const limit = Number(arg('--limit') ?? 0);
  if (limit > 0) items = items.slice(0, limit);
  if (existsSync(CARD_BACK)) items.push({ entry: { imageId: CARD_BACK_ID, cardId: CARD_BACK_ID }, file: CARD_BACK });
  else console.warn('data/card-back.jpg not found: building without the card back (face-down) entry');
  // The extended-art faces, after the card back: a build without them is a prefix of one with them.
  const eaFile = process.argv.includes('--no-ea') ? undefined : path.resolve(root, arg('--ea') ?? EA_CARDS_FILE);
  let eaCount = 0;
  if (eaFile && existsSync(eaFile)) {
    const records = JSON.parse(await readFile(eaFile, 'utf8')) as EaCardRecord[];
    const ea = listExtendedArt(records, cards, root);
    for (const it of ea.items) items.push({ entry: it.entry, file: it.file, face: true });
    eaCount = ea.items.length;
    console.log(`extended art: ${ea.items.length} faces from ${path.relative(root, eaFile)} (${ea.skipped.length} records skipped)`);
    for (const s of ea.skipped) console.log(`  - ${s.name}: ${s.reason}`);
  } else if (eaFile) {
    console.warn(`${path.relative(root, eaFile)} not found: building without extended-art faces (tools/overframe/fetch-ea-art.ts makes it)`);
  }
  console.log(
    `${spec.id}: embedding ${items.length} images (${missing} of ${refs.length} artworks not downloaded), ` +
      `batches of ${spec.maxBatch ?? 16}`,
  );

  const embedder = await createNodeEmbedder(spec, { threads: Number(arg('--threads') ?? 0) || undefined });
  const entries: IndexEntry[] = [];
  const vectors: Float32Array[] = [];
  const t0 = performance.now();
  let pending = decode(items.slice(0, CHUNK));
  for (let start = 0; start < items.length; start += CHUNK) {
    const batch = await pending;
    if (start + CHUNK < items.length) pending = decode(items.slice(start + CHUNK, start + 2 * CHUNK));
    const vecs = await embedder.embed(batch.map((b) => b.img));
    batch.forEach((b, i) => {
      entries.push(b.entry);
      vectors.push(vecs[i]);
    });
    const done = start + batch.length;
    if (Math.floor(done / 1000) > Math.floor(start / 1000) || done === items.length) {
      const secs = (performance.now() - t0) / 1000;
      console.log(
        `  ${done}/${items.length} · ${((secs * 1000) / done).toFixed(1)} ms/image · ` +
          `ETA ${(((items.length - done) * secs) / done / 60).toFixed(1)} min`,
      );
    }
  }
  await embedder.release();

  // YGOPRODeck serves the card back as the artwork of a card whose art isn't uploaded yet: leave
  // those out (src/offscreen/placeholder-art.ts), so that a face-down card can't read as one of
  // them and the self-updating index fetches their real art once it is up.
  const kept = dropPlaceholders(entries, vectors);
  if (!entries.some((e) => e.cardId === CARD_BACK_ID)) console.warn('no card back to compare with: card-back placeholder artworks are not left out');
  for (const e of kept.dropped) console.warn(`left out artwork ${e.imageId} (card ${e.cardId}): it is the card back, a placeholder`);

  const { bin, metaJson } = buildIndexArtefacts(kept.entries, kept.vectors, {
    modelId: spec.id,
    dbVersion,
    ...(eaCount > 0 ? { extendedArt: { source: 'konami', via: EA_VIA } } : {}),
  });
  const out = { bin: path.join(dir, `index-${spec.id}.bin`), meta: path.join(dir, `index-${spec.id}.meta.json`) };
  await mkdir(dir, { recursive: true });
  await writeFile(out.bin, bin);
  await writeFile(out.meta, metaJson);
  console.log(
    `${spec.id}: wrote ${path.relative(root, out.bin)} (${(bin.byteLength / 1e6).toFixed(2)} MB, ${kept.entries.length} vectors × ${vectors[0].length}` +
      `${eaCount > 0 ? `, ${kept.entries.filter((e) => e.print === 'ea').length} of them extended-art faces` : ''}) ` +
      `and ${path.relative(root, out.meta)} (${(Buffer.byteLength(metaJson) / 1e6).toFixed(2)} MB), ` +
      `database ${dbVersion}, ${((performance.now() - t0) / 60000).toFixed(1)} min`,
  );
  if (warning) console.warn(warning);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
