import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trimCard, type ApiCard } from '../shared/cards';
import type { CardRecord } from '../shared/types';
import { ensureSeeded, getAllImageIds, getAllNames, getCards, getMeta, loadBundledCards, openDb, refreshGenesysPoints, refreshIfChanged, type GenesysListLimits } from './card-store';

// Fresh in-memory database for every test, so seeding/refresh tests don't see each other's data.
beforeEach(() => {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
});

const potOfGreed: CardRecord = {
  id: 55144522,
  name: 'Pot of Greed',
  type: 'Spell Card',
  frameType: 'spell',
  desc: 'Draw 2 cards.',
  race: 'Normal',
  imageIds: [55144522],
};
const darkHole: CardRecord = {
  id: 53129443,
  name: 'Dark Hole',
  type: 'Spell Card',
  frameType: 'spell',
  desc: 'Destroy all monsters on the field.',
  race: 'Normal',
  imageIds: [53129443],
};

/**
 * List limits for these few-card fixtures: the production ones (GENESYS_LIST_LIMITS) expect thousands of rows and
 * are tested on their own ("with the production limits").
 */
const tiny: GenesysListLimits = { minRows: 1, minWithPoints: 1 };

function loadBundled(cards: CardRecord[] = [potOfGreed, darkHole]) {
  return vi.fn().mockResolvedValue({ dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', cards });
}

describe('openDb', () => {
  it('creates the duel-lens database with the expected object stores', async () => {
    const db = await openDb();
    expect(db.name).toBe('duel-lens');
    expect(db.version).toBe(1);
    expect(Array.from(db.objectStoreNames).sort()).toEqual(['cards', 'crops', 'history', 'meta']);
  });
});

describe('ensureSeeded', () => {
  it('writes all cards once, and a second call is a no-op', async () => {
    const load = loadBundled();
    await ensureSeeded(load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({
      [potOfGreed.id]: potOfGreed,
      [darkHole.id]: darkHole,
    });

    await ensureSeeded(load);
    expect(load).toHaveBeenCalledTimes(1); // not called again: already seeded
    expect(await getMeta()).toMatchObject({ dbVersion: '1.0.0', cardCount: 2 });
  });

  // onboarding-report.md, "Double seeding on first install": onInstalled seeds while the welcome page
  // it opens asks get-status, which seeds too. Both saw an empty store and loaded the 8.6 MB bundle twice.
  it('shares one seed between concurrent callers, so a first install loads the bundled cards once', async () => {
    const load = loadBundled();
    await Promise.all([ensureSeeded(load), ensureSeeded(load), ensureSeeded(load)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await getMeta()).toMatchObject({ dbVersion: '1.0.0', cardCount: 2 });
  });

  it('tries again after a failed seed, instead of remembering the failure', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('quota exceeded'));
    await expect(ensureSeeded(failing)).rejects.toThrow('quota exceeded');
    const load = loadBundled();
    await ensureSeeded(load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await getMeta()).toMatchObject({ cardCount: 2 });
  });
});

describe('getCards', () => {
  it('returns only the known ids, keyed by id', async () => {
    await ensureSeeded(loadBundled());
    const result = await getCards([potOfGreed.id, 999999]);
    expect(result).toEqual({ [potOfGreed.id]: potOfGreed });
  });
});

describe('getAllNames', () => {
  it('lists every card as {id, name}', async () => {
    await ensureSeeded(loadBundled());
    const names = await getAllNames();
    expect(names.sort((a, b) => a.id - b.id)).toEqual(
      [potOfGreed, darkHole].map((c) => ({ id: c.id, name: c.name })).sort((a, b) => a.id - b.id),
    );
  });
});

describe('getMeta', () => {
  it('reports dbVersion, updatedAt and the card count', async () => {
    await ensureSeeded(loadBundled());
    expect(await getMeta()).toEqual({ dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', cardCount: 2 });
  });

  it('reports cardCount 0 before seeding', async () => {
    expect(await getMeta()).toEqual({ cardCount: 0 });
  });
});

describe('getAllImageIds', () => {
  it('lists every artwork id paired with its card id', async () => {
    await ensureSeeded(loadBundled());
    const ids = await getAllImageIds();
    expect(ids.sort((a, b) => a.imageId - b.imageId)).toEqual(
      [potOfGreed, darkHole].map((c) => ({ imageId: c.imageIds[0], cardId: c.id })).sort((a, b) => a.imageId - b.imageId),
    );
  });

  it('lists every alternate artwork of a card, keeping the first card for a shared image id', async () => {
    const altArt: CardRecord = { ...potOfGreed, id: 99999991, imageIds: [potOfGreed.id, 1111] };
    await ensureSeeded(loadBundled([potOfGreed, altArt]));

    const ids = await getAllImageIds();

    expect(ids.sort((a, b) => a.imageId - b.imageId)).toEqual([
      { imageId: 1111, cardId: altArt.id },
      { imageId: potOfGreed.id, cardId: potOfGreed.id }, // first card (potOfGreed) keeps the shared id
    ]);
  });

  it('skips skill cards and the "???" tournament placeholder, like tools/lib/artworks.ts', async () => {
    const skill: CardRecord = { ...potOfGreed, id: 77777, frameType: 'skill', imageIds: [77777] };
    const placeholder: CardRecord = { ...potOfGreed, id: 149694341, imageIds: [149694341] };
    await ensureSeeded(loadBundled([potOfGreed, skill, placeholder]));

    const ids = await getAllImageIds();

    expect(ids).toEqual([{ imageId: potOfGreed.id, cardId: potOfGreed.id }]);
  });

  it('returns an empty list before seeding', async () => {
    expect(await getAllImageIds()).toEqual([]);
  });
});

describe('refreshIfChanged', () => {
  const ashApi: ApiCard = {
    id: 14558127,
    name: 'Ash Blossom & Joyous Spring',
    type: 'Tuner Monster',
    frameType: 'effect',
    desc: 'Negate that effect.',
    race: 'Zombie',
    atk: 0,
    def: 1800,
    level: 3,
    attribute: 'FIRE',
    card_images: [{ id: 14558127 }],
  };
  const potApi: ApiCard = { id: 55144522, name: 'Pot of Greed', type: 'Spell Card', frameType: 'spell', desc: 'Draw 2 cards.', race: 'Normal', card_images: [{ id: 55144522 }] };
  /** The Genesys list: the same cards, with `genesys_points` (0 for most). */
  const genesysList = { data: [{ ...ashApi, misc_info: [{ genesys_points: 20 }] }, { ...potApi, misc_info: [{ genesys_points: 0 }] }] };

  /** `genesysBody`: the Genesys list's answer (JSON), a Response as it is, or an Error to throw. */
  function fetchReturning(versionBody: unknown, cardBody?: unknown, genesysBody: unknown = genesysList) {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('checkDBVer')) {
        return new Response(JSON.stringify(versionBody), { status: 200 });
      }
      if (url.includes('format=genesys')) {
        if (genesysBody instanceof Error) throw genesysBody;
        return genesysBody instanceof Response ? genesysBody : new Response(JSON.stringify(genesysBody), { status: 200 });
      }
      if (url.includes('cardinfo')) {
        return new Response(JSON.stringify(cardBody), { status: 200 });
      }
      throw new Error(`unexpected url ${url}`);
    });
  }

  it('returns "unchanged" and never calls cardinfo when the version matches', async () => {
    await ensureSeeded(loadBundled());
    const fetchFn = fetchReturning([{ database_version: '1.0.0' }]);
    const status = await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny);
    expect(status).toBe('unchanged');
    const calledUrls = fetchFn.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.some((u) => u.includes('cardinfo'))).toBe(false);
    expect(await getMeta()).toMatchObject({ dbVersion: '1.0.0', cardCount: 2 });
  });

  it('downloads, trims and replaces the cards on a version change, with their Genesys points, and returns "updated"', async () => {
    await ensureSeeded(loadBundled());
    const fetchFn = fetchReturning([{ database_version: '2.0.0' }], { data: [ashApi] });
    const status = await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny);
    expect(status).toBe('updated');
    expect(await getCards([ashApi.id])).toEqual({ [ashApi.id]: { ...trimCard(ashApi), genesysPoints: 20 } });
    expect(await getCards([potOfGreed.id])).toEqual({}); // old data was replaced, not merged
    const meta = await getMeta();
    expect(meta.dbVersion).toBe('2.0.0');
    expect(meta.cardCount).toBe(1);
  });

  // The store build has no host permission for db.ygoprodeck.com: the weekly refresh works because the
  // API answers any origin (Access-Control-Allow-Origin: *, checked 2026-09-29 on checkDBVer.php and
  // cardinfo.php, with and without format=genesys). That holds only for CORS-simple requests: a GET with
  // no custom header (a header such as X-Client would need a preflight) and no credentials ("*" forbids them).
  it('asks with plain GETs only (the URL alone), which the API answers cross-origin without host access', async () => {
    await ensureSeeded(loadBundled());
    const fetchFn = fetchReturning([{ database_version: '2.0.0' }], { data: [ashApi] });
    expect(await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toEqual([
      'https://db.ygoprodeck.com/api/v7/checkDBVer.php',
      'https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes',
      'https://db.ygoprodeck.com/api/v7/cardinfo.php?format=genesys&misc=yes',
    ]);
    for (const call of fetchFn.mock.calls) expect(call).toHaveLength(1); // no init: GET, no headers, no credentials
  });

  it('returns "failed" and keeps the old data on a network error', async () => {
    await ensureSeeded(loadBundled());
    const fetchFn = vi.fn().mockRejectedValue(new Error('offline'));
    const status = await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny);
    expect(status).toBe('failed');
    expect(await getCards([potOfGreed.id])).toEqual({ [potOfGreed.id]: potOfGreed });
    expect(await getMeta()).toMatchObject({ dbVersion: '1.0.0', cardCount: 2 });
  });

  // Without the Genesys list, the new card list still replaces the old one (it is what the version
  // change was about), and each card keeps the points the store had for it: a failed request never
  // wipes them. It is logged; the next database change tries again.
  describe('without the Genesys points', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ['a network error', new Error('offline')],
      ['an HTTP error', new Response('Service Unavailable', { status: 503 })],
      ['an answer without a card list', { error: 'No card matching your query was found in the database.' }],
      ['an answer that gives no card any points (a changed format)', { data: [ashApi, potApi] }],
    ])('(%s) still updates the cards, which keep the points stored', async (_, genesysBody) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
      const fetchFn = fetchReturning([{ database_version: '2.0.0' }], { data: [ashApi, potApi] }, genesysBody);

      expect(await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');

      expect(await getCards([ashApi.id, potApi.id, darkHole.id])).toEqual({
        [ashApi.id]: trimCard(ashApi), // a new card: no points stored for it
        [potApi.id]: { ...trimCard(potApi), genesysPoints: 30 }, // kept
      });
      expect(await getMeta()).toMatchObject({ dbVersion: '2.0.0', cardCount: 2 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not get the Genesys points'), expect.anything());
    });
  });
});

// The daily points refresh (the `refresh-genesys` alarm, index.ts): the Genesys list alone, merged into the stored
// cards. Points change a few times a month, and only this list says so without a database version change.
describe('refreshGenesysPoints', () => {
  const GENESYS_URL = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?format=genesys&misc=yes';
  const genesys = (id: number, name: string, points: number) => ({ id, name, misc_info: [{ genesys_points: points }] });

  /** A fetch answering the Genesys list only: `body` as JSON, a Response as it is, or an Error to throw. */
  function genesysFetch(body: unknown) {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (!url.includes('format=genesys')) throw new Error(`unexpected url ${url}`);
      if (body instanceof Error) throw body;
      return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200 });
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets new points, removes the points of a card no longer on the list, and leaves the other fields alone', async () => {
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
    const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 0), genesys(darkHole.id, darkHole.name, 8)] });

    expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');

    expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({
      [potOfGreed.id]: potOfGreed, // its points are gone, the rest as it was
      [darkHole.id]: { ...darkHole, genesysPoints: 8 },
    });
    expect(await getMeta()).toMatchObject({ dbVersion: '1.0.0', cardCount: 2 }); // not a card list update
    expect(fetchFn.mock.calls).toEqual([[GENESYS_URL]]); // the one request, a plain GET (no init)
  });

  it('records when the points were last refreshed', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-19T10:00:00.000Z'), toFake: ['Date'] });
    await ensureSeeded(loadBundled());
    const fetchFn = genesysFetch({ data: [genesys(darkHole.id, darkHole.name, 8)] });

    await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny);

    expect((await getMeta()).genesysUpdatedAt).toBe('2026-12-19T10:00:00.000Z');
    vi.useRealTimers();
  });

  it('returns "unchanged" when no card\'s points differ, and still records the check', async () => {
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
    const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 0)] });

    expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny)).toBe('unchanged');

    expect(await getCards([potOfGreed.id])).toEqual({ [potOfGreed.id]: { ...potOfGreed, genesysPoints: 30 } });
    expect((await getMeta()).genesysUpdatedAt).toBeDefined();
  });

  // The same guards as the weekly refresh's withGenesysPoints: a bad answer never wipes the points stored.
  it.each([
    ['a network error', new Error('offline')],
    ['an HTTP error', new Response('Service Unavailable', { status: 503 })],
    ['an answer without a card list', { error: 'No card matching your query was found in the database.' }],
    ['an answer that gives no card any points (a changed format)', { data: [genesys(potOfGreed.id, potOfGreed.name, 0)] }],
  ])('(%s) returns "failed" and keeps the points stored', async (_, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));

    expect(await refreshGenesysPoints(genesysFetch(body) as unknown as typeof fetch, tiny)).toBe('failed');

    expect(await getCards([potOfGreed.id])).toEqual({ [potOfGreed.id]: { ...potOfGreed, genesysPoints: 30 } });
    expect((await getMeta()).genesysUpdatedAt).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Genesys points'), expect.anything());
  });

  it('removes the points of a card the list omits altogether (not given 0): the list covers every card', async () => {
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
    const fetchFn = genesysFetch({ data: [genesys(darkHole.id, darkHole.name, 8)] });

    expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');

    expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({ [potOfGreed.id]: potOfGreed, [darkHole.id]: { ...darkHole, genesysPoints: 8 } });
  });

  // A list that covers every card is what makes an omitted card lose its points, so a list that plainly doesn't
  // (cut short, a partial answer) must not be merged: it would wipe the points of every card it leaves out, and a
  // daily run meets such an answer seven times as often as the weekly one did. Two signs, checked before any write.
  describe('completeness guard', () => {
    const thirdCard: CardRecord = { ...darkHole, id: 1, name: 'Monster Reborn', imageIds: [1] };
    const threeWithPoints = [{ ...potOfGreed, genesysPoints: 30 }, { ...darkHole, genesysPoints: 8 }, { ...thirdCard, genesysPoints: 5 }];

    it('with the production limits, a list of a few rows is a bad answer, whatever it says', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
      const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 8)] });

      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch)).toBe('failed');

      expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({ [potOfGreed.id]: { ...potOfGreed, genesysPoints: 30 }, [darkHole.id]: darkHole });
    });

    it('a list with fewer rows than a whole one has leaves every stored point in place, even with a valid row', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled(threeWithPoints));
      const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 31), genesys(darkHole.id, darkHole.name, 8)] });

      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, { minRows: 3, minWithPoints: 1 })).toBe('failed');

      expect(await getCards([potOfGreed.id, darkHole.id, thirdCard.id])).toEqual({
        [potOfGreed.id]: { ...potOfGreed, genesysPoints: 30 }, // not even the valid row's new value
        [darkHole.id]: { ...darkHole, genesysPoints: 8 },
        [thirdCard.id]: { ...thirdCard, genesysPoints: 5 },
      });
      expect((await getMeta()).genesysUpdatedAt).toBeUndefined();
    });

    it('a list that gives points to fewer than half the cards that have them leaves every stored point in place', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled(threeWithPoints));
      const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30)] }); // one of three: the rest cut off

      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny)).toBe('failed');

      expect(await getCards([darkHole.id, thirdCard.id])).toEqual({ [darkHole.id]: { ...darkHole, genesysPoints: 8 }, [thirdCard.id]: { ...thirdCard, genesysPoints: 5 } });
    });

    it('a list that keeps points on at least half of them is whole enough: the others lose theirs', async () => {
      await ensureSeeded(loadBundled(threeWithPoints));
      const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 8)] });

      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');

      expect(await getCards([thirdCard.id])).toEqual({ [thirdCard.id]: thirdCard });
    });

    it('with nothing stored, the list must give points to the floor of cards', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled([potOfGreed, darkHole]));
      const fetchFn = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 0)] });

      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, { minRows: 1, minWithPoints: 2 })).toBe('failed');
      expect(await refreshGenesysPoints(fetchFn as unknown as typeof fetch, { minRows: 1, minWithPoints: 1 })).toBe('updated');
    });

    // The weekly refresh's merge (withGenesysPoints) is guarded the same way: the new cards keep the points stored.
    it('guards the weekly refresh too: a short list leaves the new cards with the points stored', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await ensureSeeded(loadBundled(threeWithPoints));
      const potApi: ApiCard = { id: potOfGreed.id, name: potOfGreed.name, type: 'Spell Card', frameType: 'spell', desc: 'Draw 2 cards.', race: 'Normal', card_images: [{ id: potOfGreed.id }] };
      const holeApi: ApiCard = { ...potApi, id: darkHole.id, name: darkHole.name, card_images: [{ id: darkHole.id }] };
      const fetchFn = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('checkDBVer')) return new Response(JSON.stringify([{ database_version: '2.0.0' }]), { status: 200 });
        if (url.includes('format=genesys')) return new Response(JSON.stringify({ data: [genesys(potOfGreed.id, potOfGreed.name, 31)] }), { status: 200 });
        return new Response(JSON.stringify({ data: [potApi, holeApi] }), { status: 200 });
      });

      expect(await refreshIfChanged(fetchFn as unknown as typeof fetch, tiny)).toBe('updated');

      expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({
        [potOfGreed.id]: { ...trimCard(potApi), genesysPoints: 30 }, // the stored points, not the short list's
        [darkHole.id]: { ...trimCard(holeApi), genesysPoints: 8 },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not get the Genesys points'), expect.anything());
    });
  });

  it('waits for a card refresh in flight, so the two never write the store at once', async () => {
    await ensureSeeded(loadBundled());
    let sendCards!: () => void;
    const cardsSent = new Promise<void>((resolve) => (sendCards = resolve));
    const potApi: ApiCard = { id: potOfGreed.id, name: potOfGreed.name, type: 'Spell Card', frameType: 'spell', desc: 'Draw 2 cards.', race: 'Normal', card_images: [{ id: potOfGreed.id }] };
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('checkDBVer')) return new Response(JSON.stringify([{ database_version: '2.0.0' }]), { status: 200 });
      if (url.includes('format=genesys')) return new Response(JSON.stringify({ data: [genesys(potOfGreed.id, potOfGreed.name, 30)] }), { status: 200 });
      await cardsSent; // the card list takes its time
      return new Response(JSON.stringify({ data: [potApi] }), { status: 200 });
    });

    const weekly = refreshIfChanged(fetchFn as unknown as typeof fetch, tiny);
    const daily = refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2)); // the version and the card list: the daily one waits
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toEqual(['https://db.ygoprodeck.com/api/v7/checkDBVer.php', 'https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes']);

    sendCards();
    expect(await weekly).toBe('updated');
    expect(await daily).toBe('unchanged'); // the weekly refresh had just stored the same points
    expect(fetchFn.mock.calls.filter((c) => String(c[0]).includes('format=genesys'))).toHaveLength(2);
    expect(await getCards([potOfGreed.id])).toEqual({ [potOfGreed.id]: { ...trimCard(potApi), genesysPoints: 30 } });
  });

  it('makes a card refresh wait for a points refresh in flight, the other way round', async () => {
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
    let sendList!: () => void;
    const listSent = new Promise<void>((resolve) => (sendList = resolve));
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('format=genesys')) {
        await listSent; // the daily list takes its time
        return new Response(JSON.stringify({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 8)] }), { status: 200 });
      }
      if (url.includes('checkDBVer')) return new Response(JSON.stringify([{ database_version: '1.0.0' }]), { status: 200 });
      throw new Error(`unexpected url ${url}`);
    });

    const daily = refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny);
    const weekly = refreshIfChanged(fetchFn as unknown as typeof fetch, tiny);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toEqual([GENESYS_URL]); // the weekly one has not asked for the version yet

    sendList();
    expect(await daily).toBe('updated');
    expect(await weekly).toBe('unchanged');
    expect(await getCards([darkHole.id])).toEqual({ [darkHole.id]: { ...darkHole, genesysPoints: 8 } });
  });

  it('a failed refresh does not stop the next one, which completes with its own result', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await ensureSeeded(loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]));
    const okFetch = genesysFetch({ data: [genesys(potOfGreed.id, potOfGreed.name, 30), genesys(darkHole.id, darkHole.name, 8)] });

    const first = refreshGenesysPoints(genesysFetch(new Error('offline')) as unknown as typeof fetch, tiny);
    const second = refreshGenesysPoints(okFetch as unknown as typeof fetch, tiny);

    expect(await first).toBe('failed');
    expect(await second).toBe('updated');
    expect(await getCards([darkHole.id])).toEqual({ [darkHole.id]: { ...darkHole, genesysPoints: 8 } });
  });
});

describe('ensureSeeded on a store seeded before Genesys points existed', () => {
  /** The store as an earlier version left it: cards and their database version, no Genesys points. */
  async function earlierStore(cards: CardRecord[]) {
    const db = await openDb();
    const tx = db.transaction(['cards', 'meta'], 'readwrite');
    for (const c of cards) tx.objectStore('cards').put(c);
    tx.objectStore('meta').put('2.0.0', 'dbVersion');
    await new Promise((resolve) => (tx.oncomplete = resolve));
  }

  // After the extension's update: without this, the points would wait for YGOPRODeck's next database change.
  it("copies the bundle's points onto the stored cards once, keeping their other data", async () => {
    const newerPot: CardRecord = { ...potOfGreed, desc: 'Draw 2 cards. (a newer text than the bundle)' };
    await earlierStore([newerPot, darkHole]);
    const load = loadBundled([{ ...potOfGreed, genesysPoints: 30 }, darkHole]);

    await ensureSeeded(load);

    expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({
      [potOfGreed.id]: { ...newerPot, genesysPoints: 30 },
      [darkHole.id]: darkHole,
    });
    expect(await getMeta()).toMatchObject({ dbVersion: '2.0.0', cardCount: 2 });
    await ensureSeeded(load);
    expect(load).toHaveBeenCalledTimes(1); // once: later calls stay a no-op
  });

  // At worker start, the backfill and the daily points refresh can run together. The backfill must wait for the
  // refresh (card-store.ts oneRefreshAtATime): reading its "done" flag before the refresh commits, it would later
  // put the bundle's points back on a card the refresh had just taken them from.
  it("waits for a points refresh in flight, so it never puts the bundle's points back on a card the refresh took them from", async () => {
    await earlierStore([{ ...potOfGreed, genesysPoints: 30 }, darkHole]); // an earlier version's store, the flag unset
    let sendList!: () => void;
    const listSent = new Promise<void>((resolve) => (sendList = resolve));
    const fetchFn = vi.fn(async () => {
      await listSent;
      return new Response(JSON.stringify({ data: [{ id: potOfGreed.id, name: potOfGreed.name, misc_info: [{ genesys_points: 0 }] }, { id: darkHole.id, name: darkHole.name, misc_info: [{ genesys_points: 8 }] }] }), { status: 200 });
    });
    let sendBundle!: () => void;
    const bundleSent = new Promise<void>((resolve) => (sendBundle = resolve));
    const load = vi.fn(async () => {
      await bundleSent; // the bundle takes its time to load
      return { dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', cards: [{ ...potOfGreed, genesysPoints: 30 }, darkHole] };
    });

    const refresh = refreshGenesysPoints(fetchFn as unknown as typeof fetch, tiny);
    const seeded = ensureSeeded(load);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    sendList();
    expect(await refresh).toBe('updated'); // Pot of Greed lost its points
    sendBundle();
    await seeded;

    expect(await getCards([potOfGreed.id, darkHole.id])).toEqual({ [potOfGreed.id]: potOfGreed, [darkHole.id]: { ...darkHole, genesysPoints: 8 } });
  });
});

describe('loadBundledCards', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFiles(files: Record<string, unknown>) {
    vi.stubGlobal('chrome', { runtime: { getURL: (rel: string) => `ext://${rel}` } });
    const fetchMock = vi.fn(async (url: string) => {
      const rel = url.replace('ext://', '');
      return rel in files ? new Response(JSON.stringify(files[rel])) : new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('returns a single-file snapshot as it is (Chrome, Opera)', async () => {
    const snapshot = { dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', cards: [potOfGreed, darkHole] };
    const fetchMock = stubFiles({ 'data/cards.json': snapshot });
    expect(await loadBundledCards()).toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("joins the Firefox build's part files in their listed order", async () => {
    stubFiles({
      'data/cards.json': { dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', parts: ['data/cards-1.json', 'data/cards-2.json'] },
      'data/cards-1.json': { cards: [darkHole] },
      'data/cards-2.json': { cards: [potOfGreed] },
    });
    expect(await loadBundledCards()).toEqual({
      dbVersion: '1.0.0',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cards: [darkHole, potOfGreed],
    });
  });

  it('fails when a listed part is missing, so the next seed tries again', async () => {
    stubFiles({ 'data/cards.json': { dbVersion: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', parts: ['data/cards-1.json'] } });
    await expect(loadBundledCards()).rejects.toThrow('data/cards-1.json: HTTP 404');
  });
});
