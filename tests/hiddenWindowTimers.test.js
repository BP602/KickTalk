import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

let useChatStore;
let pending;
let nextTimer;
const rows = () => useChatStore.getState().messages[42] || [];
const event = (id, content = id, senderId = 7) => ({
  event: 'ChatMessageEvent',
  data: JSON.stringify({ id, type: 'message', content, sender: { id: senderId, username: 'fixture_viewer' } }),
});
// Advancing wall time does NOT execute callbacks. A wake-up runs only the deadlines already due at that moment.
const advanceWithoutWake = (ms) => vi.setSystemTime(Date.now() + ms);
const wake = async () => {
  const due = [...pending].filter(([, timer]) => timer.at <= Date.now()).sort((a, b) => a[1].at - b[1].at);
  for (const [id, timer] of due) {
    if (!pending.delete(id)) continue;
    timer.callback(...timer.args);
    await Promise.resolve();
  }
};

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      kick: { sendMessage: vi.fn(() => new Promise(() => {})), sendReply: vi.fn() },
      store: { get: vi.fn(async key => key === 'chatrooms' ? { batching: true, batchingInterval: 1000 } : { enabled: false }) },
      logs: { add: vi.fn() }, replyLogs: { add: vi.fn() },
      telemetry: { recordSendOutcome: vi.fn(), recordError: vi.fn() },
    },
  });
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  useChatStore.setState({ messages: {}, chatrooms: [{ id: 42, username: 'fixture_streamer' }], currentUser: { id: 9, username: 'fixture_sender' } });
  pending = new Map(); nextTimer = 0;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay = 0, ...args) => {
    const id = ++nextTimer; pending.set(id, { callback, args, at: Date.now() + delay }); return id;
  });
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(id => { pending.delete(id); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps a delayed batch queued until an actual wake-up, then preserves order without duplicates', async () => {
  for (const id of ['m1', 'm2', 'm2', 'm3']) await useChatStore.getState().handleKickMessage(42, event(id));
  advanceWithoutWake(2500);
  expect(rows()).toEqual([]);
  await wake();
  expect(rows().map(row => row.id)).toEqual(['m1', 'm2', 'm3']);
  await wake();
  expect(rows().map(row => row.id)).toEqual(['m1', 'm2', 'm3']);
});

const replayCases = [['celebration', false], ['history', false], ['history', true]];
it.each(replayCases)('does not count a %s replay as the fifth pending chat message (batching %s)', async (replay, batching) => {
  const { default: ConnectionManager } = await import('../utils/services/connectionManager.js');
  let deliver;
  ConnectionManager.mockImplementationOnce(function () {
    this.initializeConnections = async (_rooms, handlers) => {
      deliver = (publication) => handlers.onKickMessage({ detail: { chatroomId: 42, ...publication } });
    };
    this.getConnectionStatus = () => ({});
  });
  const store = useChatStore.getState();
  await store.initializeConnections();
  const history = event('history');
  if (replay === 'history') store.addInitialChatroomMessages(42, [{ ...JSON.parse(history.data), metadata: '{}' }]);

  const { promise: settings, resolve: resume } = Promise.withResolvers();
  window.app.store.get.mockImplementation(() => settings);
  for (const id of ['one', 'two', 'three', 'four']) deliver(event(id));
  advanceWithoutWake(60_000);

  if (replay === 'celebration') {
    window.app.store.get.mockResolvedValueOnce({});
    await store.handleSubscriptionEvent(42, { id: 'sub', username: 'fixture_subscriber' });
  }
  const celebration = {
    event: 'ChatMessageEvent',
    data: JSON.stringify({
      id: 'celebration',
      type: 'celebration',
      sender: { username: 'fixture_subscriber' },
      celebration: { type: 'subscription_started' },
    }),
  };
  const stalled = () => window.__KT_CHAT_PIPELINE__.snapshot().stalled;
  const duplicate = replay === 'celebration' ? celebration : history;
  const previous = replay === 'celebration' ? ['sub'] : ['history'];
  deliver(duplicate);
  expect(rows().map((row) => row.id)).toEqual(previous);
  expect(stalled()).toBe(0);

  deliver(event('five'));
  expect(stalled()).toBe(1);
  deliver(duplicate);
  expect(stalled()).toBe(1);

  resume({ batching, batchingInterval: 1000 });
  await settings;
  if (batching) {
    expect(stalled()).toBe(1);
    advanceWithoutWake(1000);
    await wake();
  }
  expect(rows().map((row) => row.id)).toEqual([...previous, 'one', 'two', 'three', 'four', 'five']);
  expect(stalled()).toBe(0);
});

it('applies an overdue unconfirmed-send deadline at the next wake-up', async () => {
  void useChatStore.getState().sendMessage(42, 'unconfirmed');
  advanceWithoutWake(60000);
  expect(rows()[0].state).toBe('optimistic');
  await wake();
  expect(rows()[0]).toMatchObject({ state: 'failed', failureReason: expect.stringMatching(/could not be confirmed/i) });
});

it('reconciles a queued echo when its batch and the older send deadline both become runnable on restore', async () => {
  void useChatStore.getState().sendMessage(42, 'echoed');
  advanceWithoutWake(29500);
  await useChatStore.getState().handleKickMessage(42, event('server-1', 'echoed', 9));
  advanceWithoutWake(30500);
  expect(rows().map(row => row.state)).toEqual(['optimistic']);
  await wake(); // send timeout (30s) precedes batch flush (30.5s)
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ id: 'server-1', state: 'confirmed', isOptimistic: false });
  expect(rows()[0]).not.toHaveProperty('failureReason');
  expect(rows()[0]).not.toHaveProperty('failureCode');
});

it('keeps an echo flushed before the deadline confirmed at subsequent wake-ups', async () => {
  void useChatStore.getState().sendMessage(42, 'echoed');
  advanceWithoutWake(20000);
  await useChatStore.getState().handleKickMessage(42, event('server-1', 'echoed', 9));
  advanceWithoutWake(1000); await wake();
  advanceWithoutWake(39000); await wake();
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ id: 'server-1', state: 'confirmed' });
});

it('does not replace a definitively rejected send with a later identical message', async () => {
  window.app.kick.sendMessage.mockRejectedValue({ response: { status: 429 } });
  await useChatStore.getState().sendMessage(42, 'same content');
  await useChatStore.getState().handleKickMessage(42, event('later-other-send', 'same content', 9));
  advanceWithoutWake(1000); await wake();
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toMatchObject({ state: 'failed', failureReason: expect.stringMatching(/rate limit/i) });
  expect(rows()[1].id).toBe('later-other-send');
});

it('prefers the current pending send over an older uncertain send with identical content', async () => {
  void useChatStore.getState().sendMessage(42, 'same content');
  advanceWithoutWake(60000); await wake();
  const oldTempId = rows()[0].tempId;
  void useChatStore.getState().sendMessage(42, 'same content');
  await useChatStore.getState().handleKickMessage(42, event('current-echo', 'same content', 9));
  advanceWithoutWake(1000); await wake();
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toMatchObject({ tempId: oldTempId, state: 'failed', failureCode: 'SEND_TIMEOUT' });
  expect(rows()[1]).toMatchObject({ id: 'current-echo', state: 'confirmed' });
});

it('applies disconnect and reconnect immediately without waking any timer', () => {
  useChatStore.getState().handleKickConnection({ chatroomId: 42, state: 'reconnecting', attempt: 2 });
  expect(useChatStore.getState().kickConnectionStates['42'].state).toBe('reconnecting');
  useChatStore.getState().handleKickConnection({ chatroomId: 42, state: 'connected', attempt: 0 });
  expect(useChatStore.getState().kickConnectionStates['42']).toEqual({ state: 'connected', attempt: 0 });
});
