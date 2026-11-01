// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Keep unrelated startup services out of this real store/action integration test.
vi.mock('../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../utils/services/connectionManager', () => ({ default: vi.fn() }));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({ default: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));
vi.mock('../src/renderer/src/components/Cosmetics/Badges', () => ({
  KickBadges: () => null, KickTalkBadges: () => null, StvBadges: () => null,
}));
vi.mock('../src/renderer/src/components/Messages/ModActions', () => ({ default: () => null }));
vi.mock('../src/renderer/src/utils/ChatUtils', () => ({ getTimestampFormat: () => '' }));

// A hidden or minimized page keeps its timers, but Chromium runs them on whole-second wake-ups.
const WAKE_INTERVAL_MS = 1000;

let useChatStore;
let chatroomSettings;

const chatEvent = (id) => ({
  event: 'App\\Events\\ChatMessageEvent',
  data: JSON.stringify({ id, type: 'message', content: `hello ${id}`, sender: { id: 7, username: 'viewer' } }),
});
const rowsIn42 = () => useChatStore.getState().messages[42] || [];
const idsIn42 = () => rowsIn42().map((message) => message.id);

const advanceByWakeUps = async (ms) => {
  for (let elapsed = 0; elapsed < ms; elapsed += WAKE_INTERVAL_MS) {
    await vi.advanceTimersByTimeAsync(WAKE_INTERVAL_MS);
  }
};

beforeEach(async () => {
  vi.useFakeTimers();
  chatroomSettings = { batching: true, batchingInterval: 1000 };
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      kick: { sendMessage: vi.fn(), sendReply: vi.fn() },
      store: { get: vi.fn(async (key) => (key === 'chatrooms' ? chatroomSettings : { enabled: false })) },
      logs: { add: vi.fn() },
      replyLogs: { add: vi.fn() },
      telemetry: { recordMessageSent: vi.fn(), recordError: vi.fn() },
    },
  });
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  useChatStore.setState({
    messages: {},
    chatrooms: [{ id: 42, username: 'streamer' }],
    currentUser: { id: 9, username: 'sender' },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('holds a batch until its timer runs and shows each queued message once, in order, when the wake-up is late', async () => {
  await useChatStore.getState().handleKickMessage(42, chatEvent('m1'));
  await useChatStore.getState().handleKickMessage(42, chatEvent('m2'));
  await useChatStore.getState().handleKickMessage(42, chatEvent('m3'));
  await vi.advanceTimersByTimeAsync(0);
  expect(idsIn42()).toEqual([]);

  // A throttled page can run the batch timer well after its interval; nothing queued may be lost.
  await vi.advanceTimersByTimeAsync(2500);
  expect(idsIn42()).toEqual(['m1', 'm2', 'm3']);

  // A message that arrives after that flush starts a new batch and is not flushed twice.
  await useChatStore.getState().handleKickMessage(42, chatEvent('m4'));
  await vi.advanceTimersByTimeAsync(2 * WAKE_INTERVAL_MS);
  expect(idsIn42()).toEqual(['m1', 'm2', 'm3', 'm4']);
});

it('shows a message delivered twice in one batch once', async () => {
  await useChatStore.getState().handleKickMessage(42, chatEvent('m1'));
  await useChatStore.getState().handleKickMessage(42, chatEvent('m1'));
  await vi.advanceTimersByTimeAsync(WAKE_INTERVAL_MS);
  expect(idsIn42()).toEqual(['m1']);
});

it('fails an unconfirmed send at its 30 s deadline when wake-ups come only on whole seconds', async () => {
  window.app.kick.sendMessage.mockReturnValue(new Promise(() => {}));
  void useChatStore.getState().sendMessage(42, 'no echo');
  await vi.advanceTimersByTimeAsync(0);

  await advanceByWakeUps(29000);
  expect(rowsIn42()[0].state).toBe('optimistic');

  await advanceByWakeUps(WAKE_INTERVAL_MS);
  expect(rowsIn42()[0]).toMatchObject({
    state: 'failed',
    failureReason: expect.stringMatching(/could not be confirmed/i),
  });
});

it('keeps a send confirmed by its echo before the deadline, even with coarse wake-ups', async () => {
  window.app.kick.sendMessage.mockReturnValue(new Promise(() => {}));
  void useChatStore.getState().sendMessage(42, 'echoed');
  await vi.advanceTimersByTimeAsync(0);

  await advanceByWakeUps(20000);
  useChatStore.getState().addMessage(42, {
    id: 'server-1', type: 'message', content: 'echoed', sender: { id: 9, username: 'sender' },
  });
  await advanceByWakeUps(15000);

  expect(rowsIn42()).toHaveLength(1);
  expect(rowsIn42()[0]).toMatchObject({ id: 'server-1', state: 'confirmed' });
  expect(rowsIn42()[0]).not.toHaveProperty('failureReason');
});

it('shows a connection change as soon as it is delivered, without waiting for a timer', () => {
  useChatStore.getState().handleKickConnection({
    chatroomId: 42, state: 'reconnecting', attempt: 2, reason: 'Socket closed',
  });
  expect(useChatStore.getState().kickConnectionStates['42']).toEqual({
    state: 'reconnecting', attempt: 2, reason: 'Socket closed',
  });

  useChatStore.getState().handleKickConnection({ chatroomId: 42, state: 'connected', attempt: 0 });
  expect(useChatStore.getState().kickConnectionStates['42']).toEqual({ state: 'connected', attempt: 0 });
});
