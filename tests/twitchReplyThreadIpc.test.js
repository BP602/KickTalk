import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { registerMainIpcHandlers } from '../src/main/ipcHandlers.js';

const { createRuntimeTelemetry } = createRequire(import.meta.url)('../src/main/services/runtimeTelemetry.cjs');
const tracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
}).getTracer('twitch-reply-thread-ipc-test');

vi.mock('child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

const mainDir = fileURLToPath(new URL('../src/main', import.meta.url));
const RENDERER_INDEX_URL = pathToFileURL(join(mainDir, '../renderer/index.html')).href;
const REPLY_THREAD_URL = pathToFileURL(join(mainDir, '../renderer/replyThread.html')).href;
const USER_URL = pathToFileURL(join(mainDir, '../renderer/user.html')).href;

class FakeEmitter {
  constructor() { this.listeners = new Map(); }
  on(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); return this; }
  once(name, fn) { return this.on(name, fn); }
  emit(name, ...args) { (this.listeners.get(name) || []).forEach((fn) => fn(...args)); }
  removeListener(name, fn) { this.listeners.set(name, (this.listeners.get(name) || []).filter((f) => f !== fn)); return this; }
  count(name) { return (this.listeners.get(name) || []).length; }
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
    open: (event, data) => ipcHandlers.get('replyThreadDialog:open')(event, { data }),
    invoke: (channel, event, payload) => ipcHandlers.get(channel)(event, payload),
    send: (channel, event, payload) => ipcListeners.get(channel)(event, payload),
  };
};

const eventOf = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const ROOM = 'twitch:42';
const SESSION = '123e4567-e89b-42d3-a456-426614174000';
const ALICE = { id: 'twitch:13', username: 'alice', displayName: 'Alice', identity: { color: '#123456' } };
const row = (id, extra = {}) => ({
  platform: 'twitch', chatroom_id: ROOM, id, created_at: '2026-01-01T00:00:01.000Z', type: 'message',
  content: `text ${id}`, sender: ALICE, fragments: [], badges: [], reply: null, ...extra,
});
const replyRow = (id, extra = {}) =>
  row(id, { type: 'reply', reply: { parent_message_id: 'm1', thread_message_id: 'm1', parent_message_body: 'quote' }, ...extra });
const thread = (extra = {}) => ({
  root: { row: row('m1') },
  rows: [replyRow('r1')],
  target: { id: 'm1', kind: 'root', name: 'Alice' },
  ...extra,
});
const opening = (extra = {}) => ({
  platform: 'twitch', sessionId: SESSION, chatroomId: ROOM, accountId: '7', threadId: 'm1', anchorId: 'r1',
  room: { username: 'twitch_room', displayName: 'Twitch Room' }, badgeMap: {}, emoteSets: [], thread: thread(), ...extra,
});
const kickOpen = {
  chatroomId: 42, accountId: '7', originalMessageId: 'orig-1', messages: [{
    chatroom_id: 42,
    metadata: { original_message: { id: 'orig-1', content: 'quote' }, original_sender: { username: 'alice' } },
  }],
};

const sentOn = (win, channel) => win.webContents.send.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload);

// A Twitch thread opened by the main window, its window shown, and the sends so far forgotten.
const openThread = (h, extra) => {
  const [main] = h.instances;
  // The main window already listens for navigations of its own; a thread adds one watcher while it is open.
  const base = main.webContents.count('did-start-navigation');
  expect(h.open(eventOf(main), opening(extra))).toBe(true);
  const dialog = h.instances.at(-1);
  dialog.webContents.mainFrame.url = REPLY_THREAD_URL;
  dialog.emit('ready-to-show');
  main.webContents.send.mockClear();
  dialog.webContents.send.mockClear();
  return { main, dialog, base };
};

const compose = (h, dialog, text = 'hello', extra = {}) =>
  h.invoke('replyThreadDialog:twitch-send', eventOf(dialog), { sessionId: SESSION, text, targetId: 'm1', ...extra });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('opens a Twitch thread only for the main chat window, with a well-formed payload', () => {
  const h = createHarness();
  const [main] = h.instances;
  const foreign = { sender: {}, senderFrame: { url: 'https://kick.com/' } };
  const otherPage = { sender: main.webContents, senderFrame: { ...main.webContents.mainFrame, url: USER_URL } };

  for (const event of [{}, foreign, otherPage]) expect(h.open(event, opening())).toBe(false);
  expect(h.open(eventOf(main), opening({ chatroomId: '42' }))).toBe(false);
  expect(h.open(eventOf(main), opening({ sessionId: 'x' }))).toBe(false);
  expect(h.open(eventOf(main), opening({ thread: { ...thread(), rows: 'rows' } }))).toBe(false);
  expect(h.instances).toHaveLength(1);

  expect(h.open(eventOf(main), opening())).toBe(true);
  expect(h.instances).toHaveLength(2);
});

it('delivers the sanitized thread once the window shows, with updates sent meanwhile folded into it', () => {
  const h = createHarness();
  const [main] = h.instances;
  h.open(eventOf(main), opening({
    accountId: '7',
    badgeMap: { 'vip/1': 'http://insecure.example.test/vip.png' },
    thread: thread({ root: { row: row('m1', { token: 'secret-token' }) } }),
  }));
  const dialog = h.instances[1];
  expect(dialog.webContents.send).not.toHaveBeenCalled();

  h.send('replyThreadDialog:twitch-update', eventOf(main), {
    sessionId: SESSION, thread: thread({ rows: [replyRow('r1'), replyRow('r2')] }),
  });
  expect(dialog.webContents.send).not.toHaveBeenCalled();
  dialog.emit('ready-to-show');

  expect(dialog.webContents.send).toHaveBeenCalledTimes(1);
  const [channel, data] = dialog.webContents.send.mock.calls[0];
  expect(channel).toBe('replyThreadDialog:data');
  expect(data).toMatchObject({ platform: 'twitch', sessionId: SESSION, chatroomId: ROOM, threadId: 'm1', badgeMap: {} });
  expect(data.thread.rows.map((entry) => entry.id)).toEqual(['r1', 'r2']);
  expect(data).not.toHaveProperty('accountId');
  expect(JSON.stringify(data)).not.toMatch(/secret-token|insecure/);
});

it('relays only the opener\'s updates for the open session, with every row sanitized again', () => {
  const h = createHarness();
  const { main, dialog } = openThread(h);

  const update = thread({ rows: [replyRow('r1'), replyRow('r2', { token: 'secret' }), replyRow('other-room', { chatroom_id: 'twitch:99' })] });
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: update });
  expect(sentOn(dialog, 'replyThreadDialog:twitch-update')).toHaveLength(1);
  const [relayed] = sentOn(dialog, 'replyThreadDialog:twitch-update');
  expect(relayed.sessionId).toBe(SESSION);
  expect(relayed.thread.rows.map((entry) => entry.id)).toEqual(['r1', 'r2']);
  expect(JSON.stringify(relayed)).not.toContain('secret');

  dialog.webContents.send.mockClear();
  const unrelated = { sender: {}, senderFrame: { url: RENDERER_INDEX_URL } };
  const sameFrameOtherSender = { sender: {}, senderFrame: main.webContents.mainFrame };
  const dialogEvent = eventOf(dialog);
  const subframe = { sender: main.webContents, senderFrame: { url: RENDERER_INDEX_URL } };
  for (const event of [dialogEvent, unrelated, sameFrameOtherSender, subframe]) {
    h.send('replyThreadDialog:twitch-update', event, { sessionId: SESSION, thread: update });
  }
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: 'another-session', thread: update });
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: { ...update, rows: 'rows' } });
  h.send('replyThreadDialog:twitch-update', eventOf(main), {
    sessionId: SESSION, thread: thread({ target: { id: 'elsewhere', kind: 'anchor', name: 'x' } }),
  });
  h.send('replyThreadDialog:twitch-update', eventOf(main));
  expect(dialog.webContents.send).not.toHaveBeenCalled();
});

it('relays a reply composed in the thread window to the main window, and only from that window\'s own page', async () => {
  const h = createHarness();
  const { main, dialog } = openThread(h);

  const foreign = [{}, { sender: {}, senderFrame: { url: REPLY_THREAD_URL } }, eventOf(main),
    { sender: dialog.webContents, senderFrame: { url: REPLY_THREAD_URL } },
    { sender: dialog.webContents, senderFrame: { ...dialog.webContents.mainFrame, url: USER_URL } }];
  for (const event of foreign) {
    expect(() => h.invoke('replyThreadDialog:twitch-send', event, { sessionId: SESSION, text: 'hi', targetId: 'm1' })).toThrow();
  }
  expect(sentOn(main, 'replyThreadDialog:twitch-send-request')).toEqual([]);

  const pending = compose(h, dialog, 'hello there');
  const [request] = sentOn(main, 'replyThreadDialog:twitch-send-request');
  expect(request).toEqual({ sessionId: SESSION, requestId: expect.any(String), text: 'hello there', targetId: 'm1' });

  // Only the main window's answer to this request settles it, and only as an outcome.
  const answer = (event, extra = {}) => h.send('replyThreadDialog:twitch-send-result', event, {
    sessionId: SESSION, requestId: request.requestId, result: { ok: true, messageId: 'twitch-pending:1', token: 'secret' }, ...extra,
  });
  const winner = Symbol('pending');
  const state = () => Promise.race([pending, Promise.resolve(winner)]);
  answer(eventOf(dialog));
  answer({ sender: {}, senderFrame: main.webContents.mainFrame });
  answer(eventOf(main), { sessionId: 'another-session' });
  answer(eventOf(main), { requestId: 'another-request' });
  expect(await state()).toBe(winner);

  answer(eventOf(main));
  expect(await pending).toEqual({ ok: true, messageId: 'twitch-pending:1' });
  // The answer is spent; a repeat of it changes nothing.
  answer(eventOf(main), { result: { ok: false, reason: 'late' } });

  const next = compose(h, dialog, 'again');
  const second = sentOn(main, 'replyThreadDialog:twitch-send-request').at(-1);
  expect(second.requestId).not.toBe(request.requestId);
  h.send('replyThreadDialog:twitch-send-result', eventOf(main), {
    sessionId: SESSION, requestId: second.requestId, result: { ok: false, reason: 'unauthenticated', uncertain: true },
  });
  expect(await next).toEqual({ ok: false, reason: 'unauthenticated', uncertain: true });
});

it('refuses a reply that is not for the open session\'s current target, and a second while one is in flight', async () => {
  const h = createHarness();
  const { main, dialog } = openThread(h);
  const none = () => sentOn(main, 'replyThreadDialog:twitch-send-request');

  expect(await compose(h, dialog, 'hello', { sessionId: 'another-session' })).toEqual({ ok: false, reason: 'closed' });
  expect(await compose(h, dialog, 'hello', { targetId: 'r1' })).toEqual({ ok: false, reason: 'reply_unavailable' });
  expect(await compose(h, dialog, '   ')).toEqual({ ok: false, reason: 'empty' });
  expect(await compose(h, dialog, 'x'.repeat(501))).toEqual({ ok: false, reason: 'too_long' });
  expect(await compose(h, dialog, 5)).toEqual({ ok: false, reason: 'invalid' });
  expect(none()).toEqual([]);

  // The target follows the thread: once the original is gone only the reply the thread was opened from is one.
  h.send('replyThreadDialog:twitch-update', eventOf(main), {
    sessionId: SESSION, thread: thread({ root: null, target: { id: 'r1', kind: 'anchor', name: 'Alice' } }),
  });
  expect(await compose(h, dialog, 'hello')).toEqual({ ok: false, reason: 'reply_unavailable' });
  expect(none()).toEqual([]);
  const anchored = compose(h, dialog, 'hello', { targetId: 'r1' });
  expect(none()).toHaveLength(1);

  expect(await compose(h, dialog, 'second', { targetId: 'r1' })).toEqual({ ok: false, reason: 'busy' });
  expect(none()).toHaveLength(1);
  h.send('replyThreadDialog:twitch-send-result', eventOf(main), {
    sessionId: SESSION, requestId: none()[0].requestId, result: { ok: true },
  });
  expect(await anchored).toEqual({ ok: true });

  // A thread with nothing to reply to relays nothing.
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: thread({ root: null, rows: [], target: null }) });
  expect(await compose(h, dialog, 'hello', { targetId: 'r1' })).toEqual({ ok: false, reason: 'reply_unavailable' });
  expect(none()).toHaveLength(1);
});

it('reads a main window that never answers as an uncertain send, and a malformed answer likewise', async () => {
  vi.useFakeTimers();
  const h = createHarness();
  const { main, dialog } = openThread(h);

  const silent = compose(h, dialog);
  await vi.advanceTimersByTimeAsync(44_000);
  expect(await Promise.race([silent, Promise.resolve('waiting')])).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await silent).toEqual({ ok: false, reason: 'network', uncertain: true });

  // A late answer to the expired request is ignored, and the next send is free to go.
  const [expired] = sentOn(main, 'replyThreadDialog:twitch-send-request');
  h.send('replyThreadDialog:twitch-send-result', eventOf(main), { sessionId: SESSION, requestId: expired.requestId, result: { ok: true } });
  const odd = compose(h, dialog);
  const [, current] = sentOn(main, 'replyThreadDialog:twitch-send-request');
  h.send('replyThreadDialog:twitch-send-result', eventOf(main), { sessionId: SESSION, requestId: current.requestId, result: 'sent' });
  expect(await odd).toEqual({ ok: false, reason: 'network', uncertain: true });
});

it('ends the thread, and any reply in flight, when the opener invalidates it or either window goes away', async () => {
  const h = createHarness();
  const { main, dialog } = openThread(h);

  h.send('replyThreadDialog:twitch-invalidate', eventOf(dialog), { sessionId: SESSION });
  h.send('replyThreadDialog:twitch-invalidate', eventOf(main), { sessionId: 'another-session' });
  h.send('replyThreadDialog:twitch-invalidate', { sender: {}, senderFrame: main.webContents.mainFrame }, { sessionId: SESSION });
  expect(dialog.close).not.toHaveBeenCalled();
  expect(sentOn(main, 'replyThreadDialog:twitch-closed')).toEqual([]);

  const inFlight = compose(h, dialog);
  h.send('replyThreadDialog:twitch-invalidate', eventOf(main), { sessionId: SESSION });
  expect(dialog.close).toHaveBeenCalledTimes(1);
  expect(sentOn(main, 'replyThreadDialog:twitch-closed')).toEqual([SESSION]);
  expect(await inFlight).toEqual({ ok: false, reason: 'closed' });
  // Nothing of the ended session is accepted any more.
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: thread() });
  expect(sentOn(dialog, 'replyThreadDialog:twitch-update')).toEqual([]);

  // The window closing itself tells the opener and settles a reply in flight.
  const again = createHarness();
  const second = openThread(again);
  const pending = compose(again, second.dialog);
  second.dialog.emit('closed');
  expect(sentOn(second.main, 'replyThreadDialog:twitch-closed')).toEqual([SESSION]);
  expect(await pending).toEqual({ ok: false, reason: 'closed' });
  expect(second.main.webContents.count('did-start-navigation')).toBe(second.base);
});

it('ends the thread when the main window reloads, but not for a navigation inside the page or a subframe', async () => {
  const h = createHarness();
  const { main, dialog, base } = openThread(h);
  expect(main.webContents.count('did-start-navigation')).toBe(base + 1);

  main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  main.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  main.webContents.emit('did-start-navigation', undefined);
  expect(dialog.close).not.toHaveBeenCalled();

  const inFlight = compose(h, dialog);
  main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  expect(dialog.close).toHaveBeenCalledTimes(1);
  expect(await inFlight).toEqual({ ok: false, reason: 'closed' });
  expect(main.webContents.count('did-start-navigation')).toBe(base);
});

it('ends the previous thread when another thread or a Kick thread takes the window', () => {
  const h = createHarness();
  const { main, dialog, base } = openThread(h);
  const next = '223e4567-e89b-42d3-a456-426614174000';

  expect(h.open(eventOf(main), opening({ sessionId: next, accountId: '8' }))).toBe(true);
  expect(sentOn(main, 'replyThreadDialog:twitch-closed')).toEqual([SESSION]);
  expect(h.instances).toHaveLength(2);
  expect(sentOn(dialog, 'replyThreadDialog:data')).toEqual([expect.objectContaining({ sessionId: next })]);
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: thread() });
  expect(sentOn(dialog, 'replyThreadDialog:twitch-update')).toEqual([]);
  expect(main.webContents.count('did-start-navigation')).toBe(base + 1);

  expect(h.open(eventOf(main), kickOpen)).toBeUndefined();
  expect(sentOn(main, 'replyThreadDialog:twitch-closed')).toEqual([SESSION, next]);
  expect(dialog.webContents.send).toHaveBeenLastCalledWith('replyThreadDialog:data', {
    ...kickOpen, sessionId: expect.any(String),
  });
  expect(main.webContents.count('did-start-navigation')).toBe(base);
  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: next, thread: thread() });
  expect(sentOn(dialog, 'replyThreadDialog:twitch-update')).toEqual([]);
});

it('keeps a refused Twitch thread from touching the open one', async () => {
  const h = createHarness();
  const { main, dialog } = openThread(h);

  expect(h.open(eventOf(main), opening({ sessionId: 'x', chatroomId: 'kick:1' }))).toBe(false);
  expect(h.open({ sender: {}, senderFrame: { url: RENDERER_INDEX_URL } }, opening({ sessionId: '223e4567-e89b-42d3-a456-426614174000' }))).toBe(false);
  expect(dialog.webContents.send).not.toHaveBeenCalled();
  expect(sentOn(main, 'replyThreadDialog:twitch-closed')).toEqual([]);

  h.send('replyThreadDialog:twitch-update', eventOf(main), { sessionId: SESSION, thread: thread({ rows: [replyRow('z')] }) });
  expect(sentOn(dialog, 'replyThreadDialog:twitch-update')).toEqual([
    { sessionId: SESSION, thread: expect.objectContaining({ rows: [expect.objectContaining({ id: 'z' })] }) },
  ]);
  const sending = compose(h, dialog);
  h.send('replyThreadDialog:twitch-send-result', eventOf(main), {
    sessionId: SESSION, requestId: sentOn(main, 'replyThreadDialog:twitch-send-request')[0].requestId, result: { ok: true },
  });
  expect(await sending).toEqual({ ok: true });
});

it('leaves the Kick reply logs and Kick thread untouched by a Twitch thread', async () => {
  const h = createHarness();
  const [main] = h.instances;
  const kickReply = (id) => ({
    id, created_at: '2026-01-01T00:00:01.000Z', sender: { id: 1 }, metadata: { original_message: { id: 'orig-1' } },
  });

  expect(h.open(eventOf(main), kickOpen)).toBeUndefined();
  const dialog = h.instances[1];
  dialog.webContents.mainFrame.url = REPLY_THREAD_URL;
  dialog.emit('ready-to-show');
  const [{ sessionId }] = sentOn(dialog, 'replyThreadDialog:data');
  dialog.webContents.send.mockClear();
  await h.invoke('replyLogs:add', {}, { chatroomId: 99, message: kickReply('other-room') });
  await h.invoke('replyLogs:add', {}, {
    chatroomId: 42, message: { ...kickReply('other-root'), metadata: { original_message: { id: 'orig-2' } } },
  });
  const first = kickReply('k1');
  await h.invoke('replyLogs:add', {}, { chatroomId: 42, message: first });
  expect(sentOn(dialog, 'replyLogs:updated')).toEqual([
    { chatroomId: 42, originalMessageId: 'orig-1', sessionId, messages: [first] },
  ]);

  // A Twitch thread owns the window: Kick's log for the thread it replaced no longer reaches it.
  expect(h.open(eventOf(main), opening())).toBe(true);
  dialog.webContents.send.mockClear();
  await h.invoke('replyLogs:add', {}, { chatroomId: 42, message: kickReply('k2') });
  expect(dialog.webContents.send).not.toHaveBeenCalled();
  expect(await h.invoke('replyLogs:get', {}, { data: { chatroomId: 42, originalMessageId: 'orig-1' } })).toHaveLength(2);

  // And the Twitch thread added nothing to Kick's store.
  expect(await h.invoke('replyLogs:get', {}, { data: { chatroomId: ROOM, originalMessageId: 'm1' } })).toEqual([]);
  expect(await h.invoke('replyLogs:get', {}, { data: { chatroomId: 42, originalMessageId: 'm1' } })).toEqual([]);

  // A Kick thread taking the window back gets its logs again.
  h.open(eventOf(main), kickOpen);
  const reopened = sentOn(dialog, 'replyThreadDialog:data').at(-1);
  dialog.webContents.send.mockClear();
  await h.invoke('replyLogs:add', {}, { chatroomId: 42, message: kickReply('k3') });
  expect(reopened.sessionId).not.toBe(sessionId);
  expect(sentOn(dialog, 'replyLogs:updated')).toEqual([expect.objectContaining({ sessionId: reopened.sessionId })]);
});

const openKickThread = (h, main) => {
  h.open(eventOf(main), kickOpen);
  const dialog = h.instances[1];
  dialog.webContents.mainFrame.url = REPLY_THREAD_URL;
  dialog.emit('ready-to-show');
  const [{ sessionId }] = sentOn(dialog, 'replyThreadDialog:data');
  return {
    dialog, sessionId,
    send: () => h.invoke('replyThreadDialog:kick-send', eventOf(dialog), { sessionId, text: 'hello' }),
  };
};

const uncertainKickSend = { ok: false, code: 'SEND_TIMEOUT' };

it('settles a dispatched Kick reply when either platform takes over, without accepting a stale result', async () => {
  const h = createHarness();
  const [main] = h.instances;
  const { dialog, send, sessionId } = openKickThread(h, main);
  const pending = send();
  const [first] = sentOn(main, 'replyThreadDialog:kick-send-request');
  h.open(eventOf(main), kickOpen);
  expect(await pending).toEqual(uncertainKickSend);

  const replacement = sentOn(dialog, 'replyThreadDialog:data').at(-1).sessionId;
  expect(replacement).not.toBe(sessionId);
  const next = h.invoke('replyThreadDialog:kick-send', eventOf(dialog), { sessionId: replacement, text: 'new' });
  h.send('replyThreadDialog:kick-send-result', eventOf(main), {
    sessionId, requestId: first.requestId, result: { ok: true },
  });
  expect(await Promise.race([next, Promise.resolve('waiting')])).toBe('waiting');
  h.open(eventOf(main), opening());
  expect(await next).toEqual(uncertainKickSend);
  expect(await h.invoke('replyThreadDialog:kick-send', eventOf(dialog), { sessionId: replacement, text: 'late' }))
    .toEqual({ ok: false, code: 'UNKNOWN_SEND_ERROR' });
});

it.each([
  ['native dialog close', (_h, _main, dialog) => dialog.emit('closed')],
  ['explicit dialog close', (h, _main, dialog) => h.invoke('replyThreadDialog:close', eventOf(dialog))],
  ['main renderer crash', (_h, main) => main.webContents.emit('render-process-gone')],
  ['main renderer destroyed', (_h, main) => main.webContents.emit('destroyed')],
  ['main renderer reload', (_h, main) => main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
])('settles a dispatched Kick reply on %s', async (_label, end) => {
  const h = createHarness();
  const [main] = h.instances;
  const { dialog, send } = openKickThread(h, main);
  const pending = send();
  main.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  expect(await Promise.race([pending, Promise.resolve('waiting')])).toBe('waiting');
  end(h, main, dialog);
  expect(await pending).toEqual(uncertainKickSend);
});

it('expires a silent Kick request without resending and lets the active session send again', async () => {
  vi.useFakeTimers();
  const h = createHarness();
  const [main] = h.instances;
  const { send, sessionId } = openKickThread(h, main);
  const pending = send();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await Promise.race([pending, Promise.resolve('waiting')])).toBe('waiting');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await pending).toEqual(uncertainKickSend);
  const requests = () => sentOn(main, 'replyThreadDialog:kick-send-request');
  const [expired] = requests();
  expect(requests()).toHaveLength(1);

  const next = send();
  const [, current] = requests();
  const answer = (requestId) => h.send('replyThreadDialog:kick-send-result', eventOf(main), {
    sessionId, requestId, result: { ok: true },
  });
  answer(expired.requestId);
  expect(await Promise.race([next, Promise.resolve('waiting')])).toBe('waiting');
  answer(current.requestId);
  expect(await next).toEqual({ ok: true });
});
