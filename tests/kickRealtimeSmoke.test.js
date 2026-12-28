import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PRIMARY_A, MESSAGE_EVENT, createFixture, parseArguments, recordTelemetry, runRealtimeSmoke, spanExporter, until } from './support/realtimeFixture.js';

describe('realtime smoke probe against the loopback Centrifugo fixture', () => {
  const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
  let fixture;
  let outputs;

  beforeEach(async () => {
    fixture = await createFixture();
    outputs = [];
  });

  afterEach(async () => {
    await fixture?.close();
    expect(fixture?.errors ?? []).toEqual([]);
  });

  const probe = (options = {}) => runRealtimeSmoke({
    rooms: [{ chatroomId: 101, channelId: 501 }], duration: 1200,
    fetchImpl: fixture.fetchImpl, WebSocketImpl: fixture.WebSocketImpl, apiBaseUrl: fixture.baseUrl,
    maxAttempts: 3, minReconnectDelay: 10, maxReconnectDelay: 20,
    output: (record) => outputs.push(record), ...options,
  });
  const seen = (kind, state) => outputs.some((record) => record.kind === kind && record.state === state);

  it('timestamps every record and reports transport, heartbeat and publication metadata without content or credentials', async () => {
    fixture.options.ping = 1;
    const run = probe();
    await until(() => seen('transport', 'primary_ack'), 'primary readiness');
    fixture.ping();
    await until(() => fixture.connections.at(-1).pongs === 1, 'pong delivery');
    fixture.publish(PRIMARY_A, MESSAGE_EVENT, { id: 'msg-1', content: 'SECRET-CHAT-CONTENT', sender: { username: 'secret-sender' } });
    await until(() => outputs.some((record) => record.kind === 'publication'), 'publication');
    const summary = await run;

    let previous = 0;
    for (const record of outputs) {
      expect(record.at).toMatch(ISO_TIMESTAMP);
      expect(Number.isInteger(record.elapsedMs)).toBe(true);
      expect(record.elapsedMs).toBeGreaterThanOrEqual(previous);
      previous = record.elapsedMs;
    }
    expect(seen('transport', 'native_open')).toBe(true);
    expect(seen('transport', 'gateway_ack')).toBe(true);
    expect(seen('subscription', 'connected')).toBe(true);
    expect(seen('heartbeat', 'ping_received')).toBe(true);
    expect(seen('heartbeat', 'pong_sent')).toBe(true);
    expect(summary).toMatchObject({ connected: true, pendingSubscriptions: [], heartbeats: { pingsReceived: 1, pongsSent: 1 } });
    expect(summary.subscriptions).toContain(PRIMARY_A);
    // Local shutdown records follow the summary; the summary itself is emitted once.
    expect(outputs.filter((record) => record.kind === 'summary')).toHaveLength(1);

    const text = JSON.stringify(outputs);
    for (const secret of ['SECRET-CHAT-CONTENT', 'secret-sender', 'fixture-pass', ...fixture.connectionTokens]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('msg-1');
  });

  it('counts every heartbeat when several newline-delimited replies share one frame', async () => {
    fixture.options.ping = 1;
    const run = probe();
    await until(() => seen('transport', 'primary_ack'), 'primary readiness');
    fixture.connections.at(-1).socket.send('{}\n{}\n');
    await until(() => fixture.connections.at(-1).pongs === 2, 'two pongs for one batched frame');
    const summary = await run;

    expect(summary.heartbeats).toEqual({ pingsReceived: 2, pongsSent: 2 });
  });

  it('reports the raw native close code and the recovery that follows it', async () => {
    const run = probe({ duration: 2000 });
    await until(() => seen('transport', 'primary_ack'), 'primary readiness');
    fixture.closeSocket(fixture.connections.at(-1), 1013);
    await until(() => seen('recovery', 'ready'), 'recovery after native close', 5000);
    const summary = await run;

    const close = outputs.find((record) => record.kind === 'transport' && record.state === 'native_close');
    expect(close).toMatchObject({ code: 1013, classification: 'socket_close' });
    expect(seen('recovery', 'scheduled')).toBe(true);
    expect(seen('recovery', 'attempt')).toBe(true);
    expect(summary.nativeCloses).toBeGreaterThanOrEqual(1);
    expect(summary.connected).toBe(true);
  });

  it('does not report success while a requested subscription is still unacknowledged', async () => {
    fixture.heldChannels.add('channel_501');
    const summary = await probe({ duration: 400 });

    expect(summary.rooms).toEqual([expect.objectContaining({ chatroomId: 101, state: 'connected' })]);
    expect(summary.pendingSubscriptions).toEqual(['channel_501']);
    expect(summary.subscriptions).toContain(PRIMARY_A);
    expect(summary.connected).toBe(false);
  });

  it('rejects timer values Node would clamp to about one millisecond', async () => {
    await expect(probe({ duration: 2147484000 })).rejects.toThrow('Invalid smoke duration');
    await expect(probe({ duration: 4000, retryAfter: 2147484000 })).rejects.toThrow('Invalid smoke duration');
    expect(() => parseArguments(['--duration', '2147484'])).toThrow(TypeError);
    expect(() => parseArguments(['--retry-after', '2147484'])).toThrow(TypeError);
    expect(parseArguments(['--duration', '2147483']).duration).toBe(2147483000);
    expect(fixture.requests).toHaveLength(0);
  });

  it('does not export a span for every heartbeat', () => {
    spanExporter.reset();
    recordTelemetry({ kind: 'heartbeat', state: 'ping_received' });
    recordTelemetry({ kind: 'heartbeat', state: 'pong_sent' });
    expect(spanExporter.getFinishedSpans()).toEqual([]);
  });
});
