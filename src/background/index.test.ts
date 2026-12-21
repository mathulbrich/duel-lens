import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// `./scan` is mocked so importing index.ts (which wires real chrome.* listeners and
// calls startScan from a couple of places) never touches captureVisibleTab et al.;
// that flow already has its own thorough tests in scan.test.ts. This file only checks
// the E2E debug hook the lead asked for: Puppeteer can't press a keyboard shortcut, so
// `duelLensDebug.startScan` gives the E2E test the same entry point `scan-card` uses.
vi.mock('./scan', () => ({ startScan: vi.fn().mockResolvedValue(undefined) }));
// `./router` is mocked for the onMessage tests below, so they can drive handleMessage's
// resolve/reject timing directly without exercising the real card store/offscreen flow
// (already covered by router.test.ts).
vi.mock('./router', () => ({ handleMessage: vi.fn() }));
// `./panel` is mocked for the open-panel command test below, so it can check *that* the command
// routes through the Opera-compatible helper, with which args, without a real chrome.sidePanel/chrome.windows
// (panel.test.ts already covers the helper's own sidePanel/popup-fallback/reuse behaviour).
vi.mock('./panel', () => ({ openPanel: vi.fn().mockResolvedValue(undefined) }));
// `./card-store` is mocked for the onInstalled tests below, so they can check the alarm
// guard without a real IndexedDB (card-store.test.ts already covers ensureSeeded/refreshIfChanged).
vi.mock('./card-store', () => ({
  ensureSeeded: vi.fn().mockResolvedValue(undefined),
  loadBundledCards: vi.fn(),
  refreshIfChanged: vi.fn().mockResolvedValue('unchanged'),
  refreshGenesysPoints: vi.fn().mockResolvedValue('unchanged'),
}));
// `./index-update` is mocked for the onInstalled/onStartup/onAlarm tests below, so they can
// check *whether* an index update was triggered without exercising a real run
// (index-update.test.ts already covers runIndexUpdate/runIndexUpdateIfStale themselves).
vi.mock('./index-update', () => ({
  runIndexUpdate: vi.fn().mockResolvedValue(undefined),
  runIndexUpdateIfStale: vi.fn().mockResolvedValue(undefined),
}));
// `./offscreen-client` is mocked for the idle-alarm test below (offscreen-client.test.ts covers
// the close itself).
vi.mock('./offscreen-client', () => ({
  OFFSCREEN_IDLE_ALARM: 'close-idle-offscreen',
  closeOffscreenIfIdle: vi.fn().mockResolvedValue(undefined),
  warmLiveOffscreen: vi.fn().mockResolvedValue(undefined),
}));

// `./live` is mocked so importing index.ts never reaches the engine; live.test.ts covers the session itself. Here:
// that the shortcut, the menu, the tab events and the settings reach it.
vi.mock('./live', () => ({
  LIVE_COMMAND: 'live-toggle',
  liveBackground: {
    toggle: vi.fn().mockResolvedValue(undefined),
    tabUpdated: vi.fn().mockResolvedValue(undefined),
    tabRemoved: vi.fn().mockResolvedValue(undefined),
    settingsChanged: vi.fn().mockResolvedValue(undefined),
  },
}));

// `./secure-store` is mocked for the start-up move below (secure-store.test.ts covers the move itself).
vi.mock('./secure-store', () => ({ migrateLegacyStorage: vi.fn().mockResolvedValue({ copied: [], removed: [] }) }));

function addListenerSpy() {
  return { addListener: vi.fn() };
}

function fakeChrome() {
  return {
    runtime: {
      id: 'abc',
      onInstalled: addListenerSpy(),
      onStartup: addListenerSpy(),
      onMessage: addListenerSpy(),
      getURL: (p: string) => `chrome-extension://abc/${p}`,
    },
    alarms: { onAlarm: addListenerSpy(), create: vi.fn(), get: vi.fn().mockResolvedValue(undefined), clear: vi.fn().mockResolvedValue(true) },
    management: { getSelf: vi.fn().mockResolvedValue({ installType: 'normal' }) },
    commands: { onCommand: addListenerSpy() },
    action: { onClicked: addListenerSpy() },
    contextMenus: { onClicked: addListenerSpy(), removeAll: vi.fn((done?: () => void) => done?.()), create: vi.fn(), update: vi.fn() },
    windows: { WINDOW_ID_CURRENT: -2 },
    tabs: {
      get: vi.fn().mockResolvedValue({ id: 5, windowId: 1 }),
      query: vi.fn().mockResolvedValue([{ id: 9, windowId: 2 }]),
      create: vi.fn().mockResolvedValue({ id: 12, windowId: 1 }),
      onUpdated: addListenerSpy(),
      onRemoved: addListenerSpy(),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    },
    sidePanel: { open: vi.fn().mockResolvedValue(undefined) },
    permissions: { onRemoved: addListenerSpy(), contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(true) },
    scripting: {
      getRegisteredContentScripts: vi.fn().mockResolvedValue([]),
      registerContentScripts: vi.fn().mockResolvedValue(undefined),
      unregisterContentScripts: vi.fn().mockResolvedValue(undefined),
      executeScript: vi.fn().mockResolvedValue([]),
    },
    storage: {
      local: { setAccessLevel: vi.fn().mockResolvedValue(undefined), set: vi.fn().mockResolvedValue(undefined), get: vi.fn().mockResolvedValue({}), remove: vi.fn().mockResolvedValue(undefined) },
      session: { set: vi.fn().mockResolvedValue(undefined), get: vi.fn().mockResolvedValue({}) },
      onChanged: addListenerSpy(),
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('chrome', fakeChrome());
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (vi.isMockFunction(Date.now)) (Date.now as Mock).mockRestore();
  delete (globalThis as { duelLensDebug?: unknown }).duelLensDebug;
});

// Decision D-FF2: 0.9.2's API key and history move out of chrome.storage.local at every worker start.
describe('the move to the private store', () => {
  it('runs at start-up', async () => {
    const { migrateLegacyStorage } = await import('./secure-store');
    await import('./index');
    expect(migrateLegacyStorage).toHaveBeenCalledTimes(1);
  });

  it('still starts when the move fails, and says so as an error (the next start tries again)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { migrateLegacyStorage } = await import('./secure-store');
    vi.mocked(migrateLegacyStorage).mockRejectedValueOnce(new Error('IndexedDB is unavailable'));
    await expect(import('./index')).resolves.toBeDefined();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not move the API key and history/), expect.any(Error)));
    error.mockRestore();
  });
});

describe('storage access', () => {
  // The settings live in chrome.storage.local, which content scripts, running in page renderers, can read by
  // default (the API key and the scan history no longer do: secure-store.ts).
  it('restricts chrome.storage.local to extension pages and the service worker at start-up', async () => {
    await import('./index');
    const local = (chrome as unknown as { storage: { local: { setAccessLevel: Mock } } }).storage.local;
    await vi.waitFor(() => expect(local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' }));
  });

  it('still starts when this Chrome cannot restrict chrome.storage.local, and says so as an error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    (chrome as unknown as { storage: { local: object } }).storage.local = {};
    await expect(import('./index')).resolves.toBeDefined();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not restrict chrome\.storage\.local/), expect.anything()));
    error.mockRestore();
  });

  // Security review L1: until the restriction is in place, a content script could read the settings
  // (the API key). No message is handled, so no settings read happens, before it is.
  describe('message handling waits for the restriction', () => {
    const CONTENT = { id: 'abc', url: 'https://www.youtube.com/watch?v=x', tab: { id: 5, windowId: 1 } };
    type Listener = (message: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
    const listenerOf = () => (chrome.runtime.onMessage.addListener as Mock).mock.calls[0][0] as Listener;
    const local = () => (chrome as unknown as { storage: { local: { setAccessLevel: Mock } } }).storage.local;

    it('handles no message until setAccessLevel has resolved', async () => {
      let lock!: () => void;
      local().setAccessLevel.mockReturnValue(new Promise<void>((resolve) => (lock = resolve)));
      const { handleMessage } = await import('./router');
      (handleMessage as Mock).mockResolvedValue({ ok: true });
      await import('./index');
      const sendResponse = vi.fn();

      expect(listenerOf()({ type: 'open-options' }, CONTENT, sendResponse)).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(handleMessage).not.toHaveBeenCalled();

      lock();
      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));
      expect(handleMessage).toHaveBeenCalledTimes(1);
    });

    it('still handles messages when setAccessLevel rejects, after logging an error', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      local().setAccessLevel.mockRejectedValue(new Error('not supported'));
      const { handleMessage } = await import('./router');
      (handleMessage as Mock).mockResolvedValue({ ok: true });
      await import('./index');
      const sendResponse = vi.fn();

      listenerOf()({ type: 'open-options' }, CONTENT, sendResponse);

      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not restrict chrome\.storage\.local/), expect.any(Error));
      error.mockRestore();
    });

    // "Keep in side panel": sidePanel.open() needs the user gesture its message carries, so once the
    // restriction is in place a message goes to the router at once, not a turn later.
    it('hands a message to the router synchronously once the restriction is in place', async () => {
      const { handleMessage } = await import('./router');
      (handleMessage as Mock).mockResolvedValue({ ok: true });
      await import('./index');
      await vi.waitFor(() => expect(local().setAccessLevel).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0)); // let it settle

      listenerOf()({ type: 'show-in-panel', entryId: 'e1' }, CONTENT, vi.fn());

      expect(handleMessage).toHaveBeenCalledWith({ type: 'show-in-panel', entryId: 'e1' }, CONTENT);
    });
  });
});

describe('duelLensDebug', () => {
  it('exists after the background module loads, and delegates to startScan for an explicit tab id', async () => {
    await import('./index');
    const { startScan } = await import('./scan');

    expect((globalThis as any).duelLensDebug).toBeDefined();
    await (globalThis as any).duelLensDebug.startScan(5);

    expect(chrome.tabs.get).toHaveBeenCalledWith(5);
    expect(startScan).toHaveBeenCalledWith({ id: 5, windowId: 1 });
  });

  it('resolves the active tab when no tab id is given', async () => {
    await import('./index');
    const { startScan } = await import('./scan');

    await (globalThis as any).duelLensDebug.startScan();

    expect(chrome.tabs.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    expect(startScan).toHaveBeenCalledWith({ id: 9, windowId: 2 });
  });

  // Puppeteer can't click "Agree and start" before every run: without the consent, each E2E scan
  // would open the welcome page instead (scan.ts).
  it('records the first-run consent, as "Agree and start" does', async () => {
    await import('./index');

    await (globalThis as any).duelLensDebug.grantConsent();

    expect(chrome.storage.local.set).toHaveBeenCalledWith({ consentedAt: expect.any(Number) });
  });
});

describe('onInstalled', () => {
  function installedListener() {
    return (chrome.runtime.onInstalled.addListener as Mock).mock.calls[0][0] as (details?: { reason: string }) => void | Promise<void>;
  }

  // The welcome page is where the user gives the first-run consent (legal-audit.md B4).
  it('opens the welcome page on a fresh install', async () => {
    await import('./index');
    await installedListener()({ reason: 'install' });

    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://abc/welcome.html' });
  });

  it('does not open it for an extension update, a Chrome update, or without details', async () => {
    await import('./index');
    await installedListener()({ reason: 'update' });
    await installedListener()({ reason: 'chrome_update' });
    await installedListener()();

    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  // Audit M1: at every worker start, not only onInstalled (Firefox drops alarms on a restart). Review Important 1 /
  // ledger M8: never re-created when one exists, so a Chrome update or a worker waking up doesn't reset its timer.
  it('creates the weekly refresh alarm at worker start when none exists, due a week from now', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await import('./index');

    expect(chrome.alarms.get).toHaveBeenCalledWith('refresh-cards');
    const week = 7 * 24 * 60;
    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('refresh-cards', { when: 1_000_000 + week * 60_000, periodInMinutes: week }));
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ refreshDueAt: 1_000_000 + week * 60_000 });
  });

  it('re-creates a lost alarm for when the refresh was due, not a week later (a browser restarted daily)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    (chrome.storage.local.get as Mock).mockResolvedValue({ refreshDueAt: 5_000_000 });
    await import('./index');

    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('refresh-cards', { when: 5_000_000, periodInMinutes: 7 * 24 * 60 }));
    expect(chrome.storage.local.set).not.toHaveBeenCalledWith(expect.objectContaining({ refreshDueAt: expect.anything() }));
  });

  it('runs an overdue refresh a minute after the worker starts', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
    (chrome.storage.local.get as Mock).mockResolvedValue({ refreshDueAt: 5_000_000 });
    await import('./index');

    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('refresh-cards', { when: 9_060_000, periodInMinutes: 7 * 24 * 60 }));
  });

  // The Genesys points change a few times a month without a database version change, so they get their own
  // daily alarm, armed and re-armed the same way as the weekly one (its own due time, so a lost one is re-created
  // for when it was due).
  it('creates the daily Genesys points alarm at worker start when none exists, due a day from now', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await import('./index');

    expect(chrome.alarms.get).toHaveBeenCalledWith('refresh-genesys');
    const day = 24 * 60;
    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('refresh-genesys', { when: 1_000_000 + day * 60_000, periodInMinutes: day }));
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ genesysDueAt: 1_000_000 + day * 60_000 });
  });

  it('re-creates a lost Genesys points alarm for when it was due', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    (chrome.storage.local.get as Mock).mockImplementation(async (key: string) => (key === 'genesysDueAt' ? { genesysDueAt: 5_000_000 } : {}));
    await import('./index');

    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('refresh-genesys', { when: 5_000_000, periodInMinutes: 24 * 60 }));
    expect(chrome.storage.local.set).not.toHaveBeenCalledWith(expect.objectContaining({ genesysDueAt: expect.anything() }));
  });

  it('reports a refused alarm in its own diagnostic, not as an unhandled rejection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    (chrome.alarms.create as Mock).mockRejectedValue(new Error('no alarms here'));
    await import('./index');

    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('Duel Lens: failed to check the refresh-cards alarm', expect.any(Error)));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('Duel Lens: failed to check the refresh-genesys alarm', expect.any(Error)));
  });

  it('does not reset an already-scheduled alarm (a Chrome update, a worker waking up)', async () => {
    (chrome.alarms.get as Mock).mockResolvedValue({ name: 'refresh-cards' });
    await import('./index');
    await installedListener()();

    await vi.waitFor(() => expect(chrome.alarms.get).toHaveBeenCalled());
    await Promise.resolve();
    expect(chrome.alarms.create).not.toHaveBeenCalled();
  });

  // The self-updating artwork index's "first run after install" trigger.
  it('triggers a (staleness-gated) index update once seeding succeeds', async () => {
    const { runIndexUpdateIfStale } = await import('./index-update');
    await import('./index');

    await installedListener()();

    await vi.waitFor(() => expect(runIndexUpdateIfStale).toHaveBeenCalledTimes(1));
  });

  it('does not trigger an index update when seeding itself fails', async () => {
    const { ensureSeeded } = await import('./card-store');
    (ensureSeeded as Mock).mockRejectedValueOnce(new Error('quota exceeded'));
    const { runIndexUpdateIfStale } = await import('./index-update');
    await import('./index');

    await installedListener()();

    await vi.waitFor(() => expect(chrome.alarms.get).toHaveBeenCalled()); // let the listener's async work settle
    expect(runIndexUpdateIfStale).not.toHaveBeenCalled();
  });
});

describe('onStartup', () => {
  it("ticks the icon menu's Live check item as the setting is, at every worker start", async () => {
    await import('./index');
    await vi.waitFor(() => expect(chrome.contextMenus.update).toHaveBeenCalledWith('live-toggle', { checked: false }, expect.any(Function)));
  });

  it('triggers a (staleness-gated) index update, for a long-idle worker catching up', async () => {
    const { runIndexUpdateIfStale } = await import('./index-update');
    await import('./index');
    const listener = (chrome.runtime.onStartup.addListener as Mock).mock.calls[0][0] as () => void;

    listener();

    await vi.waitFor(() => expect(runIndexUpdateIfStale).toHaveBeenCalledTimes(1));
  });
});

describe('onAlarm', () => {
  function alarmListener() {
    return (chrome.alarms.onAlarm.addListener as Mock).mock.calls[0][0] as (alarm: { name: string }) => void;
  }

  it('triggers an (unconditional) index update when the weekly refresh finds new cards', async () => {
    const { refreshIfChanged } = await import('./card-store');
    (refreshIfChanged as Mock).mockResolvedValue('updated');
    const { runIndexUpdate } = await import('./index-update');
    await import('./index');

    alarmListener()({ name: 'refresh-cards' });

    await vi.waitFor(() => expect(runIndexUpdate).toHaveBeenCalledTimes(1));
  });

  it('does not trigger an index update when the refresh finds nothing new', async () => {
    const { refreshIfChanged } = await import('./card-store');
    (refreshIfChanged as Mock).mockResolvedValue('unchanged');
    const { runIndexUpdate } = await import('./index-update');
    await import('./index');

    alarmListener()({ name: 'refresh-cards' });

    await vi.waitFor(() => expect(refreshIfChanged).toHaveBeenCalledTimes(1)); // let the listener's async work settle
    expect(runIndexUpdate).not.toHaveBeenCalled();
  });

  it('does not trigger an index update when the refresh check fails', async () => {
    const { refreshIfChanged } = await import('./card-store');
    (refreshIfChanged as Mock).mockResolvedValue('failed');
    const { runIndexUpdate } = await import('./index-update');
    await import('./index');

    alarmListener()({ name: 'refresh-cards' });

    await vi.waitFor(() => expect(refreshIfChanged).toHaveBeenCalledTimes(1));
    expect(runIndexUpdate).not.toHaveBeenCalled();
  });

  it('stores when the next refresh is due as the weekly refresh runs', async () => {
    await import('./index');
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000);

    alarmListener()({ name: 'refresh-cards' });

    expect(chrome.storage.local.set).toHaveBeenCalledWith({ refreshDueAt: 2_000_000 + 7 * 24 * 60 * 60_000 });
  });

  it('refreshes the Genesys points alone when the daily alarm fires, and stores when it is next due', async () => {
    const { refreshIfChanged, refreshGenesysPoints } = await import('./card-store');
    const { runIndexUpdate } = await import('./index-update');
    await import('./index');
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000);

    alarmListener()({ name: 'refresh-genesys' });

    await vi.waitFor(() => expect(refreshGenesysPoints).toHaveBeenCalledTimes(1));
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ genesysDueAt: 2_000_000 + 24 * 60 * 60_000 });
    expect(refreshIfChanged).not.toHaveBeenCalled(); // not the card list: that stays weekly
    expect(runIndexUpdate).not.toHaveBeenCalled(); // points change no artwork
  });

  // The tests run as the E2E build (vitest.config.ts), which the harness loads unpacked: it never asks GitHub.
  it('sets no update check in the E2E build (update-check.test.ts tests the check itself)', async () => {
    (chrome.management.getSelf as Mock).mockResolvedValue({ installType: 'development' });
    await import('./index');
    await vi.waitFor(() => expect(chrome.alarms.get).toHaveBeenCalledWith('refresh-cards'));
    expect(chrome.management.getSelf).not.toHaveBeenCalled();
    expect(chrome.alarms.create).not.toHaveBeenCalledWith('update-check', expect.anything());
  });

  it('ignores alarms other than the weekly refresh', async () => {
    const { refreshIfChanged } = await import('./card-store');
    const { closeOffscreenIfIdle } = await import('./offscreen-client');
    await import('./index');

    alarmListener()({ name: 'something-else' });

    expect(refreshIfChanged).not.toHaveBeenCalled();
    expect(closeOffscreenIfIdle).not.toHaveBeenCalled();
  });

  it('closes the offscreen document, if it is idle, when its idle alarm fires', async () => {
    const { refreshIfChanged } = await import('./card-store');
    const { closeOffscreenIfIdle, OFFSCREEN_IDLE_ALARM } = await import('./offscreen-client');
    await import('./index');

    alarmListener()({ name: OFFSCREEN_IDLE_ALARM });

    await vi.waitFor(() => expect(closeOffscreenIfIdle).toHaveBeenCalledTimes(1));
    expect(closeOffscreenIfIdle).toHaveBeenCalledWith(false); // Live check off: nothing keeps it
    expect(refreshIfChanged).not.toHaveBeenCalled();
  });

  it('keeps the offscreen document (its models) when its idle alarm fires while Live check is on', async () => {
    (chrome.storage.local.get as Mock).mockResolvedValue({ settings: { live: { check: true } } });
    const { closeOffscreenIfIdle, OFFSCREEN_IDLE_ALARM } = await import('./offscreen-client');
    await import('./index');

    alarmListener()({ name: OFFSCREEN_IDLE_ALARM });

    await vi.waitFor(() => expect(closeOffscreenIfIdle).toHaveBeenCalledWith(true));
  });
});

describe('onMessage', () => {
  /** The content script, in a YouTube tab. */
  const CONTENT = { id: 'abc', url: 'https://www.youtube.com/watch?v=x', tab: { id: 5, windowId: 1 } };
  /** The options page, opened in a tab. */
  const OPTIONS = { id: 'abc', url: 'chrome-extension://abc/options.html', tab: { id: 6, windowId: 1 } };
  /** The side panel (no tab). */
  const PANEL = { id: 'abc', url: 'chrome-extension://abc/sidepanel.html' };

  async function messageListener() {
    await import('./index');
    return (chrome.runtime.onMessage.addListener as Mock).mock.calls[0][0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (r: unknown) => void,
    ) => boolean;
  }

  it('sends the handled response exactly once', async () => {
    const { handleMessage } = await import('./router');
    (handleMessage as Mock).mockResolvedValue({ ok: true });
    const listener = await messageListener();
    const sendResponse = vi.fn();

    const keepOpen = listener({ type: 'open-options' }, CONTENT, sendResponse);

    expect(keepOpen).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
  });

  // Review: `.then(sendResponse)` throwing (tab closed mid-scan, so the port is gone)
  // used to reject into a `.catch` that called the same throwing sendResponse again,
  // producing an unhandled rejection. It must be attempted at most once, guarded by try/catch.
  it('does not call sendResponse a second time when it throws itself (tab closed mid-scan)', async () => {
    const { handleMessage } = await import('./router');
    (handleMessage as Mock).mockResolvedValue({ ok: true });
    const listener = await messageListener();
    const sendResponse = vi.fn(() => {
      throw new Error('Attempting to use a disconnected port object');
    });

    listener({ type: 'open-options' }, CONTENT, sendResponse);

    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0)); // let any further .then/.catch settle
    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('still answers (once) when handleMessage itself rejects', async () => {
    const { handleMessage } = await import('./router');
    (handleMessage as Mock).mockRejectedValue(new Error('boom'));
    const listener = await messageListener();
    const sendResponse = vi.fn();

    listener({ type: 'recognize' }, CONTENT, sendResponse);

    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'boom' });
  });

  // Security review M2 and L3: who may send what (src/shared/messages.ts, BACKGROUND_SENDERS).
  describe('senders', () => {
    it('drops a message from another extension: no answer at all, and nothing handled', async () => {
      const { handleMessage } = await import('./router');
      const listener = await messageListener();
      const sendResponse = vi.fn();

      for (const sender of [{ id: 'other', url: 'chrome-extension://other/bg.js' }, { url: 'chrome-extension://abc/options.html' }, {}]) {
        expect(listener({ type: 'recognize' }, sender, sendResponse)).toBe(false);
      }

      await new Promise((r) => setTimeout(r, 10));
      expect(sendResponse).not.toHaveBeenCalled();
      expect(handleMessage).not.toHaveBeenCalled();
    });

    it("refuses a content script the messages meant for Duel Lens's own pages, with a clear error", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { handleMessage } = await import('./router');
      const listener = await messageListener();

      for (const type of ['grant-consent', 'get-status', 'refresh-cards', 'update-index', 'test-ai', 'self-destruct']) {
        const sendResponse = vi.fn();
        expect(listener({ type }, CONTENT, sendResponse)).toBe(false);
        expect(sendResponse).toHaveBeenCalledWith({
          ok: false,
          error: `Duel Lens accepts "${type}" only from its own pages, not from a content script.`,
        });
      }

      await new Promise((r) => setTimeout(r, 10));
      expect(handleMessage).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('handles the overlay\'s messages from a content script', async () => {
      const { handleMessage } = await import('./router');
      (handleMessage as Mock).mockResolvedValue({ ok: true });
      const listener = await messageListener();

      for (const type of ['recognize', 'get-cards', 'get-image', 'correct', 'show-in-panel', 'ask-ai', 'open-options']) {
        const sendResponse = vi.fn();
        expect(listener({ type }, CONTENT, sendResponse)).toBe(true);
        await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));
      }
      expect(handleMessage).toHaveBeenCalledTimes(7);
    });

    it("handles every message from Duel Lens's own pages, a page in a tab included (options, welcome)", async () => {
      const { handleMessage } = await import('./router');
      (handleMessage as Mock).mockResolvedValue({ ok: true });
      const listener = await messageListener();

      for (const [type, sender] of [
        ['grant-consent', { ...OPTIONS, url: 'chrome-extension://abc/welcome.html#consent' }],
        ['get-status', OPTIONS],
        ['test-ai', OPTIONS],
        ['get-cards', PANEL],
      ] as const) {
        const sendResponse = vi.fn();
        expect(listener({ type }, sender, sendResponse)).toBe(true);
        await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));
        expect(handleMessage).toHaveBeenLastCalledWith({ type }, sender);
      }
    });

    it('leaves messages for the offscreen document to it, whoever sent them', async () => {
      const { handleMessage } = await import('./router');
      const listener = await messageListener();
      const sendResponse = vi.fn();

      expect(listener({ target: 'offscreen', type: 'recognize' }, CONTENT, sendResponse)).toBe(false);
      expect(listener({ target: 'offscreen', type: 'recognize' }, { id: 'abc', url: 'chrome-extension://abc/background.js' }, sendResponse)).toBe(false);

      expect(sendResponse).not.toHaveBeenCalled();
      expect(handleMessage).not.toHaveBeenCalled();
    });
  });
});

// The crop build (`--no-remote-images`: __DUEL_LENS_REMOTE_IMAGES__ false) downloads no artwork from
// images.ygoprodeck.com: the artwork index is the bundled one only (legal-audit.md B2, decision D3). The
// weekly card data refresh (db.ygoprodeck.com) still runs.
describe('without remote images (the crop build, --no-remote-images)', () => {
  beforeEach(() => {
    vi.stubGlobal('__DUEL_LENS_REMOTE_IMAGES__', false);
  });

  it('seeds the card data on install, but starts no artwork index update', async () => {
    const { ensureSeeded } = await import('./card-store');
    const { runIndexUpdate, runIndexUpdateIfStale } = await import('./index-update');
    await import('./index');
    const installed = (chrome.runtime.onInstalled.addListener as Mock).mock.calls[0][0] as (d: { reason: string }) => void;

    installed({ reason: 'install' });

    await vi.waitFor(() => expect(ensureSeeded).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalled()); // let the listener's async work settle
    expect(runIndexUpdateIfStale).not.toHaveBeenCalled();
    expect(runIndexUpdate).not.toHaveBeenCalled();
  });

  it('starts no artwork index update when Chrome starts', async () => {
    const { runIndexUpdateIfStale } = await import('./index-update');
    await import('./index');
    const listener = (chrome.runtime.onStartup.addListener as Mock).mock.calls[0][0] as () => void;

    listener();

    await new Promise((r) => setTimeout(r, 0));
    expect(runIndexUpdateIfStale).not.toHaveBeenCalled();
  });

  it('still refreshes the card data weekly, without indexing the new cards\' artwork', async () => {
    const { refreshIfChanged } = await import('./card-store');
    (refreshIfChanged as Mock).mockResolvedValue('updated');
    const { runIndexUpdate } = await import('./index-update');
    await import('./index');
    const alarm = (chrome.alarms.onAlarm.addListener as Mock).mock.calls[0][0] as (a: { name: string }) => void;

    alarm({ name: 'refresh-cards' });

    await vi.waitFor(() => expect(refreshIfChanged).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(runIndexUpdate).not.toHaveBeenCalled();
  });
});

describe('"Find a card by name" (find-card.ts)', () => {
  it('opens the side panel with its search box focused, from the shortcut and from the toolbar icon\'s menu', async () => {
    const { openPanel } = await import('./panel');
    await import('./index');
    const command = (chrome.commands.onCommand.addListener as Mock).mock.calls[0][0] as (command: string, tab?: chrome.tabs.Tab) => void;
    command('find-card', { windowId: 1, id: 2 } as chrome.tabs.Tab);
    expect(openPanel).toHaveBeenCalledWith({ windowId: 1, tabId: 2 });
    expect(chrome.storage.session.set).toHaveBeenCalledWith({ panelFocus: { what: 'search', at: expect.any(Number) } });

    const menu = (chrome.contextMenus.onClicked.addListener as Mock).mock.calls[0][0] as (info: { menuItemId: string }, tab?: chrome.tabs.Tab) => void;
    menu({ menuItemId: 'find-card' }, { windowId: 3, id: 4 } as chrome.tabs.Tab);
    expect(openPanel).toHaveBeenLastCalledWith({ windowId: 3, tabId: 4 });
    menu({ menuItemId: 'something-else' }, { windowId: 5, id: 6 } as chrome.tabs.Tab);
    expect(openPanel).toHaveBeenCalledTimes(2);
  });

  it("puts the item in the toolbar icon's menu on install and update", async () => {
    await import('./index');
    const installed = (chrome.runtime.onInstalled.addListener as Mock).mock.calls[0][0] as (d: { reason: string }) => void;
    try {
      installed({ reason: 'update' });
    } catch {
      // the rest of onInstalled needs more of chrome than this test fakes
    }
    await vi.waitFor(() =>
      expect(chrome.contextMenus.create).toHaveBeenCalledWith({ id: 'find-card', title: 'Find a card by name…', contexts: ['action'] }, expect.any(Function)),
    );
  });
});

describe('Live (live.ts)', () => {
  const tab = { id: 4, windowId: 3 } as chrome.tabs.Tab;

  it('the live-toggle command and the menu item turn Live check on: every site is asked for in the gesture', async () => {
    await import('./index');
    await vi.waitFor(() => expect(chrome.contextMenus.update).toHaveBeenCalledWith('live-toggle', { checked: false }, expect.any(Function)));
    const command = (chrome.commands.onCommand.addListener as Mock).mock.calls[0][0] as (command: string, tab?: chrome.tabs.Tab) => void;
    command('live-toggle', tab);
    expect(chrome.permissions.request).toHaveBeenCalledTimes(1); // synchronously, before any await
    expect(chrome.permissions.request).toHaveBeenLastCalledWith({ origins: ['<all_urls>'] });

    const menu = (chrome.contextMenus.onClicked.addListener as Mock).mock.calls[0][0] as (info: { menuItemId: string; checked?: boolean }, tab?: chrome.tabs.Tab) => void;
    menu({ menuItemId: 'live-toggle', checked: true }, { id: 8, windowId: 3 } as chrome.tabs.Tab);
    expect(chrome.permissions.request).toHaveBeenCalledTimes(2);
    // No consent yet: the switch stays off, and the item is unticked again.
    await vi.waitFor(() => expect(chrome.contextMenus.update).toHaveBeenCalledTimes(3));
    expect(chrome.contextMenus.update).toHaveBeenLastCalledWith('live-toggle', { checked: false }, expect.any(Function));
    expect(chrome.storage.local.set).not.toHaveBeenCalledWith({ settings: expect.objectContaining({ live: expect.objectContaining({ check: true }) }) });
  });

  it("puts the Live check switch in the toolbar icon's menu on install", async () => {
    await import('./index');
    const installed = (chrome.runtime.onInstalled.addListener as Mock).mock.calls[0][0] as (d: { reason: string }) => void;
    try {
      installed({ reason: 'update' });
    } catch {
      // the rest of onInstalled needs more of chrome than this test fakes
    }
    await vi.waitFor(() =>
      expect(chrome.contextMenus.create).toHaveBeenCalledWith(
        { id: 'live-toggle', type: 'checkbox', checked: false, title: 'Live check', contexts: ['action'] },
        expect.any(Function),
      ),
    );
  });

  it('follows the tab: a finished load, a closed tab', async () => {
    const { liveBackground } = await import('./live');
    await import('./index');
    expect((chrome.tabs.onUpdated.addListener as Mock).mock.calls[0]).toHaveLength(1); // Chrome's event takes no filter
    const updated = (chrome.tabs.onUpdated.addListener as Mock).mock.calls[0][0] as (id: number, info: { status?: string }) => void;
    updated(4, { status: 'complete' });
    expect(liveBackground.tabUpdated).toHaveBeenCalledWith(4, { status: 'complete' });
    const removed = (chrome.tabs.onRemoved.addListener as Mock).mock.calls[0][0] as (id: number) => void;
    removed(4);
    expect(liveBackground.tabRemoved).toHaveBeenCalledWith(4);
  });

  it('passes a change of the Live settings on, and ignores other storage changes', async () => {
    const { liveBackground } = await import('./live');
    (chrome.storage.local.get as Mock).mockResolvedValue({ settings: { live: { effort: 'light', showLabel: false } } });
    await import('./index');
    const changed = (chrome.storage.onChanged.addListener as Mock).mock.calls[0][0] as (c: Record<string, unknown>, area: string) => void;
    changed({ settings: {} }, 'session');
    changed({ other: {} }, 'local');
    expect(liveBackground.settingsChanged).not.toHaveBeenCalled();
    changed({ settings: {} }, 'local');
    await vi.waitFor(() => expect(liveBackground.settingsChanged).toHaveBeenCalledWith({ effort: 'light', showLabel: false, check: false }, 'full'));
  });

  it('loads the engine when Live check is switched on (not when it was on already, nor when switched off)', async () => {
    const { warmLiveOffscreen } = await import('./offscreen-client');
    (chrome.storage.local.get as Mock).mockResolvedValue({ settings: { live: { check: true } } });
    await import('./index');
    const changed = (chrome.storage.onChanged.addListener as Mock).mock.calls[0][0] as (c: Record<string, unknown>, area: string) => void;
    changed({ settings: { oldValue: { live: { check: true } } } }, 'local');
    changed({ settings: { oldValue: { live: { check: false } } } }, 'local');
    await vi.waitFor(() => expect(warmLiveOffscreen).toHaveBeenCalledTimes(1));
  });

  it('the debug hook toggles Live on a tab, and reads the log', async () => {
    const { liveBackground } = await import('./live');
    await import('./index');
    await (globalThis as any).duelLensDebug.toggleLive(5);
    expect(chrome.tabs.get).toHaveBeenCalledWith(5);
    expect(liveBackground.toggle).toHaveBeenCalledWith({ id: 5, windowId: 1 });
    (chrome.storage.session.get as Mock).mockResolvedValue({ live: { tabId: 5 } });
    expect(await (globalThis as any).duelLensDebug.liveLog()).toEqual({ tabId: 5 });
    (chrome.storage.session.get as Mock).mockResolvedValue({});
    expect(await (globalThis as any).duelLensDebug.liveLog()).toBeNull();
  });
});

describe('commands.onCommand', () => {
  it('routes "open-panel" through the Opera-compatible helper (panel.ts), not chrome.sidePanel directly', async () => {
    const { openPanel } = await import('./panel');
    await import('./index');
    const listener = (chrome.commands.onCommand.addListener as Mock).mock.calls[0][0] as (command: string, tab?: chrome.tabs.Tab) => void;

    listener('open-panel', { windowId: 1, id: 2 } as chrome.tabs.Tab);

    expect(openPanel).toHaveBeenCalledWith({ windowId: 1, tabId: 2 });
  });

  it('logs, rather than throws, when the helper rejects (no window to open it in)', async () => {
    const { openPanel } = await import('./panel');
    (openPanel as Mock).mockRejectedValue(new Error('no window'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('./index');
    const listener = (chrome.commands.onCommand.addListener as Mock).mock.calls[0][0] as (command: string, tab?: chrome.tabs.Tab) => void;

    listener('open-panel', { windowId: 1, id: 2 } as chrome.tabs.Tab);

    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not open the panel/), expect.any(Error)));
    error.mockRestore();
  });

  it('does nothing for "open-panel" when the command has no tab/window (nothing to open it in)', async () => {
    const { openPanel } = await import('./panel');
    await import('./index');
    const listener = (chrome.commands.onCommand.addListener as Mock).mock.calls[0][0] as (command: string, tab?: chrome.tabs.Tab) => void;

    listener('open-panel', undefined);

    expect(openPanel).not.toHaveBeenCalled();
  });
});
