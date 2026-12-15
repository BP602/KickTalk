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

const publishKickEvent = (name, data) =>
  useChatStore.getState().handleKickMessage(42, {
    event: `App\\Events\\${name}`,
    data: JSON.stringify(data),
  });

it.each(['channel only', 'notice first', 'notice last', 'celebration first'])(
  'logs one Kick subscription to its identified sender (%s)',
  async (order) => {
    await setup();
    const notice = { id: 'notice', username: 'fixture_subscriber', months: 3 };
    const channel = { username: notice.username, channel_id: 17, user_ids: [7] };
    if (order === 'notice first') await publishKickEvent('SubscriptionEvent', notice);
    if (order === 'celebration first') {
      await publishKickEvent('ChatMessageEvent', {
        id: 'celebration',
        type: 'celebration',
        celebration: { type: 'subscription_started' },
        sender: { username: notice.username, id: 7 },
      });
    }
    await publishKickEvent('ChannelSubscriptionEvent', channel);
    if (order === 'notice last') await publishKickEvent('SubscriptionEvent', notice);
    await publishKickEvent('ChannelSubscriptionEvent', channel);

    const state = useChatStore.getState();
    expect(state.messages[42]).toHaveLength(1);
    const [row] = state.messages[42];
    expect(row).toMatchObject({ type: 'subscription', sender: { username: notice.username, id: 7 } });
    if (order === 'notice first') expect(row).toMatchObject({ id: notice.id, metadata: { months: 3 } });
    expect(window.app.logs.add.mock.calls).toEqual([[
      { chatroomId: 42, userId: 7, message: expect.objectContaining({ id: row.id }) },
    ]]);
    expect(state.chatters[42]).toEqual([expect.objectContaining({ id: 7 })]);
  },
);

it.each([
  ['SubscriptionEvent', { username: 'fixture_subscriber', months: 2 }],
  ['ChannelSubscriptionEvent', { username: 'fixture_subscriber', user_ids: [] }],
  ['ChannelSubscriptionEvent', { username: 'fixture_subscriber', user_ids: [0] }],
  ['ChannelSubscriptionEvent', { username: 'fixture_subscriber', user_ids: [7, 9] }],
  ['GiftedSubscriptionsEvent', { gifter_username: 'fixture_gifter', gifted_usernames: ['fixture_recipient'] }],
])('%s with no attributable sender appears in chat but does not enter a user log', async (name, data) => {
  await setup();
  await publishKickEvent(name, data);

  const state = useChatStore.getState();
  expect(state.messages[42]).toEqual([expect.objectContaining({
    type: 'subscription',
    sender: { username: data.username ?? data.gifter_username },
  })]);
  expect(window.app.logs.add).not.toHaveBeenCalled();
  expect(state.chatters[42]).toBeUndefined();
});
