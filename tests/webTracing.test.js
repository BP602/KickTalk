import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import './support/memoryLocalStorage.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const spansFrom = request => (request?.resourceSpans || []).flatMap(resource =>
  (resource.scopeSpans || []).flatMap(scope => scope.spans || []));

const bridge = {
  mode: 'pass',
  delayMs: 0,
  held: null,
  requests: [],
  failures: 0,
  completed: 0,
  listeners: [],
  exportTracesJson(payload) {
    bridge.requests.push(payload);
    if (bridge.mode === 'reject') return Promise.reject(new Error('receiver unavailable'));
    if (bridge.mode === 'rejected') return Promise.resolve({ ok: false, status: 500, reason: 'receiver_rejected' });
    const result = { ok: true, status: 200 };
    if (bridge.mode === 'slow') {
      return new Promise(resolve => { bridge.held = () => { bridge.completed += 1; resolve(result); }; });
    }
    bridge.completed += 1;
    return Promise.resolve(result);
  },
};

function setTelemetry(enabled) {
  for (const listener of bridge.listeners) listener({ telemetry: { enabled } });
}

function emitSpan(name, attributes = {}) {
  window.__KT_TRACER__.startSpan(name, { attributes }).end();
}

beforeAll(async () => {
  window.app = {
    store: {
      onUpdate(callback) {
        bridge.listeners.push(callback);
        return () => {};
      },
    },
  };
  window.telemetry = {
    getOtelConfig: async () => ({ ok: true, deploymentEnv: 'test', appVersion: '9.9.9', appSessionId: 'synthetic-session' }),
    reportRendererState: async () => {},
    reportExportFailure: async () => { bridge.failures += 1; },
    exportTracesJson: payload => bridge.exportTracesJson(payload),
  };
  localStorage.setItem('settings', JSON.stringify({ telemetry: { enabled: true } }));
  await import('../src/renderer/src/telemetry/webTracing.js');
  for (let i = 0; i < 300 && !window.__KT_OTEL_PROVIDER__; i++) await wait(10);
  if (!window.__KT_OTEL_PROVIDER__) throw new Error('renderer telemetry did not initialize');
  // Let the one-time startup flush finish so its timer cannot interfere with individual tests.
  await wait(1100);
  await window.__KT_OTEL_PROVIDER__.forceFlush();
});

beforeEach(async () => {
  bridge.mode = 'pass';
  bridge.delayMs = 0;
  bridge.held = null;
  bridge.requests.length = 0;
  bridge.failures = 0;
  bridge.completed = 0;
  setTelemetry(true);
  await window.__KT_OTEL_PROVIDER__.forceFlush().catch(() => {});
});

describe('renderer trace batching', () => {
  it('batches normal spans into one request and preserves serialization', async () => {
    for (let i = 0; i < 100; i++) emitSpan(`batch-${i}`, { 'test.index': i });
    const { context, trace } = window.__KT_TRACE_API__;
    const scopeA = trace.getTracer('scope-a', '1.0.0');
    const scopeB = trace.getTracer('scope-b', '2.0.0');
    const parent = scopeA.startSpan('parent-visible', { attributes: { 'test.kind': 'parent' } });
    context.with(trace.setSpan(context.active(), parent), () => {
      scopeB.startSpan('child-visible', { attributes: { 'test.kind': 'child' } }).end();
    });
    parent.addEvent('parent-event');
    parent.end();
    await window.__KT_OTEL_PROVIDER__.forceFlush();

    expect(bridge.requests).toHaveLength(1);
    const spans = spansFrom(bridge.requests[0]);
    expect(spans).toHaveLength(102);
    expect(spans.filter(span => span.name.startsWith('batch-'))).toHaveLength(100);
    expect(spans.find(span => span.name === 'child-visible').parentSpanId)
      .toBe(spans.find(span => span.name === 'parent-visible').spanId);
    expect(spans.find(span => span.name === 'parent-visible').events.some(event => event.name === 'parent-event')).toBe(true);
    const resource = bridge.requests[0].resourceSpans[0].resource.attributes;
    expect(resource.some(attribute => attribute.key === 'service.name' && attribute.value.stringValue === 'kicktalk-renderer')).toBe(true);
    expect(spans.find(span => span.name === 'parent-visible').attributes.some(attribute => attribute.key === 'test.kind')).toBe(true);
  });

  it('keeps forceFlush waiting for a slow background export and resolves after it completes', async () => {
    bridge.mode = 'slow';
    emitSpan('slow-background');
    for (let i = 0; i < 200 && bridge.requests.length === 0; i++) await wait(10);
    expect(bridge.requests).toHaveLength(1);
    let flushed = false;
    const flushing = window.__KT_OTEL_PROVIDER__.forceFlush().then(() => { flushed = true; });
    for (let i = 0; i < 20 && !flushed; i++) await Promise.resolve();
    expect(flushed).toBe(false);
    expect(bridge.completed).toBe(0);
    bridge.held();
    await flushing;
    expect(flushed).toBe(true);
    expect(bridge.completed).toBe(1);
    expect(spansFrom(bridge.requests[0]).some(span => span.name === 'slow-background')).toBe(true);
  });

  it('propagates export failures and keeps diagnostics per trace', async () => {
    bridge.mode = 'rejected';
    emitSpan('rejected-visible');
    await expect(window.__KT_OTEL_PROVIDER__.forceFlush()).rejects.toBeTruthy();
    await window.__KT_OTEL_PROVIDER__.forceFlush();

    bridge.mode = 'reject';
    emitSpan('thrown-visible');
    await expect(window.__KT_OTEL_PROVIDER__.forceFlush()).rejects.toBeTruthy();
    expect(bridge.failures).toBeGreaterThan(0);
    await window.__KT_OTEL_PROVIDER__.forceFlush();

    bridge.mode = 'pass';
    bridge.requests.length = 0;
    const accepted = await window.emitRendererTestSpan();
    expect(accepted).toMatchObject({ success: true, receiver: 'accepted' });
    expect(spansFrom(bridge.requests.at(-1))).toContainEqual(expect.objectContaining({
      name: 'renderer_manual_test',
      traceId: accepted.traceId,
    }));

    bridge.mode = 'rejected';
    bridge.requests.length = 0;
    const rejected = await window.emitRendererTestSpan();
    expect(rejected).toMatchObject({ success: false, receiver: 'rejected' });
    expect(spansFrom(bridge.requests.at(-1))).toContainEqual(expect.objectContaining({
      name: 'renderer_manual_test',
      traceId: rejected.traceId,
    }));
  });

  it('excludes spans started or queued before an opt-out from re-enabled exports', async () => {
    emitSpan('queued-before-optout');
    const acrossOptOut = window.__KT_TRACER__.startSpan('across-optout');
    setTelemetry(false);
    emitSpan('ended-while-off');
    const startedOff = window.__KT_TRACER__.startSpan('started-off');
    setTelemetry(true);
    acrossOptOut.end();
    startedOff.end();
    emitSpan('after-reenable');
    await window.__KT_OTEL_PROVIDER__.forceFlush();

    expect(bridge.listeners).toHaveLength(1);
    expect(bridge.requests).toHaveLength(1);
    expect(spansFrom(bridge.requests[0]).map(span => span.name)).toEqual(['after-reenable']);
  });
});
