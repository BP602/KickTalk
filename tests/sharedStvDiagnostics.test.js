import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import SharedStvWebSocket from '../utils/services/seventv/sharedStvWebSocket.js';

const { createRuntimeTelemetry } = createRequire(import.meta.url)('../src/main/services/runtimeTelemetry.cjs');
const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer('shared-transport-test');
class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances = [];
  constructor() {
    this.readyState = Socket.CONNECTING;
    this.onclose = null;
    this.onopen = null;
    Socket.instances.push(this);
  }
  send() {}
  close() { this.readyState = Socket.CLOSED; this.onclose?.({ code: 1000, reason: '', wasClean: true }); }
  drop(code = 1006, reason = '') {
    this.readyState = Socket.CLOSED;
    this.onclose?.({ code, reason, wasClean: false });
  }
  async open() {
    this.readyState = Socket.OPEN;
    const opened = this.onopen();
    await vi.advanceTimersByTimeAsync(1000);
    await opened;
  }
}
let connection;
const spans = () => exporter.getFinishedSpans().filter(span => span.name === 'transport.recovery');
beforeEach(() => {
  vi.useFakeTimers();
  exporter.reset();
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  const runtime = createRuntimeTelemetry({ tracer });
  vi.stubGlobal('window', { app: { telemetry: { recordTransportEvent: event => runtime.recordTransport(event) } } });
  connection = new SharedStvWebSocket();
  connection.startDelay = 200;
  connection.addChatroom(1, 0);
  connection.addChatroom(2, 0);
});
afterEach(() => {
  connection.close();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('shared 7TV recovery diagnostics', () => {
  it('exports one shared schedule and recovery, not a recovery for the initial open or one incident per room', async () => {
    connection.connect();
    await Socket.instances[0].open();
    expect(spans()).toEqual([]);
    Socket.instances[0].drop();
    expect(spans()).toHaveLength(1);
    expect(spans()[0].attributes).toMatchObject({
      'transport.state': 'retry_scheduled', 'transport.retry_attempt': 1, 'transport.retry_delay_ms': 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    await Socket.instances[1].open();
    expect(spans().map(span => span.attributes['transport.state'])).toEqual(['retry_scheduled', 'recovered']);
    expect(spans()[1].attributes['transport.retry_attempt']).toBe(1);
  });

  it('distinguishes terminal invalid payload from recovery scheduling without exporting raw close reason', async () => {
    connection.connect();
    await Socket.instances[0].open();
    Socket.instances[0].drop(1008, 'Invalid Payload');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Socket.instances).toHaveLength(1);
    expect(spans()).toHaveLength(1);
    expect(spans()[0].attributes).toMatchObject({
      'transport.state': 'stopped', 'transport.reason': 'invalid_payload', 'transport.close_code': 1008,
    });
    expect(spans()[0].status.code).toBe(2);
    expect(JSON.stringify(spans()[0].attributes)).not.toContain('Invalid Payload');
  });

  it.each(['throw', 'reject'])('keeps actual reconnect behavior when diagnostic IPC fails with %s', async failure => {
    window.app.telemetry.recordTransportEvent = () => {
      if (failure === 'throw') throw new Error('synthetic-report-failure');
      return Promise.reject(new Error('synthetic-report-failure'));
    };
    connection.connect();
    await Socket.instances[0].open();
    Socket.instances[0].drop();
    await vi.advanceTimersByTimeAsync(100);
    expect(Socket.instances).toHaveLength(2);
    await Socket.instances[1].open();
    expect(connection.getConnectionState()).toBe('connected');
  });
});
