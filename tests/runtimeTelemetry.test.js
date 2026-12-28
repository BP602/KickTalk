import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it } from 'vitest';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { createRuntimeTelemetry } = createRequire(import.meta.url)('../src/main/services/runtimeTelemetry.cjs');

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer('power-test');

let clock;
let enabled;
let powerMonitor;
let mainWindow;
let dialog;
let telemetry;
let application;
let runtimeProcess;

const spans = (name) => exporter.getFinishedSpans().filter((span) => span.name === name);
const fakeWindow = () => Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false });

beforeEach(() => {
  exporter.reset();
  clock = 1_000_000;
  enabled = true;
  powerMonitor = new EventEmitter();
  mainWindow = fakeWindow();
  dialog = fakeWindow();
  application = new EventEmitter();
  runtimeProcess = new EventEmitter();
  telemetry = createRuntimeTelemetry({
    tracer, isEnabled: () => enabled, now: () => clock, getMainWindow: () => mainWindow,
    sessionId: 'synthetic-session',
  });
  telemetry.start(powerMonitor, application, runtimeProcess);
  telemetry.watchWindow(mainWindow);
  telemetry.watchWindow(dialog);
});

describe('runtime telemetry', () => {
  it('reports how long the machine was suspended on resume', () => {
    powerMonitor.emit('suspend');
    clock += 41_000;
    powerMonitor.emit('resume');

    expect(spans('app.power.suspend')).toHaveLength(1);
    expect(spans('app.power.resume')[0].attributes['power.suspended_ms']).toBe(41_000);
  });

  it('marks a page load that begins during suspend, and one shortly after resume', () => {
    powerMonitor.emit('suspend');
    clock += 5;
    mainWindow.webContents.emit('did-start-loading');
    clock += 40_000;
    powerMonitor.emit('resume');
    clock += 3_000;
    mainWindow.webContents.emit('did-start-loading');
    clock += 600_000;
    mainWindow.webContents.emit('did-start-loading');

    const states = spans('app.window.load').map((span) => span.attributes['power.state']);
    expect(states).toEqual(['suspended', 'resumed', 'awake']);
    expect(spans('app.window.load')[0].attributes['power.ms_since_suspend']).toBe(5);
    expect(spans('app.window.load')[1].attributes['power.ms_since_resume']).toBe(3_000);
  });

  it('records the load age on the power span when the OS announces suspend after the page reloaded', () => {
    mainWindow.webContents.emit('did-start-loading');
    clock += 5;
    powerMonitor.emit('suspend');

    expect(spans('app.power.suspend')[0].attributes['app.window.ms_since_load']).toBe(5);
    expect(spans('app.window.load')[0].attributes['power.state']).toBe('awake');
  });

  it('ignores windows other than the main window', () => {
    dialog.webContents.emit('did-start-loading');
    dialog.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.invalid', true);
    dialog.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });

    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it('flags main-frame load failures and renderer exits as errors, but not subframe failures', () => {
    mainWindow.webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://example.invalid/secret', false);
    mainWindow.webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://example.invalid/secret', true);
    mainWindow.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 9 });

    const [failed] = spans('app.window.load_failed');
    expect(spans('app.window.load_failed')).toHaveLength(1);
    expect(failed.attributes).toMatchObject({ 'error.code': -106, 'error.description': 'ERR_INTERNET_DISCONNECTED' });
    expect(failed.status.code).toBe(2);
    expect(JSON.stringify(failed.attributes)).not.toContain('secret');
    expect(spans('app.window.renderer_gone')[0].attributes).toMatchObject({ 'renderer.reason': 'oom', 'renderer.exit_code': 9 });
  });

  it('keeps tracking state while consent is off so later spans are still correct', () => {
    enabled = false;
    powerMonitor.emit('suspend');
    clock += 1_000;
    powerMonitor.emit('resume');
    expect(exporter.getFinishedSpans()).toEqual([]);

    enabled = true;
    clock += 10;
    mainWindow.webContents.emit('did-start-loading');
    expect(spans('app.window.load')[0].attributes).toMatchObject({ 'power.state': 'resumed', 'power.ms_since_resume': 10 });
  });

  it('stops listening to the power monitor', () => {
    telemetry.stop();
    powerMonitor.emit('suspend');

    expect(powerMonitor.listenerCount('suspend')).toBe(0);
    expect(spans('app.power.suspend')).toHaveLength(0);
  });

  it('records one renderer hang and a matching recovery duration without treating every responsive event as recovery', () => {
    mainWindow.emit('responsive');
    mainWindow.emit('unresponsive');
    mainWindow.emit('unresponsive');
    clock += 1234;
    mainWindow.emit('responsive');
    mainWindow.emit('responsive');
    expect(spans('app.window.unresponsive')).toHaveLength(1);
    expect(spans('app.window.unresponsive')[0].status.code).toBe(2);
    expect(spans('app.window.responsive')).toHaveLength(1);
    expect(spans('app.window.responsive')[0].attributes['app.window.unresponsive_ms']).toBe(1234);
  });

  it('classifies GPU/network child-process exits without exporting service names or unsanitized reasons', () => {
    application.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 9, name: 'secret' });
    application.emit('child-process-gone', {}, {
      type: 'Utility', serviceName: 'network.mojom.NetworkService', reason: 'oom', exitCode: 137,
    });
    application.emit('child-process-gone', {}, { type: 'secret', reason: 'secret', exitCode: 'secret' });
    const events = spans('app.process.gone');
    expect(events.map(span => span.attributes['process.role'])).toEqual(['gpu', 'network', 'other']);
    expect(events.map(span => span.attributes['process.reason'])).toEqual(['crashed', 'oom', 'unknown']);
    expect(events.every(span => span.status.code === 2)).toBe(true);
    expect(events.every(span => span.attributes['app.session.id'] === 'synthetic-session')).toBe(true);
    expect(JSON.stringify(events.map(span => span.attributes))).not.toContain('secret');
  });

  it('exports runtime failure types and auth outcomes without arbitrary error details', () => {
    telemetry.recordFailure({ source: 'react_render', errorType: 'TypeError', message: 'secret' });
    telemetry.recordFailure({ source: 'preload_initialize', errorType: 'secret' });
    expect(telemetry.recordFailure({ source: 'secret', errorType: 'TypeError' })).toBe(false);
    telemetry.recordAuth({ outcome: 'anonymous' });
    telemetry.recordAuth({ outcome: 'denied', failureType: 'http_error', status: 401, token: 'secret' });
    telemetry.recordAuth({ outcome: 'missing_identity' });
    telemetry.recordAuth({ outcome: 'valid' });
    expect(spans('app.runtime.failure').map(span => span.attributes['error.type'])).toEqual(['TypeError', 'Error']);
    const auth = spans('app.auth.validation');
    expect(auth[0].status.code).not.toBe(2);
    expect(auth[0].attributes).not.toHaveProperty('http.response.status_code');
    expect(auth[1].attributes['http.response.status_code']).toBe(401);
    expect(auth[1].status.code).toBe(2);
    expect(auth[2].attributes).not.toHaveProperty('http.response.status_code');
    expect(auth[3].attributes).toMatchObject({ 'auth.previous_outcome': 'missing_identity', 'auth.recovered': true });
    expect(JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes))).not.toContain('secret');
  });

  it('tags runtime failures with Vite hot-update context only for valid counts', () => {
    telemetry.recordFailure({ source: 'renderer_exception', errorType: 'ReferenceError', hmrUpdates: 3, hmrMsSinceUpdate: 1200 });
    for (const [hmrUpdates, hmrMsSinceUpdate] of [[0, 5], [2, -1], ['2', 5], [2, 1.5], [2, undefined], [undefined, 5]]) {
      telemetry.recordFailure({ source: 'renderer_exception', errorType: 'TypeError', hmrUpdates, hmrMsSinceUpdate });
    }
    const [tagged, ...untagged] = spans('app.runtime.failure');
    expect(tagged.attributes).toMatchObject({ 'dev.hmr.updates': 3, 'dev.hmr.ms_since_update': 1200 });
    expect(untagged).toHaveLength(6);
    for (const span of untagged) {
      expect(Object.keys(span.attributes).filter((key) => key.startsWith('dev.hmr.'))).toEqual([]);
    }
  });

  it('stops new boundary/transport/native diagnostics on opt-out without losing native power state', () => {
    enabled = false;
    powerMonitor.emit('suspend');
    mainWindow.emit('unresponsive');
    application.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
    telemetry.recordFailure({ source: 'renderer_rejection', errorType: 'Error' });
    telemetry.recordAuth({ outcome: 'unavailable', failureType: 'timeout' });
    telemetry.recordTransport({ transport: '7tv', state: 'stopped', reason: 'invalid_payload' });
    expect(exporter.getFinishedSpans()).toEqual([]);
    enabled = true;
    clock += 1000;
    powerMonitor.emit('resume');
    expect(spans('app.power.resume')[0].attributes['power.suspended_ms']).toBe(1000);
  });

  it('records shared transport recovery categories and only real numeric retry metadata', () => {
    telemetry.recordTransport({ transport: '7tv', state: 'retry_scheduled', delayMs: 2000, attempt: 2, reason: 'secret' });
    telemetry.recordTransport({ transport: '7tv', state: 'stopped', reason: 'invalid_payload' });
    telemetry.recordTransport({ transport: '7tv', state: 'recovered', attempt: 2, delayMs: Infinity });
    expect(telemetry.recordTransport({ transport: 'secret', state: 'recovered' })).toBe(false);
    const recovery = spans('transport.recovery');
    expect(recovery[0].attributes).toMatchObject({ 'transport.retry_delay_ms': 2000, 'transport.retry_attempt': 2 });
    expect(recovery[0].attributes).not.toHaveProperty('transport.reason');
    expect(recovery[1].status.code).toBe(2);
    expect(recovery[2].attributes).not.toHaveProperty('transport.retry_delay_ms');
  });

  it('observes main failures without changing Node fatal unhandled-rejection behavior', () => {
    const modulePath = fileURLToPath(new URL('../src/main/services/runtimeTelemetry.cjs', import.meta.url));
    const child = spawnSync(process.execPath, ['--unhandled-rejections=throw', '-e', `
      const { EventEmitter } = require('node:events');
      const { createRuntimeTelemetry } = require(${JSON.stringify(modulePath)});
      createRuntimeTelemetry({ isEnabled: () => false }).start(new EventEmitter(), new EventEmitter(), process);
      Promise.reject(new Error('synthetic-fatal-rejection'));
    `], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' });
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain('synthetic-fatal-rejection');
  });

  it('releases a closed window\'s listeners without affecting other windows', () => {
    const extra = fakeWindow();
    telemetry.watchWindow(extra);
    const before = [extra, extra.webContents].map((emitter) => emitter.eventNames().length);
    expect(before.every((count) => count > 0)).toBe(true);
    extra.emit('closed');
    expect([extra, extra.webContents].map((emitter) => emitter.eventNames().length)).toEqual([0, 0]);

    mainWindow.webContents.emit('did-start-loading');
    expect(spans('app.window.load')).toHaveLength(1);
    expect(mainWindow.listenerCount('show')).toBe(1);
  });

  it('accepts Twitch and 7TV image hosts and twitch:<id> rooms, and rejects malformed Twitch rooms', () => {
    const reporter = createRuntimeTelemetry({ tracer, isEnabled: () => enabled, elapsedNow: () => 0 });
    const base = { role: 'emote_channel_icon', fallback: 'placeholder' };
    expect(reporter.recordAssetFailure({ ...base, host: 'twitch_cdn', chatroomId: 'twitch:12345' })).toBe(true);
    expect(reporter.recordAssetFailure({ ...base, host: 'seventv_cdn', chatroomId: 'twitch:12345' })).toBe(true);
    for (const chatroomId of ['twitch:0', 'twitch:012', 'twitch:', 'twitch:1a', 'twitch:123456789012345678901', 'kick:5']) {
      expect(reporter.recordAssetFailure({ ...base, host: 'twitch_cdn', chatroomId })).toBe(false);
    }
    expect(reporter.recordAssetFailure({ ...base, host: 'twitch_cdn.evil' })).toBe(false);
    const exported = spans('asset.load_failed').slice(-2);
    expect(exported.map((span) => [span.attributes['asset.host'], span.attributes['chatroom.id']]))
      .toEqual([['twitch_cdn', 'twitch:12345'], ['seventv_cdn', 'twitch:12345']]);
  });

  it('gives emotes, badges and paints their own limit and fixed fields', () => {
    const reporter = createRuntimeTelemetry({ tracer, isEnabled: () => enabled, elapsedNow: () => clock });
    const emote = { role: 'emote', host: 'kick_files', variant: 'still', reason: 'http_4xx' };
    for (const bad of [{ host: 'private.example' }, { variant: 'secret' }, { reason: 'HTTP 404' }, { reason: undefined }]) {
      expect(reporter.recordAssetFailure({ ...emote, ...bad })).toBe(false);
    }
    enabled = false;
    expect(reporter.recordAssetFailure(emote)).toBe(false);
    enabled = true;
    expect(reporter.recordAssetFailure({ ...emote, url: 'https://files.kick.com/emotes/1', name: 'secret', chatroomId: 42 })).toBe(true);
    expect(reporter.recordAssetFailure(emote)).toBe(false);
    expect(spans('asset.load_failed')[0].attributes).toEqual({
      'asset.role': 'emote', 'asset.host': 'kick_files', 'asset.variant': 'still', 'asset.reason': 'http_4xx',
    });
    for (let minute = 0; minute < 20; minute++) {
      clock += 60_000;
      reporter.recordAssetFailure(emote);
    }
    expect(spans('asset.load_failed')).toHaveLength(10);
    expect(reporter.recordAssetFailure({ role: 'tab_avatar', host: 'kick_files', fallback: 'placeholder' })).toBe(true);
  });

  it('reports no emote, badge or paint while suspended or within a minute of waking', () => {
    const emote = { role: 'badge', host: 'seventv_cdn', variant: 'original', reason: 'unknown' };
    powerMonitor.emit('suspend');
    expect(telemetry.recordAssetFailure(emote)).toBe(false);
    powerMonitor.emit('resume');
    clock += 60_000;
    expect(telemetry.recordAssetFailure(emote)).toBe(false);
    clock += 1;
    expect(telemetry.recordAssetFailure(emote)).toBe(true);
  });

  it('exposes the shared power context and exports only counts and state for Twitch in a problem report', () => {
    expect(telemetry.powerAttributes()).toEqual(expect.any(Object));
    const traceId = telemetry.recordProblemReport({
      symptom: 'chat_stopped',
      twitch: {
        signedIn: true, authError: 'token-abc', rooms: 3, ready: 2, reconnecting: 1, failed: 0, shards: 1,
        msSinceLastNotification: 5000, account: { id: '999', login: 'viewer' },
      },
    });
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    const [span] = spans('app.problem_report');
    expect(span.attributes).toMatchObject({
      'twitch.signed_in': true, 'twitch.rooms': 3, 'twitch.ready_rooms': 2, 'twitch.reconnecting_rooms': 1,
      'twitch.failed_rooms': 0, 'twitch.shards': 1, 'twitch.ms_since_notification': 5000,
    });
    expect(JSON.stringify(span.attributes)).not.toMatch(/token-abc|999|viewer/);
  });

  it('feeds error metrics only with fixed categories and honors consent', () => {
    const recorded = [];
    const reporter = createRuntimeTelemetry({
      tracer, isEnabled: () => enabled, onFailure: (source, type) => recorded.push([source, type]),
    });
    expect(reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' })).toBe(true);
    expect(reporter.recordFailure({ source: 'renderer_exception', errorType: 'synthetic-secret' })).toBe(true);
    expect(reporter.recordFailure({ source: 'synthetic-secret', errorType: 'TypeError' })).toBe(false);
    enabled = false;
    reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' });
    expect(recorded).toEqual([['renderer_exception', 'TypeError'], ['renderer_exception', 'Error']]);
  });

  it('reads consent once per synchronous event and re-reads it for each later event', () => {
    let consent = true;
    let reads = 0;
    const recorded = [];
    const reporter = createRuntimeTelemetry({
      tracer, isEnabled: () => { reads++; return consent; },
      onFailure: (source, type) => recorded.push([source, type]),
    });
    const asset = { role: 'stream_thumbnail', host: 'kick_stream', fallback: 'placeholder' };
    const anomaly = { result: 'missing_identifier', setKind: 'personal', matchCount: 0, action: 'dispatch_as_personal' };

    for (const [call, spanName] of [
      [() => reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' }), 'app.runtime.failure'],
      [() => reporter.recordAuth({ outcome: 'anonymous' }), 'app.auth.validation'],
      [() => reporter.recordTransport({ transport: '7tv', state: 'recovered' }), 'transport.recovery'],
      [() => reporter.recordAssetFailure(asset), 'asset.load_failed'],
      [() => reporter.recordStvRouteAnomaly(anomaly), 'seventv.route_anomaly'],
    ]) {
      reads = 0;
      expect(call()).toBe(true);
      expect(reads).toBe(1);
      expect(spans(spanName)).toHaveLength(1);
    }
    expect(recorded).toEqual([['renderer_exception', 'TypeError']]);

    consent = false;
    reads = 0;
    reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' });
    expect(reads).toBe(1);
    expect(spans('app.runtime.failure')).toHaveLength(1);
    expect(recorded).toHaveLength(1);

    consent = true;
    reads = 0;
    reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' });
    expect(reads).toBe(1);
    expect(spans('app.runtime.failure')).toHaveLength(2);
    expect(recorded).toHaveLength(2);
  });

  it('propagates a consent getter failure without exporting spans or recording failures', () => {
    let reads = 0;
    const recorded = [];
    const reporter = createRuntimeTelemetry({
      tracer, isEnabled: () => { reads++; throw new Error('consent unavailable'); },
      onFailure: (source, type) => recorded.push([source, type]),
    });
    for (const call of [
      () => reporter.recordFailure({ source: 'renderer_exception', errorType: 'TypeError' }),
      () => reporter.recordAssetFailure({ role: 'stream_thumbnail', host: 'kick_stream', fallback: 'placeholder' }),
      () => reporter.recordStvRouteAnomaly({ result: 'missing_identifier', setKind: 'personal', matchCount: 0, action: 'dispatch_as_personal' }),
    ]) {
      reads = 0;
      expect(call).toThrow('consent unavailable');
      expect(reads).toBe(1);
    }
    expect(recorded).toEqual([]);
    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
