import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KickRealtimeController, PRIMARY_A, ROOM_A, MESSAGE_EVENT, createFixture, deferred, until } from './support/realtimeFixture.js';

describe('Kick history recovery through the renderer chat store', () => {
  const { chatroomId, channelId, streamerName } = ROOM_A;
  let fixture;
  let controller;
  let store;
  let messages;
  let liveBefore;

  const state = () => store.getState().kickConnectionStates[chatroomId]?.state;
  const rows = () => store.getState().messages[chatroomId] ?? [];
  const ids = () => rows().map(({ id }) => id);
  const row = (id, time = Date.now()) => ({
    id, chatroom_id: chatroomId, type: 'message', content: id, created_at: new Date(time).toISOString(),
    sender: { id: 1, username: 'fixture', identity: { color: '#ffffff', badges: [] } },
  });
  const historyResponse = (...entries) => ({
    ok: true,
    value: { data: { data: { messages: entries.map((entry) => ({ ...entry, metadata: '{}' })) } } },
  });
  const publish = (entry) => fixture.publish(PRIMARY_A, MESSAGE_EVENT, entry);

  async function holdReconnect() {
    fixture.heldChannels.add(PRIMARY_A);
    fixture.closeSocket(fixture.connections.at(-1), 1011, 'fixture drop');
    await until(() => state() === 'reconnecting', 'renderer outage state');
    await until(() => fixture.connections[1]?.pending.has(PRIMARY_A), 'held replacement primary ACK');
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fixture = await createFixture();
    fixture.heldChannels.add(PRIMARY_A);
    const listeners = new Set();
    controller = new KickRealtimeController({
      fetchImpl: fixture.fetchImpl,
      WebSocketImpl: fixture.WebSocketImpl,
      apiBaseUrl: fixture.baseUrl,
      getSession: async () => ({}),
      emit: (event) => listeners.forEach((listener) => listener(event)),
      maxAttempts: 3,
      minReconnectDelay: 10,
      maxReconnectDelay: 20,
    });

    const storage = new Map();
    const settled = (value) => async () => ({ ok: true, value });
    messages = vi.fn(async () => historyResponse());
    vi.stubGlobal('localStorage', {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    });
    if (typeof CustomEvent !== 'function') {
      vi.stubGlobal('CustomEvent', class CustomEvent extends Event {
        constructor(type, { detail } = {}) { super(type); this.detail = detail; }
      });
    }
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      location: { pathname: '/fixture.html' },
      app: {
        store: { get: async () => ({}) },
        logs: { add() {} },
        kick: {
          realtime: {
            onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            setRooms: (rooms) => controller.setRooms(rooms),
            retry: (roomId) => controller.retry(roomId),
          },
          getSelfInfo: async () => ({ id: 9, username: 'fixture-viewer' }),
          initialLoad: {
            messages,
            chatroomInfo: settled(null),
            selfChatroomInfo: settled(null),
            pollInfo: settled(null),
            channelEmotes: settled([]),
            channel7tvEmotes: settled([]),
          },
        },
      },
    }));
    // Suppress unrelated theme initialization and network services, not the Kick renderer client.
    vi.doMock('../utils/themeUtils.js', () => ({ applyTheme() {} }));
    vi.doMock('../utils/services/kick/kickAPI.js', async (importOriginal) => ({
      ...await importOriginal(), getKickTalkDonators: async () => [],
    }));
    const { default: SharedStvWebSocket } = await import('../utils/services/seventv/sharedStvWebSocket.js');
    vi.spyOn(SharedStvWebSocket.prototype, 'connect').mockImplementation(() => {});
    ({ default: store } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
    store.setState({ chatrooms: [{
      id: chatroomId,
      streamerData: { id: channelId, user_id: 1101, slug: streamerName, user: { username: streamerName } },
      channel7TVEmotes: [],
    }] });

    await store.getState().initializeConnections();
    await until(() => fixture.connections[0]?.pending.has(PRIMARY_A), 'held first primary ACK');
    expect(messages.mock.calls).toEqual([[channelId]]);
    fixture.releaseSubscription(PRIMARY_A);
    await until(() => state() === 'connected', 'renderer primary readiness');
    liveBefore = row('live-before');
    publish(liveBefore);
    await until(() => ids().includes(liveBefore.id), 'pre-outage message');
    expect(ids()).toEqual(['live-before']);
    expect(messages.mock.calls).toEqual([[channelId]]);
  });

  afterEach(async () => {
    try {
      store?.getState().cleanupConnections();
    } finally {
      try {
        controller?.close();
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
        vi.doUnmock('../utils/themeUtils.js');
        vi.doUnmock('../utils/services/kick/kickAPI.js');
        vi.unstubAllGlobals();
      }
    }
    expect(fixture?.errors ?? []).toEqual([]);
  });

  it('fills an outage in order without duplicating live or historical messages', async () => {
    await holdReconnect();
    const history = deferred();
    messages.mockReturnValueOnce(history.promise);
    const now = Date.now();
    const liveAfter = row('live-after', now);
    const outage2 = row('outage-2', now - 1);
    // ACK and publication arrive back-to-back while the history response is still held.
    fixture.releaseSubscription(PRIMARY_A);
    publish(liveAfter);
    try {
      await until(() => messages.mock.calls.length > 1 && ids().includes(liveAfter.id), 'pending history and post-ACK live message');
    } finally {
      history.resolve(historyResponse(liveAfter, outage2, outage2, row('outage-1', now - 2), liveBefore));
    }
    await until(() => ids().includes(outage2.id), 'history merged into chat');
    expect(ids()).toEqual(['live-before', 'outage-1', 'outage-2', 'live-after']);
    expect(messages.mock.calls).toEqual([[channelId], [channelId]]);
  });

  it('shows a system gap when recovery history fails and continues receiving live chat', async () => {
    await holdReconnect();
    messages.mockResolvedValueOnce({ ok: false, failure: { type: 'request_failed' } });
    fixture.releaseSubscription(PRIMARY_A);
    await until(() => rows().some(({ type }) => type === 'system'), 'visible chat gap');
    publish(row('live-after'));
    await until(() => ids().includes('live-after'), 'live message after failed history');
    expect(rows()).toEqual([
      expect.objectContaining({ id: 'live-before' }),
      expect.objectContaining({ type: 'system', content: expect.stringContaining('Some messages may be missing') }),
      expect.objectContaining({ id: 'live-after' }),
    ]);
    expect(messages.mock.calls).toEqual([[channelId], [channelId]]);
  });
});
