#!/usr/bin/env node
'use strict';

const { KickRealtimeController } = require('../src/main/services/kickRealtime.cjs');

const safeEventName = (value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_\\]{0,199}$/.test(value) ? value : 'unrecognized_event';
function publicationMetadata(event) {
  let payload;
  try { payload = JSON.parse(event.data); } catch { payload = null; }
  const id = payload?.id ?? payload?.message?.id;
  const messageId = /ChatMessageEvent$/.test(event.event) &&
    (typeof id === 'string' || typeof id === 'number') && /^[a-z0-9_-]{1,100}$/i.test(String(id)) ? String(id) : undefined;
  return {
    event: safeEventName(event.event), chatroomId: event.chatroomId, channel: event.channel,
    ...(messageId && { messageId }),
  };
}

// Node clamps setTimeout delays above a signed 32-bit integer to ~1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;
const validTimer = (milliseconds) => Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= MAX_TIMER_MS;

// Only fixed-shape, controller-normalized fields cross into probe output; free-form
// text (close reasons, server messages) and anything token-like never does.
const IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
function diagnosticRecord(record) {
  if (!['transport', 'recovery', 'heartbeat'].includes(record?.kind) || !IDENTIFIER.test(record.state)) return null;
  const diagnostic = { kind: record.kind, state: record.state };
  for (const key of ['chatroomId', 'code', 'episode', 'attempt', 'delayMs']) {
    if (Number.isSafeInteger(record[key])) diagnostic[key] = record[key];
  }
  for (const key of ['reason', 'classification']) {
    if (typeof record[key] === 'string' && IDENTIFIER.test(record[key])) diagnostic[key] = record[key];
  }
  return diagnostic;
}

// Programmatic getSession enables main-owned authenticated diagnostics without
// cookie/JWT CLI flags, environment variables, or credentials in the report.
async function runRealtimeSmoke({ rooms, duration = 300000, retryAfter, getSession, output = (record) => console.log(JSON.stringify(record)), onPublication, ...controllerOptions }) {
  if (!validTimer(duration) || (retryAfter !== undefined && (!validTimer(retryAfter) || retryAfter >= duration))) {
    throw new TypeError('Invalid smoke duration');
  }
  const counts = new Map();
  const messageIds = new Set();
  const heartbeats = { pingsReceived: 0, pongsSent: 0 };
  let nativeCloses = 0;
  const subscriptionFailures = new Map();
  const startedAt = Date.now();
  // Every record carries wall-clock and run-relative time so a saved run shows how
  // long a connection stayed established and how quickly closes followed each other.
  const record = (value) => output({ at: new Date().toISOString(), elapsedMs: Date.now() - startedAt, ...value });
  let publicationError = false;
  let retryTimer;
  let durationTimer;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const controller = new KickRealtimeController({
    ...controllerOptions, getSession,
    telemetry: (event) => {
      if (event.kind === 'subscription') {
        if (event.state === 'connected') subscriptionFailures.delete(event.channel);
        else subscriptionFailures.set(event.channel, { channel: event.channel, reason: event.reason, code: event.code });
        record({ ...event });
        return;
      }
      if (event.kind === 'heartbeat') {
        if (event.state === 'ping_received') heartbeats.pingsReceived++;
        if (event.state === 'pong_sent') heartbeats.pongsSent++;
      }
      if (event.kind === 'transport' && event.state === 'native_close') nativeCloses++;
      const diagnostic = diagnosticRecord(event);
      if (diagnostic) record(diagnostic);
    },
    emit: (event) => {
      if (event.kind === 'state') {
        record(event);
      } else {
        const metadata = publicationMetadata(event);
        const count = (counts.get(metadata.event) || 0) + 1;
        counts.set(metadata.event, count);
        if (metadata.messageId) messageIds.add(metadata.messageId);
        record({ kind: 'publication', ...metadata, count });
        try { onPublication?.(event, metadata); }
        catch { publicationError = true; finish(); }
      }
    },
  });
  const stop = () => finish();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    durationTimer = setTimeout(stop, duration);
    if (retryAfter !== undefined) retryTimer = setTimeout(() => {
      record({ kind: 'controlled_retry' });
      void controller.retry();
    }, retryAfter);
    await controller.setRooms(rooms);
    await finished;
    if (publicationError) throw new Error('realtime_diagnostic_output_failed');
    const snapshot = controller.getSnapshot();
    // Success needs every requested subscription acknowledged now, not merely
    // primary-ready rooms: a withheld secondary channel is a pending subscription.
    const subscriptionStates = controller.getSubscriptionSnapshot();
    const pendingSubscriptions = subscriptionStates.filter((entry) => entry.state === 'pending').map((entry) => entry.channel).sort();
    const summary = {
      kind: 'summary', rooms: snapshot,
      subscriptions: subscriptionStates.filter((entry) => entry.state === 'connected').map((entry) => entry.channel).sort(),
      pendingSubscriptions,
      elapsedMs: Date.now() - startedAt,
      subscriptionFailures: [...subscriptionFailures.values()],
      eventCounts: Object.fromEntries(counts), uniqueMessageIds: messageIds.size,
      heartbeats: { ...heartbeats }, nativeCloses,
      connected: snapshot.length === rooms.length && snapshot.every((room) => room.state === 'connected') && !pendingSubscriptions.length,
    };
    record(summary);
    return summary;
  } finally {
    clearTimeout(durationTimer);
    clearTimeout(retryTimer);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    controller.close();
  }
}

function parseArguments(args) {
  const rooms = [];
  let duration = 300000;
  let retryAfter;
  let help = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--help') { help = true; continue; }
    if (arg === '--room') {
      const value = args[++index];
      if (!/^\d+:\d+(?::\d+)?$/.test(value || '')) throw new TypeError('Room must be chatroomId:channelId[:livestreamId]');
      const [chatroomId, channelId, livestreamId] = value.split(':').map(Number);
      rooms.push({ chatroomId, channelId, ...(livestreamId !== undefined && { livestreamId }) });
    } else if (arg === '--duration' || arg === '--retry-after') {
      const value = Number(args[++index]);
      const milliseconds = value * 1000;
      if (!validTimer(milliseconds)) throw new TypeError('Duration must be positive seconds no greater than 2147483');
      if (arg === '--duration') duration = milliseconds;
      else retryAfter = milliseconds;
    } else throw new TypeError('Unknown realtime smoke argument');
  }
  return { rooms, duration, retryAfter, help };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help || !options.rooms.length) {
    console.log('Usage: node scripts/realtime-smoke.cjs --room chatroomId:channelId[:livestreamId] [--room ...] [--duration seconds] [--retry-after seconds]');
    console.log('Receives only. Prints timestamped connection, subscription, recovery, heartbeat, close-code and publication metadata (event names, message IDs, counts); never sends chat or prints credentials/content.');
    if (!options.help) process.exitCode = 1;
    return;
  }
  const summary = await runRealtimeSmoke(options);
  if (!summary.connected || summary.subscriptionFailures.length) process.exitCode = 1;
}

if (require.main === module) main().catch(() => {
  console.error('Realtime smoke failed: invalid arguments or diagnostic setup');
  process.exitCode = 1;
});

module.exports = { runRealtimeSmoke, publicationMetadata, parseArguments };
