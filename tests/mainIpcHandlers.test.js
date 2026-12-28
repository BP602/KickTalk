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
    this.zoomFactor = 1;
    this.setZoomFactor = vi.fn((factor) => { this.zoomFactor = factor; });
    this.getZoomFactor = () => this.zoomFactor;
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
  const consentCheck = options.consentCheck ?? (() => telemetry.enabled);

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
      this.destroy = vi.fn(() => { this.destroyed = true; this.emit('closed'); });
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
  const writePath = (key, value) => {
    const parts = key.split('.');
    let node = values;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= {};
      node = node[part];
    }
    node[parts.at(-1)] = value;
  };
  const store = {
    store: values,
    get: vi.fn((key, fallback) => (key === undefined ? values : (readPath(key) ?? fallback))),
    set: vi.fn((key, value) => {
      if (typeof key === 'string') writePath(key, value);
      else for (const [path, entry] of Object.entries(key)) writePath(path, entry);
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
    setRooms: vi.fn((rooms, onRoomsValidated) => {
      if (Array.isArray(rooms)) {
        onRoomsValidated?.(new Map(rooms.map((room) => [room.chatroomId, room])));
      }
      return true;
    }),
    retry: vi.fn(() => true), promptRecovery: vi.fn(), close: vi.fn(),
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
      tracer: diagnosticTracer, isEnabled: consentCheck, sessionId: 'synthetic-process-session',
      elapsedNow: options.elapsedNow,
    }),
    twitchTelemetry: createTwitchTelemetry({
      tracer: diagnosticTracer, isEnabled: consentCheck, sessionId: 'synthetic-process-session',
      elapsedNow: options.elapsedNow, recordSendOutcome: metrics.recordSendOutcome,
    }),
    isTelemetryEnabled: consentCheck,
    shutdownTelemetry: null,
    shouldLogDebug: () => false,
    getOtelRelayConfig: vi.fn(() => {
      if (options.relayError) throw options.relayError;
      return { url: new URL(options.relayUrl || 'https://otlp.example.invalid/v1/traces'), headers: options.relayHeaders || {} };
    }),
    setAutoUpdateEnabled,
    appVersion: '0.0.0-test',
    appSessionId: 'synthetic-process-session',
    isDev: options.isDev ?? false,
    devToolsEnabled: options.devToolsEnabled ?? false,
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

  describe('devtools gate', () => {
    it('does not open DevTools for the main window in development without opt-in', () => {
      const h = createHarness({ isDev: true });
      h.api.createWindow();
      h.instances[0].emit('ready-to-show');
      expect(h.instances[0].webContents.openDevTools).not.toHaveBeenCalled();
    });

    it('opens DevTools detached for the main window when opted in', () => {
      const h = createHarness({ isDev: true, devToolsEnabled: true });
      h.api.createWindow();
      h.instances[0].emit('ready-to-show');
      expect(h.instances[0].webContents.openDevTools).toHaveBeenCalledTimes(1);
      expect(h.instances[0].webContents.openDevTools).toHaveBeenCalledWith({ mode: 'detach' });
    });

    it('does not open DevTools for a dialog in development without opt-in', () => {
      const h = createHarness({ isDev: true });
      h.api.createWindow();
      h.invoke('settingsDialog:open', { data: null });
      h.instances[1].emit('ready-to-show');
      expect(h.instances[1].webContents.openDevTools).not.toHaveBeenCalled();
    });

    it('opens DevTools for a dialog when opted in', () => {
      const h = createHarness({ isDev: true, devToolsEnabled: true });
      h.api.createWindow();
      h.invoke('settingsDialog:open', { data: null });
      h.instances[1].emit('ready-to-show');
      expect(h.instances[1].webContents.openDevTools).toHaveBeenCalledTimes(1);
    });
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

  describe('window settings persistence', () => {
    const initialBounds = { x: 100, y: 100, width: 1200, height: 800 };
    const openMain = () => {
      const h = createHarness({ storeData: { lastMainWindowState: initialBounds, zoomFactor: 1 } });
      h.api.createWindow();
      h.api.setupLocalShortcuts();
      const [main] = h.instances;
      main.webContents.emit('did-finish-load');
      return { h, main };
    };
    const resize = (main, bounds) => {
      main.getNormalBounds = () => bounds;
      main.emit('resize');
    };
    const setZoom = (h, value) => h.invoke('store:set', { key: 'zoomFactor', value });
    const keyZoom = (main, input) => {
      const event = { preventDefault: vi.fn() };
      main.webContents.emit('before-input-event', event, input);
      return event;
    };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('saves only the final normal bounds after a burst and makes them available to settings reads immediately', async () => {
      const { h, main } = openMain();
      const bounds = { ...initialBounds, x: -40, width: 1480, height: 820 };
      for (let width = 1220; width < 1480; width += 20) {
        resize(main, { ...initialBounds, width });
        vi.advanceTimersByTime(50);
      }
      resize(main, bounds);

      expect(h.store.set).not.toHaveBeenCalled();
      expect(await h.invoke('store:get', { key: 'lastMainWindowState' })).toEqual(bounds);
      expect(await h.invoke('store:get', { key: 'lastMainWindowState.width' })).toBe(1480);
      expect(await h.invoke('store:get', {})).toMatchObject({ lastMainWindowState: bounds });
      expect(h.store.store.lastMainWindowState).toEqual(initialBounds);

      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledTimes(1);
      expect(h.store.store.lastMainWindowState).toEqual(bounds);

      resize(main, bounds);
      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledTimes(1);
    });

    it('keeps slider, keyboard, wheel, and Settings in sync while coalescing mixed input into one save', async () => {
      const { h, main } = openMain();
      const bounds = { ...initialBounds, height: 980 };
      const wheel = { preventDefault: vi.fn() };

      setZoom(h, 1.14);
      expect(main.webContents.getZoomFactor()).toBe(1.1);
      await h.invoke('settingsDialog:open', { data: { rooms: [] } });
      const settings = h.instances[1];
      expect(keyZoom(main, { key: '+', control: true }).preventDefault).toHaveBeenCalledOnce();
      expect(main.webContents.getZoomFactor()).toBe(1.2);
      main.webContents.emit('zoom-changed', wheel, 'out');
      expect(wheel.preventDefault).toHaveBeenCalledOnce();
      expect(main.webContents.getZoomFactor()).toBe(1.1);
      resize(main, bounds);
      vi.advanceTimersByTime(100);

      setZoom(h, 1.44);
      expect(keyZoom(main, { key: '=', meta: true }).preventDefault).toHaveBeenCalledOnce();
      settings.emit('ready-to-show');

      expect(main.webContents.getZoomFactor()).toBe(1.5);
      expect(settings.webContents.send).toHaveBeenCalledWith('store:updated', { zoomFactor: 1.5 });
      expect(settings.webContents.send).toHaveBeenCalledWith('settingsDialog:data', {
        rooms: [], settings: expect.objectContaining({ zoomFactor: 1.5, lastMainWindowState: bounds }),
      });
      expect(await h.invoke('store:get', { key: 'zoomFactor' })).toBe(1.5);
      expect(await h.invoke('store:get', {})).toMatchObject({ zoomFactor: 1.5 });
      expect(h.store.store.zoomFactor).toBe(1);
      expect(h.store.set).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledTimes(1);
      expect(h.store.store).toMatchObject({ zoomFactor: 1.5, lastMainWindowState: bounds });
      keyZoom(main, { key: '+', control: true });
      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledTimes(1);
    });

    it.each(['close', 'before-quit', 'reload'])('flushes the final bounds and zoom synchronously on %s', (trigger) => {
      const { h, main } = openMain();
      resize(main, { ...initialBounds, width: 1440 });
      const bounds = { ...initialBounds, width: 1440, x: 205 };
      main.getNormalBounds = () => bounds;
      setZoom(h, 1.3);

      if (trigger === 'close') {
        main.emit('close');
        main.destroy();
      } else if (trigger === 'before-quit') {
        h.app.emit('before-quit');
        main.emit('close');
      } else {
        main.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
        main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
        expect(h.store.set).not.toHaveBeenCalled();
        main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
        main.webContents.setZoomFactor(1);
        main.webContents.emit('did-finish-load');
        expect(main.webContents.getZoomFactor()).toBe(1.3);
      }

      expect(h.store.store).toMatchObject({ zoomFactor: 1.3, lastMainWindowState: bounds });
      expect(h.store.set).toHaveBeenCalledTimes(1);
      if (trigger === 'close') {
        h.api.createWindow();
        const replacement = h.instances[1];
        replacement.webContents.emit('did-finish-load');
        expect(replacement.options).toMatchObject(bounds);
        expect(replacement.webContents.getZoomFactor()).toBe(1.3);
      }
      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledTimes(1);
    });

    it('keeps a control-reset zoom and ignores invalid and inactive zoom inputs during a resize', async () => {
      const { h, main } = openMain();
      const bounds = { ...initialBounds, width: 1320 };
      resize(main, bounds);
      setZoom(h, 1.4);

      for (const invalid of [NaN, Infinity, '1.2']) {
        expect(() => setZoom(h, invalid)).toThrow(TypeError);
      }
      main.isFocused = () => false;
      expect(keyZoom(main, { key: '-', control: true }).preventDefault).not.toHaveBeenCalled();
      expect(main.webContents.getZoomFactor()).toBe(1.4);
      main.isFocused = () => true;
      expect(keyZoom(main, { key: '0', control: true }).preventDefault).toHaveBeenCalledOnce();
      expect(main.webContents.getZoomFactor()).toBe(1);
      expect(await h.invoke('store:get', { key: 'zoomFactor' })).toBe(1);

      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledExactlyOnceWith({ lastMainWindowState: bounds });
      expect(h.store.store.zoomFactor).toBe(1);
    });

    it('does not re-create a deleted zoom setting or drop pending bounds', () => {
      const { h, main } = openMain();
      const bounds = { ...initialBounds, height: 960 };
      resize(main, bounds);
      setZoom(h, 1.4);

      h.invoke('store:delete', { key: 'zoomFactor' });
      expect(main.webContents.getZoomFactor()).toBe(1);
      vi.advanceTimersByTime(1000);

      expect(h.store.store.zoomFactor).toBeUndefined();
      expect(h.store.store.lastMainWindowState).toEqual(bounds);
    });

    it('discards unsaved changes on direct destruction and uses fresh shortcuts on the replacement window', () => {
      const { h, main } = openMain();
      resize(main, { ...initialBounds, width: 1380 });
      setZoom(h, 1.4);
      main.destroy();
      vi.advanceTimersByTime(1000);
      expect(h.store.set).not.toHaveBeenCalled();

      h.api.createWindow();
      const replacement = h.instances[1];
      replacement.webContents.emit('did-finish-load');
      expect(replacement.options).toMatchObject(initialBounds);
      expect(replacement.webContents.getZoomFactor()).toBe(1);
      expect(keyZoom(main, { key: '-', control: true }).preventDefault).not.toHaveBeenCalled();
      expect(keyZoom(replacement, { key: '+', control: true }).preventDefault).toHaveBeenCalledOnce();
      expect(replacement.webContents.getZoomFactor()).toBe(1.1);

      vi.advanceTimersByTime(1000);
      expect(h.store.set).toHaveBeenCalledExactlyOnceWith({ zoomFactor: 1.1 });
    });
  });

  describe('sign out', () => {
    it('clears tokens and cookies, reloads the main window and closes settings once confirmed', async () => {
      const h = createHarness({ authValues: { SESSION_TOKEN: 'synthetic-token', KICK_SESSION: 'synthetic-session' } });
      h.api.createWindow();
      const [main] = h.instances;
      h.invoke('settingsDialog:open', { data: null });
      const settings = h.instances[1];
      main.emit('resize');
      h.invoke('store:set', { key: 'zoomFactor', value: 1.4 });
      let settingsAtReload;
      main.webContents.reload.mockImplementationOnce(() => { settingsAtReload = { ...h.store.store }; });

      h.invoke('logout');
      await vi.waitFor(() => expect(main.webContents.reload).toHaveBeenCalled());

      expect(settingsAtReload).toMatchObject({ lastMainWindowState: main.getNormalBounds(), zoomFactor: 1.4 });
      expect(h.authStore.clear).toHaveBeenCalled();
      expect(h.session.defaultSession.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] });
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

  describe('dialog lifecycle races', () => {
    it('keeps one Settings and one Search window through delayed old close and ready events', async () => {
      const h = createHarness({ telemetryEnabled: true });
      h.api.createWindow();

      const runCycles = (openChannel, closeChannel, dataChannel, payloads) => {
        h.invoke(openChannel, { data: payloads[0] });
        let current = h.instances.at(-1);
        expect(current.webContents.send).not.toHaveBeenCalled();
        let ready = false;
        for (let i = 1; i < payloads.length; i++) {
          const previous = current;
          const previousReady = ready;
          h.invoke(closeChannel);
          expect(previous.close).toHaveBeenCalled();
          h.invoke(openChannel, { data: payloads[i] });
          current = h.instances.at(-1);
          expect(current).not.toBe(previous);
          if (!previousReady) {
            // The closed window had not shown yet; its stale ready-to-show must not touch the replacement.
            expect(() => previous.emit('ready-to-show')).not.toThrow();
            expect(current.show).not.toHaveBeenCalled();
            expect(current.webContents.send).not.toHaveBeenCalled();
          }
          previous.destroyed = true;
          expect(() => previous.emit('closed')).not.toThrow();
          expect(() => current.emit('ready-to-show')).not.toThrow();
          ready = true;
          expect(current.show).toHaveBeenCalledTimes(1);
          expect(current.webContents.send).toHaveBeenCalledTimes(1);
          expect(current.webContents.send).toHaveBeenCalledWith(dataChannel, expect.objectContaining(payloads[i]));
        }
        const beforeOpen = h.instances.length;
        h.invoke(openChannel, { data: payloads.at(-1) });
        expect(h.instances.length).toBe(beforeOpen);
        expect(current.focus).toHaveBeenCalled();
        expect(current.webContents.send).toHaveBeenLastCalledWith(dataChannel, expect.objectContaining(payloads.at(-1)));
        h.invoke(closeChannel);
        current.destroyed = true;
        current.emit('closed');
      };

      runCycles(
        'settingsDialog:open',
        'settingsDialog:close',
        'settingsDialog:data',
        [1, 2, 3, 4, 5].map((index) => ({ rooms: [{ id: `room-${index}` }] })),
      );
      runCycles(
        'searchDialog:open',
        'searchDialog:close',
        'searchDialog:data',
        [1, 2].map((index) => ({ query: `query-${index}` })),
      );

      expect(h.metrics.incrementOpenWindows).toHaveBeenCalledTimes(1 + 5 + 2);
      expect(h.metrics.decrementOpenWindows).toHaveBeenCalledTimes(5 + 2);
      h.app.emit('window-all-closed');
      await flushTasks();
      expect(h.metrics.recordError).not.toHaveBeenCalled();
    });

    it('keeps the replacement Auth window through stale close and sign-in callbacks', async () => {
      const h = createHarness();
      h.api.createWindow();

      h.invoke('authDialog:open');
      const old = h.instances.at(-1);
      h.invoke('authDialog:close');
      expect(old.close).toHaveBeenCalled();
      h.invoke('authDialog:open');
      const current = h.instances.at(-1);
      expect(current).not.toBe(old);

      expect(() => old.emit('ready-to-show')).not.toThrow();
      expect(current.show).not.toHaveBeenCalled();
      old.destroyed = true;
      expect(() => old.emit('closed')).not.toThrow();
      expect(() => current.emit('ready-to-show')).not.toThrow();
      expect(current.show).toHaveBeenCalledTimes(1);

      let releaseTokens;
      const tokensReady = new Promise((resolve) => { releaseTokens = resolve; });
      h.authStore.get.mockImplementation(async () => {
        await tokensReady;
        return 'synthetic-token';
      });
      const signIn = h.invoke('authDialog:auth', { data: { type: 'kick' } });
      await vi.waitFor(() => expect(h.authStore.get).toHaveBeenCalled());

      h.invoke('authDialog:close');
      h.invoke('authDialog:open');
      const replacement = h.instances.at(-1);
      expect(replacement).not.toBe(current);
      current.destroyed = true;
      current.emit('closed');

      releaseTokens();
      await signIn;

      expect(replacement.close).not.toHaveBeenCalled();
      const beforeOpen = h.instances.length;
      h.invoke('authDialog:open');
      expect(h.instances.length).toBe(beforeOpen);
      expect(replacement.focus).toHaveBeenCalled();
      h.invoke('authDialog:close');
      replacement.destroyed = true;
      replacement.emit('closed');
    });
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
      expect(h.kickRealtime.setRooms).toHaveBeenCalledWith(rooms, expect.any(Function));

      expect(() => h.invokeFrom('kick:realtime:set-rooms', foreignEvent(), rooms))
        .toThrow('IPC is restricted to the main renderer');
      expect(h.kickRealtime.setRooms).toHaveBeenCalledTimes(1);
    });

    it('prompts realtime recovery only from the main renderer', () => {
      const h = createHarness();
      h.api.createWindow();
      expect(h.invokeFrom('kick:realtime:network-recovered', mainRendererEvent(h.instances[0]))).toBe(true);
      expect(h.kickRealtime.promptRecovery).toHaveBeenCalledTimes(1);
      expect(() => h.invokeFrom('kick:realtime:network-recovered', foreignEvent()))
        .toThrow('IPC is restricted to the main renderer');
      expect(h.kickRealtime.promptRecovery).toHaveBeenCalledTimes(1);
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
        expect(h.kickRealtime.setRooms).toHaveBeenCalledWith(rooms, expect.any(Function));

        main.webContents.mainFrame.url = pageUrl('other.html');
        expect(() => h.invokeFrom('kick:realtime:set-rooms', mainRendererEvent(main), rooms)).toThrow();
      } finally {
        fs.rmSync(join(root, '..'), { recursive: true, force: true });
      }
    });
  });

  describe('chat logs', () => {
    const oldUserLogsUpdate = (logs, message) =>
      [...logs.filter((m) => m.id !== message.id), message]
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(-80);
    const oldReplyLogsUpdate = (logs, message) =>
      [...logs.filter((m) => m.id !== message.id), message]
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(-50);

    it('keeps one entry per message id in time order and returns them for the user', async () => {
      const h = createHarness();
      const at = (seconds) => new Date(seconds * 1000).toISOString();
      const add = (id, createdAt) => h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 'viewer-a', message: { id, created_at: createdAt, content: `m${id}` } },
      });

      expect(await add(2, at(2))).toBeUndefined();
      expect(await add(1, at(1))).toBeUndefined();
      expect(await add(2, at(2))).toBeUndefined();
      const logs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 'viewer-a' } });

      expect(logs.map((message) => message.id)).toEqual([1, 2]);
    });

    it('refuses a message with no sender id, stores nothing, and returns no payload', async () => {
      const h = createHarness();

      const result = await h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: null, message: { id: 1, content: 'synthetic' } },
      });

      expect(result).toBeUndefined();
      expect(await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: null } })).toEqual([]);
    });

    const replyFixture = (overrides = {}) => ({
      id: 'reply-1',
      created_at: '2026-01-01T00:00:01.000Z',
      type: 'reply',
      content: 'hello',
      sender: { id: 7, username: 'viewer' },
      metadata: { original_message: { id: 'root-1', content: 'root text' } },
      ...overrides,
    });

    it('shares identical reply payloads between user and reply logs without coupling updates', async () => {
      const h = createHarness();
      const reply = replyFixture();
      await h.invoke('replyLogs:add', { chatroomId: '9001', message: structuredClone(reply) });
      await h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 7, message: structuredClone(reply) },
      });
      let userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      let threadLogs = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-1' } });
      expect(userLogs).toHaveLength(1);
      expect(threadLogs).toHaveLength(1);
      expect(userLogs[0]).toBe(threadLogs[0]);

      // Moderation updates replace only the store being updated, exactly as separate clones did.
      await h.invoke('logs:updateDeleted', { chatroomId: '9001', messageId: 'reply-1' });
      userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      threadLogs = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-1' } });
      expect(userLogs[0].deleted).toBe(true);
      expect(threadLogs[0].deleted).toBeUndefined();
      expect(userLogs[0]).not.toBe(threadLogs[0]);

      await h.invoke('replyLogs:updateDeleted', { chatroomId: '9001', messageId: 'reply-1' });
      userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      threadLogs = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-1' } });
      expect(userLogs[0].deleted).toBe(true);
      expect(threadLogs[0].deleted).toBe(true);
      expect(userLogs[0]).not.toBe(threadLogs[0]);

      // The user log arriving first shares the payload in the other direction too.
      const reversed = replyFixture({
        id: 'reply-2', metadata: { original_message: { id: 'root-2', content: 'root 2' } },
      });
      await h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 7, message: structuredClone(reversed) },
      });
      await h.invoke('replyLogs:add', { chatroomId: '9001', message: structuredClone(reversed) });
      const userAfterReverse = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      const reversedThread = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-2' } });
      expect(userAfterReverse.at(-1)).toBe(reversedThread[0]);
    });

    it('keeps differing payloads with the same message id independent', async () => {
      const h = createHarness();
      await h.invoke('replyLogs:add', { chatroomId: '9001', message: structuredClone(replyFixture()) });
      await h.invoke('chatLogs:add', {
        data: {
          chatroomId: '9001', userId: 7,
          message: structuredClone(replyFixture({ content: 'edited in user log' })),
        },
      });
      const userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      const threadLogs = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-1' } });
      expect(userLogs[0]).not.toBe(threadLogs[0]);
      expect(userLogs[0].content).toBe('edited in user log');
      expect(threadLogs[0].content).toBe('hello');

      // Re-adding a changed copy updates only that store's entry.
      await h.invoke('chatLogs:add', {
        data: {
          chatroomId: '9001', userId: 7,
          message: structuredClone(replyFixture({ content: 'second user copy' })),
        },
      });
      const updatedUser = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });
      const unchangedThread = await h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: 'root-1' } });
      expect(updatedUser).toHaveLength(1);
      expect(updatedUser[0].content).toBe('second user copy');
      expect(unchangedThread[0].content).toBe('hello');
      expect(updatedUser[0]).not.toBe(unchangedThread[0]);
    });

    it('keeps one copy of an unchanged sender and every changed one', async () => {
      const h = createHarness();
      const sender = (badges, color = '#4a8') => ({ id: 7, username: 'viewer-a', slug: 'viewer-a', identity: { color, badges } });
      const vip = [{ type: 'vip', text: 'VIP' }];
      const rows = [sender([]), sender([]), sender(vip), sender(vip), sender(vip, '#fff'), sender([])].map((from, index) => ({
        id: `m-${index}`, content: `line ${index}`, sender: from, created_at: new Date(index * 1000).toISOString(),
      }));
      for (const message of rows) {
        await h.invoke('chatLogs:add', { data: { chatroomId: '9001', userId: 7, message: structuredClone(message) } });
      }
      const get = () => h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 7 } });

      let logs = await get();
      expect(logs).toEqual(rows);
      expect(logs[1].sender).toBe(logs[0].sender);
      expect(logs[3].sender).toBe(logs[2].sender);
      expect(new Set(logs.map((row) => row.sender)).size).toBe(4);

      await h.invoke('logs:updateDeleted', { chatroomId: '9001', messageId: 'm-0' });
      logs = await get();
      expect(logs).toEqual([{ ...rows[0], deleted: true }, ...rows.slice(1)]);
    });

    it('keeps user logs at 80 rows and reply logs at 50 rows while replacing duplicate ids', async () => {
      const h = createHarness();
      const at = (seconds) => new Date(seconds * 1000).toISOString();
      const addUser = (id, createdAt) => h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 'viewer-a', message: { id, created_at: createdAt, content: `m${id}` } },
      });
      const addReply = (id, createdAt, root = 'root-1') => h.invoke('replyLogs:add', {
        chatroomId: '9001',
        message: { id, created_at: createdAt, metadata: { original_message: { id: root } } },
      });

      for (let i = 1; i <= 100; i += 1) {
        expect(await addUser(i, at(i))).toBeUndefined();
        expect(await addReply(i, at(i))).toBeUndefined();
      }
      await addUser(100, at(1000));
      await addReply(100, at(1000));

      const userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: '9001', userId: 'viewer-a' } });
      expect(userLogs).toHaveLength(80);
      expect(userLogs[0].id).toBe(21);
      expect(userLogs.at(-1)).toMatchObject({ id: 100, created_at: at(1000) });

      const replies = await h.invoke('replyLogs:get', {
        data: { chatroomId: '9001', originalMessageId: 'root-1' },
      });
      expect(replies).toHaveLength(50);
      expect(replies[0].id).toBe(51);
      expect(replies.at(-1)).toMatchObject({ id: 100, created_at: at(1000) });
    });

    it('keeps at most 25 reply threads per chatroom', async () => {
      const h = createHarness();
      const addReply = (id, root) => h.invoke('replyLogs:add', {
        chatroomId: '9001',
        message: {
          id,
          created_at: new Date(id * 1000).toISOString(),
          metadata: { original_message: { id: root } },
        },
      });
      const get = (root) => h.invoke('replyLogs:get', { data: { chatroomId: '9001', originalMessageId: root } });
      for (let i = 1; i <= 27; i += 1) await addReply(i, `root-${i}`);
      expect(await get('root-1')).toEqual([]);
      expect(await get('root-2')).toEqual([]);
      expect(await get('root-3')).toHaveLength(1);
      expect(await get('root-27')).toHaveLength(1);

      expect(await addReply(28, 'root-1')).toBeUndefined();
      expect(await get('root-1')).toHaveLength(1);
      expect(await get('root-3')).toEqual([]);
      expect(await addReply(29, 'root-28')).toBeUndefined();
      expect(await get('root-4')).toEqual([]);
      expect(await get('root-28')).toHaveLength(1);
    });

    it('keeps numeric and string room and user keys equivalent while isolating room key splits', async () => {
      const h = createHarness();
      const at = (seconds) => new Date(seconds * 1000).toISOString();
      const add = (chatroomId, userId, id, seconds) => h.invoke('chatLogs:add', {
        data: { chatroomId, userId, message: { id, created_at: at(seconds), content: `m${id}` } },
      });
      const get = (chatroomId, userId) =>
        h.invoke('chatLogs:get', { data: { chatroomId, userId } });

      await add(9001, 7, 1, 1);
      await add('9001', '7', 2, 2);
      expect((await get('9001', 7)).map((message) => message.id)).toEqual([1, 2]);
      expect((await get(9001, '7')).map((message) => message.id)).toEqual([1, 2]);

      // The old flat key `${chatroomId}-${userId}` made these two room/user pairs collide.
      await add(1, '2-3', 'room-1', 1);
      await add('1-2', 3, 'room-1-2', 2);
      await add(1, '2-3', 'shared-id', 2);
      await add('1-2', 3, 'shared-id', 1);
      expect((await get('1', '2-3')).map((message) => message.id)).toEqual(['room-1', 'shared-id']);
      expect((await get('1-2', 3)).map((message) => message.id)).toEqual(['shared-id', 'room-1-2']);

      expect(await h.invoke('logs:updateDeleted', { chatroomId: 1, messageId: 'shared-id' })).toBe(true);
      expect((await get('1', '2-3')).find((message) => message.id === 'shared-id').deleted).toBe(true);
      expect((await get('1-2', 3)).find((message) => message.id === 'shared-id').deleted).toBeUndefined();

      expect(await h.invoke('logs:updateDeleted', { chatroomId: '1-2', messageId: 'shared-id' })).toBe(true);
      expect((await get(1, '2-3')).find((message) => message.id === 'shared-id').deleted).toBe(true);
      expect((await get('1-2', 3)).find((message) => message.id === 'shared-id').deleted).toBe(true);
      expect(await h.invoke('logs:updateDeleted', { chatroomId: 9001, messageId: 'shared-id' })).toBe(false);
    });

    it('shares reply payloads across numeric and string room ids and deletes only the targeted room', async () => {
      const h = createHarness();
      const reply = replyFixture({ id: 'reply-shared', metadata: { original_message: { id: 'root-shared', content: 'root' } } });
      await h.invoke('replyLogs:add', { chatroomId: 9001, message: structuredClone(reply) });
      await h.invoke('chatLogs:add', {
        data: { chatroomId: '9001', userId: 7, message: structuredClone(reply) },
      });
      const userLogs = await h.invoke('chatLogs:get', { data: { chatroomId: 9001, userId: '7' } });
      const threadLogs = await h.invoke('replyLogs:get', {
        data: { chatroomId: '9001', originalMessageId: 'root-shared' },
      });
      expect(userLogs).toHaveLength(1);
      expect(threadLogs).toHaveLength(1);
      expect(userLogs[0]).toBe(threadLogs[0]);

      const other = replyFixture({
        id: 'reply-other', metadata: { original_message: { id: 'root-other', content: 'other' } },
      });
      await h.invoke('replyLogs:add', { chatroomId: 9002, message: structuredClone(other) });

      expect(await h.invoke('replyLogs:updateDeleted', { chatroomId: '9001', messageId: 'reply-shared' })).toBe(true);
      expect((await h.invoke('replyLogs:get', {
        data: { chatroomId: 9001, originalMessageId: 'root-shared' },
      }))[0].deleted).toBe(true);
      expect(await h.invoke('replyLogs:get', { data: { chatroomId: 9002, originalMessageId: 'root-shared' } }))
        .toEqual([]);
      expect(await h.invoke('replyLogs:updateDeleted', { chatroomId: '9001', messageId: 'reply-other' })).toBe(false);
      expect((await h.invoke('replyLogs:get', {
        data: { chatroomId: 9002, originalMessageId: 'root-other' },
      }))[0].deleted).toBeUndefined();
    });

    it('notifies an open user dialog when deletion uses another string/number form of the same ids', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 7 }, cords: [0, 0] } });
      const user = h.instances[1];
      user.webContents.send.mockClear();
      const first = { id: 1, created_at: '2026-01-01T00:00:01.000Z', content: 'one' };
      await h.invoke('chatLogs:add', { data: { chatroomId: 9001, userId: 7, message: first } });
      expect(user.webContents.send).toHaveBeenLastCalledWith('chatLogs:updated', {
        chatroomId: 9001, userId: 7, logs: [first],
      });

      user.webContents.send.mockClear();
      expect(await h.invoke('logs:updateDeleted', { chatroomId: '9001', messageId: 1 })).toBe(true);
      expect(user.webContents.send).toHaveBeenLastCalledWith('chatLogs:updated', {
        chatroomId: '9001', userId: '7', logs: [{ ...first, deleted: true }],
      });
    });

    it('updates live user and reply dialogs on add and deletion without changing the stored data', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      h.invoke('userDialog:open', { data: { chatroomId: '9001', sender: { id: 'viewer-a' }, cords: [0, 0] } });
      const user = h.instances[1];
      h.invokeFrom('replyThreadDialog:open', mainRendererEvent(main), {
        data: { chatroomId: '9001', originalMessageId: 'root-1' },
      });
      const reply = h.instances[2];
      reply.webContents.mainFrame.url = pathToFileURL(join(mainDir, '../renderer/replyThread.html')).href;
      user.webContents.send.mockClear();
      reply.webContents.send.mockClear();

      const first = { id: 1, created_at: '2026-01-01T00:00:01.000Z', content: 'one' };
      const second = { id: 2, created_at: '2026-01-01T00:00:02.000Z', content: 'two' };
      await h.invoke('chatLogs:add', { data: { chatroomId: '9001', userId: 'viewer-a', message: first } });
      await h.invoke('chatLogs:add', { data: { chatroomId: '9001', userId: 'viewer-a', message: second } });
      expect(user.webContents.send).toHaveBeenLastCalledWith('chatLogs:updated', {
        chatroomId: '9001', userId: 'viewer-a', logs: [first, second],
      });

      await h.invoke('replyLogs:add', {
        chatroomId: '9001',
        message: { ...first, metadata: { original_message: { id: 'root-1' } } },
      });
      expect(reply.webContents.send).toHaveBeenLastCalledWith('replyLogs:updated', {
        chatroomId: '9001',
        originalMessageId: 'root-1',
        sessionId: expect.any(String),
        messages: [expect.objectContaining({ id: 1 })],
      });
      const sessionId = reply.webContents.send.mock.calls.at(-1)[1].sessionId;

      expect(await h.invoke('logs:updateDeleted', { chatroomId: '9001', messageId: 1 })).toBe(true);
      expect(await h.invoke('replyLogs:updateDeleted', { chatroomId: '9001', messageId: 1 })).toBe(true);
      expect(user.webContents.send).toHaveBeenLastCalledWith('chatLogs:updated', {
        chatroomId: '9001',
        userId: 'viewer-a',
        logs: [{ ...first, deleted: true }, second],
      });
      expect(reply.webContents.send).toHaveBeenLastCalledWith('replyLogs:updated', {
        chatroomId: '9001',
        originalMessageId: 'root-1',
        sessionId,
        messages: [{ ...first, metadata: { original_message: { id: 'root-1' } }, deleted: true }],
      });
      expect(await h.invoke('logs:updateDeleted', { chatroomId: '9001', messageId: 999 })).toBe(false);
      expect(await h.invoke('replyLogs:updateDeleted', { chatroomId: '9001', messageId: 999 })).toBe(false);
    });

    it('matches the previous add and delete logic for randomized inputs including invalid dates', async () => {
      const h = createHarness();
      let seed = 0x5eed1234;
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const pick = (values) => values[Math.floor(random() * values.length)];
      const createdAt = (step) => pick([
        new Date(1_700_000_000_000 + step * 1000).toISOString(),
        new Date(1_700_000_000_000 + step * 1000 + 500).toISOString(),
        new Date(1_700_000_000_000 + Math.max(0, step - 10) * 1000).toISOString(),
        '2026-01-01T00:00:01.000Z',
        'not-a-date',
        '',
        null,
        undefined,
      ]);

      const userExpected = new Map();
      const userAdd = (chatroomId, userId, message) => {
        const key = `${chatroomId}-${userId}`;
        userExpected.set(key, oldUserLogsUpdate(userExpected.get(key) || [], message));
      };
      const userDelete = (chatroomId, messageId) => {
        for (const [key, logs] of userExpected) {
          if (!key.startsWith(`${chatroomId}-`)) continue;
          if (!logs.some((msg) => msg.id === messageId)) continue;
          userExpected.set(key, logs.map((msg) => (msg.id === messageId ? { ...msg, deleted: true } : msg)));
        }
      };

      const replyExpected = new Map();
      const replyAdd = (chatroomId, message) => {
        const key = message.metadata.original_message.id;
        let threads = replyExpected.get(chatroomId);
        if (!threads) {
          threads = new Map();
          replyExpected.set(chatroomId, threads);
        }
        threads.set(key, oldReplyLogsUpdate(threads.get(key) || [], message));
        if (threads.size > 25) threads.delete(threads.keys().next().value);
      };
      const replyDelete = (chatroomId, messageId) => {
        const threads = replyExpected.get(chatroomId);
        if (!threads) return;
        for (const [root, logs] of threads) {
          const target = logs.find((msg) => msg.id === messageId);
          if (target) threads.set(root, logs.map((msg) => (msg.id === messageId ? { ...msg, deleted: true } : msg)));
        }
      };

      const userKeys = [['9001', 'viewer-a'], ['9001', 'viewer-b'], ['9002', 'viewer-a']];
      const roots = ['root-1', 'root-2', 'root-3', 'root-4'];
      const replyRoots = ['9001', '9002'];
      const messageIds = Array.from({ length: 12 }, (_, i) => i + 1);
      const deletedIds = [...messageIds];

      for (let step = 0; step < 160; step += 1) {
        if (random() < 0.82) {
          const [chatroomId, userId] = pick(userKeys);
          const message = { id: pick(messageIds), created_at: createdAt(step), content: `u${step}` };
          expect(await h.invoke('chatLogs:add', { data: { chatroomId, userId, message } })).toBeUndefined();
          userAdd(chatroomId, userId, message);

          const root = pick(roots);
          const replyChatroomId = pick(replyRoots);
          const reply = {
            id: pick(messageIds),
            created_at: createdAt(step),
            content: `r${step}`,
            metadata: { original_message: { id: root } },
          };
          expect(await h.invoke('replyLogs:add', { chatroomId: replyChatroomId, message: reply }))
            .toBeUndefined();
          replyAdd(replyChatroomId, reply);
        } else {
          const messageId = pick(deletedIds);
          const chatroomId = pick(['9001', '9002']);
          await h.invoke('logs:updateDeleted', { chatroomId, messageId });
          userDelete(chatroomId, messageId);
          await h.invoke('replyLogs:updateDeleted', { chatroomId, messageId });
          replyDelete(chatroomId, messageId);
        }

        for (const [chatroomId, userId] of userKeys) {
          expect(await h.invoke('chatLogs:get', { data: { chatroomId, userId } }))
            .toEqual(userExpected.get(`${chatroomId}-${userId}`) || []);
        }
        for (const chatroomId of replyRoots) {
          for (const root of roots) {
            expect(await h.invoke('replyLogs:get', { data: { chatroomId, originalMessageId: root } }))
              .toEqual(replyExpected.get(chatroomId)?.get(root) || []);
          }
        }
      }
    });
  });

  describe('closed Kick room log retention', () => {
    const TTL = 10 * 60 * 1000;
    const at = (seconds) => new Date(1_700_000_000_000 + seconds * 1000).toISOString();
    const descriptors = (ids) => ids.map((chatroomId) => ({
      chatroomId, channelId: 100000 + chatroomId, streamerName: `room_${chatroomId}`,
    }));
    const openMain = (h) => {
      h.api.createWindow();
      return h.instances[0];
    };
    const setRooms = (h, main, ids) =>
      h.invokeFrom('kick:realtime:set-rooms', mainRendererEvent(main), descriptors(ids));
    const addUser = (h, chatroomId, userId, id) => h.invoke('chatLogs:add', {
      data: { chatroomId, userId, message: { id, created_at: at(id), content: `m${id}` } },
    });
    const addReply = (h, chatroomId, id, root = 'root-1') => h.invoke('replyLogs:add', {
      chatroomId,
      message: {
        id,
        created_at: at(id),
        content: `r${id}`,
        sender: { id: 7 },
        metadata: { original_message: { id: root } },
      },
    });
    const userLogs = (h, chatroomId, userId) =>
      h.invoke('chatLogs:get', { data: { chatroomId, userId } });
    const replyLogs = (h, chatroomId, root) =>
      h.invoke('replyLogs:get', { data: { chatroomId, originalMessageId: root } });
    const twitchCard = (chatroomId) => ({
      platform: 'twitch',
      sessionId: '00000000-0000-4000-8000-000000000001',
      chatroomId,
      accountId: '1',
      room: { username: 'streamer' },
      sender: { id: 'twitch:2', username: 'viewer' },
      cords: [0, 0],
      logs: [],
    });

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('expires both logs after ten minutes, drops late replies and keeps active rooms', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001, 9002]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');
      await addUser(h, 9002, 'viewer-a', 2);

      await setRooms(h, main, [9002]);
      await vi.advanceTimersByTimeAsync(TTL - 1);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      expect(await replyLogs(h, 9001, 'root-1')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);
      expect(await userLogs(h, 9002, 'viewer-a')).toHaveLength(1);

      await addUser(h, 9001, 'viewer-b', 3);
      await addReply(h, 9001, 3, 'root-2');
      expect(await userLogs(h, 9001, 'viewer-b')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-2')).toEqual([]);

      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9002, 'viewer-a')).toHaveLength(1);
    });

    it('cancels expiry on reopen and keeps the original deadline for late replies', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001, 9002]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');
      await setRooms(h, main, [9002]);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await addUser(h, 9001, 'viewer-a', 2);
      await addReply(h, 9001, 2, 'root-1');
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(2);
      expect(await replyLogs(h, 9001, 'root-1')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);

      await setRooms(h, main, [9001, 9002]);
      await addUser(h, 9001, 'viewer-a', 3);
      await setRooms(h, main, [9002]);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await setRooms(h, main, [9001, 9002]);
      await vi.advanceTimersByTimeAsync(TTL * 2);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      await setRooms(h, main, [9002]);
      await vi.advanceTimersByTimeAsync(TTL - 1);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
    });

    it('protects expired logs while a Kick card or thread is open and releases them when both close', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');
      await setRooms(h, main, []);

      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      const user = h.instances.at(-1);
      h.invokeFrom('replyThreadDialog:open', mainRendererEvent(main), {
        data: { chatroomId: 9001, originalMessageId: 'root-1' },
      });
      const reply = h.instances.at(-1);
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      expect(await replyLogs(h, 9001, 'root-1')).toHaveLength(1);

      await addUser(h, 9001, 'viewer-b', 2);
      await addReply(h, 9001, 2, 'root-1');
      expect(await userLogs(h, 9001, 'viewer-b')).toHaveLength(1);
      expect(await replyLogs(h, 9001, 'root-1')).toHaveLength(2);

      user.emit('closed');
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      expect(await replyLogs(h, 9001, 'root-1')).toHaveLength(2);
      reply.emit('closed');
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await userLogs(h, 9001, 'viewer-b')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);
    });

    it('releases an expired room when the card hides and keeps no protection while warm', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001]);
      await addUser(h, 9001, 'viewer-a', 1);
      await setRooms(h, main, []);

      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      const user = h.instances.at(-1);
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);

      h.ipcListeners.get('userDialog:close')({ sender: user.webContents });
      expect(user.hide).toHaveBeenCalledTimes(1);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      // The hidden card no longer protects the room or receives chat updates.
      user.webContents.send.mockClear();
      await addUser(h, 9001, 'viewer-a', 2);
      expect(user.webContents.send).not.toHaveBeenCalled();
    });

    it('releases expired logs when a card or thread switches to another room', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001, 9002]);
      await addUser(h, 9001, 'viewer-a', 1);
      await setRooms(h, main, [9002]);
      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      h.invoke('userDialog:open', { data: { chatroomId: 9002, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);

      await setRooms(h, main, [9002, 9003]);
      await addUser(h, 9003, 'viewer-a', 3);
      await setRooms(h, main, [9002]);
      h.invokeFrom('replyThreadDialog:open', mainRendererEvent(main), {
        data: { chatroomId: 9003, originalMessageId: 'root-3' },
      });
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9003, 'viewer-a')).toHaveLength(1);
      h.invokeFrom('replyThreadDialog:open', mainRendererEvent(main), {
        data: { chatroomId: 9002, originalMessageId: 'root-2' },
      });
      expect(await userLogs(h, 9003, 'viewer-a')).toEqual([]);
    });

    it('starts retention when the renderer that owned active rooms is lost', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');

      main.webContents.emit('destroyed');
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);
    });

    it('drops Kick room writes outside the authoritative list, grace and protection after the first list', async () => {
      const h = createHarness();
      const main = openMain(h);
      await addUser(h, 9001, 'viewer-a', 1);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);

      await setRooms(h, main, [9002]);
      await addUser(h, 9002, 'viewer-a', 2);
      await addUser(h, 9003, 'viewer-a', 3);
      await addReply(h, 9003, 3, 'root-3');
      expect(await userLogs(h, 9002, 'viewer-a')).toHaveLength(1);
      expect(await userLogs(h, 9003, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9003, 'root-3')).toEqual([]);
    });

    it('does not keep late writes after a card reopens for an already purged room', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');
      await setRooms(h, main, []);
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);

      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      const user = h.instances.at(-1);
      await addUser(h, 9001, 'viewer-a', 2);
      await addReply(h, 9001, 2, 'root-1');
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);
      user.emit('closed');
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
    });

    it('keeps Twitch cards and prefixed logs separate from a colliding Kick room id', async () => {
      const h = createHarness();
      const main = openMain(h);
      await setRooms(h, main, [9001, 9002]);
      await addUser(h, 9001, 'viewer-a', 1);
      await addReply(h, 9001, 1, 'root-1');
      await addUser(h, 9002, 'viewer-a', 2);
      await addUser(h, 'twitch:9001', 'twitch:2', 3);
      await addReply(h, 'twitch:9001', 3, 'twitch-root');
      await setRooms(h, main, []);

      h.invoke('userDialog:open', { data: { chatroomId: 9001, sender: { id: 'viewer-a' }, cords: [0, 0] } });
      await vi.advanceTimersByTimeAsync(TTL);
      expect(await userLogs(h, 9001, 'viewer-a')).toHaveLength(1);
      expect(await userLogs(h, 9002, 'viewer-a')).toEqual([]);
      expect(await userLogs(h, 'twitch:9001', 'twitch:2')).toHaveLength(1);
      expect(await replyLogs(h, 'twitch:9001', 'twitch-root')).toHaveLength(1);

      expect(h.invokeFrom('userDialog:open', mainRendererEvent(main), {
        data: twitchCard('twitch:9001'),
      })).toBe(true);
      expect(await userLogs(h, 9001, 'viewer-a')).toEqual([]);
      expect(await replyLogs(h, 9001, 'root-1')).toEqual([]);
      expect(await userLogs(h, 'twitch:9001', 'twitch:2')).toHaveLength(1);
      expect(await replyLogs(h, 'twitch:9001', 'twitch-root')).toHaveLength(1);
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

    it('reads consent once per synchronous runtime event and honours opt-out between events', () => {
      let enabled = true;
      let reads = 0;
      const h = createHarness({ consentCheck: () => { reads++; return enabled; } });
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      const report = (payload) => h.invokeFrom('telemetry:runtime-event', event, payload);
      const failure = { kind: 'failure', source: 'renderer_exception', errorType: 'TypeError' };
      const asset = { role: 'stream_thumbnail', host: 'kick_stream', fallback: 'alternate_loaded', chatroomId: 42 };

      for (const [call, expected] of [
        [() => report(failure), true],
        [() => report({ kind: 'auth', outcome: 'valid' }), true],
        [() => report({ kind: 'transport', transport: '7tv', state: 'recovered' }), true],
        [() => report({ kind: 'stv_route_anomaly', result: 'missing_identifier', setKind: 'personal', matchCount: 0, action: 'dispatch_as_personal' }), true],
        [() => h.invokeFrom('telemetry:asset-load-failed', event, asset), true],
      ]) {
        reads = 0;
        expect(call()).toBe(expected);
        expect(reads).toBe(1);
      }

      h.invokeFrom('twitch:setRooms', event, ['123456']);
      reads = 0;
      expect(report({
        kind: 'twitch_hydrate_failure', broadcasterId: '123456', part: 'history', attempt: 2, exhausted: false, errorType: 'timeout',
      })).toBe(true);
      expect(reads).toBe(1);

      enabled = false;
      reads = 0;
      expect(report(failure)).toBe(false);
      expect(reads).toBe(1);
      reads = 0;
      expect(h.invokeFrom('telemetry:asset-load-failed', event, { ...asset, role: 'channel_banner', chatroomId: 43 })).toBe(false);
      expect(reads).toBe(1);

      enabled = true;
      reads = 0;
      expect(report(failure)).toBe(true);
      expect(reads).toBe(1);
      expect(diagnosticExporter.getFinishedSpans().map((span) => span.name)).toEqual([
        'app.runtime.failure', 'app.auth.validation', 'transport.recovery', 'seventv.route_anomaly',
        'asset.load_failed', 'twitch.room.hydrate_failed', 'app.runtime.failure',
      ]);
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

  describe('stopped chat list telemetry', () => {
    const channel = 'telemetry:runtime-event';
    const input = { kind: 'follow_stopped', cause: 'paused', distance: '250_499', list: 'combined' };

    it('exports only the fixed categories, from the main window and with consent', () => {
      const h = createHarness();
      h.api.createWindow();
      const event = mainRendererEvent(h.instances[0]);
      expect(h.invokeFrom(channel, event, input)).toBe(false);
      h.telemetry.enabled = true;
      for (const bad of [{ cause: 'private' }, { distance: '361' }, { distance: 361 }, { list: 'fixture-room' }, { cause: undefined }]) {
        expect(h.invokeFrom(channel, event, { ...input, ...bad })).toBe(false);
      }
      expect(() => h.invokeFrom(channel, foreignEvent(), input)).toThrow();
      expect(diagnosticExporter.getFinishedSpans()).toEqual([]);
      expect(h.invokeFrom(channel, event, { ...input, username: 'secret', content: 'secret', chatroomId: 42 })).toBe(true);
      const [span] = diagnosticExporter.getFinishedSpans();
      expect(span.name).toBe('chat.follow.stopped');
      expect(span.attributes).toEqual({
        'follow.cause': 'paused', 'follow.distance_px': '250_499', 'chat.list': 'combined',
        'app.session.id': 'synthetic-process-session',
      });
    });

    it('sends a cause and list once a minute and ten in total', () => {
      let elapsed = 0;
      const h = createHarness({ telemetryEnabled: true, elapsedNow: () => elapsed });
      h.api.createWindow();
      const report = (payload) => h.invokeFrom(channel, mainRendererEvent(h.instances[0]), payload);
      expect(report(input)).toBe(true);
      elapsed = 59_999;
      expect(report({ ...input, distance: '1000_up' })).toBe(false);
      expect(report({ ...input, list: 'kick' })).toBe(true);
      for (let minute = 1; minute < 20; minute++) {
        elapsed = minute * 60_000;
        report(input);
      }
      expect(diagnosticExporter.getFinishedSpans()).toHaveLength(10);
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
      const badge = { role: 'badge', host: 'seventv_cdn', variant: 'still', reason: 'decode' };
      expect(h.invokeFrom(channel, mainRendererEvent(user), badge)).toBe(true);
      expect(h.invokeFrom(channel, mainRendererEvent(reply), { ...badge, role: 'paint' })).toBe(true);
      expect(() => h.invokeFrom(channel, foreignEvent(), badge)).toThrow('Invalid image telemetry sender');
      user.webContents.mainFrame.url = 'https://fixture.invalid/user.html';
      expect(() => h.invokeFrom(channel, mainRendererEvent(user), profile)).toThrow('Invalid image telemetry sender');
      const spans = diagnosticExporter.getFinishedSpans();
      expect(spans.map((span) => span.attributes['asset.role'])).toEqual(['user_profile', 'emote_channel_icon', 'badge', 'paint']);
      for (const span of spans) expect(span.attributes).not.toHaveProperty('chatroom.id');
    });
  });

  describe('user dialog', () => {
    const USER_PAGE = pathToFileURL(join(mainDir, '../renderer/user.html')).href;
    const rendered = (h, user) => {
      user.webContents.mainFrame.url = USER_PAGE;
      user.emit('ready-to-show');
      const data = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:data').at(-1)[1];
      h.ipcListeners.get('userDialog:rendered')(
        { sender: user.webContents, senderFrame: user.webContents.mainFrame },
        { renderToken: data.renderToken },
      );
      return data;
    };

    it('stays open on its own blur and hides when another window takes focus unless pinned', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const [main, user] = h.instances;
      rendered(h, user);
      expect(user.show).toHaveBeenCalledTimes(1);

      user.emit('blur');
      h.app.emit('browser-window-focus', {}, user);
      expect(user.hide).not.toHaveBeenCalled();

      await h.invoke('userDialog:pin', true);
      h.app.emit('browser-window-focus', {}, main);
      expect(user.hide).not.toHaveBeenCalled();

      await h.invoke('userDialog:pin', false);
      h.app.emit('browser-window-focus', {}, main);
      expect(user.hide).toHaveBeenCalledTimes(1);
      expect(user.close).not.toHaveBeenCalled();
      expect(user.alwaysOnTop).toBe(false);
      expect(user.setVisibleOnAllWorkspaces).toHaveBeenLastCalledWith(false);
      expect(h.app.listeners.get('browser-window-focus')).toEqual([]);
      user.emit('closed');
      expect(h.app.listeners.get('browser-window-focus')).toEqual([]);
    });

    it('closes from the dialog renderer even when pinned, and ignores other senders', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const [main, user] = h.instances;
      rendered(h, user);
      await h.invoke('userDialog:pin', true);
      const close = h.ipcListeners.get('userDialog:close');

      close({ sender: main.webContents });
      expect(user.hide).not.toHaveBeenCalled();
      close({ sender: user.webContents });
      expect(user.hide).toHaveBeenCalledTimes(1);
      expect(user.alwaysOnTop).toBe(false);
      // A second close on the hidden window is ignored.
      close({ sender: user.webContents });
      expect(user.hide).toHaveBeenCalledTimes(1);
      expect(user.close).not.toHaveBeenCalled();
    });

    it('reuses the warm window with new position and open-window metrics', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [10, 20] } });
      const [main, user] = h.instances;
      const first = rendered(h, user);
      expect(first).toMatchObject({ chatroomId: 42, pinned: false, renderToken: expect.any(Number), waitForPaint: false });
      expect(h.metrics.incrementOpenWindows).toHaveBeenCalledTimes(2); // main window + card
      expect(h.metrics.decrementOpenWindows).not.toHaveBeenCalled();
      expect(user.options).toMatchObject({ x: 100 + 10 - 150, y: 100 + 20 - 100 });

      h.ipcListeners.get('userDialog:close')({ sender: user.webContents });
      expect(h.metrics.decrementOpenWindows).toHaveBeenCalledTimes(1);
      expect(user.hide).toHaveBeenCalledTimes(1);
      h.invoke('userDialog:open', { data: { chatroomId: 43, sender: { id: 8 }, cords: [40, 50] } });
      expect(h.instances).toHaveLength(2);
      expect(user.setPosition).toHaveBeenLastCalledWith(100 + 40 - 150, 100 + 50 - 100);
      expect(user.show).toHaveBeenCalledTimes(1);
      expect(h.metrics.incrementOpenWindows).toHaveBeenCalledTimes(3);
      const second = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:data').at(-1)[1];
      expect(second.chatroomId).toBe(43);
      expect(second.renderToken).toBeGreaterThan(first.renderToken);
      user.emit('ready-to-show'); // already loaded; no extra data
      h.ipcListeners.get('userDialog:rendered')(
        { sender: user.webContents, senderFrame: user.webContents.mainFrame },
        { renderToken: second.renderToken },
      );
      expect(user.show).toHaveBeenCalledTimes(2);
      expect(user.focus).toHaveBeenCalled();

      // Destroying the warm window later does not decrement twice.
      h.ipcListeners.get('userDialog:close')({ sender: user.webContents });
      h.app.emit('before-quit');
      expect(user.destroy).toHaveBeenCalledTimes(1);
      expect(h.metrics.decrementOpenWindows).toHaveBeenCalledTimes(2);
    });

    it('reuses an open card for a mention click without the hide focus event dismissing it', async () => {
      const h = createHarness();
      h.api.createWindow();
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const [main, user] = h.instances;
      rendered(h, user);
      expect(user.show).toHaveBeenCalledTimes(1);
      // A window manager hands focus back to the main window when the focused
      // card is hidden; emulate that from hide() itself.
      const originalHide = user.hide;
      user.hide = vi.fn(() => { originalHide(); h.app.emit('browser-window-focus', {}, main); });
      h.invoke('userDialog:open', { data: { chatroomId: 43, sender: { id: 8 }, cords: [10, 20] } });
      const second = user.webContents.send.mock.calls.filter(([channel]) => channel === 'userDialog:data').at(-1)[1];
      expect(second).toMatchObject({ chatroomId: 43, waitForPaint: true });
      user.emit('ready-to-show');
      h.ipcListeners.get('userDialog:rendered')(
        { sender: user.webContents, senderFrame: user.webContents.mainFrame },
        { renderToken: second.renderToken },
      );
      expect(user.show).toHaveBeenCalledTimes(2);
      expect(h.metrics.decrementOpenWindows).not.toHaveBeenCalled();
      expect(h.app.listeners.get('browser-window-focus')).toHaveLength(1);
    });

    it('destroys the warm card on main reload and main window close', async () => {
      const h = createHarness();
      h.api.createWindow();
      const [main] = h.instances;
      h.invoke('userDialog:open', { data: { chatroomId: 42, sender: { id: 7 }, cords: [0, 0] } });
      const user = h.instances[1];
      rendered(h, user);
      h.ipcListeners.get('userDialog:close')({ sender: user.webContents });

      main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      expect(user.destroy).toHaveBeenCalledTimes(1);
      expect(h.app.listeners.get('browser-window-focus')).toEqual([]);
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
