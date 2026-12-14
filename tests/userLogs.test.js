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

const setup = async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      store: { get: vi.fn(async (key) => (key === 'chatrooms' ? { batching: true, batchingInterval: 100 } : { enabled: false })) },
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
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// The user dialog reads only the sender's log, so a reply logged only to its thread never showed there.
it('logs plain messages and replies on receipt even with batching enabled', async () => {
  await setup();
  const { handleKickMessage } = useChatStore.getState();
  const receipts = [handleKickMessage(42, event('plain', 'message')), handleKickMessage(42, event('answer', 'reply'))];

  const { logs, replyLogs } = window.app;
  expect(logs.add.mock.calls.map(([entry]) => [entry.chatroomId, entry.userId, entry.message.id])).toEqual([
    [42, 7, 'plain'],
    [42, 7, 'answer'],
  ]);
  expect(replyLogs.add.mock.calls.map(([entry]) => entry.message.id)).toEqual(['answer']);
  await Promise.all(receipts);
});
