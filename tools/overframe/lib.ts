// Shared helpers of the extended-art ("overframe") dataset tools (brief: .superpowers/sdd/2026-09-28-duel-lens-v1/
// overframe2-brief.md, track ART). Polite HTTP (one identifying User-Agent, one request a second across every host,
// retries on 429/5xx), a raw-response cache under data/overframe/raw/ so a re-run costs no requests, and the card-name
// normalisation that joins Yugipedia, YGOPRODeck and ygoresources names.
//
// Sources and their rules:
// - Yugipedia: the MediaWiki API only (action=parse / action=query), to READ the list of extended-art prints. Never its
//   card images (decision D-OF1).
// - ygoresources: https://db.ygoresources.com/data/idx/card/name/en (name -> cid) and https://artworks.ygoresources.com/
//   manifest.json (cid -> artwork id -> renders). Per-card fetches of single renders are the README's option 1; paths
//   come from the manifest, never guessed.
// - YGOPRODeck: the local extension/data/cards.json for ids; images.ygoprodeck.com only for the comparison renders.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRateLimiter, politeFetch } from '../lib/http';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const DATA = path.join(ROOT, 'data/overframe');
export const RAW = path.join(DATA, 'raw');
export const ART_DIR = path.join(DATA, 'art');
export const ART_NORMAL_DIR = path.join(DATA, 'art-normal');
export const ART_ALL_DIR = path.join(DATA, 'art-all');
export const PRINTS_FILE = path.join(DATA, 'ea-prints.json');
export const CARDS_FILE = path.join(DATA, 'ea-cards.json');
export const CARDS_JSON = path.join(ROOT, 'extension/data/cards.json');

export const USER_AGENT = 'DuelLens/0.10 (https://github.com/mathulbrich/duel-lens)';
export const YUGIPEDIA_API = 'https://yugipedia.com/api.php';
export const YGORESOURCES_NAMES = 'https://db.ygoresources.com/data/idx/card/name/en';
export const ARTWORKS_MANIFEST = 'https://artworks.ygoresources.com/manifest.json';
export const YGOPRODECK_CARD = (id: number) => `https://images.ygoprodeck.com/images/cards/${id}.jpg`;

/** Today, for "released": the brief's date unless the caller overrides it. */
export const today = () => process.env.OVERFRAME_TODAY ?? new Date().toISOString().slice(0, 10);

const limiter = createRateLimiter(1);
const MIN_BYTES = 200;

export interface FetchOptions {
  /** Cache file under data/overframe/raw/ (relative); when it exists and is not empty, no request is made. */
  cache?: string;
  /** Re-fetch even when cached. */
  refresh?: boolean;
}

/** GET as bytes: at most one request a second (shared with every other call), our User-Agent, retries on 429/5xx. */
export async function fetchBytes(url: string, opts: FetchOptions = {}): Promise<Buffer> {
  const file = opts.cache ? path.join(RAW, opts.cache) : undefined;
  if (file && !opts.refresh && existsSync(file) && statSync(file).size > MIN_BYTES) return readFileSync(file);
  const res = await politeFetch(url, {
    limiter,
    retries: 2,
    backoffMs: 5000,
    timeoutMs: 60_000,
    init: { headers: { 'User-Agent': USER_AGENT } },
    // tools/lib/http.ts pins its own User-Agent; ours identifies this version, so we set it on the way out.
    fetch: (u, init) => {
      const headers = new Headers(init?.headers);
      headers.set('User-Agent', USER_AGENT);
      return fetch(u, { ...init, headers });
    },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new HttpError(res.status, url);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (file) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, buf);
  }
  return buf;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status} for ${url}`);
  }
}

export async function fetchJson<T>(url: string, opts: FetchOptions = {}): Promise<T> {
  return JSON.parse((await fetchBytes(url, opts)).toString('utf8')) as T;
}

/** A Yugipedia API call (format=json added); cached by the given name. */
export async function yugipedia<T>(params: Record<string, string>, cache: string, refresh = false): Promise<T> {
  const u = new URL(YUGIPEDIA_API);
  for (const [k, v] of Object.entries({ ...params, format: 'json' })) u.searchParams.set(k, v);
  return fetchJson<T>(u.toString(), { cache: `yugipedia/${cache}.json`, refresh });
}

/** A file name from a title, e.g. "Set Card Lists:Chaos Origins (TCG-EN)" -> "set-card-lists-chaos-origins-tcg-en". */
export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/**
 * One spelling for a card name across the three sources: curly quotes and apostrophes straightened, dashes unified,
 * "(card)" disambiguators dropped, whitespace collapsed, case folded. Names are matched on this key only.
 */
export function nameKey(name: string): string {
  return name
    .replace(/\s*\((card|alternate artwork|original)\)\s*$/i, '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 1) + '\n');
}

// ---------- the data files ----------

export type Region = 'TCG' | 'OCG';

/** One extended-art print: a set code in one region. */
export interface EaPrint {
  /** The English card name as Yugipedia spells it (page title without "(card)"). */
  name: string;
  /** The Yugipedia page title, e.g. "CHAOS ORIGINS (card)". */
  page: string;
  /** The set code, e.g. "RA05-EN141"; absent when the set has no list yet. */
  code?: string;
  region: Region;
  /** The set's English name on Yugipedia. */
  set: string;
  /** Rarities of the extended-art print in this set. */
  rarity: string[];
  /** ISO date (or "YYYY-MM" / "TBA") from the Extended art page. */
  releaseDate: string;
  /** releaseDate <= today. */
  released: boolean;
  /** "alternate artwork": an existing card whose new (alternate) artwork is the extended art. */
  note?: string;
}

export interface EaCardSet {
  code?: string;
  region: Region;
  rarity: string[];
  set: string;
  releaseDate: string;
}

/** One extended-art card in data/overframe/ea-cards.json. */
export interface EaCard {
  /** The YGOPRODeck id (extension/data/cards.json); null when the local cards.json has no such name. */
  id: number | null;
  name: string;
  /** Konami / ygoresources database id; null when the name index has no such name. */
  cid: number | null;
  /** The artwork id whose render is the extended art; null when none was found. */
  artId: string | null;
  sets: EaCardSet[];
  /** Some print of it is out (any region). */
  released: boolean;
  /** An English (TCG) print is out. */
  releasedTcg: boolean;
  artUrl?: string;
  artSize?: [number, number];
  /** File under data/overframe/ (relative to the repo root). */
  artFile?: string;
  normalArtFile?: string;
  /**
   * How the artwork was chosen: per artwork id, the frame margins' gradient energy (`border`) and colour spread
   * (`chroma`), the distance to the YGOPRODeck render of the normal print, and the render's source (neuron_high, ...).
   */
  evidence?: Record<string, { border: number; chroma: number; vsYgoprodeck: number | null; source: string }>;
  missing?: string;
}
