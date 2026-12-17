import { afterEach, expect, it, vi } from 'vitest';
import './support/messageStubs';

vi.mock('../utils/themeUtils', () => ({ initTheme: vi.fn(), applyTheme: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn(async () => []) }));

const kickRoom = (id, isStreamerLive = false) => {
  const username = `streamer-${id}`;
  return {
    id,
    platform: 'kick',
    key: `kick:${id}`,
    username,
    order: id,
    isStreamerLive,
    streamerData: { id: 500 + id, user_id: 1000 + id, slug: username, user: { username } },
    channel7TVEmotes: [],
  };
};

const ok = (value) => ({ ok: true, value });

// Keep the unrelated 7TV connection offline without opening a network socket.
class OfflineSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = OfflineSocket.CONNECTING;

  close() {
    this.readyState = OfflineSocket.CLOSED;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('loads on-screen Kick history first without delaying or repeating a background mention', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.stubGlobal('WebSocket', OfflineSocket);
  if (typeof globalThis.CustomEvent !== 'function') {
    vi.stubGlobal(
      'CustomEvent',
      class extends Event {
        constructor(type, { detail }) {
          super(type);
          this.detail = detail;
        }
      },
    );
  }

  const backgrounds = [1, 2, 3, 4].map((id) => kickRoom(id, true));
  const later = backgrounds.at(-1);
  const [active, split, paired] = [5, 6, 7].map((id) => kickRoom(id));
  const twitch = { platform: 'twitch', id: 'twitch:70', broadcasterId: '70', username: paired.username, order: 8 };
  const rooms = [...backgrounds, active, split, paired];
  const storage = new Map(
    Object.entries({
      chatrooms: JSON.stringify([...rooms, twitch]),
      chatrooms_version: '3',
      chatroomPairs: JSON.stringify([{ kickKey: paired.key, twitchKey: twitch.id, combined: true }]),
      // A saved split slot that refers to the combined tab's Twitch half still shows its Kick room.
      splitPaneChatrooms: JSON.stringify([split.id, twitch.id]),
      kickId: '9',
      kickUsername: 'viewer',
    }),
  );
  vi.stubGlobal('localStorage', {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  });

  const live = {
    id: 'live-mention',
    type: 'message',
    content: 'hello @viewer',
    created_at: new Date().toISOString(),
    sender: { id: 10, username: 'chatter' },
  };
  const older = {
    ...live,
    id: 'older-message',
    content: 'before the app opened',
    created_at: new Date(Date.now() - 60_000).toISOString(),
    metadata: '{}',
  };
  let releaseHistory;
  const historyPending = new Promise((resolve) => {
    releaseHistory = resolve;
  });
  const history = vi.fn(async (channelId) => {
    await historyPending;
    const messages = channelId === later.streamerData.id ? [{ ...live, metadata: '{}' }, older] : [];
    return ok({ data: { data: { messages } } });
  });

  let publish;
  const realtime = {
    onEvent: (listener) => {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
    setRooms: vi.fn(async (descriptors) =>
      descriptors.map(({ chatroomId }) => ({
        kind: 'state',
        chatroomId,
        state: 'connected',
        attempt: 0,
      })),
    ),
  };
  const played = vi.fn(async () => {});
  vi.stubGlobal(
    'Audio',
    class {
      play = played;
    },
  );
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { pathname: '/fixture.html' },
      app: {
        kick: {
          realtime,
          initialLoad: {
            messages: history,
            chatroomInfo: async () => ok(null),
            selfChatroomInfo: async () => ok(null),
            pollInfo: async () => ok(null),
            channelEmotes: async () => ok([]),
            channel7tvEmotes: async () => ok([]),
          },
        },
        logs: { add: vi.fn() },
        store: {
          get: async (key) =>
            key === 'notifications' ? { enabled: true, sound: true, soundFile: 'fixture.wav' } : undefined,
        },
        notificationSounds: { getSoundUrl: async () => 'data:audio/wav;base64,' },
      },
    }),
  );

  const { default: store } = await import('../src/renderer/src/providers/ChatProvider.jsx');
  store.setState({ currentUser: { id: 9, username: 'viewer' } });
  store.getState().setCurrentChatroom(active.id);
  const startup = store.getState().initializeConnections();
  const visibleChannels = [active, split, paired].map((room) => room.streamerData.id);
  const historyCalls = () => history.mock.calls.map(([channelId]) => channelId);
  const messages = () => store.getState().messages[later.id];
  const expectOneMention = () => {
    expect(store.getState().getAllMentions()).toMatchObject([
      { chatroomId: later.id, messageId: live.id, type: 'mention', isRead: false },
    ]);
    expect(played).toHaveBeenCalledTimes(1);
  };

  try {
    await vi.advanceTimersByTimeAsync(0);
    const [registered] = realtime.setRooms.mock.calls[0];
    expect(registered).toHaveLength(rooms.length);
    expect(registered).toEqual(
      expect.arrayContaining(
        rooms.map((room) =>
          expect.objectContaining({
            chatroomId: room.id,
            channelId: room.streamerData.id,
          }),
        ),
      ),
    );
    const pendingCalls = historyCalls();
    expect(visibleChannels).toContain(pendingCalls[0]);
    expect(pendingCalls).not.toContain(later.streamerData.id);

    publish({
      kind: 'publication',
      chatroomId: later.id,
      channel: `chatrooms.${later.id}.v2`,
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify(live),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages()).toMatchObject([{ id: live.id, content: live.content, isRead: false }]);
    expectOneMention();

    releaseHistory();
    await vi.runAllTimersAsync();
    await startup;

    const requested = historyCalls();
    expect(requested.slice(0, visibleChannels.length)).toEqual(expect.arrayContaining(visibleChannels));
    expect(requested).toHaveLength(rooms.length);
    expect(requested).toEqual(expect.arrayContaining(rooms.map((room) => room.streamerData.id)));
    // The later history includes the live row too: retain its unread state and do not alert again.
    expect(messages()).toMatchObject([
      { id: older.id, isRead: true },
      { id: live.id, isRead: false },
    ]);
    expectOneMention();
  } finally {
    store.getState().cleanupConnections();
    releaseHistory();
    await vi.runAllTimersAsync();
    await startup;
  }
});
