// Lists every extended-art ("overframe") print from Yugipedia, through the MediaWiki API only (never its images:
// decision D-OF1), into data/overframe/ea-prints.json.
//
// How: the page "Extended art" has one table row per set, with the cards of that set and its OCG and TCG release
// (names and dates). The sets' "Set Card Lists:<set> (TCG-EN)" / "(OCG-JP)" pages carry the codes: in a {{Set list}}
// the extended-art print is its own row, tagged `// description::(extended art)`, with its rarities (or, when the row
// has none, the list's default `rarities=`). A card listed on the page whose set list lacks a tagged row still gets a
// print without a code (the list isn't written yet), so nothing is dropped silently.
//
// Requests: 1 (page wikitext) + 1 (page rendered, for the dates the wikitext only queries) + 1 per 50 set lists;
// at most one a second, cached under data/overframe/raw/yugipedia/ (re-run with --refresh to fetch again).
//
// Usage: npx tsx tools/overframe/list-ea-prints.ts [--refresh]
import { PRINTS_FILE, slug, today, writeJson, yugipedia, type EaPrint, type Region } from './lib';

const refresh = process.argv.includes('--refresh');
const PAGE = 'Extended art';

interface ParseWikitext {
  parse: { wikitext: { '*': string } };
}
interface ParseText {
  parse: { text: { '*': string } };
}
interface QueryRevisions {
  query: { pages: Record<string, { title: string; missing?: string; revisions?: { slots: { main: { '*': string } } }[] }> };
}

/** One row of the page's table: cards, and the set per region (name as linked; date filled from the rendered page). */
interface Row {
  cards: { page: string; name: string; note?: string }[];
  sets: Partial<Record<Region, { set: string; date: string } | null>>;
}

const link = (s: string) => {
  const m = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(s);
  return m ? { page: m[1].trim(), text: (m[2] ?? m[1]).trim() } : undefined;
};

function parseRows(wikitext: string): Row[] {
  const table = wikitext.slice(wikitext.indexOf('== List of cards with extended art =='));
  const body = table.slice(table.indexOf('{|'), table.indexOf('|}'));
  const rows: Row[] = [];
  for (const raw of body.split(/^\|-\s*$/m).slice(1)) {
    const cells = raw
      .split(/^\|\s?/m)
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cells.length < 3) continue;
    const cards = [...cells[0].matchAll(/^\*\s*"(\[\[[^\]]+\]\])"\s*(?:\(([^)]+)\))?/gm)].map((m) => {
      const l = link(m[1])!;
      return { page: l.page, name: l.text, note: m[2]?.trim() };
    });
    const setOf = (cell: string) => {
      const visible = cell.replace(/<!--[\s\S]*?-->/g, '');
      const l = link(visible);
      return l ? { set: l.page, date: '' } : null;
    };
    rows.push({ cards, sets: { OCG: setOf(cells[1]), TCG: setOf(cells[2]) } });
  }
  return rows;
}

/**
 * The release dates per table row and region, from the rendered table (the wikitext only queries them): row i of the
 * rendered table is row i of the wikitext table; cell 2 is the OCG release, cell 3 the TCG one, "Set (3 September 2026)",
 * "Set (March 2027)", "Set ()" (date unknown) or "TBA" / "—". Keyed by region because the same set name is released on
 * different dates in the OCG and the TCG (Chaos Origins, Beyond the Brave, ...).
 */
function parseDates(html: string): Partial<Record<Region, string>>[] {
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const strip = (s: string) =>
    s
      .replace(/<br\s*\/?>/g, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&#160;|&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  const dateOf = (cell: string): string => {
    const m = /\(((?:\d{1,2} )?[A-Z][a-z]+ \d{4})?\)\s*$/.exec(strip(cell));
    if (!m?.[1]) return 'TBA';
    const p = m[1].split(' ');
    const [day, mon, year] = p.length === 3 ? p : [undefined, p[0], p[1]];
    const mi = months.indexOf(mon.toLowerCase()) + 1;
    return day ? `${year}-${String(mi).padStart(2, '0')}-${day.padStart(2, '0')}` : `${year}-${String(mi).padStart(2, '0')}`;
  };
  const table = html.slice(html.indexOf('<table class="wikitable">'));
  const rows: Partial<Record<Region, string>>[] = [];
  for (const tr of table.split(/<tr>/).slice(1)) {
    const cells = [...tr.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length < 3) continue;
    rows.push({ OCG: dateOf(cells[1]), TCG: dateOf(cells[2]) });
  }
  return rows;
}

interface ListRow {
  code: string;
  name: string;
  rarity: string[];
  extendedArt: boolean;
}

/** The rows of every {{Set list}} on a set card list page, with the list's default rarities applied. */
function parseSetList(wikitext: string): ListRow[] {
  const rows: ListRow[] = [];
  for (const m of wikitext.matchAll(/\{\{Set list\|([^\n]*)\n([\s\S]*?)\n\}\}/g)) {
    const defaults = /rarities=([^|]+)/.exec(m[1])?.[1].split(',').map((r) => r.trim()).filter(Boolean) ?? [];
    for (const line of m[2].split('\n')) {
      const [fields, meta = ''] = line.split('//');
      const parts = fields.split(';').map((s) => s.trim());
      if (parts.length < 2 || !/^[A-Z0-9]{2,5}-[A-Z]{2}\d*\??/.test(parts[0])) continue;
      const rarity = parts[2] ? parts[2].split(',').map((r) => r.trim()).filter(Boolean) : defaults;
      // "(extended art)", or "(extended alternate artwork)" for an existing card's new artwork.
      rows.push({ code: parts[0], name: parts[1], rarity, extendedArt: /\(extended (?:alternate )?art(?:work)?\)/i.test(meta) });
    }
  }
  return rows;
}

/** A released date: a full date or a month not after today (a month alone counts once it has begun). */
function isReleased(date: string, now: string): boolean {
  if (!/^\d{4}-\d{2}/.test(date)) return false;
  return date.length === 7 ? date <= now.slice(0, 7) : date <= now;
}

async function main() {
  const now = today();
  const wikitext = (await yugipedia<ParseWikitext>({ action: 'parse', page: PAGE, prop: 'wikitext' }, 'extended-art-wikitext', refresh)).parse
    .wikitext['*'];
  const html = (await yugipedia<ParseText>({ action: 'parse', page: PAGE, prop: 'text' }, 'extended-art-text', refresh)).parse.text['*'];
  const rows = parseRows(wikitext);
  const dates = parseDates(html);

  // The set lists, 50 titles a request (the API's limit for anonymous clients).
  const titles = new Map<string, { set: string; region: Region }>();
  for (const r of rows)
    for (const region of ['TCG', 'OCG'] as const) {
      const s = r.sets[region];
      if (s) titles.set(`Set Card Lists:${s.set} (${region === 'TCG' ? 'TCG-EN' : 'OCG-JP'})`, { set: s.set, region });
    }
  const lists = new Map<string, ListRow[] | null>();
  const all = [...titles.keys()];
  for (let i = 0; i < all.length; i += 50) {
    const batch = all.slice(i, i + 50);
    const q = await yugipedia<QueryRevisions>(
      { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', titles: batch.join('|') },
      `set-lists-${slug(batch[0])}-${batch.length}`,
      refresh,
    );
    for (const p of Object.values(q.query.pages)) {
      const content = p.revisions?.[0]?.slots.main['*'];
      lists.set(p.title, content ? parseSetList(content) : null);
    }
  }

  if (dates.length !== rows.length) throw new Error(`rendered table has ${dates.length} rows, wikitext ${rows.length}`);
  const prints: EaPrint[] = [];
  const nameOf = (s: string) => s.replace(/\s*\(card\)\s*$/, '');
  rows.forEach((r, ri) => {
    for (const region of ['TCG', 'OCG'] as const) {
      const s = r.sets[region];
      if (!s) continue;
      const releaseDate = dates[ri][region] ?? 'TBA';
      s.date = releaseDate;
      const title = `Set Card Lists:${s.set} (${region === 'TCG' ? 'TCG-EN' : 'OCG-JP'})`;
      const list = lists.get(title);
      for (const c of r.cards) {
        const key = nameOf(c.page).toLowerCase();
        const hit = list?.filter((l) => l.extendedArt && nameOf(l.name).toLowerCase() === key) ?? [];
        const base = { name: nameOf(c.page), page: c.page, region, set: s.set, releaseDate, released: isReleased(releaseDate, now), note: c.note };
        if (hit.length === 0) prints.push({ ...base, rarity: [] });
        for (const h of hit) prints.push({ ...base, code: h.code, rarity: h.rarity });
      }
    }
  });

  // Set-list rows tagged extended art that the page doesn't list yet (its "N unknown cards"): kept, with a note.
  const listed = new Set(prints.map((p) => `${p.region}:${p.name.toLowerCase()}`));
  const extra: string[] = [];
  const dateOfSet = (set: string, region: Region) => rows.find((r) => r.sets[region]?.set === set)?.sets[region]?.date ?? 'TBA';
  for (const [title, list] of lists)
    for (const l of list ?? []) {
      const { set, region } = titles.get(title)!;
      if (!l.extendedArt || listed.has(`${region}:${nameOf(l.name).toLowerCase()}`)) continue;
      extra.push(`${l.code} ${l.name} (${title})`);
      const releaseDate = dateOfSet(set, region);
      prints.push({ name: nameOf(l.name), page: l.name, code: l.code, region, set, rarity: l.rarity, releaseDate, released: isReleased(releaseDate, now), note: 'set list only (not on the Extended art page yet)' });
    }

  writeJson(PRINTS_FILE, prints);
  const distinct = new Set(prints.map((p) => p.name)).size;
  const tcg = prints.filter((p) => p.region === 'TCG');
  console.log(`${prints.length} prints of ${distinct} cards -> ${PRINTS_FILE}`);
  console.log(`TCG: ${tcg.length} prints, ${tcg.filter((p) => p.released).length} released, ${tcg.filter((p) => !p.code).length} without a code yet`);
  console.log(`OCG: ${prints.length - tcg.length} prints, ${prints.filter((p) => p.region === 'OCG' && p.released).length} released`);
  const missingLists = [...lists].filter(([, l]) => l === null).map(([t]) => t);
  if (missingLists.length) console.log(`set lists missing on Yugipedia: ${missingLists.join('; ')}`);
  if (extra.length) console.log(`tagged in a set list but not on the page:\n  ${extra.join('\n  ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
