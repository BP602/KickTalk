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

const createHarness = () => {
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
      for (const method of ['loadURL', 'loadFile', 'show', 'hide', 'focus', 'restore', 'minimize', 'maximize',
        'unmaximize', 'setPosition', 'setThumbarButtons', 'setVisibleOnAllWorkspaces', 'setFullScreenable']) {
        this[method] = vi.fn();
      }
      this.close = vi.fn(() => this.emit('closed'));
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
  });
  api.createWindow();
  return {
    instances,
    ipcListeners,
    open: (event, data) => ipcHandlers.get('userDialog:open')(event, { data }),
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
  expect(user.close).toHaveBeenCalledTimes(1);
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
  expect(user.webContents.send).toHaveBeenLastCalledWith('userDialog:data', { ...kickOpen, pinned: false });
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
