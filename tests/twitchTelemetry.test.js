import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { DROP_REASONS as HELIX_DROP_REASONS } from '../src/main/services/twitch/helix.js';

const { createTwitchTelemetry, TWITCH_ERROR_TYPES, DROP_REASONS } =
  createRequire(import.meta.url)('../src/main/services/twitchTelemetry.cjs');

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer('twitch-test');

const ROOM = /^twitch:[1-9]\d{0,19}$/;
// Every attribute Twitch diagnostics may export. Anything else (account, chatter, text, URL) fails the test.
const ALLOWED = new Set([
  'chat.platform', 'chatroom.id', 'app.session.id', 'error.type', 'http.response.status_code',
  'twitch.eventsub.state', 'twitch.eventsub.reason', 'twitch.eventsub.shards', 'twitch.eventsub.rooms',
  'twitch.eventsub.shard_rooms', 'twitch.eventsub.attempt', 'send.kind', 'send.uncertain_reason',
  'twitch.auth.phase', 'twitch.auth.outcome', 'twitch.auth.recovered', 'twitch.streams_poll.state',
  'twitch.streams_poll.consecutive_failures', 'twitch.streams_poll.rooms', 'twitch.history.outcome',
  'twitch.history.restored_count', 'twitch.history.gap_ms', 'twitch.rooms.reason', 'twitch.rooms.count',
  'twitch.rooms.restore_ms', 'twitch.hydrate.part', 'twitch.hydrate.attempt', 'twitch.hydrate.exhausted',
]);

let enabled;
let clock;
let recordMetric;
let twitch;

const spans = (name) => exporter.getFinishedSpans().filter((span) => !name || span.name === name);

beforeEach(() => {
  exporter.reset();
  enabled = true;
  clock = 0;
  recordMetric = vi.fn();
  twitch = createTwitchTelemetry({
    tracer, isEnabled: () => enabled, sessionId: 'synthetic-session', elapsedNow: () => clock,
    recordSendOutcome: recordMetric,
  });
});

describe('twitch telemetry', () => {
  it('exports nothing and tracks nothing while consent is off, and resumes when it is granted', () => {
    enabled = false;
    expect(twitch.recordEventSubState({ reason: 'socket_closed' })).toBe(false);
    expect(twitch.recordSendFailed({ broadcasterId: '1', errorType: 'msg_duplicate', kind: 'regular' })).toBe(false);
    expect(twitch.recordAuthState({ phase: 'login', outcome: 'denied' })).toBe(false);
    expect(twitch.recordStreamsPoll({ state: 'failed', errorType: 'network' })).toBe(false);
    expect(twitch.recordHistoryGapFill({ broadcasterId: '1', outcome: 'timeout' })).toBe(false);
    expect(twitch.recordRoomsReleased({ reason: 'navigation', rooms: 2 })).toBe(false);
    expect(twitch.recordHydrateFailure({ broadcasterId: '1', part: 'stv', attempt: 1, exhausted: false })).toBe(false);
    expect(twitch.recordSendOutcome({ outcome: 'attempted', messageType: 'regular', duration: 0 })).toBe(false);
    expect(spans()).toEqual([]);
    expect(recordMetric).not.toHaveBeenCalled();
    // A failure that happened while consent was off is not retained and replayed later.
    enabled = true;
    expect(twitch.recordEventSubState({ reason: 'socket_closed' })).toBe(true);
    expect(spans()).toHaveLength(1);
  });

  it('keeps the platform on every span and limits attributes to bounded values', () => {
    clock = 0;
    twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: '4242', status: 503, shards: 1, rooms: 2 });
    twitch.recordSendFailed({ broadcasterId: '4242', errorType: 'msg_slowmode', kind: 'reply' });
    twitch.recordAuthState({ phase: 'refresh', outcome: 'session_expired', status: 401 });
    twitch.recordStreamsPoll({ state: 'failed', errorType: 'network', consecutiveFailures: 1, rooms: 3 });
    twitch.recordHistoryGapFill({ broadcasterId: '4242', outcome: 'restored', restoredCount: 7, gapMs: 12_000 });
    twitch.recordRoomsReleased({ reason: 'renderer_gone', rooms: 2 });
    twitch.recordRoomsRestored({ rooms: 2 });
    twitch.recordHydrateFailure({ broadcasterId: '4242', part: 'badges', attempt: 3, exhausted: true, errorType: 'timeout' });

    const all = spans();
    expect(all.map((span) => span.name)).toEqual([
      'twitch.eventsub.state', 'twitch.send.failed', 'twitch.auth.state', 'twitch.streams_poll',
      'twitch.history.gap_fill', 'twitch.rooms.released', 'twitch.rooms.restored', 'twitch.room.hydrate_failed',
    ]);
    for (const span of all) {
      expect(span.attributes['chat.platform']).toBe('twitch');
      expect(span.attributes['app.session.id']).toBe('synthetic-session');
      for (const [key, value] of Object.entries(span.attributes)) {
        expect(ALLOWED.has(key), `unexpected attribute ${key}`).toBe(true);
        if (key === 'chatroom.id') expect(value).toMatch(ROOM);
        else expect(['string', 'number', 'boolean']).toContain(typeof value);
      }
    }
    expect(all[0].attributes['chatroom.id']).toBe('twitch:4242');
    expect(all[0].attributes['http.response.status_code']).toBe(503);
  });

  it('never exports account, chatter, message or token data passed alongside the allowed fields', () => {
    const junk = {
      accountId: '777', login: 'signed_in_user', chatterId: '555', chatter: 'someone', text: 'secret message',
      messageId: 'abcd-1234', token: 'oauth:supersecret', url: 'https://id.twitch.tv/oauth2?code=xyz', message: 'raw error',
    };
    twitch.recordEventSubState({ reason: 'subscription_revoked', broadcasterId: '9', ...junk });
    twitch.recordSendFailed({ broadcasterId: '9', errorType: 'msg_banned', kind: 'regular', ...junk });
    twitch.recordAuthState({ phase: 'login', outcome: 'denied', ...junk });
    twitch.recordStreamsPoll({ state: 'failed', errorType: 'network', ...junk });
    twitch.recordHistoryGapFill({ broadcasterId: '9', outcome: 'network', ...junk });
    twitch.recordHydrateFailure({ broadcasterId: '9', part: 'resolve', attempt: 1, exhausted: false, ...junk });
    const text = JSON.stringify(spans().map((span) => span.attributes));
    expect(spans().length).toBe(6);
    expect(text).not.toMatch(/777|signed_in_user|555|someone|secret message|abcd-1234|supersecret|oauth|https?:|raw error/);
  });

  it('maps unknown error codes to a fixed value instead of exporting arbitrary strings', () => {
    twitch.recordSendFailed({ broadcasterId: '9', errorType: 'Error: user alice said hi', kind: 'regular' });
    twitch.recordAuthState({ phase: 'validate', outcome: 'ENOTFOUND api.twitch.tv' });
    twitch.recordStreamsPoll({ state: 'failed', errorType: 'ECONNRESET 1.2.3.4' });
    twitch.recordHistoryGapFill({ broadcasterId: '9', outcome: 'weird-new-code' });
    expect(spans('twitch.send.failed')[0].attributes['error.type']).toBe('other');
    expect(spans('twitch.auth.state')[0].attributes['twitch.auth.outcome']).toBe('other');
    expect(spans('twitch.streams_poll')[0].attributes['error.type']).toBe('other');
    expect(spans('twitch.history.gap_fill')[0].attributes['twitch.history.outcome']).toBe('other');
    expect(spans('twitch.history.gap_fill')[0].attributes['error.type']).toBe('other');
  });

  it('rejects an invalid broadcaster, enum or non-boolean field rather than exporting a partial span', () => {
    expect(twitch.recordEventSubState({ reason: 'made_up' })).toBe(false);
    expect(twitch.recordSendFailed({ broadcasterId: '9', errorType: 'network', kind: 'whisper' })).toBe(false);
    expect(twitch.recordAuthState({ phase: 'logout', outcome: 'ok' })).toBe(false);
    expect(twitch.recordStreamsPoll({ state: 'weird' })).toBe(false);
    expect(twitch.recordHistoryGapFill({ outcome: 7 })).toBe(false);
    expect(twitch.recordRoomsReleased({ reason: 'user_quit', rooms: 2 })).toBe(false);
    expect(twitch.recordRoomsReleased({ reason: 'navigation', rooms: 0 })).toBe(false);
    expect(spans()).toEqual([]);
  });

  it('drops a room-level event whose broadcaster id is not a Twitch id but keeps the event without a room', () => {
    twitch.recordSendFailed({ broadcasterId: 'streamer_login', errorType: 'msg_duplicate', kind: 'regular' });
    twitch.recordSendFailed({ broadcasterId: '0123', errorType: 'msg_banned', kind: 'regular' });
    twitch.recordSendFailed({ broadcasterId: 42, errorType: 'msg_r9k', kind: 'regular' });
    for (const span of spans('twitch.send.failed')) expect(span.attributes).not.toHaveProperty('chatroom.id');
    expect(spans('twitch.send.failed')).toHaveLength(3);
  });

  describe('hydrate failures', () => {
    const valid = { broadcasterId: '123456', part: 'history', attempt: 2, exhausted: false, errorType: 'timeout' };

    it('exports a valid payload with the exact vocabulary and ERROR status', () => {
      expect(twitch.recordHydrateFailure(valid)).toBe(true);
      const [span] = spans();
      expect(span.name).toBe('twitch.room.hydrate_failed');
      expect(span.status.code).toBe(2);
      expect(span.attributes).toMatchObject({
        'chatroom.id': 'twitch:123456', 'chat.platform': 'twitch', 'twitch.hydrate.part': 'history',
        'twitch.hydrate.attempt': 2, 'twitch.hydrate.exhausted': false, 'error.type': 'timeout',
      });
    });

    it('rejects invalid payloads without exporting', () => {
      for (const payload of [
        null, undefined, [], 'text', {}, { ...valid, broadcasterId: '0' }, { ...valid, broadcasterId: 'abc' },
        { ...valid, broadcasterId: '1'.repeat(21) }, { ...valid, broadcasterId: 123456 },
        { ...valid, part: 'messages' }, { ...valid, part: '__proto__' }, { ...valid, attempt: 0 },
        { ...valid, attempt: 1001 }, { ...valid, attempt: 1.5 }, { ...valid, attempt: '2' },
        { ...valid, exhausted: 'true' }, { ...valid, exhausted: 1 }, { ...valid, exhausted: undefined },
      ]) expect(twitch.recordHydrateFailure(payload)).toBe(false);
      expect(spans()).toEqual([]);
    });

    it('maps an unrecognized renderer error code to other', () => {
      twitch.recordHydrateFailure({ ...valid, errorType: 'AbortError.user@example.com' });
      expect(spans()[0].attributes['error.type']).toBe('other');
    });
  });

  describe('repeat window and session cap', () => {
    it('coalesces the same event, reason and room for 60 s but not a different room or reason', () => {
      expect(twitch.recordSendFailed({ broadcasterId: '1', errorType: 'msg_duplicate', kind: 'regular' })).toBe(true);
      clock = 59_999;
      expect(twitch.recordSendFailed({ broadcasterId: '1', errorType: 'msg_duplicate', kind: 'regular' })).toBe(false);
      expect(twitch.recordSendFailed({ broadcasterId: '2', errorType: 'msg_duplicate', kind: 'regular' })).toBe(true);
      expect(twitch.recordSendFailed({ broadcasterId: '1', errorType: 'msg_r9k', kind: 'regular' })).toBe(true);
      clock = 60_000;
      expect(twitch.recordSendFailed({ broadcasterId: '1', errorType: 'msg_duplicate', kind: 'regular' })).toBe(true);
      expect(spans('twitch.send.failed')).toHaveLength(4);
    });

    it('does not start the window for a rejected call, so the next valid failure still exports', () => {
      expect(twitch.recordHydrateFailure({ broadcasterId: '1', part: 'stv', attempt: 0, exhausted: false })).toBe(false);
      expect(twitch.recordHydrateFailure({ broadcasterId: '1', part: 'stv', attempt: 1, exhausted: false })).toBe(true);
    });

    it('caps each event per session even when every repeat window has elapsed', () => {
      for (let room = 1; room <= 40; room++) {
        clock += 61_000;
        twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: String(room), status: 500 });
        twitch.recordSendFailed({ broadcasterId: String(room), errorType: 'network', kind: 'regular' });
        twitch.recordHydrateFailure({ broadcasterId: String(room), part: 'resolve', attempt: 1, exhausted: false });
      }
      expect(spans('twitch.eventsub.state')).toHaveLength(25);
      expect(spans('twitch.send.failed')).toHaveLength(15);
      expect(spans('twitch.room.hydrate_failed')).toHaveLength(15);
    });

    it('keeps total diagnostics well under 100 spans per session in the worst case', () => {
      for (let i = 1; i <= 200; i++) {
        clock += 61_000;
        const id = String(i);
        twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: id });
        twitch.recordSendFailed({ broadcasterId: id, errorType: 'network', kind: 'regular' });
        twitch.recordAuthState({ phase: ['login', 'validate', 'refresh', 'upgrade'][i % 4], outcome: ['network', 'denied', 'timeout'][i % 3] });
        twitch.recordStreamsPoll({ state: i % 2 ? 'failed' : 'recovered', errorType: 'network' });
        twitch.recordHistoryGapFill({ broadcasterId: id, outcome: 'timeout' });
        twitch.recordRoomsReleased({ reason: 'navigation', rooms: 2 });
        twitch.recordRoomsRestored({ rooms: 2 });
        twitch.recordHydrateFailure({ broadcasterId: id, part: 'badges', attempt: 1, exhausted: false });
      }
      expect(spans().length).toBeLessThan(100);
    });
  });

  describe('transport and room states', () => {
    it('derives the state from the reason: socket loss reconnects, a room failure fails or is revoked', () => {
      twitch.recordEventSubState({ reason: 'keepalive_timeout', shards: 1, rooms: 4, shardRooms: 4, attempt: 2 });
      twitch.recordEventSubState({ reason: 'subscription_limit', broadcasterId: '5', status: 429 });
      twitch.recordEventSubState({ reason: 'subscription_revoked', broadcasterId: '6' });
      const [lost, limit, revoked] = spans();
      expect(lost.attributes).toMatchObject({
        'twitch.eventsub.state': 'reconnecting', 'twitch.eventsub.reason': 'keepalive_timeout',
        'twitch.eventsub.shards': 1, 'twitch.eventsub.rooms': 4, 'twitch.eventsub.shard_rooms': 4, 'twitch.eventsub.attempt': 2,
      });
      expect(lost.status.code).not.toBe(2);
      expect(lost.attributes).not.toHaveProperty('chatroom.id');
      expect(lost.attributes).not.toHaveProperty('error.type');
      expect(limit.attributes).toMatchObject({ 'twitch.eventsub.state': 'failed', 'error.type': 'subscription_limit', 'chatroom.id': 'twitch:5' });
      expect(limit.attributes).not.toHaveProperty('http.response.status_code');
      expect(limit.status.code).toBe(2);
      expect(revoked.attributes).toMatchObject({ 'twitch.eventsub.state': 'revoked', 'chatroom.id': 'twitch:6' });
    });

    it('only attaches an HTTP status to a failed subscription and only when it is a valid status', () => {
      twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: '1', status: 'Forbidden' });
      twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: '2', status: 42 });
      twitch.recordEventSubState({ reason: 'subscription_failed', broadcasterId: '3', status: 403 });
      expect(spans().map((span) => span.attributes['http.response.status_code'])).toEqual([undefined, undefined, 403]);
    });

    it('marks an uncertain send with a bounded reason', () => {
      twitch.recordSendFailed({ broadcasterId: '1', errorType: 'uncertain', kind: 'regular', uncertainReason: 'timeout' });
      twitch.recordSendFailed({ broadcasterId: '2', errorType: 'uncertain', kind: 'regular', uncertainReason: 'proxy at 10.0.0.1' });
      expect(spans().map((span) => span.attributes['send.uncertain_reason'])).toEqual(['timeout', 'other']);
    });
  });

  describe('auth and history', () => {
    it('reports recovery separately from the failure and marks only failures as errors', () => {
      twitch.recordAuthState({ phase: 'validate', outcome: 'network' });
      twitch.recordAuthState({ phase: 'validate', outcome: 'ok', recovered: true });
      const [failure, recovery] = spans();
      expect(failure.status.code).toBe(2);
      expect(failure.attributes['error.type']).toBe('network');
      expect(recovery.status.code).not.toBe(2);
      expect(recovery.attributes).toMatchObject({ 'twitch.auth.outcome': 'ok', 'twitch.auth.recovered': true });
      expect(recovery.attributes).not.toHaveProperty('error.type');
    });

    it('treats an incomplete or truncated gap fill as informational and a failed one as an error', () => {
      twitch.recordHistoryGapFill({ broadcasterId: '1', outcome: 'incomplete', restoredCount: 3, gapMs: 5000 });
      twitch.recordHistoryGapFill({ broadcasterId: '2', outcome: 'truncated', restoredCount: 800, gapMs: 90_000 });
      twitch.recordHistoryGapFill({ broadcasterId: '3', outcome: 'channel_ignored' });
      const [incomplete, truncated, ignored] = spans();
      expect(incomplete.status.code).not.toBe(2);
      expect(truncated.status.code).not.toBe(2);
      expect(ignored.status.code).toBe(2);
      expect(incomplete.attributes).toMatchObject({ 'twitch.history.restored_count': 3, 'twitch.history.gap_ms': 5000 });
      expect(ignored.attributes['error.type']).toBe('channel_ignored');
    });

    it('drops negative, fractional and unbounded numbers', () => {
      twitch.recordHistoryGapFill({ broadcasterId: '1', outcome: 'restored', restoredCount: -1, gapMs: 1.5 });
      twitch.recordStreamsPoll({ state: 'failed', errorType: 'network', consecutiveFailures: Infinity, rooms: NaN });
      for (const span of spans()) {
        expect(Object.keys(span.attributes).filter((key) => /count|gap_ms|failures|rooms/.test(key))).toEqual([]);
      }
    });
  });

  describe('rooms released and restored', () => {
    it('reports a restore only once, after a release, with the elapsed time', () => {
      expect(twitch.recordRoomsRestored({ rooms: 3 })).toBe(false);
      expect(twitch.recordRoomsReleased({ reason: 'renderer_gone', rooms: 3 })).toBe(true);
      clock = 1_234;
      expect(twitch.recordRoomsRestored({ rooms: 3 })).toBe(true);
      expect(twitch.recordRoomsRestored({ rooms: 3 })).toBe(false);
      const [released, restored] = spans();
      expect(released.attributes).toMatchObject({ 'twitch.rooms.reason': 'renderer_gone', 'twitch.rooms.count': 3 });
      expect(restored.attributes).toMatchObject({ 'twitch.rooms.count': 3, 'twitch.rooms.restore_ms': 1_234 });
    });

    it('does not report a restore for an empty room list and keeps waiting for the real one', () => {
      twitch.recordRoomsReleased({ reason: 'navigation', rooms: 2 });
      expect(twitch.recordRoomsRestored({ rooms: 0 })).toBe(false);
      expect(twitch.recordRoomsRestored({ rooms: 2 })).toBe(true);
    });
  });

  describe('send outcome metric', () => {
    it('forwards a platform=twitch outcome with a bounded cause and honors consent', () => {
      expect(twitch.recordSendOutcome({ outcome: 'rejected', messageType: 'reply', duration: 0.4, cause: 'msg_duplicate' })).toBe(true);
      expect(twitch.recordSendOutcome({ outcome: 'rejected', messageType: 'regular', duration: 0.1, cause: 'user said hi' })).toBe(true);
      expect(twitch.recordSendOutcome({ outcome: 'attempted', messageType: 'regular', duration: 0 })).toBe(true);
      expect(recordMetric.mock.calls.map(([call]) => call)).toEqual([
        { outcome: 'rejected', messageType: 'reply', duration: 0.4, platform: 'twitch', cause: 'msg_duplicate' },
        { outcome: 'rejected', messageType: 'regular', duration: 0.1, platform: 'twitch', cause: 'other' },
        { outcome: 'attempted', messageType: 'regular', duration: 0, platform: 'twitch' },
      ]);
      enabled = false;
      expect(twitch.recordSendOutcome({ outcome: 'attempted', messageType: 'regular', duration: 0 })).toBe(false);
      expect(recordMetric).toHaveBeenCalledTimes(3);
    });

    it('rejects an outcome Twitch never produces and invalid durations', () => {
      for (const call of [
        { outcome: 'confirmed', messageType: 'regular', duration: 1 },
        { outcome: 'attempted', messageType: 'whisper', duration: 0 },
        { outcome: 'attempted', messageType: 'regular', duration: -1 },
        { outcome: 'attempted', messageType: 'regular', duration: NaN },
        { outcome: 'attempted', messageType: 'regular', duration: '1' },
      ]) expect(twitch.recordSendOutcome(call)).toBe(false);
      expect(recordMetric).not.toHaveBeenCalled();
    });

    it('is not affected by a throwing metric sink', () => {
      recordMetric.mockImplementation(() => { throw new Error('exporter down'); });
      expect(twitch.recordSendOutcome({ outcome: 'attempted', messageType: 'regular', duration: 0 })).toBe(false);
    });
  });

  it('does not let a failing tracer or power context change the caller', () => {
    const broken = createTwitchTelemetry({
      tracer: { startSpan: () => { throw new Error('tracer down'); } }, isEnabled: () => true, elapsedNow: () => 0,
      powerAttributes: () => { throw new Error('power down'); },
    });
    expect(broken.recordEventSubState({ reason: 'socket_closed' })).toBe(false);
  });

  it('validates hydrate payloads before reading consent and reads it once for valid calls', () => {
    let consent = true;
    let reads = 0;
    const reporter = createTwitchTelemetry({
      tracer, isEnabled: () => { reads++; return consent; }, elapsedNow: () => clock,
      recordSendOutcome: recordMetric,
    });
    reads = 0;
    expect(reporter.recordHydrateFailure({ broadcasterId: '1', part: 'stv', attempt: 0, exhausted: false })).toBe(false);
    expect(reads).toBe(0);
    reads = 0;
    expect(reporter.recordHydrateFailure({ broadcasterId: '1', part: 'stv', attempt: 1, exhausted: false })).toBe(true);
    expect(reads).toBe(1);
    consent = false;
    reads = 0;
    expect(reporter.recordHydrateFailure({ broadcasterId: '2', part: 'stv', attempt: 1, exhausted: false })).toBe(false);
    expect(reads).toBe(1);
    expect(spans('twitch.room.hydrate_failed')).toHaveLength(1);
  });

  it('keeps the send error vocabulary equal to the Helix drop reasons', () => {
    expect([...HELIX_DROP_REASONS].sort()).toEqual([...DROP_REASONS].sort());
    for (const reason of HELIX_DROP_REASONS) expect(TWITCH_ERROR_TYPES.has(reason)).toBe(true);
    for (const local of ['unauthenticated', 'account_changed', 'room_closed', 'dropped', 'uncertain']) {
      expect(TWITCH_ERROR_TYPES.has(local)).toBe(true);
    }
  });
});
