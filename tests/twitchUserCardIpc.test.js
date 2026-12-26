import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { registerMainIpcHandlers } from '../src/main/ipcHandlers.js';

const { createRuntimeTelemetry } = createRequire(import.meta.url)('../src/main/services/runtimeTelemetry.cjs');
const tracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
}).getTracer('twitch-user-card-ipc-test');

vi.mock('child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

const mainDir = fileURLToPath(new URL('../src/main', import.meta.url));
const RENDERER_INDEX_URL = pathToFileURL(join(mainDir, '../renderer/index.html')).href;
const USER_URL = pathToFileURL(join(mainDir, '../renderer/user.html')).href;

class FakeEmitter {
  constructor() { this.listeners = new Map(); }
  on(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); return this; }
  once(name, fn) { return this.on(name, fn); }
  emit(name, ...args) { (this.listeners.get(name) || []).forEach((fn) => fn(...args)); }
  removeListener(name, fn) { this.listeners.set(name, (this.listeners.get(name) || []).filter((f) => f !== fn)); return this; }
}

const createHarness = (options = {}) => {
  const instances = [];

  class FakeBrowserWindow extends FakeEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.visible = true;
      this.alwaysOnTop = false;
      this.webContents = Object.assign(new FakeEmitter(), {
        mainFrame: { url: RENDERER_INDEX_URL },
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        setZoomFactor: vi.fn(),
        getZoomFactor: () => 1,
        executeJavaScript: vi.fn(),
        isDestroyed: () => false,
      });
      for (const method of ['loadURL', 'loadFile', 'focus', 'restore', 'minimize', 'maximize',
        'unmaximize', 'setPosition', 'setThumbarButtons', 'setVisibleOnAllWorkspaces', 'setFullScreenable']) {
        this[method] = vi.fn();
      }
      this.show = vi.fn(() => { this.visible = true; });
      this.hide = vi.fn(() => { this.visible = false; });
      this.close = vi.fn(() => { this.destroyed = true; this.emit('closed'); });
      this.destroy = vi.fn(() => { this.destroyed = true; this.emit('closed'); });
      this.setAlwaysOnTop = vi.fn((value) => { this.alwaysOnTop = value; });
      this.isDestroyed = () => this.destroyed;
      this.isVisible = () => this.visible;
      this.isMinimized = () => false;
      this.isMaximized = () => false;
      this.isAlwaysOnTop = () => this.alwaysOnTop;
      this.isFocused = () => true;
      this.getPosition = () => [100, 100];
      this.getSize = () => [1200, 800];
      this.getNormalBounds = () => ({ x: 100, y: 100, width: 1200, height: 800 });
      this.getTitle = () => 'KickTalk';
      instances.push(this);
    }

    static getAllWindows() { return instances.filter((win) => !win.destroyed); }
  }

  const values = {};
  const store = {
    store: values,
    get: vi.fn((key, fallback) => (key === undefined ? values : (values[key] ?? fallback))),
    set: vi.fn(),
    delete: vi.fn(),
  };
  const ipcHandlers = new Map();
  const ipcListeners = new Map();
  const app = Object.assign(new FakeEmitter(), {
    isPackaged: false, getVersion: () => '0.0.0-test', quit: vi.fn(), setAppUserModelId: vi.fn(), getAppMetrics: () => [],
  });
  const metrics = Object.fromEntries([
    'incrementOpenWindows', 'decrementOpenWindows', 'recordError', 'recordSendOutcome', 'recordRendererSnapshot',
    'recordConnectionError', 'recordMessageReceived', 'recordReconnection', 'recordAPIRequest', 'recordChatroomSwitch',
  ].map((name) => [name, vi.fn()]));
  const fakeAuth = options.fakeAuth;
  let authHandlers;
  if (fakeAuth) {
    authHandlers = {};
    fakeAuth.createAuth = (authOptions) => {
      authHandlers.onChange = authOptions.onChange;
      const snapshot = { account: null, pending: false, elevated: false, moderation: false };
      return {
        status: () => ({ ...snapshot }),
        login: async () => { snapshot.pending = true; return { ...snapshot }; },
        logout: async () => { snapshot.account = null; snapshot.pending = false; authHandlers.onChange({ ...snapshot }); return { ...snapshot }; },
        cancel: async () => { snapshot.pending = false; return { ...snapshot }; },
        setElevated: async () => ({ ...snapshot }),
        setModeration: async () => ({ ...snapshot }),
        start: async () => ({ ...snapshot }),
        dispose: () => {},
      };
    };
  }
  const api = registerMainIpcHandlers({
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { buildFromTemplate: vi.fn(() => ({})) },
    Notification: class extends FakeEmitter { static isSupported() { return true; } },
    Tray: class { constructor() { this.setToolTip = vi.fn(); this.setContextMenu = vi.fn(); this.on = vi.fn(); } },
    dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })), showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
    ipcMain: {
      handle: (channel, fn) => ipcHandlers.set(channel, fn),
      on: (channel, fn) => ipcListeners.set(channel, fn),
      setMaxListeners: vi.fn(),
    },
    screen: { getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    session: { defaultSession: { clearStorageData: vi.fn(async () => {}), cookies: { get: vi.fn(async () => []) } } },
    shell: { openExternal: vi.fn() },
    store,
    authStore: { get: vi.fn(async () => undefined), set: vi.fn(), clear: vi.fn(), values: {} },
    kickRealtime: { setRooms: vi.fn(() => true), retry: vi.fn(() => true), close: vi.fn() },
    metrics,
    performanceSampler: { sync: vi.fn(), stop: vi.fn() },
    runtimeTelemetry: createRuntimeTelemetry({ tracer, isEnabled: () => false, sessionId: 'synthetic-process-session' }),
    isTelemetryEnabled: () => false,
    shutdownTelemetry: null,
    shouldLogDebug: () => false,
    getOtelRelayConfig: vi.fn(() => ({ url: new URL('https://otlp.example.invalid/v1/traces'), headers: {} })),
    setAutoUpdateEnabled: vi.fn(),
    appVersion: '0.0.0-test',
    appSessionId: 'synthetic-process-session',
    isDev: false,
    iconPath: '/synthetic/icon.png',
    mainDir,
    twitchClientId: 'synthetic-client',
    twitchServices: fakeAuth ? { createAuth: fakeAuth.createAuth } : undefined,
  });
  if (fakeAuth) fakeAuth.emitStatus = (account) => authHandlers.onChange({ account, pending: false, elevated: false, moderation: false });
  // The real createWindow loads index.html into the main frame; the fake
  // only records the call, so follow loadFile to point the frame at it.
  const realLoadFile = FakeBrowserWindow.prototype.loadFile;
  FakeBrowserWindow.prototype.loadFile = function (path) {
    this.webContents.mainFrame.url = pathToFileURL(path).href;
    return realLoadFile.call(this, path);
  };
  api.createWindow();
  return {
    app,
    instances,
    ipcHandlers,
    ipcListeners,
    metrics,
    open: (event, data) => ipcHandlers.get('userDialog:open')(event, { data }),
    setMuted: (event, payload) => ipcHandlers.get('userDialog:setTwitchMuted')(event, payload),
    moderate: (event, payload) => ipcHandlers.get('userDialog:twitchModerate')(event, payload),
    invokeFrom: (channel, event, ...args) => ipcHandlers.get(channel)(event, ...args),
    send: (channel, event, payload) => ipcListeners.get(channel)(event, payload),
  };
};

const mainEvent = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const SESSION = '123e4567-e89b-42d3-a456-426614174000';
const ROOM = 'twitch:42';
const ALICE = { id: 'twitch:13', username: 'alice', displayName: 'Alice', identity: { color: '#123456' } };
const row = (id, extra = {}) => ({
  platform: 'twitch', chatroom_id: ROOM, id, created_at: '2026-01-01T00:00:01.000Z', type: 'message',
  content: `text ${id}`, sender: ALICE, fragments: [], badges: [], reply: null, ...extra,
});
const card = (extra = {}) => ({
  platform: 'twitch', sessionId: SESSION, chatroomId: ROOM, accountId: '7',
  room: { username: 'twitch_room', displayName: 'Twitch Room' }, sender: ALICE, badges: [], badgeMap: {},
  userStyle: null, emoteSets: [], logs: [row('a')], cords: [10, 20], ...extra,
});
const kickOpen = { chatroomId: 42, sender: { id: 7, username: 'kick_viewer' }, cords: [0, 0] };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('opens a Twitch card only for the main chat window, with a well-formed payload', () => {
  const h = createHarness();
  const [main] = h.instances;
  const foreign = { sender: {}, senderFrame: { url: 'https://kick.com/' } };
  const dialogUrl = { sender: main.webContents, senderFrame: { ...main.webContents.mainFrame, url: USER_URL } };

  for (const event of [{}, foreign, dialogUrl]) expect(h.open(event, card())).toBe(false);
  expect(h.open(mainEvent(main), card({ chatroomId: '42' }))).toBe(false);
  expect(h.open(mainEvent(main), card({ sessionId: 'x' }))).toBe(false);
  expect(h.instances).toHaveLength(1);

  expect(h.open(mainEvent(main), card())).toBe(true);
  expect(h.instances).toHaveLength(2);
});

it('delivers sanitized card data to the window once it shows, with later rows folded into it', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card({
    logs: [row('a', { token: 'secret-token' }), row('other-room', { chatroom_id: 'twitch:99' })],
    badgeMap: { 'vip/1': 'http://insecure.example.test/vip.png' },
  }));
  const user = h.instances[1];
  expect(user.webContents.send).not.toHaveBeenCalled();

  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: [row('a'), row('b', { state: 'failed' }), row('c')] });
  expect(user.webContents.send).not.toHaveBeenCalled();
  user.emit('ready-to-show');

  expect(user.webContents.send).toHaveBeenCalledTimes(1);
  const [channel, data] = user.webContents.send.mock.calls[0];
  expect(channel).toBe('userDialog:data');
  expect(data).toMatchObject({ platform: 'twitch', sessionId: SESSION, chatroomId: ROOM, pinned: false, badgeMap: {} });
  expect(data.logs.map((entry) => entry.id)).toEqual(['a', 'c']);
  expect(data).not.toHaveProperty('accountId');
  expect(JSON.stringify(data)).not.toMatch(/secret-token|insecure/);
});

it('relays only the opener\'s updates for the open session, with every row sanitized again', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  user.emit('ready-to-show');
  user.webContents.send.mockClear();

  const rows = [row('a'), row('b', { content: 'x'.repeat(2001) }), row('other', { sender: { ...ALICE, id: 'twitch:14' } }), row('c', { token: 'secret' })];
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: rows });
  expect(user.webContents.send).toHaveBeenCalledTimes(1);
  const [channel, update] = user.webContents.send.mock.calls[0];
  expect(channel).toBe('userDialog:update');
  expect(update.sessionId).toBe(SESSION);
  expect(update.logs.map((entry) => entry.id)).toEqual(['a', 'c']);
  expect(JSON.stringify(update)).not.toContain('secret');

  user.webContents.send.mockClear();
  const other = { sender: {}, senderFrame: { url: RENDERER_INDEX_URL } };
  h.send('userDialog:update', mainEvent(user), { sessionId: SESSION, logs: rows });
  h.send('userDialog:update', other, { sessionId: SESSION, logs: rows });
  h.send('userDialog:update', mainEvent(main), { sessionId: 'another-session', logs: rows });
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: 'rows' });
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: Array.from({ length: 101 }, (_, i) => row(`m${i}`)) });
  h.send('userDialog:update', mainEvent(main));
  expect(user.webContents.send).not.toHaveBeenCalled();
});

it('relays a mute only for the current trusted card and ignores its outcome after replacement', async () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  user.webContents.mainFrame.url = USER_URL;
  user.emit('ready-to-show');

  const payload = { sessionId: SESSION, muted: true };
  expect(() => h.setMuted(mainEvent(main), payload)).toThrow('Invalid user dialog sender');
  expect(h.setMuted(mainEvent(user), { ...payload, sessionId: 'stale' })).toBe(false);
  const mute = h.setMuted(mainEvent(user), payload);
  const [channel, request] = main.webContents.send.mock.lastCall;
  expect(channel).toBe('userDialog:twitchMuteRequest');
  expect(request).toEqual({ ...payload, requestId: expect.any(String) });
  expect(h.setMuted(mainEvent(user), payload)).toBe(false);

  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, muted: true });
  expect(user.webContents.send).toHaveBeenLastCalledWith('userDialog:update', payload);
  h.send('userDialog:twitchMuteResult', mainEvent(main), { ...request, ok: true });
  await expect(mute).resolves.toBe(true);

  const unmute = h.setMuted(mainEvent(user), { ...payload, muted: false });
  h.open(mainEvent(main), card({ sessionId: '123e4567-e89b-42d3-a456-426614174001', accountId: '13' }));
  await expect(unmute).resolves.toBe(false);
  const self = user.webContents.send.mock.lastCall[1];
  expect(self.canMute).toBe(false);
  expect(h.setMuted(mainEvent(user), { sessionId: self.sessionId, muted: true })).toBe(false);
});

it('relays only a valid timeout, ban or unban of the card\'s sender from the trusted card, one at a time', async () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card({ canModerate: true }));
  const user = h.instances[1];
  user.webContents.mainFrame.url = USER_URL;
  user.emit('ready-to-show');
  expect(user.webContents.send.mock.lastCall[1].canModerate).toBe(true);

  const ban = { sessionId: SESSION, action: 'ban' };
  expect(() => h.moderate(mainEvent(main), ban)).toThrow('Invalid user dialog sender');
  const invalid = { ok: false, reason: 'invalid_request' };
  for (const bad of [
    undefined,
    { ...ban, sessionId: 'stale' },
    { ...ban, action: 'delete' },
    { ...ban, action: 'unknown' },
    { ...ban, action: 'timeout' },
    { ...ban, action: 'timeout', duration: 0 },
    { ...ban, action: 'timeout', duration: 1_209_601 },
    { ...ban, action: 'timeout', duration: 1.5 },
    { ...ban, duration: 60 },
    { ...ban, reason: 'x'.repeat(501) },
    { ...ban, reason: 5 },
    { ...ban, action: 'unban', reason: 'why' },
  ]) {
    expect(await h.moderate(mainEvent(user), bad)).toEqual(invalid);
  }
  expect(main.webContents.send).not.toHaveBeenCalledWith('userDialog:twitchModerateRequest', expect.anything());

  const first = h.moderate(mainEvent(user), { ...ban, action: 'timeout', duration: 600, reason: 'spam' });
  const [channel, request] = main.webContents.send.mock.lastCall;
  expect(channel).toBe('userDialog:twitchModerateRequest');
  expect(request).toEqual({ sessionId: SESSION, requestId: expect.any(String), action: 'timeout', duration: 600, reason: 'spam' });
  expect(h.moderate(mainEvent(user), ban)).toEqual({ ok: false, reason: 'busy' });

  // Only the opener of the current session, and the current request, can answer.
  h.send('userDialog:twitchModerateResult', mainEvent(user), { ...request, ok: true });
  h.send('userDialog:twitchModerateResult', mainEvent(main), { ...request, requestId: 'other', ok: true });
  h.send('userDialog:twitchModerateResult', mainEvent(main), { ...request, sessionId: 'stale', ok: true });
  h.send('userDialog:twitchModerateResult', mainEvent(main), { ...request, ok: false, reason: 'Twitch said no, token abc' });
  await expect(first).resolves.toEqual({ ok: false, reason: 'rejected' });

  const second = h.moderate(mainEvent(user), { ...ban, action: 'unban' });
  const next = main.webContents.send.mock.lastCall[1];
  h.send('userDialog:twitchModerateResult', mainEvent(main), { ...next, ok: true, reason: 'ignored' });
  await expect(second).resolves.toEqual({ ok: true });

  // Replacing the card ends a request still waiting, and a card for the account's own sender offers none.
  const pending = h.moderate(mainEvent(user), ban);
  h.open(mainEvent(main), card({ sessionId: '123e4567-e89b-42d3-a456-426614174001', accountId: '13', canModerate: true }));
  await expect(pending).resolves.toEqual({ ok: false, reason: 'room_closed' });
  const self = user.webContents.send.mock.lastCall[1];
  expect(self.canModerate).toBe(false);
  expect(await h.moderate(mainEvent(user), { sessionId: self.sessionId, action: 'ban' })).toEqual(invalid);
});

it('closes the card when its opener invalidates it, and tells the opener when the window closes itself', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];

  h.send('userDialog:invalidate', mainEvent(user), { sessionId: SESSION });
  h.send('userDialog:invalidate', mainEvent(main), { sessionId: 'another-session' });
  expect(user.close).not.toHaveBeenCalled();
  expect(main.webContents.send).not.toHaveBeenCalledWith('userDialog:closed', expect.anything());

  h.send('userDialog:invalidate', mainEvent(main), { sessionId: SESSION });
  expect(user.hide).toHaveBeenCalledTimes(1);
  expect(user.close).not.toHaveBeenCalled();
  expect(main.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:closed'))
    .toEqual([['userDialog:closed', SESSION]]);

  const again = createHarness();
  const [window] = again.instances;
  again.open(mainEvent(window), card());
  again.instances[1].emit('closed');
  expect(window.webContents.send).toHaveBeenCalledWith('userDialog:closed', SESSION);
  again.send('userDialog:update', mainEvent(window), { sessionId: SESSION, logs: [row('a')] });
  expect(again.instances[1].webContents.send).not.toHaveBeenCalled();
});

it('ends the previous card when another card or a Kick user takes the window', () => {
  const h = createHarness();
  const [main] = h.instances;
  const next = '223e4567-e89b-42d3-a456-426614174000';
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  user.emit('ready-to-show');
  user.webContents.send.mockClear();

  expect(h.open(mainEvent(main), card({ sessionId: next, accountId: '8' }))).toBe(true);
  expect(main.webContents.send).toHaveBeenCalledWith('userDialog:closed', SESSION);
  expect(h.instances).toHaveLength(2);
  expect(user.webContents.send).toHaveBeenCalledWith('userDialog:data', expect.objectContaining({ sessionId: next }));
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: [row('a')] });
  expect(user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:update')).toEqual([]);

  expect(h.open({}, kickOpen)).toBeUndefined();
  expect(main.webContents.send).toHaveBeenCalledWith('userDialog:closed', next);
  expect(user.webContents.send).toHaveBeenLastCalledWith('userDialog:data', {
    ...kickOpen, pinned: false, renderToken: expect.any(Number), waitForPaint: expect.any(Boolean),
  });
});

const USER_PAGE = pathToFileURL(join(mainDir, '../renderer/user.html')).href;

// Shows the card once its renderer acknowledges the data token, like the real user page.
const renderCard = (h, user) => {
  user.webContents.mainFrame.url = USER_PAGE;
  user.emit('ready-to-show');
  const [channel, data] = user.webContents.send.mock.calls.filter(([name]) => name === 'userDialog:data').at(-1);
  expect(channel).toBe('userDialog:data');
  h.send('userDialog:rendered', mainEvent(user), { renderToken: data.renderToken });
  return data;
};

it('reuses one hidden window for the next card and shows it only after the new frame is rendered', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  renderCard(h, user);
  expect(user.show).toHaveBeenCalledTimes(1);
  expect(h.metrics.incrementOpenWindows).toHaveBeenCalledTimes(2); // main window + card

  h.send('userDialog:close', { sender: user.webContents });
  expect(user.hide).toHaveBeenCalledTimes(1);
  expect(user.destroy).not.toHaveBeenCalled();
  expect(h.metrics.decrementOpenWindows).toHaveBeenCalledTimes(1);
  expect(user.webContents.send).toHaveBeenCalledWith('userDialog:reset');
  expect(main.webContents.send).toHaveBeenCalledWith('userDialog:closed', SESSION);
  const resetCount = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:reset').length;

  const next = '223e4567-e89b-42d3-a456-426614174000';
  h.open(mainEvent(main), card({ sessionId: next, sender: { ...ALICE, username: 'bob', displayName: 'Bob' } }));
  expect(h.instances).toHaveLength(2);
  expect(h.metrics.incrementOpenWindows).toHaveBeenCalledTimes(3);
  expect(user.show).toHaveBeenCalledTimes(1);
  const data = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:data').at(-1)[1];
  expect(data.sessionId).toBe(next);
  expect(data.renderToken).toBeGreaterThan(0);

  // A stale acknowledgement from the previous session cannot show the new card.
  h.send('userDialog:rendered', mainEvent(user), { renderToken: data.renderToken - 1 });
  expect(user.show).toHaveBeenCalledTimes(1);
  h.send('userDialog:rendered', mainEvent(main), { renderToken: data.renderToken });
  expect(user.show).toHaveBeenCalledTimes(1);
  h.send('userDialog:rendered', mainEvent(user), { renderToken: data.renderToken });
  expect(user.show).toHaveBeenCalledTimes(2);
  expect(user.focus).toHaveBeenCalled();
  expect(user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:reset')).toHaveLength(resetCount);
});

it('ends pending Twitch bridges on close and serves a new session from the reused window', async () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card({ canModerate: true }));
  const user = h.instances[1];
  renderCard(h, user);

  const mute = h.setMuted(mainEvent(user), { sessionId: SESSION, muted: true });
  const moderate = h.moderate(mainEvent(user), { sessionId: SESSION, action: 'ban' });
  h.send('userDialog:close', { sender: user.webContents });
  await expect(mute).resolves.toBe(false);
  await expect(moderate).resolves.toEqual({ ok: false, reason: 'room_closed' });
  expect(user.hide).toHaveBeenCalledTimes(1);

  const next = '223e4567-e89b-42d3-a456-426614174000';
  h.open(mainEvent(main), card({ sessionId: next, accountId: '8', canModerate: true }));
  expect(h.instances).toHaveLength(2);
  const data = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:data').at(-1)[1];
  expect(data.sessionId).toBe(next);
  h.send('userDialog:rendered', mainEvent(user), { renderToken: data.renderToken });
  expect(user.show).toHaveBeenCalledTimes(2);

  const nextMute = h.setMuted(mainEvent(user), { sessionId: next, muted: true });
  const [channel, request] = main.webContents.send.mock.lastCall;
  expect(channel).toBe('userDialog:twitchMuteRequest');
  expect(request).toEqual({ sessionId: next, requestId: expect.any(String), muted: true });
  h.send('userDialog:twitchMuteResult', mainEvent(main), { ...request, ok: true });
  await expect(nextMute).resolves.toBe(true);
});

it('keeps a hidden card closed for sessions, trust checks and chat updates', async () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  renderCard(h, user);
  h.send('userDialog:close', { sender: user.webContents });
  user.webContents.send.mockClear();

  expect(() => h.setMuted(mainEvent(user), { sessionId: SESSION, muted: true }))
    .toThrow('Invalid user dialog sender');
  expect(() => h.moderate(mainEvent(user), { sessionId: SESSION, action: 'ban' }))
    .toThrow('Invalid user dialog sender');
  const image = { role: 'user_profile', host: 'other', fallback: 'placeholder' };
  // A hidden window is closed for detached image telemetry and link previews too.
  expect(() => h.invokeFrom('telemetry:asset-load-failed', mainEvent(user), image))
    .toThrow('Invalid image telemetry sender');
  expect(() => h.invokeFrom('linkPreview:get', mainEvent(user), 'https://example.test/a.png'))
    .toThrow('Invalid link preview sender');
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: [row('a')] });
  h.send('userDialog:rendered', mainEvent(user), { renderToken: 1 });
  expect(user.webContents.send).not.toHaveBeenCalledWith('userDialog:update', expect.anything());
  expect(user.show).toHaveBeenCalledTimes(1);
});

it('destroys the warm window after one idle minute and on quit, main window close, reload and renderer crashes', () => {
  vi.useFakeTimers();
  try {
    const closeWarm = (h) => {
      const [main] = h.instances;
      h.open(mainEvent(main), card());
      const user = h.instances[1];
      renderCard(h, user);
      h.send('userDialog:close', { sender: user.webContents });
      return { main, user };
    };

    const idle = createHarness();
    const { user: idleUser } = closeWarm(idle);
    vi.advanceTimersByTime(60 * 1000 - 1);
    expect(idleUser.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(idleUser.destroy).toHaveBeenCalledTimes(1);
    expect(idleUser.isDestroyed()).toBe(true);
    expect(idle.metrics.decrementOpenWindows).toHaveBeenCalledTimes(1);

    const quit = createHarness();
    const { user: quitUser } = closeWarm(quit);
    quit.app.emit('before-quit');
    expect(quitUser.destroy).toHaveBeenCalledTimes(1);

    const closeMain = createHarness();
    const { main: closeMainWindow, user: closeMainUser } = closeWarm(closeMain);
    closeMainWindow.emit('close');
    expect(closeMainUser.destroy).toHaveBeenCalledTimes(1);

    const reload = createHarness();
    const { main: reloadMain, user: reloadUser } = closeWarm(reload);
    reloadMain.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(reloadUser.destroy).toHaveBeenCalledTimes(1);

    const mainGone = createHarness();
    const { main: goneMain, user: goneUser } = closeWarm(mainGone);
    goneMain.webContents.emit('render-process-gone');
    expect(goneUser.destroy).toHaveBeenCalledTimes(1);

    const cardGone = createHarness();
    const { user: cardGoneUser } = closeWarm(cardGone);
    cardGoneUser.webContents.emit('render-process-gone');
    expect(cardGoneUser.destroy).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('destroys the warm window when a Twitch logout changes the account', async () => {
  const fakeAuth = {};
  const h = createHarness({ fakeAuth });
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  renderCard(h, user);
  h.send('userDialog:close', { sender: user.webContents });
  fakeAuth.emitStatus({ id: '7', login: 'first_user' });

  await expect(h.ipcHandlers.get('twitch:logout')(mainEvent(main))).resolves.toBeDefined();
  expect(user.destroy).toHaveBeenCalledTimes(1);
});

it('keeps a warm card when sign-in only opens the browser, and destroys it on the account change', async () => {
  const fakeAuth = {};
  const h = createHarness({ fakeAuth });
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  renderCard(h, user);
  h.send('userDialog:close', { sender: user.webContents });

  // login() resolves once the browser opens; the account has not changed yet.
  await expect(h.ipcHandlers.get('twitch:login')(mainEvent(main))).resolves.toBeDefined();
  expect(user.destroy).not.toHaveBeenCalled();
  expect(user.hide).toHaveBeenCalledTimes(1);

  // The account change arrives through the status callback, not the login call.
  fakeAuth.emitStatus({ id: '8', login: 'second_user' });
  expect(user.destroy).toHaveBeenCalledTimes(1);
});

it('keeps a refused Twitch card from touching the open card', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(mainEvent(main), card());
  const user = h.instances[1];
  user.emit('ready-to-show');
  user.webContents.send.mockClear();

  expect(h.open(mainEvent(main), card({ sessionId: 'x', chatroomId: 'kick:1' }))).toBe(false);
  expect(user.webContents.send).not.toHaveBeenCalled();
  expect(main.webContents.send).not.toHaveBeenCalledWith('userDialog:closed', expect.anything());
  h.send('userDialog:update', mainEvent(main), { sessionId: SESSION, logs: [row('z')] });
  expect(user.webContents.send).toHaveBeenCalledWith('userDialog:update', { sessionId: SESSION, logs: [expect.objectContaining({ id: 'z' })] });
});
