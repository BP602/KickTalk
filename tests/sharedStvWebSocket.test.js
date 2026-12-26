import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import SharedStvWebSocket from '../utils/services/seventv/sharedStvWebSocket.js';

// Captured before fake timers are installed so polling keeps running on real time.
const realSetTimeout = globalThis.setTimeout;
const settleReal = (ms = 30) => new Promise((resolve) => realSetTimeout(resolve, ms));

async function until(predicate, description, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await settleReal(5);
  }
}

const INVALID_STV_NULL_ID = '00000000000000000000000000';
const ROOM_A = { id: 101, kickId: 501, stvId: 'stv-7', setId: 'set-A' };
const ROOM_B = { id: 102, kickId: 502, stvId: 'stv-8', setId: 'set-B' };
const TWITCH = { id: 'twitch:501', twitchId: ROOM_A.kickId, setId: ROOM_A.setId };
// Delay before each retry after a failed handshake: 1000 * 2^(step - 1), step capped at 5.
const BACKOFF_DELAYS = [1000, 2000, 4000, 8000, 16000, 16000];

const userSub = (stvId) => ({ op: 35, type: 'user.*', condition: { object_id: stvId } });
const emoteSetSub = (setId) => ({ op: 35, type: 'emote_set.*', condition: { object_id: setId } });
const emoteSetUnsub = (setId) => ({ op: 36, type: 'emote_set.*', condition: { object_id: setId } });
const channelFrames = (platform, id, op = 35) => ['cosmetic.*', 'entitlement.*'].map((type) => ({
  op, type, condition: { platform, ctx: 'channel', id: String(id) },
}));
const twitchChannelSubs = channelFrames('TWITCH', TWITCH.twitchId);
const roomSubs = ({ kickId, setId }) => [...channelFrames('KICK', kickId), emoteSetSub(setId)];

// Loopback stand-in for the 7TV EventAPI. Records every client frame per connection.
async function startLoopbackServer() {
  const state = { handshakes: 0, rejectHandshakes: false, sessions: [] };
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info, done) => {
      state.handshakes += 1;
      if (state.rejectHandshakes) done(false, 503, 'Service Unavailable');
      else done(true);
    },
  });
  server.on('connection', (socket) => {
    const session = { socket, frames: [], closed: false };
    state.sessions.push(session);
    socket.on('message', (data) => session.frames.push(JSON.parse(data.toString())));
    socket.on('close', () => { session.closed = true; });
  });
  await once(server, 'listening');
  return {
    state,
    port: server.address().port,
    async stop() {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');

// The module hard-codes wss://events.7tv.io/v3, so the global WebSocket is pointed at the loopback server.
function routeWebSocketTo(port) {
  class LoopbackWebSocket extends WebSocket {
    constructor(url, protocols) {
      super(url.replace('wss://events.7tv.io', `ws://127.0.0.1:${port}`), protocols);
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: LoopbackWebSocket, configurable: true, writable: true });
}

function restoreWebSocket() {
  if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
  else delete globalThis.WebSocket;
}

let harness;
let sockets;

const latestSession = () => harness.state.sessions.at(-1);
const subscribedFrames = () => (latestSession()?.frames ?? [])
  .map(({ op, d }) => ({ op, type: d.type, condition: d.condition }));
const track = (sock) => { sockets.push(sock); return sock; };
const addRoom = (sock, room) => sock.addChatroom(room.id, room.kickId, room.stvId, room.setId);
const addTwitch = (sock) => sock.addChatroom(TWITCH.id, TWITCH.twitchId, '0', TWITCH.setId, 'twitch');
const collect = (target, type) => {
  const details = [];
  target.addEventListener(type, (event) => details.push(event.detail));
  return details;
};
const sendRaw = (payload) => latestSession().socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
const sendDispatch = (type, body) => sendRaw({ op: 0, d: { type, body } });

async function connectAndSubscribe(sock, frameCount) {
  sock.connect();
  await until(() => sock.getConnectionState() === 'connected', 'socket to open');
  // onopen waits one second before it sends subscriptions.
  await vi.advanceTimersByTimeAsync(1000);
  await until(() => subscribedFrames().length >= frameCount, `${frameCount} subscription frames`);
}

async function dropByServer(sock, code, reason) {
  latestSession().socket.close(code, reason);
  await until(() => sock.getConnectionState() === 'disconnected', 'client to notice the drop');
}

beforeEach(async () => {
  harness = await startLoopbackServer();
  routeWebSocketTo(harness.port);
  sockets = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  for (const sock of sockets) sock.close();
  vi.useRealTimers();
  restoreWebSocket();
  await harness.stop();
  vi.restoreAllMocks();
});

describe('SharedStvWebSocket subscriptions', () => {
  it('subscribes user, cosmetic, entitlement and emote-set events for every room once the socket opens', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addRoom(sock, ROOM_B);

    await connectAndSubscribe(sock, 7);

    expect(subscribedFrames()).toEqual([userSub('stv-7'), ...roomSubs(ROOM_A), ...roomSubs(ROOM_B)]);
  });

  it('subscribes a room added while connected without resending existing subscriptions', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    addRoom(sock, ROOM_B);
    await until(() => subscribedFrames().length >= 7, 'room B subscriptions');

    expect(subscribedFrames()).toEqual([userSub('stv-7'), ...roomSubs(ROOM_A), ...roomSubs(ROOM_B)]);
  });

  it('sends nothing new when a connected room is re-added or its emote set is unchanged', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    addRoom(sock, ROOM_A);
    sock.updateChatroom(ROOM_A.id, ROOM_A.kickId, ROOM_A.stvId, ROOM_A.setId);
    // Frames arrive in send order, so room B's frames prove the duplicate calls sent nothing.
    addRoom(sock, ROOM_B);
    await until(() => subscribedFrames().length >= 7, 'room B subscriptions');

    expect(subscribedFrames()).toEqual([userSub('stv-7'), ...roomSubs(ROOM_A), ...roomSubs(ROOM_B)]);
  });

  it('unsubscribes the old emote set and subscribes the new one when a room changes emote set', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    sock.updateChatroom(ROOM_A.id, ROOM_A.kickId, ROOM_A.stvId, 'set-A2');
    await until(() => subscribedFrames().length >= 6, 'emote set change frames');

    expect(subscribedFrames().slice(4)).toEqual([emoteSetUnsub('set-A'), emoteSetSub('set-A2')]);
  });

  it('keeps a shared set subscribed when a Twitch room changes sets and only releases unused sets', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addTwitch(sock);
    await connectAndSubscribe(sock, 6);

    sock.updateChatroom(TWITCH.id, TWITCH.twitchId, '0', 'twitch-only-set', 'twitch');
    await until(() => subscribedFrames().length >= 7, 'Twitch set change');
    sock.removeChatroom(TWITCH.id);
    await until(() => subscribedFrames().length >= 10, 'Twitch channel and set unsubscribe');

    expect(subscribedFrames()).toEqual([
      userSub(ROOM_A.stvId), ...roomSubs(ROOM_A), ...twitchChannelSubs,
      emoteSetSub('twitch-only-set'), emoteSetUnsub('twitch-only-set'), ...channelFrames('TWITCH', TWITCH.twitchId, 36),
    ]);
    const messages = collect(sock, 'message');
    const body = { id: ROOM_A.setId, kind: 1 };
    sendDispatch('emote_set.update', body);
    await until(() => messages.length === 1, 'update after Twitch removal');
    expect(messages).toEqual([{ body, type: 'emote_set.update', chatroomIds: [ROOM_A.id], isPersonalEmoteSet: false }]);
  });

  it('subscribes Twitch channel cosmetics before its emote set is known and dispatches its entitlements', async () => {
    const sock = track(new SharedStvWebSocket());
    sock.addChatroom(TWITCH.id, TWITCH.twitchId, '0', '0', 'twitch');
    await connectAndSubscribe(sock, 2);
    expect(subscribedFrames()).toEqual(twitchChannelSubs);

    const messages = collect(sock, 'message');
    const body = { object: { kind: 'BADGE', ref_id: 'badge-1', user: {
      id: 'stv-alice', connections: [{ platform: 'TWITCH', id: '123', username: 'alice' }],
    } } };
    sendDispatch('entitlement.create', body);
    await until(() => messages.length === 1, 'Twitch entitlement');
    expect(messages).toEqual([{ body, type: 'entitlement.create', chatroomId: null }]);
  });

  it('skips the subscriptions that lack valid 7TV or Kick ids', async () => {
    const sock = track(new SharedStvWebSocket());
    sock.addChatroom(ROOM_A.id, '0', '0', INVALID_STV_NULL_ID);
    addRoom(sock, ROOM_B);

    await connectAndSubscribe(sock, 4);

    expect(subscribedFrames()).toEqual([userSub('stv-8'), ...roomSubs(ROOM_B)]);
  });
});

describe('SharedStvWebSocket reconnection', () => {
  it('re-sends every subscription on the new socket after the server drops the connection', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addRoom(sock, ROOM_B);
    await connectAndSubscribe(sock, 7);

    await dropByServer(sock, 1012, 'restart');
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => harness.state.sessions.length === 2, 'reconnect');
    await until(() => sock.getConnectionState() === 'connected', 'reconnected socket to open');
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => subscribedFrames().length >= 7, 'resubscriptions on the new socket');

    expect(subscribedFrames()).toEqual([userSub('stv-7'), ...roomSubs(ROOM_A), ...roomSubs(ROOM_B)]);
  });

  it('backs off between failed handshakes, doubling from 1s and capping at 16s', async () => {
    harness.state.rejectHandshakes = true;
    const sock = track(new SharedStvWebSocket());
    sock.connect();

    for (const [index, delay] of BACKOFF_DELAYS.entries()) {
      const attempt = index + 1;
      // A retry is only scheduled after the client has processed the rejected handshake.
      await until(() => vi.getTimerCount() > 0, `retry ${attempt} to be scheduled`);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(harness.state.handshakes).toBe(attempt);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => harness.state.handshakes === attempt + 1, `handshake ${attempt + 1}`);
    }
  });

  it('stops reconnecting after an Invalid Payload close when no room has a valid 7TV id', async () => {
    const sock = track(new SharedStvWebSocket());
    sock.addChatroom(ROOM_A.id, ROOM_A.kickId, '0', '0');
    await connectAndSubscribe(sock, 2);

    await dropByServer(sock, 1008, 'Invalid Payload');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sock.getConnectionState()).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reconnects after an Invalid Payload close when a room has a valid 7TV id', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    await dropByServer(sock, 1008, 'Invalid Payload');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1000);

    await until(() => harness.state.sessions.length === 2, 'reconnect');
  });
});

describe('SharedStvWebSocket event routing', () => {
  const recordStvRouteAnomaly = vi.fn();

  beforeEach(() => {
    recordStvRouteAnomaly.mockReset();
    vi.stubGlobal('window', { app: { telemetry: { recordStvRouteAnomaly } } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('routes an emote_set.update to the room whose emote set matches', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addRoom(sock, ROOM_B);
    await connectAndSubscribe(sock, 7);
    const messages = collect(sock, 'message');

    const body = { id: 'set-B', pushed: [], pulled: [], updated: [] };
    sendDispatch('emote_set.update', body);
    await until(() => messages.length === 1, 'routed emote set update');

    expect(messages).toEqual([{ body, type: 'emote_set.update', chatroomIds: [102], isPersonalEmoteSet: false }]);
    expect(recordStvRouteAnomaly).not.toHaveBeenCalled();
  });

  it('flags a personal (kind 3) emote-set update as global with no chatroom', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);
    const messages = collect(sock, 'message');

    const body = { id: 'personal-set', kind: 3, pushed: [], pulled: [], updated: [] };
    sendDispatch('emote_set.update', body);
    await until(() => messages.length === 1, 'personal emote set update');

    expect(messages).toEqual([{ body, type: 'emote_set.update', chatroomIds: [], isPersonalEmoteSet: true }]);
    expect(recordStvRouteAnomaly).not.toHaveBeenCalled();
  });

  it('reports missing identifiers and unmatched sets without changing personal delivery', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);
    const messages = collect(sock, 'message');

    const cases = [
      [{ kind: 3, pushed: [{ name: 'synthetic-emote' }] }, 'missing_identifier', 'personal'],
      [{ id: 'unmatched-id', kind: 2 }, 'unmatched_set', 'non_personal'],
      [{ object_id: 'unmatched-object-id' }, 'unmatched_set', 'unspecified'],
      [{ emote_set_id: 'unmatched-set-id', kind: null }, 'unmatched_set', 'unspecified'],
      [{ id: 'another-unmatched-id', kind: '3' }, 'unmatched_set', 'unknown'],
    ];
    for (const [body] of cases) sendDispatch('emote_set.update', body);
    await until(() => messages.length === cases.length, 'updates dispatched as personal');

    expect(messages).toEqual(cases.map(([body]) => ({
      body, type: 'emote_set.update', chatroomIds: [], isPersonalEmoteSet: true,
    })));
    expect(recordStvRouteAnomaly.mock.calls).toStrictEqual(cases.map(([, result, setKind]) => [
      { result, setKind, matchCount: 0, action: 'dispatch_as_personal' },
    ]));
  });

  it('subscribes a shared Kick and Twitch set once and delivers one event naming every matching room', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addTwitch(sock);
    addRoom(sock, { id: 103, kickId: 503, stvId: 'stv-9', setId: ROOM_A.setId });
    addRoom(sock, ROOM_B);
    await connectAndSubscribe(sock, 11);
    expect(subscribedFrames()).toEqual([
      userSub(ROOM_A.stvId), ...roomSubs(ROOM_A), ...twitchChannelSubs,
      ...roomSubs({ kickId: 503, setId: ROOM_A.setId }).slice(0, 2), ...roomSubs(ROOM_B),
    ]);
    const messages = collect(sock, 'message');

    const body = { id: ROOM_A.setId, kind: 2, pulled: [{ name: 'synthetic-emote' }] };
    sendDispatch('emote_set.update', body);
    await until(() => messages.length === 1, 'shared set update');

    expect(messages).toEqual([{
      body, type: 'emote_set.update', chatroomIds: [ROOM_A.id, TWITCH.id, 103], isPersonalEmoteSet: false,
    }]);
    expect(recordStvRouteAnomaly).not.toHaveBeenCalled();
  });

  it('still delivers anomalous updates if the diagnostic bridge throws or rejects', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);
    const messages = collect(sock, 'message');

    recordStvRouteAnomaly
      .mockImplementationOnce(() => { throw new Error('synthetic bridge failure'); })
      .mockRejectedValueOnce(new Error('synthetic asymmetric rejection'));
    const missing = { kind: 3 };
    const unmatched = { id: 'unmatched-id' };
    sendDispatch('emote_set.update', missing);
    sendDispatch('emote_set.update', unmatched);
    await until(() => messages.length === 2, 'updates delivered despite reporting errors');

    expect(messages).toEqual([
      { body: missing, type: 'emote_set.update', chatroomIds: [], isPersonalEmoteSet: true },
      { body: unmatched, type: 'emote_set.update', chatroomIds: [], isPersonalEmoteSet: true },
    ]);
    expect(recordStvRouteAnomaly).toHaveBeenCalledTimes(2);
  });

  it('delivers cosmetic, entitlement and user events with the original type and no chatroom', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    addRoom(sock, ROOM_B);
    await connectAndSubscribe(sock, 7);
    const messages = collect(sock, 'message');

    const cosmetic = { id: 'cos-1', kind: 'BADGE' };
    const entitlement = { id: 'ent-1', object: { kind: 'BADGE' } };
    const userBody = { id: 'stv-7', username: 'viewer' };
    sendDispatch('cosmetic.create', cosmetic);
    sendDispatch('entitlement.delete', entitlement);
    sendDispatch('user.update', userBody);
    await until(() => messages.length === 3, 'three routed events');

    expect(messages).toEqual([
      { body: cosmetic, type: 'cosmetic.create', chatroomId: null },
      { body: entitlement, type: 'entitlement.delete', chatroomId: null },
      { body: userBody, type: 'user.update', chatroomId: null },
    ]);
    expect(recordStvRouteAnomaly).not.toHaveBeenCalled();
  });

  it('drops malformed, bodiless and unknown-type frames without closing the socket', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);
    const messages = collect(sock, 'message');

    sendRaw('{"op":0');
    sendRaw({ op: 0, d: { type: 'cosmetic.create' } });
    sendDispatch('emote.unknown', { id: 'x' });
    sendDispatch('emote_set.create', { id: 'unmatched-id' });
    sendDispatch('cosmetic.create', { id: 'sentinel' });
    await until(() => messages.length === 1, 'sentinel event');

    expect(messages).toEqual([{ body: { id: 'sentinel' }, type: 'cosmetic.create', chatroomId: null }]);
    expect(recordStvRouteAnomaly).not.toHaveBeenCalled();
    expect(sock.getConnectionState()).toBe('connected');
  });

  it('dispatches one connection-success event listing the rooms once subscriptions are sent', async () => {
    const sock = track(new SharedStvWebSocket());
    const connections = collect(sock, 'connection');
    addRoom(sock, ROOM_A);
    addRoom(sock, ROOM_B);

    await connectAndSubscribe(sock, 7);
    await until(() => connections.length >= 1, 'connection event');

    expect(connections).toEqual([{ type: 'system', content: 'connection-success', chatrooms: [101, 102] }]);
  });
});

describe('SharedStvWebSocket teardown', () => {
  it('close() cancels a scheduled retry and never reconnects', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    await dropByServer(sock, 1012, 'restart');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    sock.close();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sock.getConnectionState()).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removing the last room closes the socket and does not reconnect', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    sock.removeChatroom(ROOM_A.id);
    await until(() => latestSession().closed, 'server to see the socket close');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sock.getChatroomCount()).toBe(0);
    expect(sock.getConnectionState()).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no retry timers pending after repeated last-room close cycles while offline', async () => {
    harness.state.rejectHandshakes = true;
    const sock = track(new SharedStvWebSocket());
    const cycles = 12;

    for (let cycle = 0; cycle < cycles; cycle += 1) {
      const pendingBefore = vi.getTimerCount();
      addRoom(sock, ROOM_A);
      if (cycle === 0) sock.connect();
      await until(() => harness.state.handshakes === cycle + 1, `offline handshake ${cycle + 1}`);
      await until(() => vi.getTimerCount() === pendingBefore + 1, `retry timer ${cycle + 1}`);
      sock.removeChatroom(ROOM_A.id);
    }

    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts backoff from 1s again after the last room closed during offline failures', async () => {
    harness.state.rejectHandshakes = true;
    const sock = track(new SharedStvWebSocket());

    for (let cycle = 0; cycle < 20; cycle += 1) {
      addRoom(sock, ROOM_A);
      if (cycle === 0) sock.connect();
      await until(() => harness.state.handshakes === cycle + 1, `offline handshake ${cycle + 1}`);
      await until(() => vi.getTimerCount() > 0, `retry timer ${cycle + 1}`);
      vi.clearAllTimers();
      sock.removeChatroom(ROOM_A.id);
    }

    addRoom(sock, ROOM_A);
    await until(() => harness.state.handshakes === 21, 'handshake after reopening');
    await until(() => vi.getTimerCount() > 0, 'retry timer after reopening');
    const handshakes = harness.state.handshakes;
    await vi.advanceTimersByTimeAsync(999);
    expect(harness.state.handshakes).toBe(handshakes);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => harness.state.handshakes === handshakes + 1, 'retry 1s after reopening');
  });

  it('does not let a previous lifecycle retry timer reconnect or race a replacement socket', async () => {
    harness.state.rejectHandshakes = true;
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    sock.connect();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await until(() => vi.getTimerCount() > 0, `retry timer ${attempt}`);
      await vi.advanceTimersByTimeAsync(BACKOFF_DELAYS[attempt - 1]);
      await until(() => harness.state.handshakes === attempt + 1, `failed handshake ${attempt + 1}`);
    }
    await until(() => vi.getTimerCount() > 0, 'long retry timer');

    sock.removeChatroom(ROOM_A.id);
    harness.state.rejectHandshakes = false;
    sock.addChatroom(ROOM_B.id, ROOM_B.kickId, ROOM_B.stvId, ROOM_B.setId);
    await until(() => harness.state.sessions.length === 1, 'replacement session');
    await connectAndSubscribe(sock, 4);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.state.sessions).toHaveLength(1);
    expect(sock.getConnectionState()).toBe('connected');
  });

  it('reopens the shared socket when a Twitch room joins after the last room left', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);

    sock.removeChatroom(ROOM_A.id);
    addTwitch(sock);
    await until(() => harness.state.sessions.length === 2, 'new session after the last room left');
    await connectAndSubscribe(sock, 3);

    expect(subscribedFrames()).toEqual([...twitchChannelSubs, emoteSetSub(TWITCH.setId)]);
  });
});

describe('SharedStvWebSocket known bugs', () => {
  // BUG: Both a personal set and an unmatched channel set have no routed rooms, so an unmatched channel set is
  // treated as personal (global) by ChatProvider.handleEmoteSetUpdate.
  // Repro: one room with set 'set-A'; server sends emote_set.update { id: 'set-unknown', kind: 1 }.
  it.fails('does not flag a channel emote-set update that matches no room as personal', async () => {
    const sock = track(new SharedStvWebSocket());
    addRoom(sock, ROOM_A);
    await connectAndSubscribe(sock, 4);
    const messages = collect(sock, 'message');

    sendDispatch('emote_set.update', { id: 'set-unknown', kind: 1, pushed: [], pulled: [], updated: [] });
    await until(() => messages.length === 1, 'emote set update');

    expect(messages[0].isPersonalEmoteSet).toBe(false);
  });
});
