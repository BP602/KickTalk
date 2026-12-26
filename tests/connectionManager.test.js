import { trace } from '@opentelemetry/api';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '../utils/services/connectionManager.js';

if (typeof globalThis.CustomEvent !== 'function') {
  globalThis.CustomEvent = class CustomEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.detail = init.detail;
    }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const room = (id, channel7TVEmotes = []) => ({
  id,
  channel7TVEmotes,
  streamerData: {
    id: 500 + id,
    user_id: 1000 + id,
    slug: `streamer-${id}`,
    user: { username: `streamer-${id}` },
  },
});

const channelEmotes = (id) => [{
  type: 'channel',
  user: { id: `stv-user-${id}` },
  setInfo: { id: `stv-set-${id}` },
  emotes: [{ id: `emote-${id}`, name: `ChannelEmote${id}` }],
}];

// The only transport replacement is the browser's public WebSocket boundary.
// All subscriptions, message decoding and room routing use SharedStvWebSocket.
class SocketFixture {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = SocketFixture.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
    SocketFixture.instances.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  open() {
    this.readyState = SocketFixture.OPEN;
    return this.onopen?.();
  }

  receive(type, body) {
    this.onmessage?.({ data: JSON.stringify({ op: 0, d: { type, body } }) });
  }

  close() {
    this.readyState = SocketFixture.CLOSED;
    this.onclose?.({ code: 1000, reason: '', wasClean: true });
  }
}

function createApp() {
  const realtime = {
    onEvent: vi.fn(() => () => {}),
    setRooms: vi.fn(async () => []),
  };
  return {
    kick: {
      realtime,
      initialLoad: {
        begin7tvGlobalEmoteScope: vi.fn(() => 7),
        end7tvGlobalEmoteScope: vi.fn(),
        channelEmotes: vi.fn(async (slug) => ({ ok: true, value: [{ name: `KickEmote-${slug}` }] })),
        channel7tvEmotes: vi.fn(async (userId) => ({ ok: true, value: channelEmotes(userId - 1000) })),
        messages: vi.fn(async () => ({ ok: true, value: { data: { data: { messages: [{ id: 'initial-message' }] } } } })),
        chatroomInfo: vi.fn(async (slug) => ({ ok: true, value: { chatroom: { slug } } })),
        selfChatroomInfo: vi.fn(async () => ({ ok: true, value: { data: { is_subscribed: false } } })),
        pollInfo: vi.fn(async () => ({ ok: true, value: { data: { status: { code: 404 } } } })),
      },
    },
  };
}

let manager;
let app;
let callbacks;
let events;

beforeEach(() => {
  vi.useFakeTimers();
  SocketFixture.instances = [];
  vi.stubGlobal('WebSocket', SocketFixture);
  app = createApp();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { app }));
  callbacks = {
    setKickEmotes: vi.fn(),
    updateChannel7TVEmotes: vi.fn(),
    addInitialChatroomMessages: vi.fn(),
    setInitialChatroomInfo: vi.fn(),
    setUserChatroomInfo: vi.fn(),
    handlePollDelete: vi.fn(),
  };
  events = [];
  manager = new ConnectionManager();
});

afterEach(() => {
  manager.cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function initialize(rooms) {
  await manager.initializeConnections(rooms, {
    onStvMessage: (event) => events.push(event.detail),
  }, callbacks);
  const socket = SocketFixture.instances[0];
  const opening = socket.open();
  await vi.advanceTimersByTimeAsync(1000);
  await opening;
  return socket;
}

function expectChannelEvent(socket, id) {
  const body = { id: `stv-set-${id}`, kind: 1, pushed: [] };
  socket.receive('emote_set.update', body);
  expect(events.at(-1)).toEqual({
    type: 'emote_set.update',
    body,
    chatroomIds: [id],
    isPersonalEmoteSet: false,
  });
}

describe('ConnectionManager prioritized startup', () => {
  it('hydrates a visible room and replaces its saved 7TV subscription while history is still pending', async () => {
    const history = deferred();
    const emotes = deferred();
    const stv = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => history.promise);
    app.kick.initialLoad.channelEmotes.mockImplementationOnce(() => emotes.promise);
    app.kick.initialLoad.channel7tvEmotes.mockImplementationOnce(() => stv.promise);
    const initializing = manager.initializeConnections([room(1), room(2), room(3), room(4, channelEmotes(99))], {
      onStvMessage: (event) => events.push(event.detail),
    }, { ...callbacks, getVisibleRoomIds: () => new Set([4]) });
    await vi.advanceTimersByTimeAsync(0);

    expect(app.kick.initialLoad.messages).toHaveBeenNthCalledWith(1, 504);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenNthCalledWith(1, 'streamer-4');
    const socket = SocketFixture.instances[0];
    const opening = socket.open();
    await vi.advanceTimersByTimeAsync(1000);
    await opening;
    const subscription = { type: 'emote_set.*', condition: { object_id: 'stv-set-99' } };
    expect(socket.sent).toContainEqual(expect.objectContaining({ op: 35, d: subscription }));

    // The 7TV result applies when it arrives, before the Kick read settles.
    stv.resolve({ ok: true, value: channelEmotes(4) });
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledWith(4, channelEmotes(4));
    expect(socket.sent).toContainEqual(expect.objectContaining({ op: 36, d: subscription }));

    emotes.resolve({ ok: true, value: [{ name: 'VisibleKickEmote' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.setKickEmotes).toHaveBeenCalledWith(4, [{ name: 'VisibleKickEmote' }]);
    expectChannelEvent(socket, 4);
    expect(callbacks.addInitialChatroomMessages.mock.calls.map(([id]) => id)).not.toContain(4);

    history.resolve({ ok: true, value: { data: { data: { messages: [{ id: 'visible-history' }] } } } });
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledWith(4, [{ id: 'visible-history' }]);
    expectChannelEvent(socket, 4);
  });

  it('loads room info and user/poll data while history is still pending', async () => {
    const history = deferred();
    manager.storeCallbacks = callbacks;
    app.kick.initialLoad.messages.mockImplementationOnce(() => history.promise);
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const adding = manager.addChatroom(activeRoom);
    await vi.advanceTimersByTimeAsync(0);

    expect(app.kick.initialLoad.messages).toHaveBeenCalledOnce();
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledWith('streamer-1');
    expect(app.kick.initialLoad.selfChatroomInfo).toHaveBeenCalledWith('streamer-1');
    expect(app.kick.initialLoad.pollInfo).toHaveBeenCalledWith('streamer-1');
    expect(callbacks.setInitialChatroomInfo).toHaveBeenCalledWith(1, { chatroom: { slug: 'streamer-1' } });
    expect(callbacks.setUserChatroomInfo).toHaveBeenCalledWith(1, { is_subscribed: false });
    expect(callbacks.handlePollDelete).toHaveBeenCalledWith(1);
    expect(callbacks.addInitialChatroomMessages).not.toHaveBeenCalled();

    history.resolve({ ok: true, value: { data: { data: { messages: [{ id: 'late-history' }] } } } });
    await expect(adding).resolves.toBe('ready');
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledWith(1, [{ id: 'late-history' }]);
  });

  it('shares in-flight room info and skips only a fresh connect refresh or startup-owned read', async () => {
    const info = deferred();
    app.kick.initialLoad.chatroomInfo.mockImplementationOnce(() => info.promise);
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const adding = manager.addChatroom(activeRoom);
    await vi.advanceTimersByTimeAsync(0);

    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
    const shared = manager.fetchInitialChatroomInfo(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
    info.resolve({ ok: true, value: { chatroom: { slug: 'streamer-1' } } });
    await Promise.all([adding, shared]);

    manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9000);
    await manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    manager.noteRealtimeDisconnected(1);
    await manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(3);
  });

  it('refreshes room info on connect when a startup read began while another stage is still pending', async () => {
    const history = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => history.promise);
    const activeRoom = room(1);
    manager.startupRoomIds.add('1');
    const adding = manager.addChatroom(activeRoom);
    await vi.advanceTimersByTimeAsync(0);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
    // The info read has begun, so the room no longer waits on startup ownership.
    expect(manager.startupRoomIds.has('1')).toBe(false);

    // The connect racing the still-pending history stage must fetch fresh, not
    // skip or join the pre-drop read.
    manager.noteRealtimeDisconnected(1);
    await manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(2);

    history.resolve({ ok: true, value: { data: { data: { messages: [] } } } });
    await expect(adding).resolves.toBe('ready');
  });

  it('does not let a pre-drop info answer overwrite a newer read started after a disconnect', async () => {
    const first = deferred();
    const second = deferred();
    app.kick.initialLoad.chatroomInfo
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const activeRoom = room(1);
    manager.storeCallbacks = callbacks;
    manager.chatrooms.set('1', activeRoom);
    const firstRead = manager.fetchInitialChatroomInfo(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);

    // The drop discards the pending read, so a reconnect starts a fresh one.
    manager.noteRealtimeDisconnected(1);
    const secondRead = manager.fetchInitialChatroomInfo(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(2);

    // The stale pre-drop answer lands after the fresh one and must be ignored.
    second.resolve({ ok: true, value: { chatroom: { slug: 'streamer-1' }, livestream: { is_live: true } } });
    await secondRead;
    expect(callbacks.setInitialChatroomInfo).toHaveBeenLastCalledWith(1, {
      chatroom: { slug: 'streamer-1' }, livestream: { is_live: true },
    });
    first.resolve({ ok: true, value: { chatroom: { slug: 'streamer-1' }, livestream: { is_live: false } } });
    await firstRead;
    expect(callbacks.setInitialChatroomInfo).toHaveBeenCalledTimes(1);
    expect(callbacks.setInitialChatroomInfo).toHaveBeenLastCalledWith(1, {
      chatroom: { slug: 'streamer-1' }, livestream: { is_live: true },
    });
  });

  it('skips connect-triggered info for rooms still in the initial startup batch', async () => {
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const activeRoom = room(1);
    const initializing = manager.initializeConnections([activeRoom], {}, callbacks);
    manager.refreshRoomInfoOnConnect(activeRoom);
    expect(app.kick.initialLoad.chatroomInfo).not.toHaveBeenCalled();
    pending.resolve([]);
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledTimes(1);
  });

  it('submits every realtime room immediately and bounds emotes without blocking history priority', async () => {
    const rooms = Array.from({ length: 8 }, (_, index) => {
      const id = index + 1;
      return { ...room(id), isStreamerLive: [2, 4, 7].includes(id) };
    });
    const kick = deferred();
    const stv = deferred();
    app.kick.initialLoad.channelEmotes.mockImplementation(async (slug) => {
      await kick.promise;
      return { ok: true, value: [{ name: `KickEmote-${slug}` }] };
    });
    app.kick.initialLoad.channel7tvEmotes.mockImplementation(async (userId) => {
      await stv.promise;
      return { ok: true, value: channelEmotes(userId - 1000) };
    });
    const order = [3, 6, 7, 2, 4, 1, 5, 8];
    const cap = manager.config.maxConcurrentEmoteFetches;
    const initializing = manager.initializeConnections(rooms, {}, {
      ...callbacks, getVisibleRoomIds: () => new Set([6, '3', 7]),
    });

    expect(app.kick.realtime.setRooms).toHaveBeenCalledOnce();
    expect(app.kick.realtime.setRooms.mock.calls[0][0].map(({ chatroomId }) => chatroomId))
      .toEqual(rooms.map(({ id }) => id));
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.kick.initialLoad.messages.mock.calls.map(([channelId]) => channelId - 500)).toEqual(order);
    expect(callbacks.addInitialChatroomMessages.mock.calls.map(([id]) => id)).toEqual(order);
    expect(app.kick.initialLoad.channelEmotes.mock.calls.map(([slug]) => slug)).toEqual(
      order.slice(0, cap).map((id) => `streamer-${id}`),
    );

    kick.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(cap);
    expect(app.kick.initialLoad.channel7tvEmotes.mock.calls.map(([userId]) => userId - 1000))
      .toEqual(order.slice(0, cap));

    stv.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect(app.kick.realtime.setRooms).toHaveBeenCalledOnce();
    expect(app.kick.initialLoad.channelEmotes.mock.calls.map(([slug]) => slug)).toEqual(
      order.map((id) => `streamer-${id}`),
    );
    expect(app.kick.initialLoad.channel7tvEmotes.mock.calls.map(([userId]) => userId - 1000)).toEqual(order);
  });

  // Records when each room's history starts; `gate` decides how long a room takes.
  function trackRoomStarts(gate) {
    const starts = new Map();
    const begun = Date.now();
    app.kick.initialLoad.messages.mockImplementation(async (channelId) => {
      const id = channelId - 500;
      starts.set(id, Date.now() - begun);
      await gate(id);
      return { ok: true, value: { data: { data: { messages: [] } } } };
    });
    return starts;
  }

  it('keeps starting rooms behind a slow one instead of waiting for the slowest of a batch', async () => {
    const stuck = deferred();
    const starts = trackRoomStarts((id) => (id === 1 ? stuck.promise : undefined));
    const initializing = manager.initializeConnections(
      Array.from({ length: 7 }, (_, index) => room(index + 1)), {}, callbacks);

    await vi.advanceTimersByTimeAsync(1000);
    expect([...starts]).toEqual([[1, 0], [2, 0], [3, 0], [4, 200], [5, 200], [6, 400], [7, 400]]);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(7);

    stuck.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(7);
  });

  it('never has more than three rooms in flight and refills a slot as soon as its room settles', async () => {
    const gates = new Map([1, 2, 3].map((id) => [id, deferred()]));
    const starts = trackRoomStarts((id) => gates.get(id)?.promise);
    const initializing = manager.initializeConnections(
      Array.from({ length: 5 }, (_, index) => room(index + 1)), {}, callbacks);

    await vi.advanceTimersByTimeAsync(5000);
    expect([...starts.keys()]).toEqual([1, 2, 3]);

    gates.get(2).resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3, 4]);
    expect(starts.get(4)).toBe(5000);

    gates.get(3).resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3, 4, 5]);

    gates.get(1).resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(5);
  });

  it('paces each slot by the stagger delay measured from its last start', async () => {
    const starts = trackRoomStarts((id) => new Promise((resolve) => {
      setTimeout(resolve, { 1: 50, 2: 500 }[id] ?? 0);
    }));
    const initializing = manager.initializeConnections(
      Array.from({ length: 6 }, (_, index) => room(index + 1)), {}, callbacks);

    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    // Room 1 settles at 50ms but its slot still waits out the 200ms stagger; room 2's slot is busy until 500ms.
    expect([...starts]).toEqual([[1, 0], [2, 0], [3, 0], [4, 200], [5, 200], [6, 400]]);
  });

  it('moves a newly visible room into the next free slot without disturbing rolling pacing or remaining order', async () => {
    const gates = new Map([1, 2, 3].map((id) => [id, deferred()]));
    const starts = trackRoomStarts((id) => gates.get(id)?.promise);
    let visible = ['1'];
    const initializing = manager.initializeConnections(
      Array.from({ length: 8 }, (_, index) => room(index + 1)), {},
      { ...callbacks, getVisibleRoomIds: () => visible });

    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3]);

    visible = ['6'];
    gates.get(2).resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect([...starts.keys()]).toEqual([1, 2, 3, 6]);

    visible = [7];
    gates.get(3).resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3, 6, 7]);

    gates.get(1).resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3, 6, 7, 4]);

    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect([...starts.keys()]).toEqual([1, 2, 3, 6, 7, 4, 5, 8]);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(8);
  });

  it('settles emote chunks awaiting room starts when a queued room is removed during a priority change', async () => {
    const gates = new Map([1, 2, 3].map((id) => [id, deferred()]));
    const starts = trackRoomStarts((id) => gates.get(id)?.promise);
    let activeEmoteFetches = 0;
    let maxActiveEmoteFetches = 0;
    app.kick.initialLoad.channelEmotes.mockImplementation(async (slug) => {
      activeEmoteFetches += 1;
      maxActiveEmoteFetches = Math.max(maxActiveEmoteFetches, activeEmoteFetches);
      await new Promise((resolve) => setTimeout(resolve, 100));
      activeEmoteFetches -= 1;
      return { ok: true, value: [{ name: `KickEmote-${slug}` }] };
    });
    let visible = ['1'];
    const initializing = manager.initializeConnections(
      Array.from({ length: 6 }, (_, index) => room(index + 1)), {},
      { ...callbacks, getVisibleRoomIds: () => visible });

    await vi.advanceTimersByTimeAsync(0);
    expect([...starts.keys()]).toEqual([1, 2, 3]);
    await manager.removeChatroom(4);
    visible = ['6'];

    gates.get(2).resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect([...starts.keys()]).toEqual([1, 2, 3, 6]);
    for (const gate of gates.values()) gate.resolve();
    await vi.advanceTimersByTimeAsync(10000);
    await initializing;

    expect([...starts.keys()]).toEqual([1, 2, 3, 6, 5]);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(5);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(5);
    expect(maxActiveEmoteFetches).toBeLessThanOrEqual(manager.config.maxConcurrentEmoteFetches);
  });

  it('starts only as many slots as there are rooms when the first group is partial', async () => {
    const starts = trackRoomStarts(() => undefined);
    await manager.initializeConnections([room(1), room(2)], {}, callbacks);
    expect([...starts]).toEqual([[1, 0], [2, 0]]);
  });

  it('settles every room start for cancelled queued rooms so emotes do not hang', async () => {
    const stuck = [deferred(), deferred(), deferred()];
    const starts = trackRoomStarts((id) => stuck[id - 1]?.promise);
    const initializing = manager.initializeConnections(
      Array.from({ length: 5 }, (_, index) => room(index + 1)), {}, callbacks);
    await vi.advanceTimersByTimeAsync(500);
    expect([...starts.keys()]).toEqual([1, 2, 3]);

    manager.cleanup();
    for (const gate of stuck) gate.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await initializing;
    expect([...starts.keys()]).toEqual([1, 2, 3]);
  });

  it('shares one 7TV global emote scope across emote batches and releases it afterward', async () => {
    const rooms = Array.from({ length: 6 }, (_, index) => room(index + 1));
    manager.chatrooms = new Map(rooms.map((entry) => [String(entry.id), entry]));
    const batching = manager.batchFetchEmotes(rooms);
    await vi.advanceTimersByTimeAsync(200);
    await expect(batching).resolves.toMatchObject({ successCount: 6, failureCount: 0, cancelledCount: 0 });
    expect(app.kick.initialLoad.begin7tvGlobalEmoteScope).toHaveBeenCalledOnce();
    expect(app.kick.initialLoad.channel7tvEmotes.mock.calls.map(([, scope]) => scope))
      .toEqual(Array(6).fill(7));
    expect(app.kick.initialLoad.end7tvGlobalEmoteScope).toHaveBeenCalledExactlyOnceWith(7);

    const laterRoom = room(7);
    manager.chatrooms.set('7', laterRoom);
    await manager.fetchChannel7TVEmotes(laterRoom);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenLastCalledWith(1007, undefined);
  });
});

describe('ConnectionManager concurrent 7TV hydration', () => {
  it('keeps channel routing after remove/readd when Kick IPC resolves after emote hydration', async () => {
    const socket = await initialize([room(1), room(2)]);
    expectChannelEvent(socket, 2);
    expect(socket.sent).toContainEqual(expect.objectContaining({
      op: 35,
      d: { type: 'emote_set.*', condition: { object_id: 'stv-set-2' } },
    }));

    await manager.removeChatroom(2);
    expect(socket.readyState).toBe(SocketFixture.OPEN);
    expect(manager.getConnectionStatus().stv.chatrooms).toBe(1);
    const kickFetches = app.kick.initialLoad.channelEmotes.mock.calls.length;
    const stvFetches = app.kick.initialLoad.channel7tvEmotes.mock.calls.length;
    app.kick.initialLoad.messages.mockClear();
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const readdedRoom = room(2); // The provider adds a new object with no 7TV sets.
    const adding = manager.addChatroom(readdedRoom);
    const hydrating = manager.fetchChatroomEmotes(readdedRoom);
    await hydrating;

    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(kickFetches + 1);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(stvFetches + 1);
    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    expectChannelEvent(socket, 2);

    pending.resolve([]);
    await adding;
    expectChannelEvent(socket, 2);
    expectChannelEvent(socket, 1);
    expect(manager.getConnectionStatus().stv.chatrooms).toBe(2);
  });

  it('registers provided 7TV IDs without waiting for Kick IPC while keeping initial fetches behind it', async () => {
    const socket = await initialize([room(1)]);
    app.kick.initialLoad.messages.mockClear();
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const adding = manager.addChatroom(room(2, channelEmotes(2)));

    expectChannelEvent(socket, 2);
    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();

    pending.resolve([]);
    await adding;
    expectChannelEvent(socket, 2);
  });

  it.each(['remove', 'cleanup'])('does not restore a room after %s while its Kick registration is pending', async (action) => {
    const socket = await initialize([room(1)]);
    app.kick.initialLoad.messages.mockClear();
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const adding = manager.addChatroom(room(2, channelEmotes(2)));

    if (action === 'remove') {
      await manager.removeChatroom(2);
    } else {
      manager.cleanup();
    }
    const callsAfterRemoval = app.kick.realtime.setRooms.mock.calls.length;
    pending.resolve([]);
    await adding;

    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    expect(app.kick.realtime.setRooms).toHaveBeenCalledTimes(callsAfterRemoval);
    if (action === 'remove') {
      expect(manager.getConnectionStatus().stv.chatrooms).toBe(1);
      socket.receive('emote_set.update', { id: 'stv-set-2', kind: 1 });
      expect(events.at(-1)).toMatchObject({ chatroomIds: [], isPersonalEmoteSet: true });
    } else {
      expect(socket.readyState).toBe(SocketFixture.CLOSED);
    }
  });
});

describe('ConnectionManager room-load stage telemetry', () => {
  let traceProvider;
  let spanExporter;

  beforeAll(() => {
    spanExporter = new InMemorySpanExporter();
    traceProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    trace.setGlobalTracerProvider(traceProvider);
  });

  afterAll(async () => {
    await traceProvider.shutdown();
    trace.disable();
  });

  beforeEach(() => {
    spanExporter.reset();
    manager.storeCallbacks = callbacks;
  });

  const addChatroomSpan = () => spanExporter.getFinishedSpans()
    .find((span) => span.name === 'connection_manager.add_chatroom');

  it('defers the initialize trace until enabled renderer tracing is ready and parents every phase', async () => {
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => JSON.stringify({ telemetry: { enabled: true } })) });
    let completed = false;
    const initializing = manager.initializeConnections([room(1)], {}, callbacks).then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toBe(false);
    expect(spanExporter.getFinishedSpans().some((span) => span.name === 'connection_manager.initialize')).toBe(false);
    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    window.__KT_TRACER__ = {};
    await vi.advanceTimersByTimeAsync(25);
    await initializing;
    const spans = spanExporter.getFinishedSpans();
    const root = spans.find((span) => span.name === 'connection_manager.initialize');
    const batches = spans.find((span) => span.name === 'connection_manager.chatroom_batches');
    expect(batches.parentSpanContext.spanId).toBe(root.spanContext().spanId);
    for (const name of ['connection_manager.chatroom_batches', 'connection_manager.chatroom_slot_1', 'connection_manager.add_chatroom', 'connection_manager.batch_emote_fetch']) {
      expect(spans.find((span) => span.name === name).spanContext().traceId).toBe(root.spanContext().traceId);
    }
    const nanos = ([seconds, fraction]) => seconds * 1e9 + fraction;
    expect(nanos(root.startTime)).toBeLessThanOrEqual(nanos(batches.startTime));
    expect(nanos(root.events.find((event) => event.name === 'setup_event_handlers_complete').time))
      .toBeLessThanOrEqual(nanos(batches.startTime));
    expect(root.attributes['chatroom.success_count']).toBe(1);
    expect(root.status.code).toBe(1);
  });

  it('bounds enabled tracer readiness to one second when the renderer tracer never arrives', async () => {
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => JSON.stringify({ telemetry: { enabled: true } })) });
    let completed = false;
    const initializing = manager.initializeConnections([room(1)], {}, callbacks).then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(completed).toBe(false);
    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await initializing;
    expect(completed).toBe(true);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(1);
    expect(window.__KT_TRACER__).toBeUndefined();
  });

  it.each([null, '{}', '{"telemetry":{"enabled":false}}', 'invalid settings'])('does not wait for a tracer when telemetry settings are %s', async (settings) => {
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => settings) });
    let completed = false;
    const initializing = manager.initializeConnections([room(1)], {}, callbacks).then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toBe(true);
    expect(window.__KT_TRACER__).toBeUndefined();
    await initializing;
  });

  it('creates and ends the deferred initialize span when registration rejects before readiness', async () => {
    app.kick.realtime.onEvent.mockImplementationOnce(() => { throw new Error('registration setup failed'); });
    await expect(manager.initializeConnections([room(1)], {}, callbacks)).rejects.toThrow('registration setup failed');
    const span = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.initialize');
    expect(span.attributes).toMatchObject({ 'chatroom.count': 1, 'connection.type': 'shared_pooled', 'chatroom.concurrency': 3 });
    expect(span.events.map((event) => event.name)).toEqual(expect.arrayContaining([
      'initialization_started', 'setup_event_handlers_start', 'setup_event_handlers_complete', 'exception',
    ]));
    expect(span.status).toMatchObject({ code: 2, message: 'registration setup failed' });
    expect(manager.initializationInProgress).toBe(false);
  });

  it('creates and ends the deferred initialize span after cleanup during registration', async () => {
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const initializing = manager.initializeConnections([room(1)], {}, callbacks);
    manager.cleanup();
    pending.resolve([]);
    await initializing;
    const spans = spanExporter.getFinishedSpans().filter((entry) => entry.name === 'connection_manager.initialize');
    expect(spans).toHaveLength(1);
    expect(spans[0].events.map((event) => event.name)).toContain('setup_event_handlers_complete');
    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    expect(manager.initializationInProgress).toBe(false);
  });

  it('preserves the running initialization when a duplicate call ends its own deferred span', async () => {
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const initializing = manager.initializeConnections([room(1)], {}, callbacks);
    await manager.initializeConnections([], {}, callbacks);
    expect(manager.initializationInProgress).toBe(true);
    const duplicate = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.initialize');
    expect(duplicate.attributes['chatroom.count']).toBe(0);
    expect(duplicate.events.map((event) => event.name)).toEqual(['initialization_already_in_progress']);
    pending.resolve([]);
    await initializing;
    expect(manager.initializationInProgress).toBe(false);
  });

  it('applies usable 7TV fallback sets while attributing their producer failure', async () => {
    const fallback = [{ type: 'global', setInfo: { id: 'global' }, emotes: [{ id: 'synthetic-global' }] }];
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({
      ok: false, failure: { type: 'http_error', status: 500 }, value: fallback,
    });
    await manager.initializeConnections([room(1)], {}, callbacks);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledWith(1, fallback);
    expect(manager.channelStvEmoteCache.has('1001')).toBe(false);
    const spans = spanExporter.getFinishedSpans();
    const stv = spans.find((span) => span.name === 'connection_manager.fetch_channel_7tv_emotes');
    expect(stv.attributes['room_load.stage.initial_emotes_7tv']).toBe('failed');
    expect(stv.attributes['emote.count']).toBe(1);
    expect(stv.events.find((event) => event.name === 'room_load_stage_failed').attributes).toMatchObject({
      'error.type': 'http_error', 'http.response.status_code': 500,
    });
    expect(spans.find((span) => span.name === 'connection_manager.fetch_chatroom_emotes').attributes['room_load.stage.initial_emotes']).toBe('succeeded');
    expect(spans.find((span) => span.name === 'connection_manager.batch_emote_fetch').attributes['emote.failure_count']).toBe(1);
  });

  it.each([
    ['fetchChatroomEmotes', 'channelEmotes', 'emotes'],
    ['fetchChannel7TVEmotes', 'channel7tvEmotes', '7TV emotes'],
  ])('logs sanitized standalone %s structured failures and retains its null result', async (helper, bridge, label) => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    app.kick.initialLoad[bridge].mockResolvedValueOnce({
      ok: false, failure: { type: 'http_error', status: 503, detail: 'secret producer detail' },
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(manager[helper](activeRoom)).resolves.toBeNull();
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        `[ConnectionManager] Error fetching ${label} for streamer-1:`, { type: 'http_error', status: 503 },
      );
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret producer detail');
    } finally {
      diagnostic.mockRestore();
    }
  });

  it.each([
    ['channelEmotes', 'remove'], ['channel7tvEmotes', 'remove'],
    ['channelEmotes', 'cleanup'], ['channel7tvEmotes', 'cleanup'],
    ['channelEmotes', 'replace'], ['channel7tvEmotes', 'replace'],
    ['channelEmotes', 'initialize'], ['channel7tvEmotes', 'initialize'],
  ])('ends pending %s emote spans on %s before the request settles, exactly once', async (bridge, action) => {
    const previousRoom = room(1);
    previousRoom.streamerData.slug = 'pending-emotes';
    await manager.addChatroom(previousRoom);
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad[bridge].mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const batching = manager.batchFetchEmotes([previousRoom]);
    await started.promise;
    if (action === 'remove') await manager.removeChatroom(1);
    if (action === 'cleanup') manager.cleanup();
    if (action === 'replace') await manager.addChatroom(room(1));
    if (action === 'initialize') await manager.initializeConnections([room(1)], {}, callbacks);
    const oldSpans = () => spanExporter.getFinishedSpans().filter((span) =>
      span.attributes['chatroom.slug'] === 'pending-emotes'
      && ['connection_manager.fetch_chatroom_emotes', 'connection_manager.fetch_channel_7tv_emotes'].includes(span.name));
    expect(oldSpans()).toHaveLength(2);
    const pendingSpanName = bridge === 'channelEmotes'
      ? 'connection_manager.fetch_chatroom_emotes' : 'connection_manager.fetch_channel_7tv_emotes';
    const pendingSpans = oldSpans().filter((span) => span.name === pendingSpanName);
    expect(pendingSpans).toHaveLength(1);
    const stage = bridge === 'channelEmotes' ? 'initial_emotes' : 'initial_emotes_7tv';
    expect(pendingSpans[0].attributes[`room_load.stage.${stage}`]).toBe('cancelled');
    expect(pendingSpans[0].status.code).toBe(0);
    pending.resolve({ ok: true, value: [] });
    await expect(batching).resolves.toMatchObject({ cancelledCount: 1, successCount: 0, failureCount: 0 });
    expect(oldSpans()).toHaveLength(2);
  });

  it('preserves public emote helper values, caches and callbacks across provider failures', async () => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const kickValue = [{ name: 'SyntheticKick' }];
    const stvValue = channelEmotes(1);
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: true, value: kickValue });
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: true, value: stvValue });
    await expect(manager.fetchChatroomEmotes(activeRoom)).resolves.toBe(kickValue);
    await expect(manager.fetchChannel7TVEmotes(activeRoom)).resolves.toBe(stvValue);
    await expect(manager.fetchChatroomEmotes(activeRoom)).resolves.toBe(kickValue);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(1);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(1);
    expect(callbacks.setKickEmotes).toHaveBeenCalledWith(1, kickValue);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledWith(1, stvValue);
    await expect(manager.fetchChatroomEmotes(room(99))).resolves.toBeNull();
    const otherRoom = room(2);
    manager.chatrooms.set('2', otherRoom);
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: true, value: kickValue });
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'timeout' } });
    await expect(manager.fetchChatroomEmotes(otherRoom)).resolves.toBe(kickValue);
    expect(callbacks.setKickEmotes).toHaveBeenCalledWith(2, kickValue);
    const failedRoom = room(3);
    manager.chatrooms.set('3', failedRoom);
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });
    await expect(manager.fetchChatroomEmotes(failedRoom)).resolves.toBeNull();
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(3);
    // The 7TV read applies on its own, so a failed Kick read no longer suppresses it.
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledWith(3, channelEmotes(3));
  });

  it.each(['kick', '7tv'])('correlates %s emote failure without changing the ready room outcome', async (provider) => {
    const bridge = provider === 'kick' ? 'channelEmotes' : 'channel7tvEmotes';
    app.kick.initialLoad[bridge].mockResolvedValueOnce({ ok: false, failure: { type: 'http_error', status: 503 } });
    await manager.initializeConnections([room(1), room(2)], {}, callbacks);
    const spans = spanExporter.getFinishedSpans();
    const initializeSpan = spans.find((span) => span.name === 'connection_manager.initialize');
    const roomSpan = spans.find((span) => span.name === 'connection_manager.add_chatroom' && span.attributes['chatroom.id'] === 1);
    const kickSpan = spans.find((span) => span.name === 'connection_manager.fetch_chatroom_emotes' && span.attributes['chatroom.id'] === 1);
    const failureSpan = provider === 'kick' ? kickSpan : spans.find((span) =>
      span.name === 'connection_manager.fetch_channel_7tv_emotes' && span.attributes['chatroom.id'] === 1);
    const stage = provider === 'kick' ? 'initial_emotes' : 'initial_emotes_7tv';
    expect(failureSpan.attributes[`room_load.stage.${stage}`]).toBe('failed');
    expect(failureSpan.events.find((event) => event.name === 'room_load_stage_failed').attributes).toMatchObject({
      'room_load.stage': stage, 'error.type': 'http_error', 'http.response.status_code': 503,
    });
    expect(kickSpan.spanContext().traceId).toBe(initializeSpan.spanContext().traceId);
    expect(kickSpan.links[0].context.spanId).toBe(roomSpan.spanContext().spanId);
    expect(roomSpan.attributes['room_load.outcome']).toBe('ready');
    expect(initializeSpan.attributes['chatroom.emote_failure_count']).toBe(1);
    expect(initializeSpan.status).toMatchObject({ code: 2, message: 'chatroom_emotes_partial' });
    const batch = spans.find((span) => span.name === 'connection_manager.emote_batch_1');
    const outer = spans.find((span) => span.name === 'connection_manager.batch_emote_fetch');
    expect(batch.attributes).toMatchObject({ 'emote.batch.success_count': 1, 'emote.batch.failure_count': 1, 'emote.batch.cancelled_count': 0 });
    expect(outer.attributes).toMatchObject({ 'emote.success_count': 1, 'emote.failure_count': 1, 'emote.cancelled_count': 0 });
    expect(batch.status.code).toBe(2);
    expect(outer.status.code).toBe(2);
    for (const span of spans.filter((entry) => /emote/.test(entry.name))) {
      expect(span.spanContext().traceId).toBe(initializeSpan.spanContext().traceId);
    }
  });

  it('counts a room removed before emote work as cancelled rather than successful', async () => {
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const initializing = manager.initializeConnections([room(1)], {}, callbacks);
    await manager.removeChatroom(1);
    pending.resolve([]);
    await initializing;
    expect(app.kick.initialLoad.channelEmotes).not.toHaveBeenCalled();
    const spans = spanExporter.getFinishedSpans();
    const outer = spans.find((span) => span.name === 'connection_manager.batch_emote_fetch');
    const batch = spans.find((span) => span.name === 'connection_manager.emote_batch_1');
    expect(outer.attributes).toMatchObject({ 'emote.success_count': 0, 'emote.failure_count': 0, 'emote.cancelled_count': 1 });
    expect(batch.attributes).toMatchObject({ 'emote.batch.success_count': 0, 'emote.batch.cancelled_count': 1 });
    expect(outer.status.code).toBe(0);
    expect(batch.status.code).toBe(0);
    const initializingSpan = spans.find((span) => span.name === 'connection_manager.initialize');
    expect(initializingSpan.attributes['chatroom.emote_cancelled_count']).toBe(1);
    expect(initializingSpan.status.code).toBe(0);
  });

  it.each(['remove', 'cleanup', 'replace', 'initialize'])('ends a pending room-load span promptly on %s and only once after settlement', async (action) => {
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const previousRoom = room(1);
    previousRoom.streamerData.slug = 'pending-room';
    manager.chatrooms.set('1', previousRoom);
    const batching = manager.initializeChatrooms([previousRoom]);
    await started.promise;
    if (action === 'remove') await manager.removeChatroom(1);
    if (action === 'cleanup') manager.cleanup();
    if (action === 'replace') await manager.addChatroom(room(1));
    if (action === 'initialize') await manager.initializeConnections([room(1)], {}, callbacks);
    const oldSpans = () => spanExporter.getFinishedSpans().filter((span) =>
      span.name === 'connection_manager.add_chatroom' && span.attributes['chatroom.slug'] === 'pending-room');
    expect(oldSpans()).toHaveLength(1);
    expect(oldSpans()[0].attributes['room_load.outcome']).toBe('cancelled');
    pending.resolve({ ok: true, value: null });
    const totals = await batching;
    expect(totals).toMatchObject({ cancelledCount: 1, successCount: 0 });
    expect(oldSpans()).toHaveLength(1);
  });

  it.each([
    ['fetchInitialChatroomInfo', 'chatroomInfo', 'initial chatroom info'],
    ['fetchInitialMessages', 'messages', 'initial messages'],
  ])('keeps standalone %s failures visible without throwing or exposing raw data', async (helper, bridge, label) => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    app.kick.initialLoad[bridge].mockResolvedValueOnce({
      ok: false, failure: { type: 'http_error', status: 503, detail: 'secret diagnostic payload' },
    });
    try {
      await expect(manager[helper](activeRoom)).resolves.toMatchObject({
        result: 'failed', failure: { type: 'http_error', status: 503 },
      });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        `[ConnectionManager] Error fetching ${label} for chatroom 1:`,
        { type: 'http_error', status: 503 },
      );
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret diagnostic payload');
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('leaves cancelled-only initialize, outer-batch and batch spans unset', async () => {
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const initializing = manager.initializeConnections([room(1)], {}, callbacks);
    await started.promise;
    await manager.removeChatroom(1);
    pending.resolve({ ok: true, value: null });
    await initializing;
    for (const name of ['connection_manager.initialize', 'connection_manager.chatroom_batches', 'connection_manager.chatroom_slot_1']) {
      const span = spanExporter.getFinishedSpans().find((entry) => entry.name === name);
      expect(span.status.code).toBe(0);
      expect(span.attributes[name === 'connection_manager.chatroom_slot_1' ? 'slot.cancelled_count' : 'chatroom.cancelled_count']).toBe(1);
    }
  });

  it('counts swallowed realtime IPC registration failure as failed rather than ready', async () => {
    app.kick.realtime.setRooms.mockRejectedValue(new Error('secret realtime IPC detail'));
    const activeRoom = room(1);
    await expect(manager.addChatroom(activeRoom)).resolves.toBe('failed');
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.realtime_registration']).toBe('failed');
    expect(span.attributes['room_load.outcome']).toBe('failed');
    expect(span.attributes['room_load.realtime_state']).toBe('failed');
    expect(JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }))
      .not.toContain('secret realtime IPC detail');
    expect(callbacks.setInitialChatroomInfo).toHaveBeenCalled();
    spanExporter.reset();
    await manager.initializeChatrooms([activeRoom]);
    const batch = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.chatroom_slot_1');
    expect(batch.attributes).toMatchObject({ 'slot.failure_count': 1, 'slot.success_count': 0 });
  });

  it('counts terminal realtime failure during optional fetches as failed', async () => {
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const loadingRoom = room(1);
    manager.chatrooms.set('1', loadingRoom);
    const batching = manager.initializeChatrooms([loadingRoom]);
    await started.promise;
    const deliver = app.kick.realtime.onEvent.mock.calls[0][0];
    deliver({ kind: 'state', chatroomId: 1, state: 'failed', attempt: 1, reason: 'Realtime unavailable' });
    pending.resolve({ ok: true, value: { data: { data: { messages: [] } } } });
    const totals = await batching;
    const span = addChatroomSpan();
    expect(span.attributes['room_load.outcome']).toBe('failed');
    expect(span.attributes['room_load.stage.realtime_registration']).toBe('failed');
    expect(span.attributes['room_load.realtime_state']).toBe('failed');
    expect(span.status.code).toBe(2);
    expect(totals).toMatchObject({ failureCount: 1, successCount: 0 });
    const batch = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.chatroom_slot_1');
    expect(batch.attributes).toMatchObject({ 'slot.failure_count': 1, 'slot.success_count': 0 });
  });

  it('does not borrow replacement realtime failure after old registration settles', async () => {
    const pending = deferred();
    app.kick.realtime.setRooms.mockImplementationOnce(() => pending.promise);
    const previousRoom = room(1);
    previousRoom.streamerData.slug = 'previous-room';
    const previousLoad = manager.addChatroom(previousRoom);
    await manager.removeChatroom(1);
    app.kick.realtime.setRooms.mockRejectedValueOnce(new Error('replacement IPC failure'));
    await expect(manager.addChatroom(room(1))).resolves.toBe('failed');
    pending.resolve([]);
    await expect(previousLoad).resolves.toBe('cancelled');
    const span = spanExporter.getFinishedSpans().find((entry) => entry.attributes['chatroom.slug'] === 'previous-room');
    expect(span.attributes['room_load.outcome']).toBe('cancelled');
    expect(span.attributes['room_load.stage.realtime_registration']).toBe('cancelled');
    expect(span.attributes).not.toHaveProperty('room_load.realtime_state');
    expect(span.events.some((event) => event.name === 'room_load_stage_failed')).toBe(false);
  });

  it('counts a room removed during initial messages as cancelled rather than successful', async () => {
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const loadingRoom = room(1);
    manager.chatrooms.set('1', loadingRoom);
    const batching = manager.initializeChatrooms([loadingRoom]);
    await started.promise;
    await manager.removeChatroom(1);
    pending.resolve({ ok: true, value: { data: { data: { messages: [] } } } });
    const totals = await batching;
    expect(totals).toMatchObject({ cancelledCount: 1, successCount: 0 });
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.initial_messages']).toBe('cancelled');
    expect(span.attributes['room_load.stage.initial_user_info']).toBe('cancelled');
    expect(span.attributes['room_load.outcome']).toBe('cancelled');
    expect(span.status.code).toBe(0);
    expect(callbacks.addInitialChatroomMessages).not.toHaveBeenCalled();
    const batch = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.chatroom_slot_1');
    expect(batch.attributes).toMatchObject({ 'slot.cancelled_count': 1, 'slot.success_count': 0 });
    expect(batch.status.code).not.toBe(1);
    const outer = spanExporter.getFinishedSpans().find((entry) => entry.name === 'connection_manager.chatroom_batches');
    expect(outer.attributes['chatroom.cancelled_count']).toBe(1);
    expect(outer.status.code).not.toBe(1);
  });

  it('returns cancelled when a replacement supersedes pending messages', async () => {
    const pending = deferred();
    const started = deferred();
    app.kick.initialLoad.messages.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const previousRoom = room(1);
    previousRoom.streamerData.slug = 'previous-room';
    const adding = manager.addChatroom(previousRoom);
    await started.promise;
    await manager.removeChatroom(1);
    app.kick.realtime.setRooms.mockRejectedValueOnce(new Error('replacement IPC failure'));
    await expect(manager.addChatroom(room(1))).resolves.toBe('failed');
    pending.resolve({ ok: false, failure: { type: 'timeout' } });
    await expect(adding).resolves.toBe('cancelled');
    const span = spanExporter.getFinishedSpans().find((entry) => entry.attributes['chatroom.slug'] === 'previous-room');
    expect(span.attributes).not.toHaveProperty('room_load.realtime_state');
    expect(span.attributes['room_load.stage.initial_messages']).toBe('cancelled');
    expect(span.attributes['room_load.outcome']).toBe('cancelled');
    expect(span.events.some((event) => event.name === 'room_load_stage_failed')).toBe(false);
  });

  it('marks a fully loaded room ready with every stage succeeded', async () => {
    await expect(manager.addChatroom(room(1))).resolves.toBe('ready');

    const span = addChatroomSpan();
    expect(span.attributes['room_load.outcome']).toBe('ready');
    expect(span.attributes['room_load.failed_stage_count']).toBe(0);
    for (const stage of ['realtime_registration', 'initial_messages', 'initial_chatroom_info', 'initial_user_info', 'initial_poll_info']) {
      expect(span.attributes[`room_load.stage.${stage}`]).toBe('succeeded');
    }
    expect(span.events.some((event) => event.name === 'room_load_stage_failed')).toBe(false);
    expect(span.status.code).toBe(1);
  });

  it('attributes an initial-messages failure to its optional stage while the room still loads', async () => {
    app.kick.initialLoad.messages.mockResolvedValueOnce({ ok: false, failure: { type: 'http_error', status: 503 } });

    await expect(manager.addChatroom(room(1))).resolves.toBe('partial');

    expect(callbacks.setInitialChatroomInfo).toHaveBeenCalled();
    const span = addChatroomSpan();
    expect(span).toBeDefined();
    expect(span.attributes['chatroom.id']).toBe(1);
    expect(span.attributes['room_load.stage.realtime_registration']).toBe('succeeded');
    expect(span.attributes['room_load.stage.initial_messages']).toBe('failed');
    expect(span.attributes['room_load.stage.initial_chatroom_info']).toBe('succeeded');
    expect(span.attributes['room_load.outcome']).toBe('partial');
    const failure = span.events.find((event) => event.name === 'room_load_stage_failed');
    expect(failure.attributes).toMatchObject({
      'room_load.stage': 'initial_messages',
      'room_load.stage_required': false,
      'error.type': 'http_error',
      'http.response.status_code': 503,
    });
  });

  it('attributes an initial chatroom-info failure to its optional stage without inventing an HTTP status', async () => {
    app.kick.initialLoad.chatroomInfo.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });

    await expect(manager.addChatroom(room(1))).resolves.toBe('partial');

    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalled();
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.initial_messages']).toBe('succeeded');
    expect(span.attributes['room_load.stage.initial_chatroom_info']).toBe('failed');
    expect(span.attributes['room_load.outcome']).toBe('partial');
    const failure = span.events.find((event) => event.name === 'room_load_stage_failed');
    expect(failure.attributes).toMatchObject({
      'room_load.stage': 'initial_chatroom_info',
      'room_load.stage_required': false,
      'error.type': 'request_failed',
    });
    expect(failure.attributes).not.toHaveProperty('http.response.status_code');
  });

  it('attributes a user-info failure to its own optional stage while poll info succeeds', async () => {
    app.kick.initialLoad.selfChatroomInfo.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });

    await expect(manager.addChatroom(room(1))).resolves.toBe('partial');

    expect(callbacks.handlePollDelete).toHaveBeenCalledWith(1);
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.initial_user_info']).toBe('failed');
    expect(span.attributes['room_load.stage.initial_poll_info']).toBe('succeeded');
    expect(span.attributes['room_load.outcome']).toBe('partial');
    const failure = span.events.find((event) => event.name === 'room_load_stage_failed');
    expect(failure.attributes).toMatchObject({
      'room_load.stage': 'initial_user_info',
      'room_load.stage_required': false,
      'error.type': 'request_failed',
    });
  });

  it('attributes a poll failure to its own optional stage while user info succeeds', async () => {
    app.kick.initialLoad.pollInfo.mockResolvedValueOnce({ ok: false, failure: { type: 'timeout' } });

    await expect(manager.addChatroom(room(1))).resolves.toBe('partial');

    expect(callbacks.setUserChatroomInfo).toHaveBeenCalled();
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.initial_user_info']).toBe('succeeded');
    expect(span.attributes['room_load.stage.initial_poll_info']).toBe('failed');
    const failure = span.events.find((event) => event.name === 'room_load_stage_failed');
    expect(failure.attributes).toMatchObject({
      'room_load.stage': 'initial_poll_info',
      'room_load.stage_required': false,
      'error.type': 'timeout',
    });
    expect(failure.attributes).not.toHaveProperty('http.response.status_code');
  });

  it('propagates exceptional realtime onEvent setup rejection and attributes the required stage', async () => {
    app.kick.realtime.onEvent.mockImplementationOnce(() => { throw new Error('secret realtime detail'); });

    await expect(manager.addChatroom(room(1))).rejects.toThrow('secret realtime detail');

    expect(app.kick.initialLoad.messages).not.toHaveBeenCalled();
    const span = addChatroomSpan();
    expect(span.attributes['room_load.stage.realtime_registration']).toBe('failed');
    expect(span.attributes['room_load.stage.initial_messages']).toBeUndefined();
    expect(span.attributes['room_load.outcome']).toBe('failed');
    expect(span.status.code).toBe(2);
    const failure = span.events.find((event) => event.name === 'room_load_stage_failed');
    expect(failure.attributes).toMatchObject({
      'room_load.stage': 'realtime_registration',
      'room_load.stage_required': true,
      'error.type': 'request_failed',
    });
    expect(JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }))
      .not.toContain('secret realtime detail');
  });

  it('does not mark batches successful when a child room is partial or rejected', async () => {
    const rejectedRoom = room(1);
    const partialRoom = room(2);
    manager.chatrooms.set('1', rejectedRoom);
    manager.chatrooms.set('2', partialRoom);
    app.kick.initialLoad.messages.mockImplementation(async (channelId) => {
      if (channelId === partialRoom.streamerData.id) return { ok: false, failure: { type: 'request_failed' } };
      return { ok: true, value: { data: { data: { messages: [] } } } };
    });
    app.kick.realtime.onEvent.mockImplementationOnce(() => { throw new Error('secret realtime detail'); });

    await manager.initializeChatrooms([rejectedRoom, partialRoom]);

    const spans = spanExporter.getFinishedSpans();
    const slots = spans.filter((span) => span.name.startsWith('connection_manager.chatroom_slot_'));
    const outer = spans.find((span) => span.name === 'connection_manager.chatroom_batches');
    const rooms = spans.filter((span) => span.name === 'connection_manager.add_chatroom');
    expect(rooms.map((span) => span.attributes['room_load.outcome']).sort()).toEqual(['failed', 'partial']);
    expect(slots).toHaveLength(2);
    const slotFor = (outcome) => slots.find((slot) => slot.attributes[`slot.${outcome}_count`] === 1);
    expect(slotFor('failure').attributes).toMatchObject({ 'slot.success_count': 0, 'slot.partial_count': 0 });
    expect(slotFor('partial').attributes).toMatchObject({ 'slot.success_count': 0, 'slot.failure_count': 0 });
    expect(slots.map((slot) => slot.status.code)).toEqual([2, 2]);
    expect(outer.attributes).toMatchObject({
      'chatroom.success_count': 0,
      'chatroom.partial_count': 1,
      'chatroom.failure_count': 1,
    });
    expect(outer.status.code).toBe(2);
    // One trace: slot spans are children of the outer span and each room span is a child of a slot span.
    for (const slot of slots) {
      expect(slot.spanContext().traceId).toBe(outer.spanContext().traceId);
      expect(slot.parentSpanContext.spanId).toBe(outer.spanContext().spanId);
    }
    for (const roomSpan of rooms) {
      expect(roomSpan.spanContext().traceId).toBe(outer.spanContext().traceId);
      expect(slots.map((slot) => slot.spanContext().spanId)).toContain(roomSpan.parentSpanContext.spanId);
    }
  });

  it('traces every retry and the exhausted give-up, linked to the room load and tagged with network state', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    app.kick.initialLoad.messages.mockResolvedValue({ ok: false, failure: { type: 'timeout' } });
    const delays = manager.config.stageRetryDelays;

    await manager.addChatroom(room(1));
    await vi.advanceTimersByTimeAsync(delays.reduce((a, b) => a + b, 0));

    const spans = spanExporter.getFinishedSpans();
    const roomSpan = addChatroomSpan();
    const retries = spans.filter((span) => span.name === 'connection_manager.retry_room_stages');
    const [exhausted] = spans.filter((span) => span.name === 'connection_manager.room_load_retry_exhausted');
    expect(roomSpan.attributes['network.online']).toBe(false);
    expect(retries.map((span) => span.attributes['room_load.retry_attempt'])).toEqual([1, 2, 3, 4, 5]);
    expect(retries.every((span) => span.attributes['room_load.stage.initial_messages'] === 'failed')).toBe(true);
    expect(retries.every((span) => span.attributes['network.online'] === false)).toBe(true);
    expect(exhausted.attributes).toMatchObject({
      'room_load.failed_stages': ['initial_messages'], 'room_load.retry_attempts': delays.length, 'network.online': false,
    });
    expect(exhausted.status.code).toBe(2);
    expect(exhausted.links[0].context.spanId).toBe(roomSpan.spanContext().spanId);
  });

  it('does not report exhaustion when a retry succeeds', async () => {
    app.kick.initialLoad.messages.mockResolvedValueOnce({ ok: false, failure: { type: 'timeout' } });

    await manager.addChatroom(room(1));
    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays.reduce((a, b) => a + b, 0));

    const names = spanExporter.getFinishedSpans().map((span) => span.name);
    expect(names.filter((name) => name === 'connection_manager.retry_room_stages')).toHaveLength(1);
    expect(names).not.toContain('connection_manager.room_load_retry_exhausted');
  });

  it.each([
    [null, 'missing_data', undefined, 'not_attempted'],
    [{ data: { data: { pinned_message: null } } }, 'missing_messages', undefined, 'not_attempted'],
    [{ data: { data: { messages: [] } } }, 'messages_array', 0, 'applied'],
  ])('distinguishes a successful but absent history payload from a genuinely empty list (%s)', async (value, shape, count, ingest) => {
    app.kick.initialLoad.messages.mockResolvedValueOnce({ ok: true, value });
    await manager.addChatroom(room(1));
    const attributes = addChatroomSpan().attributes;
    expect(attributes['room_load.history.response_shape']).toBe(shape);
    expect(attributes['room_load.history.message_count']).toBe(count);
    expect(attributes['room_load.history.ingest']).toBe(ingest);
  });

  it('distinguishes store ingest failure from an HTTP or network failure without exporting raw error text', async () => {
    callbacks.addInitialChatroomMessages.mockImplementationOnce(() => { throw new Error('private payload'); });
    await manager.addChatroom(room(1));
    const span = addChatroomSpan();
    const failure = span.events.find(event => event.attributes['room_load.stage'] === 'initial_messages');
    expect(failure.attributes['error.type']).toBe('ingest_failed');
    expect(failure.attributes).not.toHaveProperty('http.response.status_code');
    expect(JSON.stringify({ attrs: span.attributes, events: span.events })).not.toContain('private payload');
  });
});

describe('7TV connection health', () => {
  const published = (health) => health.mock.calls.map(([, connections, state]) => [connections, state]);

  it('reports one connection per physical socket and zero after a drop and after teardown', async () => {
    const health = vi.fn();
    app.telemetry = { recordSevenTVConnectionHealth: health };

    const socket = await initialize([room(1), room(2)]);
    expect(published(health)).toEqual([[1, 'connected']]);
    expect(health).toHaveBeenLastCalledWith(2, 1, 'connected');

    socket.close();
    expect(published(health).at(-1)).toEqual([0, 'disconnected']);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(SocketFixture.instances).toHaveLength(2);
    const reopening = SocketFixture.instances[1].open();
    await vi.advanceTimersByTimeAsync(1000);
    await reopening;
    expect(published(health).at(-1)).toEqual([1, 'connected']);

    manager.cleanup();
    expect(published(health).at(-1)).toEqual([0, 'disconnected']);
    expect(published(health).filter(([connections]) => connections > 1)).toEqual([]);
  });
});

describe('ConnectionManager emote cache freshness', () => {
  beforeEach(() => {
    manager.storeCallbacks = callbacks;
  });

  it('applies a 7TV result when it arrives instead of waiting for the Kick read', async () => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const kickGate = deferred();
    app.kick.initialLoad.channelEmotes.mockImplementationOnce(() => kickGate.promise);
    const pending = manager.fetchChatroomEmotes(activeRoom);
    await vi.advanceTimersByTimeAsync(0);

    // The 7TV read resolves while the Kick read is still pending; it must be
    // applied and cached immediately rather than held back.
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledWith(1, channelEmotes(1));
    expect(manager.channelStvEmoteCache.get('1001')).toEqual(channelEmotes(1));

    kickGate.resolve({ ok: true, value: [{ name: 'KickEmote' }] });
    await expect(pending).resolves.toEqual([{ name: 'KickEmote' }]);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledTimes(1);
  });

  it('does not let a cached 7TV list from a failed Kick read overwrite a newer live update', async () => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const oldList = channelEmotes(1);
    const liveList = [{ ...channelEmotes(1)[0], emotes: [{ id: 'live-emote', name: 'LiveEmote' }] }];
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: true, value: oldList });
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });
    await expect(manager.fetchChatroomEmotes(activeRoom)).resolves.toBeNull();

    // A moderator change lands before the retry; the failed load's cached list
    // must not be allowed to replace it.
    callbacks.updateChannel7TVEmotes.mockClear();
    callbacks.updateChannel7TVEmotes(1, liveList);

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays[0]);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenLastCalledWith(1, channelEmotes(1));
    expect(manager.channelStvEmoteCache.get('1001')).toEqual(channelEmotes(1));
  });

  it.each([
    ['keeps saved 7TV emotes', channelEmotes(9), channelEmotes(4), false],
    ['shows the global emotes in a room without any', [], channelEmotes(4), true],
    ['leaves a room without any alone when nothing loaded', [], [], false],
  ])('%s when the 7TV read fails, then retries it', async (_label, saved, partial, applied) => {
    const activeRoom = room(1, saved);
    manager.chatrooms.set('1', activeRoom);
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: false, value: partial, failure: { type: 'request_failed' } });
    await manager.fetchChatroomEmotes(activeRoom);
    expect(callbacks.updateChannel7TVEmotes.mock.calls).toEqual(applied ? [[1, partial]] : []);

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays[0]);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenLastCalledWith(1, channelEmotes(1));
  });

  it('refetches the 7TV list when the Kick read succeeds on retry', async () => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    const staleList = [{ ...channelEmotes(1)[0], emotes: [{ id: 'stale-emote', name: 'StaleEmote' }] }];
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: true, value: staleList });
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });
    await expect(manager.fetchChatroomEmotes(activeRoom)).resolves.toBeNull();

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays[0]);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenLastCalledWith(1, channelEmotes(1));
    expect(manager.channelStvEmoteCache.get('1001')).toEqual(channelEmotes(1));
  });
});

describe('ConnectionManager initial-load recovery', () => {
  const failedHistory = { ok: false, failure: { type: 'timeout' } };

  beforeEach(() => {
    manager.storeCallbacks = callbacks;
  });

  it('retries a failed history load with backoff and leaves succeeded stages alone', async () => {
    app.kick.initialLoad.messages.mockResolvedValueOnce(failedHistory);
    const [firstDelay] = manager.config.stageRetryDelays;

    await expect(manager.addChatroom(room(1))).resolves.toBe('partial');
    expect(callbacks.addInitialChatroomMessages).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(firstDelay - 1);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(2);
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledExactlyOnceWith(1, [{ id: 'initial-message' }]);
    for (const succeeded of ['chatroomInfo', 'selfChatroomInfo', 'pollInfo']) {
      expect(app.kick.initialLoad[succeeded]).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays.reduce((a, b) => a + b, 0));
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(2);
  });

  it('gives up after the bounded number of retries', async () => {
    app.kick.initialLoad.messages.mockResolvedValue(failedHistory);
    const delays = manager.config.stageRetryDelays;

    await manager.addChatroom(room(1));
    await vi.advanceTimersByTimeAsync(delays.reduce((a, b) => a + b, 0));
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(1 + delays.length);

    await vi.advanceTimersByTimeAsync(delays.at(-1) * 2);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(1 + delays.length);
    expect(callbacks.addInitialChatroomMessages).not.toHaveBeenCalled();
  });

  it('retries abandoned stages when the network comes back', async () => {
    app.kick.initialLoad.messages.mockResolvedValue(failedHistory);
    const delays = manager.config.stageRetryDelays;
    await manager.addChatroom(room(1));
    await vi.advanceTimersByTimeAsync(delays.reduce((a, b) => a + b, 0) * 2);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(1 + delays.length);

    app.kick.initialLoad.messages.mockResolvedValue({ ok: true, value: { data: { data: { messages: [{ id: 'm' }] } } } });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);

    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(2 + delays.length);
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledExactlyOnceWith(1, [{ id: 'm' }]);
    expect(app.kick.initialLoad.chatroomInfo).toHaveBeenCalledOnce();
  });

  it('runs a pending retry at once when the network comes back and restarts its backoff', async () => {
    app.kick.initialLoad.messages.mockResolvedValueOnce(failedHistory).mockResolvedValueOnce(failedHistory);
    const [firstDelay] = manager.config.stageRetryDelays;
    await manager.addChatroom(room(1));

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(firstDelay);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(3);
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays.reduce((a, b) => a + b, 0));
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(3);
  });

  it('retries failed 7TV channel emotes without refetching the Kick emotes that loaded', async () => {
    const activeRoom = room(1);
    manager.chatrooms.set('1', activeRoom);
    app.kick.initialLoad.channel7tvEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });
    await manager.fetchChatroomEmotes(activeRoom);
    expect(callbacks.updateChannel7TVEmotes).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays[0]);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(1);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledExactlyOnceWith(1, channelEmotes(1));

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays.reduce((a, b) => a + b, 0));
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);
  });

  it('retries failed emotes and failed history of the same room load together', async () => {
    const activeRoom = room(1);
    app.kick.initialLoad.messages.mockResolvedValueOnce(failedHistory);
    app.kick.initialLoad.channelEmotes.mockResolvedValueOnce({ ok: false, failure: { type: 'timeout' } });
    await manager.addChatroom(activeRoom);
    await manager.fetchChatroomEmotes(manager.chatrooms.get('1'));

    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays[0]);
    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(2);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(2);
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledOnce();
    expect(callbacks.setKickEmotes).toHaveBeenCalledOnce();
    // The first attempt applies its 7TV result, and the retry applies a fresh one.
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['remove', 1],
    ['cleanup', 1],
    ['replace', 2],
  ])('stops retrying the old load after %s', async (action, expectedMessageLoads) => {
    app.kick.initialLoad.messages.mockResolvedValueOnce(failedHistory);
    await manager.addChatroom(room(1));

    if (action === 'remove') await manager.removeChatroom(1);
    if (action === 'cleanup') manager.cleanup();
    if (action === 'replace') await manager.addChatroom(room(1));
    await vi.advanceTimersByTimeAsync(manager.config.stageRetryDelays.reduce((a, b) => a + b, 0));

    expect(app.kick.initialLoad.messages).toHaveBeenCalledTimes(expectedMessageLoads);
    expect(callbacks.addInitialChatroomMessages).toHaveBeenCalledTimes(action === 'replace' ? 1 : 0);
  });
});

describe('ConnectionManager emote cache ownership', () => {
  beforeEach(() => {
    manager.storeCallbacks = callbacks;
  });

  it('drops both emote caches when each of 20 distinct rooms closes', async () => {
    for (let id = 1; id <= 20; id++) {
      await manager.addChatroom(room(id));
      await manager.fetchChatroomEmotes(manager.chatrooms.get(String(id)));
      expect(manager.emoteCache.size).toBe(1);
      expect(manager.channelStvEmoteCache.size).toBe(1);

      await manager.removeChatroom(id);
      expect(manager.emoteCache.size).toBe(0);
      expect(manager.channelStvEmoteCache.size).toBe(0);
    }
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(20);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(20);
  });

  it('keeps shared emote caches while another active room uses the same slug or user id', async () => {
    const first = room(1);
    const second = room(2);
    first.streamerData.slug = second.streamerData.slug = 'shared-channel';
    first.streamerData.user_id = second.streamerData.user_id = 7777;
    await manager.addChatroom(first);
    await manager.addChatroom(second);
    await manager.fetchChatroomEmotes(first);

    await manager.removeChatroom(1);
    expect(manager.emoteCache.has('shared-channel')).toBe(true);
    expect(manager.channelStvEmoteCache.has('7777')).toBe(true);

    await manager.fetchChatroomEmotes(second);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(1);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(1);
    expect(callbacks.setKickEmotes).toHaveBeenLastCalledWith(2, [{ name: 'KickEmote-shared-channel' }]);
    expect(callbacks.updateChannel7TVEmotes).toHaveBeenLastCalledWith(2, channelEmotes(7777 - 1000));

    await manager.removeChatroom(2);
    expect(manager.emoteCache.size).toBe(0);
    expect(manager.channelStvEmoteCache.size).toBe(0);
  });

  it('evicts only the cache key the closed room no longer shares', async () => {
    const slugOwner = room(1);
    const slugTwin = room(2);
    slugOwner.streamerData.slug = slugTwin.streamerData.slug = 'slug-shared';
    await manager.addChatroom(slugOwner);
    await manager.addChatroom(slugTwin);
    await manager.fetchChatroomEmotes(slugOwner);

    await manager.removeChatroom(1);
    expect(manager.emoteCache.has('slug-shared')).toBe(true);
    expect(manager.channelStvEmoteCache.has(String(slugOwner.streamerData.user_id))).toBe(false);

    const userOwner = room(3);
    const userTwin = room(4);
    userOwner.streamerData.user_id = userTwin.streamerData.user_id = 8888;
    await manager.addChatroom(userOwner);
    await manager.addChatroom(userTwin);
    await manager.fetchChatroomEmotes(userOwner);

    await manager.removeChatroom(3);
    expect(manager.emoteCache.has(userOwner.streamerData.slug)).toBe(false);
    expect(manager.channelStvEmoteCache.has('8888')).toBe(true);
  });

  it.each(['kick', '7tv'])('ignores a late %s emote reply after the room closes and reopens', async (provider) => {
    const stale = deferred();
    const requested = deferred();
    const bridge = provider === 'kick' ? 'channelEmotes' : 'channel7tvEmotes';
    app.kick.initialLoad[bridge].mockImplementationOnce(() => {
      requested.resolve();
      return stale.promise;
    });
    const first = room(1);
    await manager.addChatroom(first);
    const pending = manager.fetchChatroomEmotes(first);
    await requested.promise;

    const cache = provider === 'kick' ? manager.emoteCache : manager.channelStvEmoteCache;
    const key = provider === 'kick' ? 'streamer-1' : '1001';
    await manager.removeChatroom(1);
    expect(cache.size).toBe(0);

    const reopened = room(1);
    await manager.addChatroom(reopened);
    await manager.fetchChatroomEmotes(reopened);
    const fresh = cache.get(key);
    stale.resolve({ ok: true, value: provider === 'kick' ? [{ name: 'StaleKick' }] : channelEmotes(999) });
    await pending;
    expect(cache.get(key)).toBe(fresh);
  });

  it('keeps unchanged room caches across a new room list and drops rooms missing from it', async () => {
    const first = room(1);
    const second = room(2);
    await manager.initializeConnections([first, second], {}, callbacks);
    expect(app.kick.initialLoad.channelEmotes).toHaveBeenCalledTimes(2);
    expect(app.kick.initialLoad.channel7tvEmotes).toHaveBeenCalledTimes(2);

    const third = room(3);
    await manager.initializeConnections([first, third], {}, callbacks);
    expect(app.kick.initialLoad.channelEmotes.mock.calls.map(([slug]) => slug)).toEqual([
      'streamer-1', 'streamer-2', 'streamer-3',
    ]);
    expect(app.kick.initialLoad.channel7tvEmotes.mock.calls.map(([userId]) => userId)).toEqual([1001, 1002, 1003]);
    expect([...manager.emoteCache.keys()].sort()).toEqual(['streamer-1', 'streamer-3']);
    expect([...manager.channelStvEmoteCache.keys()].sort()).toEqual(['1001', '1003']);
  });
});
