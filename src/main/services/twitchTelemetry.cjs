'use strict';

const { performance } = require('node:perf_hooks');
const { trace } = require('@opentelemetry/api');

// Twitch diagnostics: failures and once-per-user-action transitions only. Broadcaster (channel) IDs are the
// only identifiers exported. The signed-in account, chatters, message text and IDs, tokens, OAuth values,
// URLs, headers and raw error text never reach an attribute: callers pass codes, integers and booleans, and
// every value is checked against a fixed enum or range here.

const PLATFORM = 'twitch';
const BROADCASTER_ID = /^[1-9]\d{0,19}$/;
const REPEAT_MS = 60_000;
const MAX_COUNT = 1_000_000;
const MAX_ELAPSED_MS = 2_147_483_647;

// Per-session span caps per event, with the 60 s per-(event, reason, room) repeat window, keep a user-day
// of Twitch diagnostics far below 100 spans.
const SPAN_LIMITS = {
  'twitch.eventsub.state': 25,
  'twitch.send.failed': 15,
  'twitch.auth.state': 10,
  'twitch.streams_poll': 6,
  'twitch.history.gap_fill': 10,
  'twitch.rooms.released': 6,
  'twitch.rooms.restored': 6,
  'twitch.room.hydrate_failed': 15,
};

const SOCKET_REASONS = new Set([
  'welcome_timeout', 'keepalive_timeout', 'socket_error', 'socket_closed', 'bad_reconnect_url', 'ws_construct_failed',
]);
const ROOM_REASONS = new Set(['subscription_revoked', 'subscription_failed', 'subscription_limit', 'room_limit']);
const AUTH_PHASES = new Set(['login', 'validate', 'refresh', 'upgrade']);
const AUTH_OUTCOMES = new Set([
  'ok', 'network', 'session_expired', 'revoked', 'client_mismatch', 'account_mismatch', 'scope_missing',
  'not_signed_in', 'exchange_failed', 'authorization_failed', 'denied', 'timeout', 'port_in_use', 'listen_failed',
  'browser_failed', 'not_configured', 'elevated_scope_missing', 'moderation_scope_missing',
]);
const STREAM_POLL_STATES = new Set(['failed', 'recovered']);
const HISTORY_OUTCOMES = new Set([
  'restored', 'incomplete', 'truncated', 'timeout', 'network', 'channel_ignored', 'unavailable', 'rejected',
  'invalid_response', 'other',
]);
// Outcomes that mean the gap could not be filled at all; a partial fill is reported but is not an error.
const HISTORY_FAILURES = new Set(['timeout', 'network', 'channel_ignored', 'unavailable', 'rejected', 'invalid_response', 'other']);
const RELEASE_REASONS = new Set(['renderer_gone', 'renderer_destroyed', 'navigation']);
const HYDRATE_PARTS = new Set(['resolve', 'history', 'badges', 'stv']);
const SEND_KINDS = new Set(['regular', 'reply']);
const SEND_OUTCOMES = new Set(['attempted', 'api_accepted', 'rejected']);
// Documented Send Chat Message drop codes, mirrored from services/twitch/helix.js (a test keeps them equal).
const DROP_REASONS = [
  'msg_bad_characters', 'msg_banned', 'msg_channel_blocked', 'msg_channel_suspended', 'msg_duplicate',
  'msg_emoteonly', 'msg_followersonly', 'msg_followersonly_followed', 'msg_followersonly_zero', 'msg_r9k',
  'msg_ratelimit', 'msg_rejected_mandatory', 'msg_requires_verified_phone_number', 'msg_slowmode', 'msg_subsonly',
  'msg_suspended', 'msg_timedout', 'msg_verified_email',
];
// Why a send, poll or hydrate request failed: a drop reason, a Helix/IPC code or a local refusal. Anything
// else is `other`, so a stray string can never become a label or attribute value.
const ERROR_TYPES = new Set([
  ...DROP_REASONS, 'dropped', 'uncertain', 'unauthenticated', 'account_changed', 'room_closed', 'forbidden',
  'not_found', 'timeout', 'conflict', 'rate_limited', 'invalid_request', 'invalid_response', 'network',
  'unavailable', 'rejected', 'too_long', 'empty', 'twitch_failed', 'disabled', 'channel_ignored', 'other',
]);
const UNCERTAIN_REASONS = new Set(['timeout', 'network', 'invalid_response', 'unavailable']);

const pick = (set, value, fallback) => (set.has(value) ? value : fallback);
const errorType = (value) => pick(ERROR_TYPES, value, 'other');
const count = (value, max = MAX_COUNT) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const httpStatus = (status) => Number.isInteger(status) && status >= 100 && status <= 599;
const roomId = (broadcasterId) => (typeof broadcasterId === 'string' && BROADCASTER_ID.test(broadcasterId)
  ? `twitch:${broadcasterId}` : undefined);

function createTwitchTelemetry(options = {}) {
  const tracer = options.tracer || trace.getTracer('kicktalk.twitch');
  const isEnabled = options.isEnabled || (() => true);
  const elapsedNow = options.elapsedNow || (() => performance.now());
  const recordMetric = options.recordSendOutcome;
  const lastReports = new Map();
  const reports = new Map();
  // Tracking never depends on consent; export does.
  let release = null;

  const power = () => {
    try { return options.powerAttributes?.() ?? {}; } catch { return {}; }
  };

  const emit = (name, attributes, failed) => {
    try {
      const span = tracer.startSpan(name, { attributes: {
        ...power(), ...attributes, 'chat.platform': PLATFORM,
        ...(options.sessionId ? { 'app.session.id': options.sessionId } : {}),
      } });
      if (failed) span.setStatus({ code: 2, message: name }); // ERROR
      span.end();
      return true;
    } catch {
      // A diagnostic failure must not change transport, auth, send or window behavior.
      return false;
    }
  };

  // Consent, per-event cap and per-(event, reason, room) repeat window, shared by every span.
  // `enabled` lets a synchronous caller that already checked consent avoid a second store read.
  const report = (name, reason, room, attributes, failed = false, enabled) => {
    const consented = enabled === undefined ? isEnabled() : enabled;
    if (!consented) return false;
    const total = reports.get(name) ?? 0;
    if (total >= SPAN_LIMITS[name]) return false;
    const key = `${name}:${reason}:${room ?? ''}`;
    const at = elapsedNow();
    const previous = lastReports.get(key);
    if (previous !== undefined && at - previous < REPEAT_MS) return false;
    if (!emit(name, { ...(room === undefined ? {} : { 'chatroom.id': room }), ...attributes }, failed)) return false;
    lastReports.set(key, at);
    reports.set(name, total + 1);
    return true;
  };

  const ints = (attributes, entries) => {
    for (const [key, value] of entries) if (count(value)) attributes[key] = value;
  };

  const recordEventSubState = ({ reason, broadcasterId, status, shards, rooms, shardRooms, attempt } = {}) => {
    const socket = SOCKET_REASONS.has(reason);
    if (!socket && !ROOM_REASONS.has(reason)) return false;
    const room = socket ? undefined : roomId(broadcasterId);
    const state = socket ? 'reconnecting' : reason === 'subscription_revoked' ? 'revoked' : 'failed';
    const attributes = { 'twitch.eventsub.state': state, 'twitch.eventsub.reason': reason };
    if (state !== 'reconnecting') attributes['error.type'] = reason;
    if (reason === 'subscription_failed' && httpStatus(status)) attributes['http.response.status_code'] = status;
    ints(attributes, [
      ['twitch.eventsub.shards', shards], ['twitch.eventsub.rooms', rooms],
      ['twitch.eventsub.shard_rooms', shardRooms], ['twitch.eventsub.attempt', attempt],
    ]);
    return report('twitch.eventsub.state', reason, room, attributes, state !== 'reconnecting');
  };

  const recordSendFailed = ({ broadcasterId, errorType: type, kind, uncertainReason } = {}) => {
    if (!SEND_KINDS.has(kind)) return false;
    const attributes = { 'error.type': errorType(type), 'send.kind': kind };
    if (attributes['error.type'] === 'uncertain') {
      attributes['send.uncertain_reason'] = pick(UNCERTAIN_REASONS, uncertainReason, 'other');
    }
    return report('twitch.send.failed', `${attributes['error.type']}:${kind}`, roomId(broadcasterId), attributes, true);
  };

  // Send lifecycle counter shared with Kick, labelled platform=twitch. Consent is checked here, like for spans.
  const recordSendOutcome = ({ outcome, messageType, duration, cause } = {}) => {
    if (!isEnabled() || !recordMetric || !SEND_OUTCOMES.has(outcome) || !SEND_KINDS.has(messageType) ||
        typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) return false;
    try {
      recordMetric({
        outcome, messageType, duration, platform: PLATFORM, ...(cause === undefined ? {} : { cause: errorType(cause) }),
      });
      return true;
    } catch {
      return false;
    }
  };

  const recordAuthState = ({ phase, outcome, status, recovered } = {}) => {
    if (!AUTH_PHASES.has(phase)) return false;
    const result = pick(AUTH_OUTCOMES, outcome, 'other');
    const failed = result !== 'ok';
    const attributes = { 'twitch.auth.phase': phase, 'twitch.auth.outcome': result };
    if (failed) attributes['error.type'] = result;
    if (recovered === true) attributes['twitch.auth.recovered'] = true;
    if (httpStatus(status)) attributes['http.response.status_code'] = status;
    return report('twitch.auth.state', `${phase}:${result}`, undefined, attributes, failed);
  };

  const recordStreamsPoll = ({ state, errorType: type, consecutiveFailures, rooms } = {}) => {
    if (!STREAM_POLL_STATES.has(state)) return false;
    const attributes = { 'twitch.streams_poll.state': state };
    if (state === 'failed') attributes['error.type'] = errorType(type);
    ints(attributes, [['twitch.streams_poll.consecutive_failures', consecutiveFailures], ['twitch.streams_poll.rooms', rooms]]);
    return report('twitch.streams_poll', state, undefined, attributes, state === 'failed');
  };

  const recordHistoryGapFill = ({ broadcasterId, outcome: raw, restoredCount, gapMs } = {}) => {
    if (typeof raw !== 'string') return false;
    const outcome = pick(HISTORY_OUTCOMES, raw, 'other');
    const failed = HISTORY_FAILURES.has(outcome);
    const attributes = { 'twitch.history.outcome': outcome };
    if (failed) attributes['error.type'] = outcome;
    if (count(restoredCount)) attributes['twitch.history.restored_count'] = restoredCount;
    if (count(gapMs, MAX_ELAPSED_MS)) attributes['twitch.history.gap_ms'] = gapMs;
    return report('twitch.history.gap_fill', outcome, roomId(broadcasterId), attributes, failed);
  };

  const recordRoomsReleased = ({ reason, rooms } = {}) => {
    if (!RELEASE_REASONS.has(reason) || !count(rooms) || rooms === 0) return false;
    release = { at: elapsedNow() };
    return report('twitch.rooms.released', reason, undefined, { 'twitch.rooms.reason': reason, 'twitch.rooms.count': rooms });
  };

  // The next non-empty room list after a release; later lists have nothing to restore.
  const recordRoomsRestored = ({ rooms } = {}) => {
    if (!release || !count(rooms) || rooms === 0) return false;
    const restoreMs = Math.min(Math.max(0, Math.round(elapsedNow() - release.at)), MAX_ELAPSED_MS);
    release = null;
    return report('twitch.rooms.restored', 'restored', undefined, {
      'twitch.rooms.count': rooms, 'twitch.rooms.restore_ms': restoreMs,
    });
  };

  // Payload comes from the renderer, so each field is checked and unknown error codes become `other`.
  const recordHydrateFailure = (payload, enabled) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const { broadcasterId, part, attempt, exhausted, errorType: type } = payload;
    const room = roomId(broadcasterId);
    if (room === undefined || !HYDRATE_PARTS.has(part) || !Number.isSafeInteger(attempt) || attempt < 1 ||
        attempt > 1000 || typeof exhausted !== 'boolean') return false;
    return report('twitch.room.hydrate_failed', `${part}:${exhausted}`, room, {
      'twitch.hydrate.part': part, 'twitch.hydrate.attempt': attempt, 'twitch.hydrate.exhausted': exhausted,
      'error.type': errorType(type),
    }, true, enabled);
  };

  return {
    recordEventSubState,
    recordSendFailed,
    recordSendOutcome,
    recordAuthState,
    recordStreamsPoll,
    recordHistoryGapFill,
    recordRoomsReleased,
    recordRoomsRestored,
    recordHydrateFailure,
  };
}

module.exports = { createTwitchTelemetry, TWITCH_ERROR_TYPES: ERROR_TYPES, DROP_REASONS };
