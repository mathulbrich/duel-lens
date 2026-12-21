// IndexedDB-backed card store: the bundled card snapshot, seeded on install and kept
// fresh by a weekly refresh (see `refreshIfChanged`) and a daily refresh of the Genesys points alone
// (`refreshGenesysPoints`). Also owns the `crops` object store used by the debug "save crops for a test set"
// feature (see index.ts/router.ts).
import { NOT_INDEXABLE_CARD_IDS } from '../shared/not-indexable';
import { mergeGenesysPoints, trimCard, type ApiCard, type GenesysApiCard } from '../shared/cards';
import type { CardRecord } from '../shared/types';

const DB_NAME = 'duel-lens';
const DB_VERSION = 1;
export const CARDS_STORE = 'cards';
const META_STORE = 'meta';
const CROPS_STORE = 'crops';
const HISTORY_STORE = 'history'; // reserved, unused: the history lives in the private store instead (secure-store.ts).
const MAX_CROPS = 300;

const CHECK_VERSION_URL = 'https://db.ygoprodeck.com/api/v7/checkDBVer.php';
const CARD_INFO_URL = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes';
/** The same card list, with each card's points in the Genesys format (mergeGenesysPoints). */
const GENESYS_URL = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?format=genesys&misc=yes';
/**
 * Meta key, true once the stored cards have the bundle's Genesys points or newer ones. A store seeded
 * before the points existed gets them from the bundle once (ensureSeeded), after the extension's
 * update, instead of at YGOPRODeck's next database change.
 */
const GENESYS_META_KEY = 'genesysPoints';
/** Meta key: when the Genesys points were last checked on their own (refreshGenesysPoints), ISO 8601. */
const GENESYS_UPDATED_AT_KEY = 'genesysUpdatedAt';

export interface BundledCards {
  dbVersion: string;
  updatedAt: string;
  cards: CardRecord[];
}

/**
 * The Firefox build's `data/cards.json` (build.mjs splitCardSnapshot): AMO's linter refuses a text file
 * over 5 MB ("File is too large to parse"), so the cards are split into part files, listed in order.
 */
interface SplitBundledCards {
  dbVersion: string;
  updatedAt: string;
  parts: string[];
}

export interface CardMeta {
  dbVersion?: string;
  updatedAt?: string;
  cardCount: number;
  /** When the Genesys points were last checked on their own (refreshGenesysPoints); never, before the first daily refresh. */
  genesysUpdatedAt?: string;
}

export interface CropRecord {
  dataUrl: string;
  cardId: number;
  at: number;
  /** History entry this crop was saved for, so `correct` can relabel it. */
  entryId?: string;
}

function requestPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Opens (creating if needed) the `duel-lens` database. Safe to call repeatedly and
 * concurrently: IndexedDB only runs `onupgradeneeded` once per version, and every
 * later call just resolves with a connection to the same database.
 */
export function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CARDS_STORE)) db.createObjectStore(CARDS_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
      if (!db.objectStoreNames.contains(CROPS_STORE)) db.createObjectStore(CROPS_STORE, { autoIncrement: true });
      if (!db.objectStoreNames.contains(HISTORY_STORE)) db.createObjectStore(HISTORY_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putCards(
  db: IDBDatabase,
  cards: CardRecord[],
  meta: { dbVersion: string; updatedAt: string; genesysPoints: boolean },
): Promise<void> {
  const tx = db.transaction([CARDS_STORE, META_STORE], 'readwrite');
  const cardsStore = tx.objectStore(CARDS_STORE);
  cardsStore.clear();
  for (const c of cards) cardsStore.put(c);
  const metaStore = tx.objectStore(META_STORE);
  metaStore.put(meta.dbVersion, 'dbVersion');
  metaStore.put(meta.updatedAt, 'updatedAt');
  if (meta.genesysPoints) metaStore.put(true, GENESYS_META_KEY);
  await txDone(tx);
}

/** The seed in progress in this worker, shared by every caller until it settles (ensureSeeded). */
let seeding: Promise<void> | null = null;

/**
 * Seeds the store from the bundled `cards.json` exactly once; later calls are a no-op, except the
 * first one to find a store seeded before Genesys points existed, which adds the bundle's points
 * (addBundledGenesysPoints). Callers at the same time share one attempt: on a first install,
 * onInstalled seeds while the welcome page it opens asks get-status (router.ts), and each would
 * otherwise find the store empty and load the bundle again. A failed attempt isn't remembered: the
 * next call tries again.
 */
export function ensureSeeded(loadBundled: () => Promise<BundledCards>): Promise<void> {
  seeding ??= seedIfEmpty(loadBundled).finally(() => {
    seeding = null;
  });
  return seeding;
}

async function seedIfEmpty(loadBundled: () => Promise<BundledCards>): Promise<void> {
  const db = await openDb();
  const count = await requestPromise(db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE).count());
  if (count > 0) return addBundledGenesysPoints(db, loadBundled);
  const bundled = await loadBundled();
  await putCards(db, bundled.cards, { dbVersion: bundled.dbVersion, updatedAt: bundled.updatedAt, genesysPoints: true });
}

/**
 * Gives a store seeded before Genesys points existed the bundle's points, once: each is copied onto the
 * stored card with the same id, whose other data (maybe newer than the bundle's) stays as it is. Behind the
 * refresh lock (oneRefreshAtATime): at worker start a daily points refresh may be in flight, and reading its
 * "done" flag before it commits, this would put the bundle's points back on a card the refresh took them from.
 */
function addBundledGenesysPoints(db: IDBDatabase, loadBundled: () => Promise<BundledCards>): Promise<void> {
  return oneRefreshAtATime(async () => {
    const done = await requestPromise(db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(GENESYS_META_KEY));
    if (done) return;
    const bundled = await loadBundled();
    const tx = db.transaction([CARDS_STORE, META_STORE], 'readwrite');
    const cardsStore = tx.objectStore(CARDS_STORE);
    for (const { id, genesysPoints } of bundled.cards) {
      if (!genesysPoints) continue;
      const req = cardsStore.get(id);
      req.onsuccess = () => {
        const card = req.result as CardRecord | undefined;
        if (card && card.genesysPoints === undefined) cardsStore.put({ ...card, genesysPoints });
      };
    }
    tx.objectStore(META_STORE).put(true, GENESYS_META_KEY);
    await txDone(tx);
  });
}

/**
 * Loads the card snapshot bundled with the extension (`data/cards.json`), for `ensureSeeded`. In the
 * Firefox build that file lists the part files holding the cards (SplitBundledCards), joined here in order.
 */
export async function loadBundledCards(): Promise<BundledCards> {
  const fetchJson = async <T>(rel: string): Promise<T> => {
    const res = await fetch(chrome.runtime.getURL(rel));
    if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };
  const snapshot = await fetchJson<BundledCards | SplitBundledCards>('data/cards.json');
  if (!('parts' in snapshot)) return snapshot;
  const parts = await Promise.all(snapshot.parts.map((rel) => fetchJson<{ cards: CardRecord[] }>(rel)));
  return { dbVersion: snapshot.dbVersion, updatedAt: snapshot.updatedAt, cards: parts.flatMap((p) => p.cards) };
}

export async function getCards(ids: number[]): Promise<Record<number, CardRecord>> {
  const db = await openDb();
  const store = db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE);
  const out: Record<number, CardRecord> = {};
  await Promise.all(
    ids.map(async (id) => {
      const card = await requestPromise<CardRecord | undefined>(store.get(id));
      if (card) out[id] = card;
    }),
  );
  return out;
}

export async function getAllNames(): Promise<{ id: number; name: string }[]> {
  const db = await openDb();
  const store = db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE);
  const all = await requestPromise<CardRecord[]>(store.getAll());
  return all.map((c) => ({ id: c.id, name: c.name }));
}

/** Entries that are not real cards (shared/not-indexable.ts): the bundled index was built without them, and the
 *  self-updating index must leave out the same, or it would add noise the build deliberately left out. */
const NOT_INDEXABLE_CARDS = NOT_INDEXABLE_CARD_IDS;

/**
 * Every artwork id backing at least one real card, paired with that card's id (a repeated
 * image id keeps its first card - same rule as tools/lib/artworks.ts's listArtworks, so
 * this lines up with what the bundled index covers). Skill cards are skipped: their "art"
 * is a character portrait, not card art.
 */
export async function getAllImageIds(): Promise<{ imageId: number; cardId: number }[]> {
  const db = await openDb();
  const store = db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE);
  const all = await requestPromise<CardRecord[]>(store.getAll());
  const seen = new Set<number>();
  const out: { imageId: number; cardId: number }[] = [];
  for (const card of all) {
    if (card.frameType === 'skill' || NOT_INDEXABLE_CARDS.has(card.id)) continue;
    for (const imageId of card.imageIds) {
      if (seen.has(imageId)) continue;
      seen.add(imageId);
      out.push({ imageId, cardId: card.id });
    }
  }
  return out;
}

export async function getMeta(): Promise<CardMeta> {
  const db = await openDb();
  const tx = db.transaction([CARDS_STORE, META_STORE], 'readonly');
  const [cardCount, dbVersion, updatedAt, genesysUpdatedAt] = await Promise.all([
    requestPromise(tx.objectStore(CARDS_STORE).count()),
    requestPromise<string | undefined>(tx.objectStore(META_STORE).get('dbVersion')),
    requestPromise<string | undefined>(tx.objectStore(META_STORE).get('updatedAt')),
    requestPromise<string | undefined>(tx.objectStore(META_STORE).get(GENESYS_UPDATED_AT_KEY)),
  ]);
  const meta: CardMeta = { cardCount };
  if (dbVersion !== undefined) meta.dbVersion = dbVersion;
  if (updatedAt !== undefined) meta.updatedAt = updatedAt;
  if (genesysUpdatedAt !== undefined) meta.genesysUpdatedAt = genesysUpdatedAt;
  return meta;
}

interface CheckDbVerEntry {
  database_version?: string;
}

/**
 * YGOPRODeck's current database version (checkDBVer.php), or undefined when it can't be read. Throws only on a
 * network failure. Also what a card text language pack records, to be refreshed with the English cards (card-text.ts).
 */
export async function remoteDbVersion(fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  const verRes = await fetchFn(CHECK_VERSION_URL);
  if (!verRes.ok) return undefined;
  const verBody = (await verRes.json()) as CheckDbVerEntry[] | CheckDbVerEntry;
  const version = Array.isArray(verBody) ? verBody[0]?.database_version : verBody?.database_version;
  return typeof version === 'string' && version ? version : undefined;
}

export type RefreshStatus = 'updated' | 'unchanged' | 'failed';

/**
 * What a whole Genesys list looks like (mergedWithPoints): the list covers every card, so a card it omits loses its
 * points, and a list cut short (a partial answer) would wipe the points of every card it leaves out. Checked before
 * any write, by the daily refresh and the weekly one alike. The tests pass their own, for their few-card fixtures.
 */
export interface GenesysListLimits {
  /** Fewer rows than this is a list cut short. */
  minRows: number;
  /** When no stored card has points to compare with, at least this many cards must get some. */
  minWithPoints: number;
}
/** Today's list has 14,735 rows, 803 of them with points (counted 2026-12-19): about half of each. */
export const GENESYS_LIST_LIMITS: GenesysListLimits = { minRows: 7000, minWithPoints: 100 };

/**
 * The refresh running in this worker, if any: the weekly card refresh (refreshIfChanged), the daily points
 * refresh (refreshGenesysPoints) and the bundle's points backfill (addBundledGenesysPoints) each wait for the
 * others, so none writes cards another is about to replace. Each caller still gets its own result, and a failed
 * one never stops the next.
 */
let refreshing: Promise<unknown> = Promise.resolve();
function oneRefreshAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = refreshing.then(run, run);
  refreshing = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Checks YGOPRODeck's database version and re-downloads the full card list, then the
 * Genesys points, only when it changed. Never throws: a network problem returns
 * `'failed'` and leaves the previously stored cards untouched. Without the Genesys
 * points, the new cards still replace the old ones (withGenesysPoints).
 */
export function refreshIfChanged(fetchFn: typeof fetch = fetch, limits: GenesysListLimits = GENESYS_LIST_LIMITS): Promise<RefreshStatus> {
  return oneRefreshAtATime(async () => {
    try {
      const remoteVersion = await remoteDbVersion(fetchFn);
      if (!remoteVersion) return 'failed';

      const current = await getMeta();
      if (current.dbVersion === remoteVersion) return 'unchanged';

      const trimmed = await downloadCards(fetchFn);
      if (!trimmed) return 'failed';

      const db = await openDb();
      const cards = await withGenesysPoints(trimmed, db, fetchFn, limits);
      const genesysPoints = cards.some((c) => c.genesysPoints !== undefined);
      await putCards(db, cards, { dbVersion: remoteVersion, updatedAt: new Date().toISOString(), genesysPoints });
      return 'updated';
    } catch {
      return 'failed';
    }
  });
}

/**
 * Refreshes the stored cards' Genesys points from YGOPRODeck's Genesys list alone (the daily `refresh-genesys`
 * alarm in index.ts, and Options' "Check for updates now"): the points change a few times a month without a
 * database version change for the weekly refresh to see, and this list (3.5 MB on the wire) is the one request.
 * A card gets the list's points, loses them when the list no longer gives it any, and keeps its other fields.
 * Never throws: a bad answer (the same guards as withGenesysPoints, `limits` included) returns 'failed' and leaves
 * the points stored; 'unchanged' when no card's points differ. Any check but a failed one is recorded
 * (genesysUpdatedAt). The worker's memory: the list is cut down before the cards are read (downloadGenesysList),
 * and only the cards whose points changed are written.
 */
export function refreshGenesysPoints(fetchFn: typeof fetch = fetch, limits: GenesysListLimits = GENESYS_LIST_LIMITS): Promise<RefreshStatus> {
  return oneRefreshAtATime(async () => {
    try {
      const genesys = await downloadGenesysList(fetchFn);
      const db = await openDb();
      const stored = await requestPromise<CardRecord[]>(db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE).getAll());
      let storedWithPoints = 0;
      for (const c of stored) if (c.genesysPoints) storedWithPoints++;
      const merged = mergedWithPoints(stored, genesys, storedWithPoints, limits);
      const tx = db.transaction([CARDS_STORE, META_STORE], 'readwrite');
      const cardsStore = tx.objectStore(CARDS_STORE);
      let changed = 0;
      merged.forEach((card, i) => {
        if (card === stored[i]) return; // mergeGenesysPoints returns a card as it is when its points don't change
        changed++;
        cardsStore.put(card);
      });
      const metaStore = tx.objectStore(META_STORE);
      metaStore.put(new Date().toISOString(), GENESYS_UPDATED_AT_KEY);
      // The points are now newer than the bundle's: ensureSeeded must not put the bundle's back on a card that lost them.
      metaStore.put(true, GENESYS_META_KEY);
      await txDone(tx);
      return changed > 0 ? 'updated' : 'unchanged';
    } catch (err) {
      console.warn('Duel Lens: could not refresh the Genesys points; the cards keep the ones stored', err);
      return 'failed';
    }
  });
}

/** The full card list, trimmed (in its own function, so the raw list can go before the next download). */
async function downloadCards(fetchFn: typeof fetch): Promise<CardRecord[] | undefined> {
  const res = await fetchFn(CARD_INFO_URL);
  if (!res.ok) return undefined;
  const body = (await res.json()) as { data: ApiCard[] };
  return body.data.map(trimCard);
}

/**
 * `cards` with the points of YGOPRODeck's Genesys list. Without them (the request fails, or the answer
 * gives no card any points, which would mean it changed shape), the refresh goes ahead anyway: each
 * card keeps the points the store has for it, so a failed request never wipes them. The next database
 * change tries again.
 */
async function withGenesysPoints(cards: CardRecord[], db: IDBDatabase, fetchFn: typeof fetch, limits: GenesysListLimits): Promise<CardRecord[]> {
  try {
    const genesys = await downloadGenesysList(fetchFn);
    return mergedWithPoints(cards, genesys, await countStoredGenesysPoints(db), limits);
  } catch (err) {
    console.warn('Duel Lens: could not get the Genesys points; the cards keep the ones stored', err);
    const stored = await storedGenesysPoints(db);
    return cards.map((c) => {
      const points = c.genesysPoints ?? stored.get(c.id);
      return points === c.genesysPoints ? c : { ...c, genesysPoints: points };
    });
  }
}

/**
 * YGOPRODeck's Genesys list, cut down to what the merge reads (id, name, points), or it throws: the request
 * failed, or the answer has no card list. Cut down here, in its own function, so the full answer (some 25 MB
 * of JSON once parsed) can go before the caller holds the cards next to it.
 */
async function downloadGenesysList(fetchFn: typeof fetch): Promise<GenesysApiCard[]> {
  const res = await fetchFn(GENESYS_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new Error('the answer has no card list');
  return (body.data as GenesysApiCard[]).map((g) => ({ id: g.id, name: g.name, misc_info: [{ genesys_points: g.misc_info?.[0]?.genesys_points }] }));
}

/**
 * `cards` with the points of `genesys` (mergeGenesysPoints), or it throws when the list isn't a whole one
 * (GenesysListLimits): too few rows, or points for fewer than half the cards that have them today (`storedWithPoints`;
 * `limits.minWithPoints` when none has). A list that changed shape gives no card any points and fails the same way.
 */
function mergedWithPoints(cards: CardRecord[], genesys: GenesysApiCard[], storedWithPoints: number, limits: GenesysListLimits): CardRecord[] {
  if (genesys.length < limits.minRows) throw new Error(`the list has ${genesys.length} cards, fewer than the ${limits.minRows} a whole one has`);
  const merged = mergeGenesysPoints(cards, genesys);
  const atLeast = storedWithPoints > 0 ? Math.ceil(storedWithPoints / 2) : limits.minWithPoints;
  if (merged.withPoints < atLeast) throw new Error(`the list gives ${merged.withPoints} cards points, fewer than the ${atLeast} expected (${storedWithPoints} have them today)`);
  return merged.cards;
}

/** How many stored cards have Genesys points. A cursor, not getAll: the caller may already hold a card list. */
function countStoredGenesysPoints(db: IDBDatabase): Promise<number> {
  return new Promise((resolve, reject) => {
    let count = 0;
    const req = db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve(count);
      if ((cursor.value as CardRecord).genesysPoints) count++;
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

/** The stored cards' Genesys points, by card id. */
async function storedGenesysPoints(db: IDBDatabase): Promise<Map<number, number>> {
  const all = await requestPromise<CardRecord[]>(db.transaction(CARDS_STORE, 'readonly').objectStore(CARDS_STORE).getAll());
  const points = new Map<number, number>();
  for (const c of all) if (c.genesysPoints) points.set(c.id, c.genesysPoints);
  return points;
}

/** Saves a debug crop (see `settings.debug.saveCrops`), keeping only the last `MAX_CROPS`. */
export async function saveCrop(record: CropRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(CROPS_STORE, 'readwrite');
  const store = tx.objectStore(CROPS_STORE);
  store.put(record);
  const keys = await requestPromise<IDBValidKey[]>(store.getAllKeys());
  const excess = keys.length - MAX_CROPS;
  for (let i = 0; i < excess; i++) store.delete(keys[i]);
  await txDone(tx);
}

/** Relabels the most recent debug crop saved for `entryId`, if any (see `correct`). */
export async function relabelCrop(entryId: string, cardId: number): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(CROPS_STORE, 'readwrite');
  const store = tx.objectStore(CROPS_STORE);
  const cursorReq = store.openCursor();
  await new Promise<void>((resolve, reject) => {
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return resolve();
      const value = cursor.value as CropRecord;
      if (value.entryId === entryId) {
        cursor.update({ ...value, cardId });
      }
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
  await txDone(tx);
}

/** All saved debug crops, oldest first, for "Export test set" on the options page. */
export async function getAllCrops(): Promise<CropRecord[]> {
  const db = await openDb();
  const store = db.transaction(CROPS_STORE, 'readonly').objectStore(CROPS_STORE);
  return requestPromise<CropRecord[]>(store.getAll());
}
