import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

let useChatStore;
const event = (id, type) => ({
  event: 'ChatMessageEvent',
  data: JSON.stringify({
    id, type, content: id, sender: { id: 7, username: 'fixture_viewer' },
    ...(type === 'reply' && { metadata: { original_message: { id: 'parent' } } }),
  }),
});

const setup = async (batching) => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      store: { get: vi.fn(async (key) => (key === 'chatrooms' ? { batching, batchingInterval: 100 } : { enabled: false })) },
      logs: { add: vi.fn() },
      replyLogs: { add: vi.fn() },
      telemetry: { recordSendOutcome: vi.fn(), recordError: vi.fn() },
    },
  });
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  useChatStore.setState({ messages: {}, chatrooms: [{ id: 42, username: 'fixture_streamer' }] });
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The user dialog reads only the sender's log, so a reply logged only to its thread never showed there.
it.each([false, true])('logs a reply to the sender log as well as its thread (batching %s)', async (batching) => {
  await setup(batching);
  const store = useChatStore.getState();
  await store.handleKickMessage(42, event('plain', 'message'));
  await store.handleKickMessage(42, event('answer', 'reply'));
  await vi.advanceTimersByTimeAsync(200);

  const { logs, replyLogs } = window.app;
  expect(logs.add.mock.calls.map(([entry]) => [entry.chatroomId, entry.userId, entry.message.id])).toEqual([
    [42, 7, 'plain'],
    [42, 7, 'answer'],
  ]);
  expect(replyLogs.add.mock.calls.map(([entry]) => entry.message.id)).toEqual(['answer']);
});
