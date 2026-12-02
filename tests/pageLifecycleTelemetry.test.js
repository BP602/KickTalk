import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { startPageLifecycleTelemetry } from '../src/renderer/src/telemetry/pageLifecycleTelemetry.js';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const tracer = provider.getTracer('page-lifecycle-test');
const spans = () => exporter.getFinishedSpans();
const names = () => spans().map(span => span.name);
let win;
let nav;
let lifecycle;
let storage;
const hotHandlers = new Map();
const hot = {
  on: (event, handler) => hotHandlers.set(event, handler),
  off: (event, handler) => { if (hotHandlers.get(event) === handler) hotHandlers.delete(event); },
};
const start = (enabled = true, extra = {}) => {
  lifecycle = startPageLifecycleTelemetry({
    win, nav, perf: { getEntriesByType: () => [{ type: 'reload' }] },
    doc: { visibilityState: 'visible' }, hot, ...extra,
  });
  lifecycle.sync(enabled);
};

beforeEach(() => {
  vi.useFakeTimers();
  exporter.reset();
  hotHandlers.clear();
  storage = new Map();
  win = new EventTarget();
  win.sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  nav = { onLine: true };
  win.__KT_TRACER__ = tracer;
});
afterEach(() => {
  lifecycle?.stop();
  vi.useRealTimers();
});

describe('page lifecycle telemetry', () => {
  it('stops new collection on opt-out even when the existing SDK tracer remains installed', () => {
    start(false);
    win.dispatchEvent(new Event('offline'));
    expect(spans()).toEqual([]);
    lifecycle.sync(true);
    expect(names()).toEqual(['renderer.page.load']);
    lifecycle.sync(false);
    win.dispatchEvent(new Event('offline'));
    expect(hotHandlers.size).toBe(0);
    expect(names()).toEqual(['renderer.page.load']);
  });

  it('exports the observed page-load time and initial network state even if the SDK starts later', () => {
    delete win.__KT_TRACER__;
    nav.onLine = false;
    const observedAt = Date.now();
    start();
    nav.onLine = true;
    vi.advanceTimersByTime(500);
    win.__KT_TRACER__ = tracer;
    vi.advanceTimersByTime(100);
    const [load] = spans();
    expect(load.attributes).toMatchObject({
      'page.navigation_type': 'reload', 'page.dev_server': true, 'network.online': false,
    });
    expect(load.startTime[0] * 1000 + load.startTime[1] / 1e6).toBe(observedAt);
    expect(load.duration).toEqual([0, 0]);
    vi.advanceTimersByTime(60_000);
    expect(names()).toEqual(['renderer.page.load']);
  });

  it('exports early offline and HMR events with original timestamps once the SDK is ready', () => {
    delete win.__KT_TRACER__;
    start();
    vi.advanceTimersByTime(50);
    nav.onLine = false;
    const offlineAt = Date.now();
    win.dispatchEvent(new Event('offline'));
    hotHandlers.get('vite:ws:disconnect')();
    win.__KT_TRACER__ = tracer;
    vi.advanceTimersByTime(50);
    expect(names()).toEqual(['renderer.page.load', 'renderer.network.offline', 'renderer.dev_server.disconnect']);
    const offline = spans()[1];
    expect(offline.attributes['network.online']).toBe(false);
    expect(offline.startTime[0] * 1000 + offline.startTime[1] / 1e6).toBe(offlineAt);
    // Starting the SDK must not erase this page's newly recorded reload hint.
    lifecycle.stop();
    exporter.reset();
    start();
    expect(spans()[0].attributes['page.previous_dev_event']).toBe('vite:ws:disconnect');
  });

  it('retains a dev disconnect hint across page teardown when the old SDK cannot export', () => {
    delete win.__KT_TRACER__;
    start();
    hotHandlers.get('vite:ws:disconnect')();
    lifecycle.stop();
    expect(spans()).toEqual([]);
    vi.advanceTimersByTime(42_000);
    win.__KT_TRACER__ = tracer;
    start();
    expect(spans()[0].attributes).toMatchObject({
      'page.previous_dev_event': 'vite:ws:disconnect', 'page.previous_dev_event_age_ms': 42_000,
    });
    lifecycle.stop();
    exporter.reset();
    start();
    expect(spans()[0].attributes).not.toHaveProperty('page.previous_dev_event');
  });

  it('records browser connectivity and dev reload events without payloads or URLs', () => {
    start();
    nav.onLine = false;
    win.dispatchEvent(new Event('offline'));
    nav.onLine = true;
    win.dispatchEvent(new Event('online'));
    hotHandlers.get('vite:beforeFullReload')({ path: 'private-url' });
    expect(names()).toEqual([
      'renderer.page.load', 'renderer.network.offline', 'renderer.network.online', 'renderer.dev_server.full_reload',
    ]);
    expect(spans()[1].attributes['network.online']).toBe(false);
    expect(spans()[2].attributes['network.online']).toBe(true);
    expect(JSON.stringify(spans().map(span => span.attributes))).not.toContain('private-url');
  });
});
