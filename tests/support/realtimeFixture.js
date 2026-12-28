import { afterEach, beforeEach, expect } from 'vitest';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import WebSocket, { WebSocketServer } from 'ws';
import { metrics as otelMetrics, SpanStatusCode } from '@opentelemetry/api';
import { MeterProvider, MetricReader, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

class CollectingMetricReader extends MetricReader {
  constructor() { super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE }); }
  async onForceFlush() {}
  async onShutdown() {}
}
const metricReader = new CollectingMetricReader();
otelMetrics.setGlobalMeterProvider(new MeterProvider({ readers: [metricReader] }));
async function metricPoints(name) {
  const { resourceMetrics } = await metricReader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics)
    .find((metric) => metric.descriptor.name === name)?.dataPoints ?? [];
}

const { KickRealtimeController } = createRequire(import.meta.url)('../../src/main/services/kickRealtime.cjs');
const { createKickRealtimeTelemetry } = createRequire(import.meta.url)('../../src/main/services/kickRealtimeTelemetry.cjs');
const { MetricsHelper } = createRequire(import.meta.url)('../../src/telemetry/metrics.js');
const { runRealtimeSmoke, parseArguments } = createRequire(import.meta.url)('../../scripts/realtime-smoke.cjs');
const spanExporter = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })] });
const telemetry = { enabled: true };
const recordTelemetry = createKickRealtimeTelemetry({
  tracer: tracerProvider.getTracer('realtime-test'), isEnabled: () => telemetry.enabled,
});
async function metricTotal(name) {
  return (await metricPoints(name)).reduce((sum, point) => sum + point.value, 0);
}

const ROOM_A = { chatroomId: 101, channelId: 501, streamerName: 'fixture-a' };
const ROOM_B = { chatroomId: 102, channelId: 501, streamerName: 'fixture-b' };
const PRIMARY_A = 'chatrooms.101.v2';
const PRIMARY_B = 'chatrooms.102.v2';
const AUTH_PATH = '/api/v1/realtime/auth/connection';
const CHANNEL_AUTH_PATH = '/api/v1/realtime/auth/channel';
const MESSAGE_EVENT = 'App\\Events\\ChatMessageEvent';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function until(predicate, description, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await sleep(5);
  }
}

function trackUnhandledRejections() {
  const reasons = [];
  const listener = (reason) => reasons.push(reason);
  process.on('unhandledRejection', listener);
  return {
    reasons,
    stop: () => process.off('unhandledRejection', listener),
  };
}

function publicChannels(room) {
  return [
    `channel_${room.channelId}`,
    `channel.${room.channelId}`,
    `chatroom_${room.chatroomId}`,
    `chatrooms.${room.chatroomId}`,
    `chatrooms.${room.chatroomId}.v2`,
  ];
}

// The fixture speaks Centrifugo JSON protocol over actual loopback HTTP/WS.
// It never echoes a client publication: tests inject independent server pushes.
async function createFixture() {
  const requests = [];
  const connections = [];
  const errors = [];
  const holds = [];
  const scheduled = new Set();
  const heldChannels = new Set();
  const heldSubRefreshChannels = new Set();
  const subscribeErrors = new Map();
  const channelAuthStatuses = new Map();
  const channelTokens = new Map();
  const connectionTokens = [];
  const subscriptionTtls = new Map();
  const options = { authStatus: 200, discoveryStatus: 200, ttl: null, ping: 0, holdConnect: false };
  let httpHandler = null;
  let subscribeHandler = null;
  let connectError = null;
  let holdRefresh = false;
  let baseUrl;

  const http = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const entry = {
        path: new URL(request.url, baseUrl).pathname,
        method: request.method,
        headers: request.headers,
        body: text ? JSON.parse(text) : null,
      };
      requests.push(entry);
      const hold = holds.find((candidate) => !candidate.claimed && candidate.path === entry.path
        && (!candidate.channel || entry.body?.channel === candidate.channel));
      if (hold) {
        hold.claimed = true;
        hold.reached.resolve(entry);
        await hold.released.promise;
      }
      let result = httpHandler ? await httpHandler(entry) : undefined;
      if (!result && entry.path === AUTH_PATH) {
        const number = requests.filter((candidate) => candidate.path === AUTH_PATH).length;
        if (options.authStatus === 200) {
          const token = `fixture-token-${number}`;
          connectionTokens.push(token);
          result = { status: 200, body: { data: { token } } };
        } else {
          result = { status: options.authStatus, body: { error: 'fixture-private-response-marker' } };
        }
      }
      if (!result && entry.path === CHANNEL_AUTH_PATH) {
        const channel = entry.body?.channel;
        const status = typeof channel === 'string' ? (channelAuthStatuses.get(channel) ?? 200) : 400;
        if (status === 200) {
          const issued = channelTokens.get(channel) ?? [];
          const token = `fixture-channel-jwt-${issued.length + 1}-${channel.replace(/[^a-z0-9]+/gi, '-')}`;
          issued.push(token);
          channelTokens.set(channel, issued);
          result = { status: 200, body: { data: { token } } };
        } else {
          result = { status, body: { error: 'fixture-private-response-marker' } };
        }
      }
      if (!result && (entry.path === '/api/v1/realtime/connection'
        || /^\/api\/v1\/realtime\/channels\/\d+\/chat\/connection$/.test(entry.path))) {
        result = options.discoveryStatus === 200
          ? {
            status: 200,
            body: { data: { mode: 'websocket', connections: [{ provider: 'centrifugo', credentials: { url: `${baseUrl.replace('http:', 'ws:')}/connection/websocket` } }] } },
          }
          : { status: options.discoveryStatus, body: { error: 'fixture-private-response-marker' } };
      }
      if (!result) {
        errors.push(`Unexpected HTTP route: ${entry.method} ${entry.path}`);
        result = { status: 404, body: { error: 'unknown fixture route' } };
      }
      if (!response.destroyed) {
        response.writeHead(result.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result.body));
      }
    } catch (error) {
      if (!request.destroyed) {
        errors.push(`Fixture HTTP handler failed: ${error.message}`);
        response.writeHead(500);
        response.end();
      }
    }
  });
  const ws = new WebSocketServer({ server: http, path: '/connection/websocket' });

  function send(connection, value) {
    if (connection.socket.readyState === WebSocket.OPEN) connection.socket.send(JSON.stringify(value));
  }

  function hasExpectedPrivateToken(channel, token) {
    return !channel.startsWith('private-') || token === channelTokens.get(channel)?.at(-1);
  }

  function acknowledge(connection, command) {
    const channel = command.subscribe.channel;
    connection.pending.delete(channel);
    connection.subscriptions.add(channel);
    const ttl = subscriptionTtls.get(channel);
    send(connection, { id: command.id, subscribe: ttl ? { expires: true, ttl } : {} });
  }

  function acknowledgeRefresh(connection, command) {
    send(connection, { id: command.id, refresh: { expires: true, ttl: 30 } });
  }

  function acknowledgeConnection(connection, command) {
    send(connection, { id: command.id, connect: {
      client: `fixture-client-${connections.length}`, version: '6.9.7',
      ping: options.ping, pong: true,
      ...(options.ttl === null ? {} : { expires: true, ttl: options.ttl }),
    } });
  }

  ws.on('connection', (socket) => {
    const connection = {
      socket,
      commands: [],
      pending: new Map(),
      pendingRefreshes: [],
      pendingSubRefreshes: [],
      subscriptions: new Set(),
      pongs: 0,
      closed: false,
    };
    connections.push(connection);
    socket.on('error', () => {});
    socket.on('close', () => { connection.closed = true; });
    socket.on('message', (bytes) => {
      try {
        for (const text of bytes.toString('utf8').split('\n').filter(Boolean)) {
          const command = JSON.parse(text);
          if (Object.keys(command).length === 0) {
            connection.pongs += 1;
            continue;
          }
          connection.commands.push(command);
          if (command.connect) {
            const refusal = typeof connectError === 'function' ? connectError(command.connect) : connectError;
            if (refusal) {
              send(connection, { id: command.id, error: refusal });
            } else if (options.holdConnect) {
              connection.pendingConnect = command;
            } else {
              acknowledgeConnection(connection, command);
            }
          } else if (command.subscribe) {
            const channel = command.subscribe.channel;
            if (subscribeHandler?.(connection, command) === false) continue;
            if (subscribeErrors.has(channel)) {
              send(connection, { id: command.id, error: subscribeErrors.get(channel) });
            } else if (heldChannels.has(channel)) {
              connection.pending.set(channel, command);
            } else if (!hasExpectedPrivateToken(channel, command.subscribe.token)) {
              send(connection, { id: command.id, error: { code: 103, message: 'missing expected private subscription token' } });
            } else {
              acknowledge(connection, command);
            }
          } else if (command.unsubscribe) {
            connection.subscriptions.delete(command.unsubscribe.channel);
            send(connection, { id: command.id, unsubscribe: {} });
          } else if (command.refresh) {
            if (holdRefresh) connection.pendingRefreshes.push(command);
            else acknowledgeRefresh(connection, command);
          } else if (command.sub_refresh) {
            if (!hasExpectedPrivateToken(command.sub_refresh.channel, command.sub_refresh.token)) {
              send(connection, { id: command.id, error: { code: 103, message: 'missing expected private subscription token' } });
            } else if (heldSubRefreshChannels.has(command.sub_refresh.channel)) {
              connection.pendingSubRefreshes.push(command);
            } else {
              send(connection, { id: command.id, sub_refresh: { expires: true, ttl: 30 } });
            }
          } else {
            errors.push(`Unexpected Centrifugo command: ${Object.keys(command).join(',')}`);
          }
        }
      } catch (error) {
        errors.push(`Fixture WS handler failed: ${error.message}`);
      }
    });
  });
  ws.on('error', (error) => errors.push(`Fixture WS server failed: ${error.message}`));
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${http.address().port}`;

  async function fetchImpl(input, init) {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (target.origin !== baseUrl) {
      errors.push('Controller attempted non-fixture HTTP traffic');
      throw new Error('Only fixture loopback HTTP is permitted');
    }
    return globalThis.fetch(input, init);
  }

  class FixtureWebSocket extends WebSocket {
    constructor(address, ...arguments_) {
      const target = new URL(address);
      if (target.origin !== baseUrl.replace('http:', 'ws:') || target.pathname !== '/connection/websocket') {
        errors.push('Controller attempted non-fixture WebSocket traffic');
        throw new Error('Only fixture loopback WebSocket is permitted');
      }
      super(address, ...arguments_);
    }
  }

  return {
    baseUrl,
    fetchImpl,
    WebSocketImpl: FixtureWebSocket,
    options,
    requests,
    connections,
    errors,
    heldChannels,
    subscribeErrors,
    channelAuthStatuses,
    channelTokens,
    connectionTokens,
    subscriptionTtls,
    heldSubRefreshChannels,
    set httpHandler(handler) { httpHandler = handler; },
    set subscribeHandler(handler) { subscribeHandler = handler; },
    set connectError(error) { connectError = error; },
    set holdRefresh(value) { holdRefresh = value; },
    releaseGateway() {
      options.holdConnect = false;
      for (const connection of connections) {
        if (connection.pendingConnect) acknowledgeConnection(connection, connection.pendingConnect);
        connection.pendingConnect = null;
      }
    },
    authRequests: () => requests.filter((entry) => entry.path === AUTH_PATH),
    channelAuthRequests: (channel) => requests.filter((entry) => entry.path === CHANNEL_AUTH_PATH
      && (channel === undefined || entry.body?.channel === channel)),
    latestChannelToken: (channel) => channelTokens.get(channel)?.at(-1),
    commands: (type) => connections.flatMap((connection) => connection.commands.filter((command) => command[type])),
    holdNextRequest(path, channel) {
      const hold = { path, channel, claimed: false, reached: deferred(), released: deferred() };
      holds.push(hold);
      return { reached: hold.reached.promise, release: () => hold.released.resolve() };
    },
    holdNextChannelAuth(channel) {
      return this.holdNextRequest(CHANNEL_AUTH_PATH, channel);
    },
    pendingRefreshes: () => connections.flatMap((connection) => connection.pendingRefreshes),
    pendingSubRefreshes: (channel) => connections.flatMap((connection) => connection.pendingSubRefreshes)
      .filter((command) => command.sub_refresh.channel === channel),
    releaseSubRefresh(channel, result) {
      for (const connection of connections) {
        const pending = connection.pendingSubRefreshes.filter((command) => command.sub_refresh.channel === channel);
        connection.pendingSubRefreshes = connection.pendingSubRefreshes.filter((command) => command.sub_refresh.channel !== channel);
        for (const command of pending) send(connection, { id: command.id, ...result });
      }
    },
    releaseRefreshes() {
      holdRefresh = false;
      for (const connection of connections) {
        for (const command of connection.pendingRefreshes.splice(0)) acknowledgeRefresh(connection, command);
      }
    },
    releaseSubscription(channel) {
      heldChannels.delete(channel);
      for (const connection of connections) {
        const command = connection.pending.get(channel);
        if (command) acknowledge(connection, command);
      }
    },
    publish(channel, event, data, target) {
      for (const connection of target ? [target] : connections) {
        if (target || connection.subscriptions.has(channel)) {
          send(connection, { push: { channel, pub: { data: { event, data: JSON.stringify(data) } } } });
        }
      }
    },
    ping(connection = connections.at(-1)) { send(connection, {}); },
    disconnect(connection, code = 3001, reason = 'fixture recoverable disconnect') {
      send(connection, { push: { disconnect: { code, reason, reconnect: code < 3500 } } });
    },
    closeSocket(connection, code = 1001, reason = '') {
      if (connection.socket.readyState === WebSocket.OPEN) connection.socket.close(code, reason);
    },
    later(callback, milliseconds = 5) {
      const timer = setTimeout(() => { scheduled.delete(timer); callback(); }, milliseconds);
      scheduled.add(timer);
    },
    async close() {
      for (const hold of holds) hold.released.resolve();
      for (const timer of scheduled) clearTimeout(timer);
      for (const connection of connections) connection.pendingRefreshes.length = 0;
      for (const connection of connections) connection.socket.terminate();
      await new Promise((resolve) => ws.close(resolve));
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

// Shared by the controller suites: one fixture and one controller per test. Tests read the
// live values through `ctx`, because each beforeEach replaces them.
export function setupControllerSuite() {
  const ctx = { fixture: null, controller: null, events: [], session: null };

  beforeEach(async () => {
    ctx.fixture = await createFixture();
    ctx.events = [];
    ctx.session = {};
    telemetry.enabled = true;
    spanExporter.reset();
    ctx.controller = new KickRealtimeController({
      fetchImpl: ctx.fixture.fetchImpl,
      WebSocketImpl: ctx.fixture.WebSocketImpl,
      apiBaseUrl: ctx.fixture.baseUrl,
      getSession: async () => ctx.session,
      emit: (event) => ctx.events.push(event),
      telemetry: recordTelemetry,
      maxAttempts: 3,
      minReconnectDelay: 10,
      maxReconnectDelay: 20,
    });
  });

  afterEach(async () => {
    try {
      await ctx.controller?.close();
    } finally {
      await ctx.fixture?.close();
    }
    expect(ctx.fixture?.errors ?? []).toEqual([]);
  });

  const stateEvents = (roomId) => ctx.events.filter((event) => event.kind === 'state' && event.chatroomId === roomId);
  const publications = (roomId) => ctx.events.filter((event) => event.kind === 'publication' && event.chatroomId === roomId);
  const latestState = (roomId) => stateEvents(roomId).at(-1);
  const waitConnected = async (roomId) => until(() => latestState(roomId)?.state === 'connected', `room ${roomId} primary readiness`);

  return { ctx, stateEvents, publications, latestState, waitConnected };
}

export {
  KickRealtimeController, MetricsHelper, PRIMARY_A, PRIMARY_B, ROOM_A, ROOM_B, MESSAGE_EVENT, AUTH_PATH, CHANNEL_AUTH_PATH,
  createFixture, deferred, metricPoints, metricTotal, parseArguments, publicChannels, recordTelemetry, runRealtimeSmoke,
  SpanStatusCode, sleep, spanExporter, telemetry, trackUnhandledRejections, until,
};
