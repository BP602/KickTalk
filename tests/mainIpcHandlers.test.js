import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { registerMainIpcHandlers } from '../src/main/ipcHandlers.js';
import { createRequire } from 'node:module';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

const { createRuntimeTelemetry } = createRequire(import.meta.url)('../src/main/services/runtimeTelemetry.cjs');
const { createTwitchTelemetry } = createRequire(import.meta.url)('../src/main/services/twitchTelemetry.cjs');
const diagnosticExporter = new InMemorySpanExporter();
const diagnosticTracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: diagnosticExporter })],
}).getTracer('ipc-runtime-test');

vi.mock('child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

const mainDir = fileURLToPath(new URL('../src/main', import.meta.url));
const RENDERER_INDEX_URL = pathToFileURL(join(mainDir, '../renderer/index.html')).href;
const MAIN_METRICS = [
  'incrementOpenWindows', 'decrementOpenWindows', 'recordError', 'recordSendOutcome',
  'recordRendererSnapshot', 'recordConnectionError',
  'recordMessageReceived', 'recordReconnection', 'recordAPIRequest', 'recordChatroomSwitch',
];

class FakeEmitter {
  constructor() { this.listeners = new Map(); }
  on(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); return this; }
  once(name, fn) { return this.on(name, fn); }
  emit(name, ...args) { (this.listeners.get(name) || []).forEach((fn) => fn(...args)); }
  removeListener(name, fn) { this.listeners.set(name, (this.listeners.get(name) || []).filter((f) => f !== fn)); return this; }
}

class FakeWebContents extends FakeEmitter {
  constructor() {
    super();
    this.mainFrame = { url: RENDERER_INDEX_URL };
    this.send = vi.fn();
    this.reload = vi.fn();
    this.setWindowOpenHandler = vi.fn();
    this.setZoomFactor = vi.fn();
    this.getZoomFactor = () => 1;
    this.executeJavaScript = vi.fn();
    this.setAudioMuted = vi.fn();
    this.openDevTools = vi.fn();
    this.isDestroyed = () => false;
  }
}

const createHarness = (options = {}) => {
  const instances = [];
  const notifications = [];
  const telemetry = { enabled: options.telemetryEnabled ?? false };

  class FakeBrowserWindow extends FakeEmitter {
    constructor(windowOptions) {
      super();
      this.options = windowOptions;
      this.destroyed = false;
      this.visible = true;
      this.minimized = false;
      this.alwaysOnTop = false;
      this.webContents = new FakeWebContents();
      this.loadURL = vi.fn();
      this.loadFile = vi.fn();
      this.show = vi.fn(() => { this.visible = true; });
      this.hide = vi.fn(() => { this.visible = false; });
      this.focus = vi.fn();
      this.restore = vi.fn(() => { this.minimized = false; });
      this.minimize = vi.fn();
      this.maximize = vi.fn();
      this.unmaximize = vi.fn();
      this.close = vi.fn();
      this.setPosition = vi.fn();
      this.setThumbarButtons = vi.fn();
      this.setAlwaysOnTop = vi.fn((value) => { this.alwaysOnTop = value; });
      this.setVisibleOnAllWorkspaces = vi.fn();
      this.setFullScreenable = vi.fn();
      this.isDestroyed = () => this.destroyed;
      this.isVisible = () => this.visible;
      this.isMinimized = () => this.minimized;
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

  class FakeNotification extends FakeEmitter {
    constructor(notificationOptions) {
      super();
      this.options = notificationOptions;
      this.show = vi.fn();
      notifications.push(this);
    }

    static isSupported() { return true; }
  }

  class FakeTray {
    constructor() {
      this.setToolTip = vi.fn();
      this.setContextMenu = vi.fn();
      this.on = vi.fn();
    }
  }

  const values = { ...(options.storeData || {}) };
  const readPath = (key) => key.split('.').reduce((node, part) => node?.[part], values);
  const store = {
    store: values,
    get: vi.fn((key, fallback) => (key === undefined ? values : (readPath(key) ?? fallback))),
    set: vi.fn((key, value) => {
      const parts = key.split('.');
      let node = values;
      for (const part of parts.slice(0, -1)) {
        node[part] ??= {};
        node = node[part];
      }
      node[parts.at(-1)] = value;
    }),
    delete: vi.fn((key) => { delete values[key]; }),
  };

  const authValues = { ...(options.authValues || {}) };
  const authStore = {
    get: vi.fn(async (key) => authValues[key]),
    set: vi.fn((key, value) => { authValues[key] = value; }),
    clear: vi.fn(() => { for (const key of Object.keys(authValues)) delete authValues[key]; }),
    values: authValues,
  };

  const ipcHandlers = new Map();
  const ipcListeners = new Map();
  const ipcMain = {
    handle: (channel, fn) => ipcHandlers.set(channel, fn),
    on: (channel, fn) => ipcListeners.set(channel, fn),
    setMaxListeners: vi.fn(),
  };

  const dialog = {
    showMessageBox: vi.fn(async () => ({ response: 0 })),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  };
  const shell = { openExternal: vi.fn() };
  const session = {
    defaultSession: {
      clearStorageData: vi.fn(async () => {}),
      cookies: { get: vi.fn(async () => []) },
    },
  };
  const kickRealtime = {
    setRooms: vi.fn(() => true), retry: vi.fn(() => true), close: vi.fn(),
    getHealthSummary: vi.fn(() => ({ rooms: 0, ready: 0, reconnecting: 0, failed: 0, gatewayConnected: false, msSinceLastChatMessage: null })),
  };
  const metrics = Object.fromEntries(MAIN_METRICS.map((name) => [name, vi.fn()]));
  const performanceSampler = { sync: vi.fn(), stop: vi.fn() };
  const setAutoUpdateEnabled = vi.fn();

  const app = Object.assign(new FakeEmitter(), {
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    quit: vi.fn(),
    setAppUserModelId: vi.fn(),
    getAppMetrics: () => [],
  });
  const api = registerMainIpcHandlers({
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { buildFromTemplate: vi.fn(() => ({})) },
    Notification: FakeNotification,
    Tray: FakeTray,
    dialog,
    ipcMain,
    screen: { getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    session,
    shell,
    store,
    authStore,
    kickRealtime,
    metrics,
    performanceSampler,
    runtimeTelemetry: createRuntimeTelemetry({
      tracer: diagnosticTracer, isEnabled: () => telemetry.enabled, sessionId: 'synthetic-process-session',
      elapsedNow: options.elapsedNow,
    }),
    twitchTelemetry: createTwitchTelemetry({
      tracer: diagnosticTracer, isEnabled: () => telemetry.enabled, sessionId: 'synthetic-process-session',
      elapsedNow: options.elapsedNow, recordSendOutcome: metrics.recordSendOutcome,
    }),
    isTelemetryEnabled: () => telemetry.enabled,
    shutdownTelemetry: null,
    shouldLogDebug: () => false,
    getOtelRelayConfig: vi.fn(() => {
      if (options.relayError) throw options.relayError;
      return { url: new URL(options.relayUrl || 'https://otlp.example.invalid/v1/traces'), headers: options.relayHeaders || {} };
    }),
    setAutoUpdateEnabled,
    appVersion: '0.0.0-test',
    appSessionId: 'synthetic-process-session',
    isDev: false,
    iconPath: '/synthetic/icon.png',
    mainDir: options.mainDir ?? mainDir,
  });

  return {
    api, app, ipcHandlers, ipcListeners, instances, notifications, telemetry, store, authStore,
    dialog, shell, session, kickRealtime, metrics, setAutoUpdateEnabled,
    invoke: (channel, ...args) => ipcHandlers.get(channel)({}, ...args),
    invokeFrom: (channel, event, ...args) => ipcHandlers.get(channel)(event, ...args),
  };
};

const mainRendererEvent = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const foreignEvent = () => ({ sender: {}, senderFrame: { url: 'https://kick.com/' } });
const flushTasks = () => new Promise((resolve) => setTimeout(resolve, 0));

const fakeChild = () => {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.unref = vi.fn();
  return child;
};

describe('main IPC handlers', () => {
  beforeEach(() => {
    diagnosticExporter.reset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    spawn.mockReset();
    spawnSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('external links', () => {
    it('opens a clicked https link in the system browser and denies the new window', () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const openWindow = main.webContents.setWindowOpenHandler.mock.calls[0][0];

      expect(openWindow({ url: 'https://kick.com/channel-one' })).toEqual({ action: 'deny' });
      expect(h.shell.openExternal).toHaveBeenCalledWith('https://kick.com/channel-one');
    });

    // Finding: the window-open handler passes any URL scheme to shell.openExternal, so a file: link
    // reaches the OS shell. Expected behaviour is to refuse non-http(s) URLs. This fails today, so it is
    // pinned with it.fails until the handler validates the scheme.
    it.fails('does not hand non-http(s) links to the system shell', () => {
      const h = createHarness();
      h.api.createWindow();
      const openWindow = h.instances[0].webContents.setWindowOpenHandler.mock.calls[0][0];

      openWindow({ url: 'file:///etc/passwd' });

      expect(h.shell.openExternal).not.toHaveBeenCalled();
    });
  });

  describe('settings store', () => {
    it('persists a store:set value and sends it to every open window', () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;

      h.invoke('store:set', { key: 'chatrooms', value: { showModActions: false } });

      expect(h.store.store.chatrooms).toEqual({ showModActions: false });
      expect(main.webContents.send).toHaveBeenCalledWith('store:updated', { chatrooms: { showModActions: false } });
    });

    it('turns auto-update off and dismisses the update banner when general.autoUpdate is false', () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;

      h.invoke('store:set', { key: 'general', value: { alwaysOnTop: false, autoUpdate: false } });

      expect(h.setAutoUpdateEnabled).toHaveBeenCalledWith(false);
      expect(main.webContents.send).toHaveBeenCalledWith('autoUpdater:dismiss');
    });

    it('lets only the Settings window turn on third-party Twitch chat history', () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const enable = { key: 'twitch', value: { recentMessages: true } };

      expect(() => h.invokeFrom('store:set', mainRendererEvent(main), enable)).toThrow(/only be enabled in Settings/);
      expect(() => h.invokeFrom('store:set', mainRendererEvent(main), { key: { twitch: { recentMessages: true } } }))
        .toThrow(TypeError);
      expect(h.store.store.twitch?.recentMessages).not.toBe(true);

      h.invoke('settingsDialog:open', { data: null });
      const settings = h.instances.at(-1);
      settings.webContents.mainFrame.url = pathToFileURL(join(mainDir, '../renderer/settings.html')).href;
      h.invokeFrom('store:set', mainRendererEvent(settings), enable);
      expect(h.store.store.twitch.recentMessages).toBe(true);
    });

    it('throws for a general payload that is not an object instead of applying it', () => {
      const h = createHarness();
      h.api.createWindow();

      expect(() => h.invoke('store:set', { key: 'general', value: null })).toThrow(TypeError);
      expect(h.setAutoUpdateEnabled).not.toHaveBeenCalled();
    });
  });

  describe('sign out', () => {
    it('clears tokens and cookies, reloads the main window and closes settings once confirmed', async () => {
      const h = createHarness({ authValues: { SESSION_TOKEN: 'synthetic-token', KICK_SESSION: 'synthetic-session' } });
      h.api.createWindow();
      const [main] = h.instances;
      h.invoke('settingsDialog:open', { data: null });
      const settings = h.instances[1];

      h.invoke('logout');
      await vi.waitFor(() => expect(h.authStore.clear).toHaveBeenCalled());

      expect(h.session.defaultSession.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] });
      expect(main.webContents.reload).toHaveBeenCalled();
      expect(settings.close).toHaveBeenCalled();
      expect(h.kickRealtime.close).toHaveBeenCalled();
    });

    it('keeps the session when the sign-out prompt is cancelled', async () => {
      const h = createHarness({ authValues: { SESSION_TOKEN: 'synthetic-token' } });
      h.api.createWindow();
      h.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });

      h.invoke('logout');
      await flushTasks();

      expect(h.authStore.clear).not.toHaveBeenCalled();
      expect(h.session.defaultSession.clearStorageData).not.toHaveBeenCalled();
      expect(h.instances[0].webContents.reload).not.toHaveBeenCalled();
    });
  });

  describe('Kick sign-in', () => {
    it('stores the decoded Kick session cookies and closes the auth dialog when sign-in completes', async () => {
      const h = createHarness();
      h.session.defaultSession.cookies.get.mockResolvedValue([
        { name: 'session_token', value: 'synthetic%2Btoken' },
        { name: 'kick_session', value: 'synthetic-session' },
      ]);
      h.api.createWindow();
      h.invoke('authDialog:open');
      const authDialog = h.instances[1];

      const pending = h.invoke('authDialog:auth', { data: { type: 'kick' } });
      await vi.waitFor(() => expect(h.authStore.set).toHaveBeenCalledTimes(2), { timeout: 3000 });
      await expect(pending).resolves.toBeUndefined();

      expect(h.authStore.set).toHaveBeenCalledWith('SESSION_TOKEN', 'synthetic+token');
      expect(h.authStore.set).toHaveBeenCalledWith('KICK_SESSION', 'synthetic-session');
      expect(authDialog.close).toHaveBeenCalled();
      expect(h.kickRealtime.close).toHaveBeenCalled();
    }, 10000);
  });

  describe('live notifications', () => {
    const livePayload = { chatroomId: '9001', streamerName: 'channel-one', streamTitle: 'Synthetic stream' };

    it('raises a silent native notification for a valid payload from the main renderer', () => {
      const h = createHarness();
      h.api.createWindow();
      const main = h.instances[0];

      const shown = h.invokeFrom('liveNotification:show', mainRendererEvent(main), livePayload);

      expect(shown).toBe(true);
      expect(h.notifications).toHaveLength(1);
      expect(h.notifications[0].options).toEqual({
        title: 'channel-one is live',
        body: 'Synthetic stream',
        silent: true,
      });
      expect(h.notifications[0].show).toHaveBeenCalled();
    });

    it('drops a payload whose chatroom id is not numeric and shows nothing', () => {
      const h = createHarness();
      h.api.createWindow();

      const shown = h.invokeFrom('liveNotification:show', mainRendererEvent(h.instances[0]), {
        ...livePayload,
        chatroomId: '9001;drop',
      });

      expect(shown).toBe(false);
      expect(h.notifications).toHaveLength(0);
    });

    it('refuses a sender that is not the main renderer frame', () => {
      const h = createHarness();
      h.api.createWindow();

      expect(() => h.invokeFrom('liveNotification:show', foreignEvent(), livePayload))
        .toThrow('IPC is restricted to the main renderer');
      expect(h.notifications).toHaveLength(0);
    });
  });

  describe('link previews', () => {
    it('answers message renderers and refuses other senders', async () => {
      const h = createHarness();
      h.api.createWindow();

      await expect(h.invokeFrom('linkPreview:get', mainRendererEvent(h.instances[0]), 'http://example.com/')).resolves.toBeNull();
      expect(() => h.invokeFrom('linkPreview:get', foreignEvent(), 'https://example.com/')).toThrow('Invalid link preview sender');
    });
  });

  describe('realtime room list', () => {
    it('forwards room updates only from the main renderer frame', () => {
      const h = createHarness();
      h.api.createWindow();
      const rooms = [{ chatroomId: '9001' }];

      h.invokeFrom('kick:realtime:set-rooms', mainRendererEvent(h.instances[0]), rooms);
      expect(h.kickRealtime.setRooms).toHaveBeenCalledWith(rooms);

      expect(() => h.invokeFrom('kick:realtime:set-rooms', foreignEvent(), rooms))
        .toThrow('IPC is restricted to the main renderer');
      expect(h.kickRealtime.setRooms).toHaveBeenCalledTimes(1);
    });

    it('trusts the app page when its install path has characters pathToFileURL escapes', () => {
      // Windows portable builds unpack under C:\Users\RUNNER~1\...; Chromium commits "~" literally while
      // pathToFileURL writes %7E, so comparing URL text rejected the app's own window and realtime never started.
      const root = join(fs.mkdtempSync(join(os.tmpdir(), 'kt-')), 'RUNNER~1 app');
      fs.mkdirSync(join(root, 'resources/sounds'), { recursive: true });
      try {
        const h = createHarness({ mainDir: join(root, 'out/main') });
        h.api.createWindow();
        const [main] = h.instances;
        const pageUrl = (page) => `${pathToFileURL(root).href.replace(/%7E/gi, '~')}/out/renderer/${page}`;
        main.webContents.mainFrame.url = pageUrl('index.html');
        expect(main.webContents.mainFrame.url).toContain('RUNNER~1%20app');
        const rooms = [{ chatroomId: '9001' }];

        h.invokeFrom('kick:realtime:set-rooms', mainRendererEvent(main), rooms);
        expect(h.kickRealtime.setRooms).toHaveBeenCalledWith(rooms);

        main.webContents.mainFrame.url = pageUrl('other.html');
        expect(() => h.invokeFrom('kick:realtime:set-rooms', mainRendererEvent(main), rooms)).toThrow();
      } finally {
        fs.rmSync(join(root, '..'), { recursive: true, force: true });
      }
    });
  });

  describe('chat logs', () => {
    it('keeps one entry per message id in time order and returns them for the user', async () => {
      const h = createHarness();
      const at = (seconds) => new Date(seconds * 1000).toISOString();
      const add = (id, createdAt) => h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 'viewer-a', message: { id, created_at: createdAt, content: `m${id}` } },
      });

      await add(2, at(2));
      await add(1, at(1));
      await add(2, at(2));
      const logs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 'viewer-a' } });

      expect(logs.map((message) => message.id)).toEqual([1, 2]);
    });

    it('refuses a message with no sender id and stores nothing', async () => {
      const h = createHarness();

      const result = await h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: null, message: { id: 1, content: 'synthetic' } },
      });

      expect(result).toBeNull();
      expect(await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: null } })).toEqual([]);
    });
  });

  describe('telemetry relay', () => {
    it('records renderer errors only while telemetry consent is on', () => {
      const h = createHarness({ telemetryEnabled: false });

      h.invoke('telemetry:recordError', { error: { message: 'boom' } });
      expect(h.metrics.recordError).not.toHaveBeenCalled();

      h.telemetry.enabled = true;
      h.invoke('telemetry:recordError', { error: { message: 'boom' } });
      expect(h.metrics.recordError).toHaveBeenCalledTimes(1);
      expect(h.metrics.recordError.mock.calls[0][0].message).toBe('boom');
    });

    it('reports the relay as ready without sending destination headers to the renderer', async () => {
      const h = createHarness({ relayHeaders: { Authorization: 'Basic synthetic-credential' } });
      h.api.createWindow();

      const config = await h.invokeFrom('otel:get-config', mainRendererEvent(h.instances[0]));

      expect(config).toEqual({
        ok: true,
        useIpcRelay: true,
        deploymentEnv: expect.any(String),
        appVersion: '0.0.0-test',
        appSessionId: 'synthetic-process-session',
      });
      expect(JSON.stringify(config)).not.toContain('synthetic-credential');
    });

    it('reports a missing relay destination as a failed export', async () => {
      const h = createHarness({ relayError: new Error('missing_endpoint'), telemetryEnabled: true });
      h.api.createWindow();

      const result = await h.invokeFrom('otel:trace-export-json', mainRendererEvent(h.instances[0]), { resourceSpans: [{}] });

      expect(result).toEqual({ ok: false, reason: 'configuration_missing' });
    });

    it('refuses renderer exports from foreign senders and while telemetry consent is off', async () => {
      const h = createHarness({ telemetryEnabled: false });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);

      await expect(h.invokeFrom('otel:trace-export-json', foreignEvent(), { resourceSpans: [{}] })).rejects.toThrow();
      expect(await h.invokeFrom('otel:trace-export-json', event, { resourceSpans: [{}] })).toEqual({ ok: false, reason: 'disabled' });
    });

    it('forwards renderer error text with home folders as ~ and request URLs reduced to their origin', async () => {
      const received = [];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => { received.push(JSON.parse(body)); res.end('{}'); });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const h = createHarness({ telemetryEnabled: true, relayUrl: `http://127.0.0.1:${server.address().port}/v1/traces` });
        h.api.createWindow();
        const home = os.homedir();
        const text = (stringValue) => ({ stringValue });
        const span = {
          name: 'GET',
          status: { code: 2, message: 'Failed to load https://7tv.io/v3/users/01SYNTHETICID/presences' },
          events: [
            { name: 'exception', attributes: [
              { key: 'exception.type', value: text('TypeError') },
              { key: 'exception.message', value: text('Failed https://kick.com/api/v2/channels/fixture?token=synthetic') },
              { key: 'exception.stacktrace', value: text(
                `TypeError: x\n    at ${pathToFileURL(join(home, 'App', 'app.asar', 'index.js')).href}:1:2\n    at ${join(home, 'App', 'x.js')}:3:4`,
              ) },
            ] },
            { name: 'note', attributes: [{ key: 'note', value: text(home) }] },
          ],
        };

        const result = await h.invokeFrom('otel:trace-export-json', mainRendererEvent(h.instances[0]),
          { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });

        expect(result).toMatchObject({ ok: true });
        const [sent] = received[0].resourceSpans[0].scopeSpans[0].spans;
        expect(sent.status).toEqual({ code: 2, message: 'Failed to load https://7tv.io' });
        const exception = Object.fromEntries(sent.events[0].attributes.map(({ key, value }) => [key, value.stringValue]));
        expect(exception).toEqual({
          'exception.type': 'TypeError',
          'exception.message': 'Failed https://kick.com',
          'exception.stacktrace': 'TypeError: x\n    at file://~/App/app.asar/index.js:1:2\n    at ~/App/x.js:3:4',
        });
        expect(sent.events[1].attributes[0].value.stringValue).toBe(home);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('send outcome telemetry', () => {
    const valid = { outcome: 'rejected', messageType: 'regular', duration: 0.1, cause: 'Unauthorized' };

    it('records a valid transition from the main renderer only while telemetry consent is on', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);

      h.invokeFrom('telemetry:recordSendOutcome', event, valid);
      expect(h.metrics.recordSendOutcome).toHaveBeenCalledWith({ ...valid, platform: 'kick' });

      h.telemetry.enabled = false;
      h.invokeFrom('telemetry:recordSendOutcome', event, { outcome: 'confirmed', messageType: 'reply', duration: 0.75 });
      expect(h.metrics.recordSendOutcome).toHaveBeenCalledTimes(1);
    });

    it('rejects foreign senders and invalid or unbounded payloads before the metrics layer', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const [main] = h.instances;
      const event = mainRendererEvent(main);

      expect(() => h.invokeFrom('telemetry:recordSendOutcome', foreignEvent(), valid)).toThrow();
      expect(() => h.invokeFrom('telemetry:recordSendOutcome', { ...event, senderFrame: { url: RENDERER_INDEX_URL } }, valid)).toThrow();
      for (const payload of [null, [], {}, { ...valid, outcome: 'message-body' },
        { ...valid, messageType: 'user-identifier' }, { ...valid, duration: NaN },
        { ...valid, duration: Infinity }, { ...valid, duration: -1 }, { ...valid, duration: '1' },
        { ...valid, cause: 'private raw error' }, { ...valid, cause: '__proto__' },
        { ...valid, cause: 'constructor' }, { ...valid, cause: null }, { ...valid, cause: 401 },
        { ...valid, chatroomId: 'private-room' }, { ...valid, tempId: 'private-id' }]) {
        expect(() => h.invokeFrom('telemetry:recordSendOutcome', event, payload)).toThrow();
      }
      expect(h.metrics.recordSendOutcome).not.toHaveBeenCalled();
    });

    it('exports fixed failure categories before renderer tracing starts, rejects arbitrary data and honors current consent', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const payload = {
        kind: 'failure', source: 'renderer_rejection', errorType: 'TypeError', message: 'synthetic-secret',
        hmrUpdates: 2, hmrMsSinceUpdate: 340,
      };
      expect(h.invokeFrom('telemetry:runtime-event', event, payload)).toBe(true);
      expect(h.invokeFrom('telemetry:runtime-event', event, { ...payload, source: 'synthetic-secret' })).toBe(false);
      expect(h.invokeFrom('telemetry:runtime-event', event, null)).toBe(false);
      h.telemetry.enabled = false;
      expect(h.invokeFrom('telemetry:runtime-event', event, payload)).toBe(false);
      const exported = diagnosticExporter.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].attributes).toMatchObject({
        'runtime.source': 'renderer_rejection', 'error.type': 'TypeError', 'dev.hmr.updates': 2, 'dev.hmr.ms_since_update': 340,
      });
      expect(JSON.stringify(exported[0].attributes)).not.toContain('synthetic-secret');
    });

    it('does not accept runtime event injection from an untrusted sender or another document', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const main = h.instances[0];
      const payload = { kind: 'failure', source: 'renderer_exception', errorType: 'Error' };
      expect(() => h.invoke('telemetry:runtime-event', payload)).toThrow('restricted');
      expect(() => h.invokeFrom('telemetry:runtime-event', {
        sender: main.webContents, senderFrame: { url: RENDERER_INDEX_URL },
      }, payload)).toThrow('restricted');
      main.webContents.mainFrame.url = 'https://example.invalid/private';
      expect(() => h.invokeFrom('telemetry:runtime-event', mainRendererEvent(main), payload)).toThrow('Invalid realtime renderer');
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
    });
  });

  describe('detached Kick replies', () => {
    const openChannel = 'replyThreadDialog:open';
    const sendChannel = 'replyThreadDialog:kick-send';
    const requestChannel = 'replyThreadDialog:kick-send-request';
    const replyUrl = pathToFileURL(join(mainDir, '../renderer/replyThread.html')).href;
    const root = { original_message: { id: 'fixture', content: 'historical quote' }, original_sender: { username: 'alice' } };
    const openData = {
      chatroomId: 42, accountId: '7', originalMessageId: 'fixture',
      messages: [
        { chatroom_id: 42, metadata: { ...root, original_message: { id: 'other-root' } } },
        { chatroom_id: 99, metadata: { ...root, original_sender: { username: 'other_room' } } },
        { chatroom_id: 42, metadata: { ...root, extra: 'not sent' } },
      ],
    };
    const requests = (main) => main.webContents.send.mock.calls
      .filter(([channel]) => channel === requestChannel).map(([, request]) => request);
    const openReply = (h, opener, data = openData) => {
      h.invokeFrom(openChannel, mainRendererEvent(opener), { data });
      const reply = h.instances.at(-1);
      reply.webContents.mainFrame.url = replyUrl;
      reply.emit('ready-to-show');
      const [, { sessionId }] = reply.webContents.send.mock.calls.find(([channel]) => channel === 'replyThreadDialog:data');
      return { reply, sessionId };
    };
    const answer = (h, event, request, result) => h.ipcListeners.get('replyThreadDialog:kick-send-result')(event, {
      requestId: request.requestId, sessionId: request.sessionId, result,
    });
    const unknown = { ok: false, code: 'UNKNOWN_SEND_ERROR' };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('opens only from the actual main or matching Kick user card document', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const open = (event, data = openData) => h.invokeFrom(openChannel, event, { data });
      expect(open(foreignEvent())).toBe(false);
      expect(open({ sender: main.webContents, senderFrame: { url: RENDERER_INDEX_URL } })).toBe(false);
      expect(open(mainRendererEvent(main), { ...openData, chatroomId: 'twitch:42' })).toBe(false);
      expect(h.instances).toHaveLength(1);

      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const user = h.instances[1];
      expect(open(mainRendererEvent(user))).toBe(false);
      user.webContents.mainFrame.url = pathToFileURL(join(mainDir, '../renderer/user.html')).href;
      expect(open(mainRendererEvent(user), { ...openData, chatroomId: 99 })).toBe(false);
      expect(h.instances).toHaveLength(2);

      const { reply, sessionId } = openReply(h, user);
      const pending = h.invokeFrom(sendChannel, mainRendererEvent(reply), { sessionId, text: 'reply from historical card' });
      const [request] = requests(main);
      expect(request).toMatchObject({ chatroomId: 42, accountId: '7', metadata: root });
      answer(h, mainRendererEvent(main), request, { ok: true });
      expect(await pending).toEqual({ ok: true });
    });

    it('accepts text only from the current reply page and binds the request to its opened target', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const { reply, sessionId } = openReply(h, main, { ...openData, sessionId: 'caller-chosen' });
      expect(sessionId).not.toBe('caller-chosen');
      const event = mainRendererEvent(reply);
      const send = (payload) => h.invokeFrom(sendChannel, event, { sessionId, ...payload });

      for (const sender of [foreignEvent(), mainRendererEvent(main), { ...event, senderFrame: { url: replyUrl } }]) {
        expect(() => h.invokeFrom(sendChannel, sender, { sessionId, text: 'hello' })).toThrow('Invalid reply thread sender');
      }
      reply.webContents.mainFrame.url = RENDERER_INDEX_URL;
      expect(() => send({ text: 'hello' })).toThrow('Invalid reply thread sender');
      reply.webContents.mainFrame.url = replyUrl;
      expect(await send({ sessionId: 'caller-chosen', text: 'hello' })).toEqual(unknown);
      for (const text of [null, 42, '', '  ', 'a'.repeat(501), '💬'.repeat(501)]) {
        expect(await send({ text })).toEqual(unknown);
      }
      expect(requests(main)).toEqual([]);

      const text = '💬'.repeat(500);
      const pending = send({ text, chatroomId: 99, accountId: '9', metadata: { original_message: { id: 'forged' } } });
      const [request] = requests(main);
      expect(request).toEqual({ sessionId, requestId: expect.any(String), chatroomId: 42, accountId: '7', metadata: root, text });
      expect(await send({ text: 'second' })).toEqual(unknown);
      expect(requests(main)).toEqual([request]);
      answer(h, mainRendererEvent(main), request, { ok: false, code: 'CHAT_RATE_LIMIT_ERROR', internal: 'not sent' });
      expect(await pending).toEqual({ ok: false, code: 'CHAT_RATE_LIMIT_ERROR' });
    });

    it('keeps threads viewable without an authenticated account or a usable matching root', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const { reply, sessionId } = openReply(h, main, { ...openData, accountId: null });
      const send = (sessionId) => h.invokeFrom(sendChannel, mainRendererEvent(reply), { sessionId, text: 'hello' });
      expect(await send(sessionId)).toEqual({ ok: false, code: 'Unauthorized' });

      const openAndTry = async (messages) => {
        h.invokeFrom(openChannel, mainRendererEvent(main), { data: { ...openData, messages } });
        const [, data] = reply.webContents.send.mock.calls.at(-1);
        expect(await send(data.sessionId)).toEqual(unknown);
      };
      await openAndTry(openData.messages.slice(0, 2));
      await openAndTry([...openData.messages, { chatroom_id: 42, id: 'fixture', deleted: true }]);
      expect(requests(main)).toEqual([]);
    });

    it('ignores mismatched and replayed answers, and forwards only a safe result', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      const { reply, sessionId } = openReply(h, main);
      const send = () => h.invokeFrom(sendChannel, mainRendererEvent(reply), { sessionId, text: 'hello' });
      const pending = send();
      const [first] = requests(main);
      const succeed = (event, request = first) => answer(h, event, request, { ok: true, internal: 'not sent' });
      succeed(mainRendererEvent(reply));
      succeed({ sender: main.webContents, senderFrame: { url: RENDERER_INDEX_URL } });
      main.webContents.mainFrame.url = replyUrl;
      succeed(mainRendererEvent(main));
      main.webContents.mainFrame.url = RENDERER_INDEX_URL;
      succeed(mainRendererEvent(main), { ...first, sessionId: 'previous-session' });
      succeed(mainRendererEvent(main), { ...first, requestId: 'previous-request' });
      expect(await Promise.race([pending, Promise.resolve('waiting')])).toBe('waiting');
      succeed(mainRendererEvent(main));
      expect(await pending).toEqual({ ok: true });

      const next = send();
      const [, current] = requests(main);
      succeed(mainRendererEvent(main));
      expect(await Promise.race([next, Promise.resolve('waiting')])).toBe('waiting');
      answer(h, mainRendererEvent(main), current, { ok: false, code: 'constructor' });
      expect(await next).toEqual(unknown);
    });
  });

  describe('7TV routing diagnostics', () => {
    const channel = 'telemetry:runtime-event';
    const anomaly = {
      kind: 'stv_route_anomaly', result: 'unmatched_set', setKind: 'non_personal',
      matchCount: 0, action: 'dispatch_as_personal',
    };

    it('exports only safe route metadata and honors sender validation and current consent', () => {
      const h = createHarness();
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const report = (payload) => h.invokeFrom(channel, event, payload);
      report(anomaly);
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
      h.telemetry.enabled = true;
      expect(() => h.invokeFrom(channel, foreignEvent(), anomaly)).toThrow('restricted');
      for (const payload of [
        { ...anomaly, result: 'private-id' }, { ...anomaly, setKind: 'private-id' },
        { ...anomaly, action: 'unsupported_action' }, { ...anomaly, matchCount: 1 },
        { ...anomaly, matchCount: Infinity },
      ]) report(payload);
      report({ ...anomaly, setId: 'private-id', body: { viewer: 'private-viewer' } });
      h.telemetry.enabled = false;
      report({ ...anomaly, result: 'missing_identifier' });

      const spans = diagnosticExporter.getFinishedSpans();
      expect(spans.map(span => span.name)).toEqual(['seventv.route_anomaly']);
      expect(spans[0].attributes).toEqual({
        'event.type': 'emote_set.update', 'seventv.set_kind': 'non_personal',
        'route.result': 'unmatched_set', 'route.match_count': 0, 'route.action': 'dispatch_as_personal',
        'app.session.id': 'synthetic-process-session',
      });
    });

    it('coalesces repeated route and kind categories for a minute and keeps a ten-span launch cap', () => {
      let elapsed = 0;
      const h = createHarness({ telemetryEnabled: true, elapsedNow: () => elapsed });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const report = (payload) => h.invokeFrom(channel, event, payload);
      const missing = { ...anomaly, result: 'missing_identifier', setKind: 'personal' };
      report(anomaly);
      elapsed = 59_999;
      report(anomaly);
      report({ ...anomaly, setKind: 'unspecified' });
      report(missing);
      report(missing);
      elapsed = 60_000;
      report(anomaly);
      expect(diagnosticExporter.getFinishedSpans().map(span => [
        span.attributes['route.result'], span.attributes['seventv.set_kind'],
      ])).toEqual([
        ['unmatched_set', 'non_personal'], ['unmatched_set', 'unspecified'],
        ['missing_identifier', 'personal'], ['unmatched_set', 'non_personal'],
      ]);
      for (let i = 0; i < 10; i++) {
        elapsed += 60_000;
        report(anomaly);
      }
      report({ ...anomaly, setKind: 'unknown' });
      expect(diagnosticExporter.getFinishedSpans()).toHaveLength(10);
    });

    it('keeps both route and image cooldowns in effect across a wall-clock jump', () => {
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const elapsedClock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const reportBoth = () => {
        h.invokeFrom(channel, event, anomaly);
        h.invokeFrom('telemetry:asset-load-failed', event, {
          role: 'stream_thumbnail', host: 'kick_stream', fallback: 'alternate_loaded', chatroomId: 42,
        });
      };
      reportBoth();
      wallClock.mockReturnValue(1_000_000 + 3_600_000);
      reportBoth();
      expect(diagnosticExporter.getFinishedSpans().map((span) => span.name))
        .toEqual(['seventv.route_anomaly', 'asset.load_failed']);
      elapsedClock.mockReturnValue(60_000);
      reportBoth();
      expect(diagnosticExporter.getFinishedSpans().map((span) => span.name))
        .toEqual(['seventv.route_anomaly', 'asset.load_failed', 'seventv.route_anomaly', 'asset.load_failed']);
    });
  });

  describe('Twitch hydrate diagnostics', () => {
    const channel = 'telemetry:runtime-event';
    const hydrate = { kind: 'twitch_hydrate_failure', broadcasterId: '12345', part: 'history', attempt: 2, exhausted: false, errorType: 'timeout' };
    // Main attributes hydrate failures only to rooms it has open.
    const openRoom = (h) => {
      const event = mainRendererEvent(h.instances[0]);
      h.invokeFrom('twitch:setRooms', event, ['12345']);
      return event;
    };

    it('exports only the room, part and bounded codes, and honors sender validation and consent', () => {
      const h = createHarness();
      h.api.createWindow();
      const event = openRoom(h);
      expect(h.invokeFrom(channel, event, hydrate)).toBe(false);
      expect(() => h.invokeFrom(channel, foreignEvent(), hydrate)).toThrow('restricted');
      h.telemetry.enabled = true;
      expect(h.invokeFrom(channel, event, {
        ...hydrate, login: 'streamer', accountId: '999', text: 'hello', errorType: 'Error: token abc123',
      })).toBe(true);
      const [span] = diagnosticExporter.getFinishedSpans();
      expect(span.name).toBe('twitch.room.hydrate_failed');
      expect(span.attributes).toMatchObject({
        'chat.platform': 'twitch', 'chatroom.id': 'twitch:12345', 'twitch.hydrate.part': 'history',
        'twitch.hydrate.attempt': 2, 'twitch.hydrate.exhausted': false, 'error.type': 'other',
      });
      expect(JSON.stringify(span.attributes)).not.toMatch(/streamer|999|hello|abc123/);
    });

    it('rejects an invalid payload without a span', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const event = openRoom(h);
      for (const payload of [
        { ...hydrate, broadcasterId: '54321' }, { ...hydrate, broadcasterId: 'streamer' }, { ...hydrate, broadcasterId: '0' }, { ...hydrate, broadcasterId: 12345 },
        { ...hydrate, part: 'chat' }, { ...hydrate, attempt: 0 }, { ...hydrate, attempt: '2' },
        { ...hydrate, exhausted: 'yes' }, { ...hydrate, broadcasterId: undefined },
      ]) expect(h.invokeFrom(channel, event, payload)).toBe(false);
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
    });

    it('coalesces the same room, part and exhaustion inside one minute', () => {
      let elapsed = 0;
      const h = createHarness({ telemetryEnabled: true, elapsedNow: () => elapsed });
      h.api.createWindow();
      const event = openRoom(h);
      expect(h.invokeFrom(channel, event, hydrate)).toBe(true);
      expect(h.invokeFrom(channel, event, { ...hydrate, attempt: 3 })).toBe(false);
      expect(h.invokeFrom(channel, event, { ...hydrate, exhausted: true })).toBe(true);
      elapsed = 60_000;
      expect(h.invokeFrom(channel, event, hydrate)).toBe(true);
    });
  });

  describe('problem report', () => {
    it('reports the session, connection counts and the exported report trace when telemetry is on', async () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const main = h.instances[0];
      h.kickRealtime.getHealthSummary.mockReturnValue({
        rooms: 2, ready: 1, reconnecting: 1, failed: 0, gatewayConnected: true, msSinceLastChatMessage: 4000,
      });
      main.webContents.executeJavaScript.mockResolvedValue({ rooms: 2, stalled: 1 });

      const { text } = await h.invokeFrom('telemetry:problem-report', mainRendererEvent(main), { symptom: 'chat_stopped' });

      const spans = diagnosticExporter.getFinishedSpans();
      expect(spans.map((span) => span.name)).toEqual(['app.problem_report']);
      expect(spans[0].attributes).toMatchObject({
        'problem.symptom': 'chat_stopped', 'app.session.id': 'synthetic-process-session',
        'realtime.rooms': 2, 'realtime.ready_rooms': 1, 'realtime.reconnecting_rooms': 1, 'realtime.failed_rooms': 0,
        'realtime.ms_since_chat_message': 4000, 'realtime.gateway_connected': true,
        'chat_pipeline.rooms': 2, 'chat_pipeline.stalled_rooms': 1,
      });
      expect(text).toContain('Problem: Chat stopped updating');
      expect(text).toContain('Session: synthetic-process-session');
      expect(text).toContain(`Report trace: ${spans[0].spanContext().traceId}`);
      expect(text).toContain('Realtime: 2 rooms (1 ready, 1 reconnecting, 0 failed); gateway connected; last chat message 4 s ago');
      expect(text).toContain('Chat pipeline: 1 of 2 receiving rooms stalled');
      expect(spans[0].attributes).toMatchObject({ 'twitch.signed_in': false, 'twitch.rooms': 0 });
      expect(text).toContain('Twitch: signed out');
    });

    it('still creates the local report with telemetry off, without exporting or trusting a malformed snapshot', async () => {
      const h = createHarness({ telemetryEnabled: false });
      h.api.createWindow();
      const main = h.instances[0];
      main.webContents.executeJavaScript.mockResolvedValue({ rooms: 1, stalled: 'synthetic-secret' });

      const { text } = await h.invokeFrom('telemetry:problem-report', mainRendererEvent(main), { symptom: 'other' });

      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
      expect(text).toContain('Telemetry: off');
      expect(text).toContain('Report trace: not sent (telemetry is off)');
      expect(text).toContain('no chat messages received yet');
      expect(text).toContain('Chat pipeline: main window did not answer');
      expect(text).not.toContain('synthetic-secret');
    });

    it('rejects unknown symptoms and senders other than the app windows', async () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      for (const payload of [null, {}, { symptom: 'synthetic-secret' }, { symptom: '__proto__' }]) {
        await expect(h.invokeFrom('telemetry:problem-report', event, payload)).rejects.toThrow('Invalid problem symptom');
      }
      await expect(h.invokeFrom('telemetry:problem-report', foreignEvent(), { symptom: 'other' })).rejects.toThrow();
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
    });
  });

  describe('image failure telemetry', () => {
    const channel = 'telemetry:asset-load-failed';
    const input = { role: 'stream_thumbnail', host: 'kick_stream', fallback: 'alternate_loaded', chatroomId: 42 };

    it('sends only allowlisted diagnostic data, and does not spend the budget while opted out', () => {
      const h = createHarness();
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const report = (payload) => h.invokeFrom(channel, event, payload);
      report(input);
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);

      h.telemetry.enabled = true;
      for (const payload of [null, [], { ...input, role: 'private' }, { ...input, fallback: 'private' },
        { ...input, host: 'private.example' }, { ...input, chatroomId: 'private-profile' }]) report(payload);
      report({ ...input, src: 'https://private.example/user?secret=1', username: 'secret', status: 403 });
      h.telemetry.enabled = false;
      report({ ...input, chatroomId: 43 });
      const spans = diagnosticExporter.getFinishedSpans();
      expect(spans.map((span) => span.name)).toEqual(['asset.load_failed']);
      expect(spans[0].attributes).toEqual({
        'asset.role': 'stream_thumbnail', 'asset.host': 'kick_stream', 'asset.fallback': 'alternate_loaded',
        'chatroom.id': 42, 'app.session.id': 'synthetic-process-session',
      });
    });

    it('deduplicates role, host and room for one minute and caps the launch at ten spans', () => {
      let elapsed = 0;
      const h = createHarness({ telemetryEnabled: true, elapsedNow: () => elapsed });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const report = (payload) => h.invokeFrom(channel, event, payload);
      report(input);
      elapsed = 59_999;
      report({ ...input, chatroomId: '42', fallback: 'hidden' });
      expect(diagnosticExporter.getFinishedSpans()).toHaveLength(1);
      report({ ...input, role: 'channel_banner' });
      report({ ...input, host: 'kick_images' });
      report({ ...input, chatroomId: 43 });
      elapsed = 60_000;
      report(input);
      expect(diagnosticExporter.getFinishedSpans()).toHaveLength(5);
      for (let room = 100; room < 110; room++) report({ ...input, chatroomId: room });
      elapsed = 120_000;
      report(input);
      expect(diagnosticExporter.getFinishedSpans().map((span) => span.attributes['chatroom.id']))
        .toEqual([42, 42, 42, 43, 42, 100, 101, 102, 103, 104]);
    });

    it('accepts detached image failures only from their actual app documents and shares the budget', () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      h.invokeFrom('replyThreadDialog:open', mainRendererEvent(h.instances[0]), {
        data: { chatroomId: 42, originalMessageId: 'fixture' },
      });
      const [main, user, reply] = h.instances;
      const profile = { role: 'user_profile', host: 'other', fallback: 'placeholder' };
      const emote = { ...profile, role: 'emote_channel_icon' };
      user.webContents.mainFrame.url = pathToFileURL(join(mainDir, '../renderer/user.html')).href;
      reply.webContents.mainFrame.url = pathToFileURL(join(mainDir, '../renderer/replyThread.html')).href;
      expect(() => h.invokeFrom(channel, foreignEvent(), profile)).toThrow('Invalid image telemetry sender');
      expect(() => h.invokeFrom(channel, { ...mainRendererEvent(user), senderFrame: {} }, profile))
        .toThrow('Invalid image telemetry sender');
      h.invokeFrom(channel, mainRendererEvent(user), profile);
      h.invokeFrom(channel, mainRendererEvent(reply), emote);
      h.invokeFrom(channel, mainRendererEvent(main), emote);
      user.webContents.mainFrame.url = 'https://fixture.invalid/user.html';
      expect(() => h.invokeFrom(channel, mainRendererEvent(user), profile)).toThrow('Invalid image telemetry sender');
      const spans = diagnosticExporter.getFinishedSpans();
      expect(spans.map((span) => span.attributes['asset.role'])).toEqual(['user_profile', 'emote_channel_icon']);
      for (const span of spans) expect(span.attributes).not.toHaveProperty('chatroom.id');
    });
  });

  describe('user dialog', () => {
    it('stays open on its own blur and closes when another window takes focus unless pinned', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const [main, user] = h.instances;

      user.emit('blur');
      h.app.emit('browser-window-focus', {}, user);
      expect(user.close).not.toHaveBeenCalled();

      await h.invoke('userDialog:pin', true);
      h.app.emit('browser-window-focus', {}, main);
      expect(user.close).not.toHaveBeenCalled();

      await h.invoke('userDialog:pin', false);
      h.app.emit('browser-window-focus', {}, main);
      expect(user.close).toHaveBeenCalledTimes(1);

      user.emit('closed');
      h.app.emit('browser-window-focus', {}, main);
      expect(h.app.listeners.get('browser-window-focus')).toEqual([]);
    });

    it('closes from the dialog renderer even when pinned, and ignores other senders', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const [main, user] = h.instances;
      await h.invoke('userDialog:pin', true);
      const close = h.ipcListeners.get('userDialog:close');

      close({ sender: main.webContents });
      expect(user.close).not.toHaveBeenCalled();
      close({ sender: user.webContents });
      expect(user.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('notification sounds', () => {
    it('falls back to the default sound for a name that matches no bundled sound', () => {
      const h = createHarness();

      const url = h.invoke('notificationSounds:getSoundUrl', { soundFile: '../../etc/passwd' });

      expect(url).toMatch(/^file:\/\/.*default\.wav$/);
    });
  });

  describe('native message box', () => {
    it('passes the request through with defaults and makes the last button the cancel button', async () => {
      const h = createHarness();
      h.api.createWindow();

      await h.invoke('utils:showNotification', {
        title: 'Synthetic title',
        message: 'Synthetic message',
        buttons: ['Yes', 'No'],
      });

      expect(h.dialog.showMessageBox).toHaveBeenCalledWith(h.instances[0], expect.objectContaining({
        title: 'Synthetic title',
        message: 'Synthetic message',
        buttons: ['Yes', 'No'],
        defaultId: 0,
        cancelId: 1,
      }));
    });
  });

  describe('streamlink launch', () => {
    const streamlinkStore = (overrides = {}) => ({
      streamlink: { enabled: true, quality: '720p', player: 'mpv', kickLowLatency: true, customArgs: '', ...overrides },
    });

    it('rejects a username that is not a Kick slug without spawning anything', async () => {
      const h = createHarness({ storeData: streamlinkStore() });

      const result = await h.invoke('streamlink:launch', { username: 'channel-one; rm -rf /' });

      expect(result).toEqual({ success: false, error: 'Invalid username provided for Streamlink' });
      expect(spawn).not.toHaveBeenCalled();
    });

    it('starts Streamlink on the channel URL with the saved quality and player', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      spawnSync.mockReturnValue({ status: 0 });
      spawn.mockImplementation(() => {
        const child = fakeChild();
        setImmediate(() => child.emit('exit', 0));
        return child;
      });
      const h = createHarness({ storeData: streamlinkStore() });

      const result = await h.invoke('streamlink:launch', { username: 'channel-one' });

      expect(result).toEqual({
        success: true,
        username: 'channel-one',
        streamUrl: 'https://kick.com/channel-one',
        quality: '720p',
        player: 'mpv',
        args: expect.any(String),
      });
      const [, args] = spawn.mock.calls[0];
      expect(args.slice(0, 2)).toEqual(['https://kick.com/channel-one', '720p']);
      expect(args).toEqual(expect.arrayContaining(['--player', 'mpv', '--kick-low-latency']));
    });

    it('starts Streamlink on the Twitch channel URL with Twitch low latency instead of Kick low latency', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      spawnSync.mockReturnValue({ status: 0 });
      spawn.mockImplementation(() => {
        const child = fakeChild();
        setImmediate(() => child.emit('exit', 0));
        return child;
      });
      const h = createHarness({ storeData: streamlinkStore() });

      const result = await h.invoke('streamlink:launch', { username: 'Twitch_Pal', platform: 'twitch' });

      expect(result).toMatchObject({ success: true, streamUrl: 'https://www.twitch.tv/twitch_pal', quality: '720p' });
      const [, args] = spawn.mock.calls[0];
      expect(args.slice(0, 5)).toEqual(['https://www.twitch.tv/twitch_pal', '720p', '--player', 'mpv', '--twitch-low-latency']);
      expect(args).not.toContain('--kick-low-latency');
    });

    it.each([
      [{ username: 'kick-slug', platform: 'twitch' }, 'Invalid username provided for Streamlink'],
      [{ username: 'channel', platform: 'youtube' }, 'Unsupported Streamlink platform'],
      [{ username: 'channel', platform: 'toString' }, 'Unsupported Streamlink platform'],
    ])('rejects %o without spawning anything', async (payload, error) => {
      const h = createHarness({ storeData: streamlinkStore() });

      expect(await h.invoke('streamlink:launch', payload)).toEqual({ success: false, error });
      expect(spawn).not.toHaveBeenCalled();
    });

    it('retries at best quality when the requested quality is unavailable', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      spawnSync.mockReturnValue({ status: 0 });
      spawn
        .mockImplementationOnce(() => {
          const child = fakeChild();
          setImmediate(() => {
            child.stderr.emit('data', Buffer.from('No playable streams found'));
            child.emit('exit', 1);
          });
          return child;
        })
        .mockImplementationOnce(() => {
          const child = fakeChild();
          setImmediate(() => child.emit('exit', 0));
          return child;
        });
      const h = createHarness({ storeData: streamlinkStore() });

      const result = await h.invoke('streamlink:launch', { username: 'channel-one' });

      expect(result).toMatchObject({
        success: true,
        quality: 'best',
        fallback: true,
        originalQuality: '720p',
      });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[1][1][1]).toBe('best');
    });
  });
});
