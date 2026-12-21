// The extended-art ("overframe") prints as index entries (overframe2 brief D-OF3: one extended-art vector per EA card,
// not a doubled index). tools/overframe/fetch-ea-art.ts lists them in data/overframe/ea-cards.json and saves each
// card's extended-art face (Konami's whole-card render of that print, 256x372) under data/overframe/art/.
//
// An extended-art print has its picture full-bleed under the name bar, stars and text box, so the index can't use a
// YGOPRODeck-style art crop of it: the entry is embedded from the face exactly as the engine embeds a straightened real
// card (src/offscreen/hypotheses.ts `quad`: the card's ART_BOX, then the model's preprocessing), so that a real EA
// card in a video matches its entry. The entry keeps the card's own first YGOPRODeck imageId (the popover shows the
// card) and is tagged print 'ea' (src/shared/index-format.ts).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ART_BOX, CARD_ASPECT } from '../../src/shared/card-layout';
import type { IndexEntry } from '../../src/shared/index-format';
import { cropRGBA, type RGBAImage } from '../../src/shared/preprocess';
import type { CardRecord } from '../../src/shared/types';
import { artBoxPixels, isIndexableCard } from './artworks';

/** Where tools/overframe/fetch-ea-art.ts writes the list (relative to the project root). */
export const EA_CARDS_FILE = 'data/overframe/ea-cards.json';
export const EA_VIA = "ygoresources.com (a mirror of Konami's card renders of the extended-art print), build time only";

/** One record of ea-cards.json (the fields this needs; tools/overframe/lib.ts has them all). */
export interface EaCardRecord {
  id: number;
  name: string;
  /** The extended-art face, relative to the project root; absent when no render was found. */
  artFile?: string;
}

export interface EaItem {
  entry: IndexEntry;
  /** The face's absolute path. */
  file: string;
  name: string;
}

/**
 * The extended-art faces to embed: one per record with a face whose card is in `cards` and indexable, in the records'
 * order. `skipped` says why the others aren't (no face yet, a card cards.json lacks, a file that is gone).
 */
export function listExtendedArt(
  records: EaCardRecord[],
  cards: CardRecord[],
  root: string,
): { items: EaItem[]; skipped: { name: string; reason: string }[] } {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const items: EaItem[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const seen = new Set<number>();
  for (const r of records) {
    if (!r.artFile) {
      skipped.push({ name: r.name, reason: 'no extended-art face yet' });
      continue;
    }
    const card = byId.get(r.id);
    if (!card) {
      skipped.push({ name: r.name, reason: `card ${r.id} is not in cards.json` });
      continue;
    }
    if (!isIndexableCard(card)) {
      skipped.push({ name: r.name, reason: `card ${r.id} is not indexable` });
      continue;
    }
    if (seen.has(r.id)) {
      skipped.push({ name: r.name, reason: `card ${r.id} listed twice` });
      continue;
    }
    const file = path.resolve(root, r.artFile);
    if (!existsSync(file)) {
      skipped.push({ name: r.name, reason: `${r.artFile} is missing` });
      continue;
    }
    seen.add(r.id);
    items.push({ entry: { imageId: card.imageIds[0], cardId: card.id, print: 'ea' }, file, name: r.name });
  }
  return { items, skipped };
}

/**
 * The art box of a whole-card face, as the engine cuts it from a straightened card (hypotheses.ts cutBox with ART_BOX
 * over the whole image: the same whole-pixel rectangle as artBoxPixels). Throws when the image isn't a whole card.
 */
export function cutFaceArtBox(img: RGBAImage): RGBAImage {
  if (img.width < 100 || Math.abs(img.width / img.height - CARD_ASPECT) > 0.01) {
    throw new Error(`not a whole card face (${img.width}x${img.height})`);
  }
  const box = artBoxPixels(img.width, img.height, ART_BOX);
  return cropRGBA(img, box.left, box.top, box.width, box.height);
}
