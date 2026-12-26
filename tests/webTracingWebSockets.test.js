import { afterEach, describe, expect, it, vi } from 'vitest';

const realSetInterval = globalThis.setInterval;
const realSetTimeout = globalThis.setTimeout;
let timerIds = [];

const tick = () => new Promise(resolve => realSetTimeout(resolve, 0));
const waitFor = async (predicate, timeoutMs = 1000) => {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) await tick();
  expect(predicate()).toBe(true);
};

const makeFakeWebSocket = () => {
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = { open: [], close: [], error: [] };
    }
    addEventListener(type, listener) {
      (this.listeners[type] ||= []).push(listener);
    }
    emit(type, event = {}) {
      for (const listener of this.listeners[type] || []) listener(event);
    }
  }
  return FakeWebSocket;
};

const createWindow = ({ enabled, getOtelConfig, exportTracesJson }) => {
  const updates = [];
  const win = {
    telemetry: {
      reportRendererState: () => Promise.resolve(),
      getOtelConfig: getOtelConfig || (() => new Promise(() => {})),
      exportTracesJson: exportTracesJson || (() => Promise.resolve({ ok: true, status: 200 })),
    },
    app: { store: { onUpdate: listener => updates.push(listener) } },
    __updates: updates,
  };
  globalThis.window = win;
  globalThis.localStorage = {
    getItem: key => key === 'settings' ? JSON.stringify({ telemetry: { enabled } }) : null,
  };
  return win;
};

const loadWebTracing = async () => {
  vi.resetModules();
  await import('../src/renderer/src/telemetry/webTracing.js');
};

const exportedSpans = (payloads) => payloads.flatMap(payload =>
  (payload?.resourceSpans || []).flatMap(resource =>
    (resource.scopeSpans || []).flatMap(scope => scope.spans || [])));

const spanAttribute = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;

afterEach(() => {
  globalThis.setInterval = realSetInterval;
  globalThis.setTimeout = realSetTimeout;
  for (const id of timerIds) clearTimeout(id);
  timerIds = [];
  const win = globalThis.window;
  if (win?.__KT_ORIGINAL_CONSOLE_ERROR__) console.error = win.__KT_ORIGINAL_CONSOLE_ERROR__;
  if (win?.__KT_ORIGINAL_CONSOLE_WARN__) console.warn = win.__KT_ORIGINAL_CONSOLE_WARN__;
  delete globalThis.window;
  delete globalThis.localStorage;
  delete globalThis.XMLHttpRequest;
});

describe('renderer websocket early tracing', () => {
  it('does not instrument or capture when consent is disabled', async () => {
    const NativeWebSocket = makeFakeWebSocket();
    const win = createWindow({ enabled: false });
    win.WebSocket = NativeWebSocket;
    await loadWebTracing();

    expect(win.WebSocket).toBe(NativeWebSocket);
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toBeUndefined();
    const socket = new win.WebSocket('wss://synthetic.test/disabled');
    expect(socket.listeners.open).toHaveLength(0);
    socket.emit('open');
    socket.emit('close', { code: 1000, wasClean: true });
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toBeUndefined();
  });

  it('bounds repeated retry attempts while setup hangs and releases history on opt-out', async () => {
    const NativeWebSocket = makeFakeWebSocket();
    const win = createWindow({ enabled: true });
    win.WebSocket = NativeWebSocket;
    await loadWebTracing();
    expect(win.WebSocket).not.toBe(NativeWebSocket);

    for (let i = 0; i < 1000; i++) {
      const socket = new win.WebSocket(`wss://synthetic.test/retry/${i}`);
      socket.emit('open');
      socket.emit('close', { code: 1000, wasClean: true, reason: 'retry' });
    }
    await tick();

    const early = win.__KT_EARLY_WEBSOCKET_ACTIVITY__;
    expect(early.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(early).length).toBeLessThan(40000);

    win.__updates.forEach(listener => listener({ telemetry: { enabled: false } }));
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);
    const socket = new win.WebSocket('wss://synthetic.test/after-opt-out');
    socket.emit('open');
    socket.emit('close', { code: 1000, wasClean: true });
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);
  });

  it('replays early sockets once with the live span lifecycle, then traces new sockets directly', async () => {
    globalThis.setInterval = () => 0;
    globalThis.setTimeout = (...args) => {
      const id = realSetTimeout(...args);
      timerIds.push(id);
      return id;
    };
    class FakeXHR {
      open() {}
      send() {}
      setRequestHeader() {}
      addEventListener() {}
      removeEventListener() {}
    }
    globalThis.XMLHttpRequest = FakeXHR;

    let resolveConfig;
    const configPromise = new Promise(resolve => { resolveConfig = resolve; });
    const exports = [];
    const NativeWebSocket = makeFakeWebSocket();
    const win = createWindow({
      enabled: true,
      getOtelConfig: () => configPromise,
      exportTracesJson: payload => {
        exports.push(payload);
        return Promise.resolve({ ok: true, status: 200 });
      },
    });
    win.WebSocket = NativeWebSocket;
    await loadWebTracing();

    const closedEarly = new win.WebSocket('wss://synthetic.test/early-closed');
    const openEarly = new win.WebSocket('wss://synthetic.test/early-open');
    const connectingEarly = new win.WebSocket('wss://synthetic.test/early-connecting');
    closedEarly.emit('open');
    closedEarly.emit('close', { code: 1000, wasClean: true, reason: 'done' });
    openEarly.emit('open');
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(3);

    resolveConfig({ ok: true, deploymentEnv: 'test', appVersion: '1.0.0' });
    await waitFor(() => !!win.__KT_TRACER__);
    await win.__KT_OTEL_PROVIDER__.forceFlush();
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);

    let spans = exportedSpans(exports);
    expect(spans.filter(span => span.name === 'websocket.connect')).toHaveLength(2);
    expect(spans.filter(span => span.name === 'websocket.session')).toHaveLength(1);
    const closedSession = spans.find(span =>
      span.name === 'websocket.session' &&
      spanAttribute(span, 'ws.url')?.stringValue === 'wss://synthetic.test/early-closed');
    expect(spanAttribute(closedSession, 'ws.code')?.intValue).toBe('1000');

    // Finishing replayed open/connecting sockets ends their existing spans, without duplicates.
    openEarly.emit('close', { code: 1000, wasClean: true });
    connectingEarly.emit('open');
    connectingEarly.emit('close', { code: 1001, wasClean: false });
    await win.__KT_OTEL_PROVIDER__.forceFlush();
    spans = exportedSpans(exports);
    expect(spans.filter(span => span.name === 'websocket.connect')).toHaveLength(3);
    expect(spans.filter(span => span.name === 'websocket.session')).toHaveLength(3);

    // Post-readiness sockets trace directly and never allocate early history.
    const late = new win.WebSocket('wss://synthetic.test/late');
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);
    late.emit('open');
    late.emit('close', { code: 1000, wasClean: true });
    await win.__KT_OTEL_PROVIDER__.forceFlush();
    spans = exportedSpans(exports);
    expect(spans.filter(span => span.name === 'websocket.connect')).toHaveLength(4);
    expect(spans.filter(span => span.name === 'websocket.session')).toHaveLength(4);
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);

    // Opt-out clears history and stops span export for new sockets.
    win.__updates.forEach(listener => listener({ telemetry: { enabled: false } }));
    const exportCountBeforeOptOut = exports.length;
    const optedOut = new win.WebSocket('wss://synthetic.test/opt-out');
    optedOut.emit('open');
    optedOut.emit('close', { code: 1000, wasClean: true });
    await win.__KT_OTEL_PROVIDER__.forceFlush();
    expect(exports).toHaveLength(exportCountBeforeOptOut);
    expect(win.__KT_EARLY_WEBSOCKET_ACTIVITY__).toHaveLength(0);
  });
});
