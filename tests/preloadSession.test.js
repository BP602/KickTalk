import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  authData: new Map(),
  authClear: vi.fn(),
  getSelfInfo: vi.fn(),
  getBanUser: vi.fn(),
  getTimeoutUser: vi.fn(),
  exposed: {},
  invoke: vi.fn(async () => null),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name, api) => { hoisted.exposed[name] = api; },
  },
  ipcRenderer: {
    invoke: hoisted.invoke,
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  },
  shell: { openExternal: vi.fn() },
  session: {},
}));

vi.mock('@electron-toolkit/preload', () => ({ electronAPI: {} }));

vi.mock('electron-store', () => ({
  default: class MockStore {
    get(key) { return hoisted.authData.get(key); }
    set(key, value) { hoisted.authData.set(key, value); }
    delete(key) { hoisted.authData.delete(key); }
    clear() { hoisted.authClear(); hoisted.authData.clear(); }
  },
}));

vi.mock('../utils/services/kick/kickAPI', () => ({
  sendMessageToChannel: vi.fn(),
  sendReplyToChannel: vi.fn(),
  getChannelInfo: vi.fn(),
  getChannelChatroomInfo: vi.fn(),
  getKickEmotes: vi.fn(),
  getSelfInfo: hoisted.getSelfInfo,
  getUserChatroomInfo: vi.fn(),
  getSelfChatroomInfo: vi.fn(),
  getSilencedUsers: vi.fn(),
  getClipInfo: vi.fn(),
  getInitialChatroomMessages: vi.fn(),
  getInitialPollInfo: vi.fn(),
  getSubmitPollVote: vi.fn(),
  getDeletePoll: vi.fn(),
  getLatestPrediction: vi.fn(),
  getChannelPoints: vi.fn(),
  getSubmitPredictionVote: vi.fn(),
  getLivestreamViewers: vi.fn(),
  getBanUser: hoisted.getBanUser,
  getUnbanUser: vi.fn(),
  getTimeoutUser: hoisted.getTimeoutUser,
  getDeleteMessage: vi.fn(),
  getSilenceUser: vi.fn(),
  getUnsilenceUser: vi.fn(),
  getPinMessage: vi.fn(),
  getUnpinMessage: vi.fn(),
  getUpdateTitle: vi.fn(),
  getClearChatroom: vi.fn(),
}));

vi.mock('../utils/services/seventv/stvAPI', () => ({
  getUserStvProfile: vi.fn(),
  getChannelEmotes: vi.fn(),
}));

const SAVED_CHATROOMS = JSON.stringify([{ id: 42, streamerName: 'fixture' }]);

function seedLocalStorage() {
  const data = new Map([
    ['chatrooms', SAVED_CHATROOMS],
    ['chatrooms_version', '2'],
    ['unrelatedSetting', 'keep-me'],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
  });
  return data;
}

async function loadPreload(pathname = '/index.html') {
  vi.resetModules();
  hoisted.exposed = {};
  vi.stubGlobal('location', { pathname });
  process.contextIsolated = true;
  await import('../src/preload/index.js');
  await vi.waitFor(() => expect(hoisted.exposed.app?.auth).toBeDefined());
  await vi.waitFor(() => expect(hoisted.exposed.preload?.isReady()).toBe(true));
}

describe('signed-out preload session validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getSelfInfo.mockReset();
    hoisted.getBanUser.mockReset();
    hoisted.getTimeoutUser.mockReset();
    hoisted.invoke.mockReset().mockResolvedValue(null);
    hoisted.authData.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.contextIsolated;
  });

  it('preserves saved chatrooms and unrelated keys when session tokens are missing', async () => {
    const storage = seedLocalStorage();
    await loadPreload();

    expect(hoisted.authClear).toHaveBeenCalled();
    expect(storage.get('chatrooms')).toBe(SAVED_CHATROOMS);
    expect(storage.get('chatrooms_version')).toBe('2');
    expect(storage.get('unrelatedSetting')).toBe('keep-me');
  });

  it('does not contact Kick for a moderation action when signed out', async () => {
    seedLocalStorage();
    await loadPreload('/user.html');

    await expect(hoisted.exposed.app.modActions.getBanUser('fixture-room', 'fixture-guest'))
      .resolves.toEqual({ ok: false, reason: 'signed_out' });
    expect(hoisted.getBanUser).not.toHaveBeenCalled();
  });

  it('uses the HTTP status, not the response body or raw error, for moderation feedback', async () => {
    seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
    hoisted.getBanUser.mockResolvedValue(204);
    hoisted.getTimeoutUser.mockRejectedValueOnce({ response: { status: 403 }, message: 'private fixture detail' })
      .mockRejectedValueOnce(new Error('private fixture timeout'));
    await loadPreload();

    const { modActions } = hoisted.exposed.app;
    await expect(modActions.getBanUser('fixture-room', 'fixture-guest')).resolves.toEqual({ ok: true });
    await expect(modActions.getTimeoutUser('fixture-room', 'fixture-guest', 5))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(modActions.getTimeoutUser('fixture-room', 'fixture-guest', 5))
      .resolves.toEqual({ ok: false, reason: 'uncertain' });
  });

  it('preserves saved chatrooms when tokens exist but no user ID is returned', async () => {
    const storage = seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockResolvedValue({ data: {} });
    await loadPreload();

    expect(hoisted.authClear).toHaveBeenCalled();
    expect(storage.get('chatrooms')).toBe(SAVED_CHATROOMS);
    expect(storage.get('chatrooms_version')).toBe('2');
    expect(storage.get('unrelatedSetting')).toBe('keep-me');
  });

  it.each([
    [{ response: { status: 401 }, message: 'secret-token' }, 'denied', 'http_error', 401],
    [{ response: { status: 503 }, message: 'secret-token' }, 'unavailable', 'http_error', 503],
    [{ code: 'ETIMEDOUT', message: 'secret-token' }, 'unavailable', 'timeout', undefined],
  ])('reports authentication failures as safe structured outcomes while keeping preload ready (%s)', async (error, outcome, failureType, status) => {
    seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockRejectedValueOnce(error);
    await loadPreload();
    const events = hoisted.invoke.mock.calls.filter(([channel]) => channel === 'telemetry:runtime-event').map(([, payload]) => payload);
    expect(events).toContainEqual({ kind: 'auth', outcome, failureType, ...(status === undefined ? {} : { status }) });
    expect(JSON.stringify(events)).not.toMatch(/secret-token|fixture-token|fixture-session/);
    expect(hoisted.exposed.preload.isReady()).toBe(true);
  });

  it('sends no runtime events from dialog windows, which main rejects', async () => {
    seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockRejectedValueOnce({ response: { status: 401 } });
    await loadPreload('/user.html');
    hoisted.exposed.preload.onReady(() => { throw new TypeError('dialog-error'); });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hoisted.invoke.mock.calls.filter(([channel]) => channel === 'telemetry:runtime-event')).toEqual([]);
    expect(hoisted.exposed.preload.isReady()).toBe(true);
  });

  it('reports synchronous and rejected ready callbacks even after initialization without leaking errors', async () => {
    seedLocalStorage();
    await loadPreload();
    hoisted.exposed.preload.onReady(() => { throw new TypeError('private-error-message'); });
    hoisted.exposed.preload.onReady(() => Promise.reject(new RangeError('private-error-message')));
    await vi.waitFor(() => {
      const events = hoisted.invoke.mock.calls.filter(([channel]) => channel === 'telemetry:runtime-event').map(([, payload]) => payload);
      expect(events).toContainEqual({ kind: 'failure', source: 'preload_exception', errorType: 'TypeError' });
      expect(events).toContainEqual({ kind: 'failure', source: 'preload_rejection', errorType: 'RangeError' });
      expect(JSON.stringify(events)).not.toContain('private-error-message');
    });
    expect(hoisted.exposed.preload.isReady()).toBe(true);
  });
});
