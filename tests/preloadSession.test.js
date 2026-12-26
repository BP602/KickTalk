import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  authData: new Map(),
  authClear: vi.fn(),
  getSelfInfo: vi.fn(),
  getSilencedUsers: vi.fn(),
  getBanUser: vi.fn(),
  getTimeoutUser: vi.fn(),
  getUserStvProfile: vi.fn(),
  exposed: {},
  invoke: vi.fn(async () => null),
  listeners: new Map(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name, api) => { hoisted.exposed[name] = api; },
  },
  ipcRenderer: {
    invoke: hoisted.invoke,
    on: (channel, handler) => {
      hoisted.listeners.set(channel, [...(hoisted.listeners.get(channel) || []), handler]);
    },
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
  getSilencedUsers: hoisted.getSilencedUsers,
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
  getUserStvProfile: hoisted.getUserStvProfile,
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
    hoisted.getSilencedUsers.mockReset().mockResolvedValue({ status: 200, data: { data: [] } });
    hoisted.getBanUser.mockReset();
    hoisted.getTimeoutUser.mockReset();
    hoisted.getUserStvProfile.mockReset().mockResolvedValue(null);
    hoisted.invoke.mockReset().mockResolvedValue(null);
    hoisted.authData.clear();
    hoisted.listeners.clear();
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

  it('loads account mutes in the chat window without replacing them when opening a dialog', async () => {
    const storage = seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
    hoisted.getSilencedUsers.mockResolvedValueOnce({ status: 200, data: { data: [{ id: 34, username: 'muted' }] } });

    await loadPreload();
    await loadPreload('/user.html');

    expect(hoisted.getSilencedUsers).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get('silencedUsers'))).toEqual({ data: [{ id: 34, username: 'muted' }] });
    expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
  });

  it('does not contact Kick for a moderation action when signed out', async () => {
    seedLocalStorage();
    await loadPreload('/user.html');

    await expect(hoisted.exposed.app.modActions.getBanUser('fixture-room', 'fixture-guest'))
      .resolves.toEqual({ ok: false, reason: 'signed_out' });
    expect(hoisted.getBanUser).not.toHaveBeenCalled();
    expect(hoisted.exposed.app.auth.getKickAccountId()).toBeNull();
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

  it('reports a Kick profile refusal as signed out and any other failure as unavailable', async () => {
    seedLocalStorage();
    hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
    hoisted.authData.set('KICK_SESSION', 'fixture-session');
    hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
    await loadPreload();
    const { getSelfInfo } = hoisted.exposed.app.kick;

    await expect(getSelfInfo()).resolves.toEqual({ id: 8 });
    hoisted.getSelfInfo.mockRejectedValueOnce({ response: { status: 401 } });
    await expect(getSelfInfo()).resolves.toBeNull();
    hoisted.getSelfInfo.mockRejectedValueOnce({ response: { status: 503 } });
    await expect(getSelfInfo()).rejects.toThrow('Kick profile unavailable');
    hoisted.getSelfInfo.mockRejectedValueOnce({ code: 'ENETUNREACH' });
    await expect(getSelfInfo()).rejects.toThrow('Kick profile unavailable');
  });

  describe('concurrent self-info reads', () => {
    const deferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    let gate;

    beforeEach(() => {
      seedLocalStorage();
      hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
      hoisted.authData.set('KICK_SESSION', 'fixture-session');
    });

    it('shares one network read between validation and the bridge, then fetches fresh later', async () => {
      gate = deferred();
      hoisted.getSelfInfo.mockReturnValue(gate.promise);
      const loading = loadPreload();
      await vi.waitFor(() => expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1));

      const bridge = hoisted.exposed.app.kick.getSelfInfo();
      await vi.waitFor(() => expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1));
      expect(hoisted.getSelfInfo).toHaveBeenCalledWith('fixture-token', 'fixture-session');

      gate.resolve({ data: { id: 8, streamer_channel: { user_id: 8, slug: 'fixture' } } });
      await loading;
      await expect(bridge).resolves.toEqual({ id: 8, streamer_channel: { user_id: 8, slug: 'fixture' } });
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');

      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await expect(hoisted.exposed.app.kick.getSelfInfo()).resolves.toEqual({ id: 8 });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
    });

    it('shares concurrent bridge reads and keeps a second bridge call fresh', async () => {
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await loadPreload();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);

      gate = deferred();
      hoisted.getSelfInfo.mockReturnValue(gate.promise);
      const first = hoisted.exposed.app.kick.getSelfInfo();
      const second = hoisted.exposed.app.kick.getSelfInfo();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
      gate.resolve({ data: { id: 8 } });
      await expect(first).resolves.toEqual({ id: 8 });
      await expect(second).resolves.toEqual({ id: 8 });

      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 9 } });
      await expect(hoisted.exposed.app.kick.getSelfInfo()).resolves.toEqual({ id: 9 });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(3);
    });

    it('does not cache a shared 401: validation reports denied and a later bridge call retries fresh', async () => {
      gate = deferred();
      hoisted.getSelfInfo.mockReturnValue(gate.promise);
      const loading = loadPreload();
      await vi.waitFor(() => expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1));
      const bridge = hoisted.exposed.app.kick.getSelfInfo();
      gate.reject({ response: { status: 401 } });

      await expect(bridge).resolves.toBeNull();
      await loading;
      const events = hoisted.invoke.mock.calls.filter(([channel]) => channel === 'telemetry:runtime-event').map(([, payload]) => payload);
      expect(events).toContainEqual({ kind: 'auth', outcome: 'denied', failureType: 'http_error', status: 401 });

      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await expect(hoisted.exposed.app.kick.getSelfInfo()).resolves.toEqual({ id: 8 });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
    });

    it('does not cache a shared transient failure: later bridge calls fetch fresh', async () => {
      gate = deferred();
      hoisted.getSelfInfo.mockReturnValue(gate.promise);
      const loading = loadPreload();
      await vi.waitFor(() => expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1));
      const bridge = hoisted.exposed.app.kick.getSelfInfo();
      gate.reject({ response: { status: 503 } });

      await expect(bridge).rejects.toThrow('Kick profile unavailable');
      await loading;

      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await expect(hoisted.exposed.app.kick.getSelfInfo()).resolves.toEqual({ id: 8 });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
    });

    it('drops the pending read on clearTokens so the next call fetches fresh', async () => {
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await loadPreload();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);

      const first = deferred();
      const second = deferred();
      hoisted.getSelfInfo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const bridge = hoisted.exposed.app.kick.getSelfInfo();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);

      hoisted.exposed.app.auth.clearTokens();
      const afterSignOut = hoisted.exposed.app.kick.getSelfInfo();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(3);

      first.resolve({ data: { id: 8 } });
      second.resolve({ data: { id: 10 } });
      await expect(bridge).resolves.toEqual({ id: 8 });
      await expect(afterSignOut).resolves.toEqual({ id: 10 });
    });

    it('does not leak a shared read into a fresh preload after sign-out', async () => {
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await loadPreload();
      hoisted.exposed.app.auth.clearTokens();

      hoisted.authData.set('SESSION_TOKEN', 'rotated-token');
      hoisted.authData.set('KICK_SESSION', 'rotated-session');
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 10 } });
      await loadPreload();
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
      expect(hoisted.getSelfInfo).toHaveBeenLastCalledWith('rotated-token', 'rotated-session');
      await expect(hoisted.exposed.app.kick.getSelfInfo()).resolves.toEqual({ id: 10 });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(3);
    });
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

  describe('transient load retries', () => {
    const SILENCED = { data: [{ id: 34, username: 'muted' }] };
    const STV = { user_id: 'stv1', emoteSets: [{ type: 'personal', id: 'p' }, { type: 'global', id: 'g' }] };
    let win;

    beforeEach(() => {
      vi.useFakeTimers();
      win = new EventTarget();
      vi.stubGlobal('window', win);
      hoisted.authData.set('SESSION_TOKEN', 'fixture-token');
      hoisted.authData.set('KICK_SESSION', 'fixture-session');
      hoisted.getSilencedUsers.mockResolvedValue({ status: 200, data: SILENCED });
      hoisted.getUserStvProfile.mockResolvedValue(STV);
    });

    afterEach(() => { vi.useRealTimers(); });

    it('retries an unavailable validation after 5s, then loads the account, 7TV sets and mutes and notifies listeners', async () => {
      const storage = seedLocalStorage();
      hoisted.getSelfInfo.mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValue({ data: { id: 8 } });
      await loadPreload();
      const listener = vi.fn();
      hoisted.exposed.app.auth.onKickAccountId(listener);
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBeNull();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_500);

      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
      expect(listener).toHaveBeenCalledWith('8');
      expect(JSON.parse(storage.get('stvPersonalEmoteSets'))).toEqual([{ type: 'personal', id: 'p' }]);
      expect(JSON.parse(storage.get('silencedUsers'))).toEqual(SILENCED);
      const events = hoisted.invoke.mock.calls.filter(([c]) => c === 'telemetry:runtime-event').map(([, p]) => p);
      expect(events).toContainEqual({ kind: 'auth', outcome: 'valid' });

      await vi.advanceTimersByTimeAsync(300_000);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
    });

    it('does not fetch the login 7TV profile in a dialog window, but keeps the account id', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      await loadPreload('/settings.html');

      expect(hoisted.getUserStvProfile).not.toHaveBeenCalled();
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');

      // The explicit per-user fetch stays available for the user card.
      hoisted.getUserStvProfile.mockResolvedValueOnce({
        user_id: 'other', emoteSets: [{ type: 'personal', id: 'p', emotes: [{ id: 'e1' }] }, { type: 'global', id: 'g', emotes: [{ id: 'e2' }] }],
      });
      await expect(hoisted.exposed.app.stv.getUserPersonalEmoteSets(99)).resolves.toEqual([{ type: 'personal', id: 'p', emotes: [{ id: 'e1' }] }]);
      expect(hoisted.getUserStvProfile).toHaveBeenCalledTimes(1);
      expect(hoisted.getUserStvProfile).toHaveBeenCalledWith(99);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(hoisted.getUserStvProfile).toHaveBeenCalledTimes(1);
    });

    it('does not load mutes in a dialog window after a retried validation succeeds', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockRejectedValueOnce({ code: 'ENETUNREACH' }).mockResolvedValue({ data: { id: 8 } });
      await loadPreload('/user.html');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
      expect(hoisted.getSilencedUsers).not.toHaveBeenCalled();
    });

    it('retries immediately when the window comes back online', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockRejectedValueOnce({ code: 'ENETUNREACH' }).mockResolvedValue({ data: { id: 8 } });
      await loadPreload();

      win.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
    });

    it('pauses retries while the warm user card is hidden and resumes on new data', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValue({ data: { id: 8 } });
      await loadPreload('/user.html');
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);

      for (const handler of hoisted.listeners.get('userDialog:reset') || []) handler();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBeNull();

      for (const handler of hoisted.listeners.get('userDialog:data') || []) handler();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(2);
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
    });

    it('does not retry a 401', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockRejectedValue({ response: { status: 401 } });
      await loadPreload();

      await vi.advanceTimersByTimeAsync(600_000);
      win.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);
    });

    it('retries a failed silenced-users fetch without re-validating', async () => {
      const storage = seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      hoisted.getSilencedUsers.mockRejectedValueOnce(new Error('offline'));
      await loadPreload();
      expect(storage.get('silencedUsers')).toBeUndefined();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(JSON.parse(storage.get('silencedUsers'))).toEqual(SILENCED);
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);
    });

    it('does not retry a silenced-users fetch Kick refused', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      hoisted.getSilencedUsers.mockRejectedValueOnce({ response: { status: 403 } });
      await loadPreload();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(hoisted.getSilencedUsers).toHaveBeenCalledTimes(1);
    });

    it('retries a failed 7TV profile fetch after validation succeeded', async () => {
      const storage = seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      // The real helper catches request errors and resolves undefined.
      hoisted.getUserStvProfile.mockResolvedValueOnce(undefined);
      await loadPreload();
      expect(hoisted.exposed.app.auth.getKickAccountId()).toBe('8');
      expect(storage.get('stvId')).toBeUndefined();
      expect(hoisted.exposed.app.auth.getPresenceIdentity()).toBeNull();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(storage.get('stvId')).toBe('stv1');
      expect(hoisted.exposed.app.auth.getPresenceIdentity()).toEqual({ stvId: 'stv1', kickAccountId: '8' });
      expect(hoisted.getSelfInfo).toHaveBeenCalledTimes(1);
    });

    it('withholds the presence identity when sign-out finishes before the 7TV profile does', async () => {
      seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      hoisted.getUserStvProfile.mockResolvedValueOnce(undefined);
      await loadPreload();
      const profile = Promise.withResolvers();
      hoisted.getUserStvProfile.mockReturnValueOnce(profile.promise);
      await vi.advanceTimersByTimeAsync(5_000);
      hoisted.authData.clear();
      profile.resolve(STV);
      await vi.advanceTimersByTimeAsync(0);
      expect(hoisted.exposed.app.auth.getPresenceIdentity()).toBeNull();
    });

    it('publishes a validated presence identity only for a fetched 7TV profile', async () => {
      const storage = seedLocalStorage();
      hoisted.getSelfInfo.mockResolvedValue({ data: { id: 8 } });
      hoisted.getUserStvProfile.mockResolvedValueOnce(null);
      await loadPreload();
      expect(hoisted.exposed.app.auth.getPresenceIdentity()).toBeNull();
      expect(storage.get('stvId')).toBeUndefined();
      const listener = vi.fn();
      hoisted.exposed.app.auth.onPresenceIdentity(listener);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(listener).not.toHaveBeenCalled();
    });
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

  it('forwards a Twitch hydrate failure to main as a runtime event with only the diagnostic fields', async () => {
    seedLocalStorage();
    await loadPreload();
    hoisted.invoke.mockClear();
    await hoisted.exposed.app.telemetry.recordTwitchHydrateFailure({
      broadcasterId: '12345',
      part: 'badges',
      attempt: 2,
      exhausted: false,
      errorType: 'network',
      message: 'chatter said hi',
      login: 'some_chatter',
    });
    const events = hoisted.invoke.mock.calls.filter(([channel]) => channel === 'telemetry:runtime-event').map(([, payload]) => payload);
    expect(events).toEqual([
      { kind: 'twitch_hydrate_failure', broadcasterId: '12345', part: 'badges', attempt: 2, exhausted: false, errorType: 'network' },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/chatter|some_chatter/);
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
