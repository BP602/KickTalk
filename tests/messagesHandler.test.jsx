// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node's experimental localStorage shadows jsdom's and is unusable here, so the handler gets an in-memory one.
vi.hoisted(() => {
  const values = new Map();
  const storage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  }
});
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import MessagesHandler from '../src/renderer/src/components/Messages/MessagesHandler';

// Keep unrelated startup services out of the real store and handler.
vi.mock('../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../utils/services/connectionManager', () => ({ default: vi.fn() }));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({ default: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));
// Emote parsing is outside this suite: each message renders its plain content.
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message?.content ?? null,
}));
vi.mock('../src/renderer/src/components/Cosmetics/Badges', () => ({
  KickBadges: () => null,
  KickTalkBadges: () => null,
  StvBadges: () => null,
}));
vi.mock('../src/renderer/src/components/Messages/ModActions', () => ({ default: () => null }));
// jsdom has no layout, so the real virtualizer would render zero rows. Render every row instead.
vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  const Virtuoso = React.forwardRef(({ data = [], itemContent, computeItemKey, className }, _ref) =>
    React.createElement(
      'div',
      { className },
      data.map((item, index) =>
        React.createElement(React.Fragment, { key: computeItemKey ? computeItemKey(index, item) : index }, itemContent(index, item)),
      ),
    ),
  );
  return { Virtuoso };
});
vi.mock('../src/renderer/src/utils/ChatUtils', async (importOriginal) => ({
  ...(await importOriginal()),
  getTimestampFormat: () => '',
}));

const ROOM = 42;
const SLUG = 'streamer';
const CREATED_AT = new Date(0).toISOString();

const settingsWith = (chatrooms = {}) => ({
  general: { timestampFormat: 'disabled' },
  moderation: {},
  notifications: {},
  chatrooms: { showModActions: true, ...chatrooms },
  sevenTV: {},
});

const chat = (id, username, content, senderId) => ({
  id,
  chatroom_id: ROOM,
  type: 'message',
  content,
  created_at: CREATED_AT,
  sender: { id: senderId, username, slug: username },
  metadata: {},
  deleted: false,
});

const reply = (id, username, content, senderId, original) => ({
  ...chat(id, username, content, senderId),
  type: 'reply',
  metadata: { original_sender: { id: original.senderId, username: original.username }, original_message: { id: `orig-${id}`, content: original.content } },
});

const support = (id, type, metadata, sender = { id: 7, username: 'system' }) => ({
  id,
  chatroom_id: ROOM,
  type,
  content: '',
  created_at: CREATED_AT,
  sender,
  metadata,
  deleted: false,
});

const system = (id, content) => ({
  id,
  chatroom_id: ROOM,
  type: 'system',
  content,
  created_at: CREATED_AT,
  metadata: {},
  deleted: false,
});

const modBan = (id) => ({
  id,
  chatroom_id: ROOM,
  type: 'mod_action',
  modAction: 'banned',
  modActionDetails: { user: { username: 'troll' }, banned_by: { username: 'mod1' } },
  created_at: CREATED_AT,
  metadata: {},
  deleted: false,
});

const renderList = (messages, chatrooms) =>
  render(
    <MessagesHandler
      messages={messages}
      chatroomId={ROOM}
      slug={SLUG}
      allStvEmotes={[]}
      subscriberBadges={[]}
      kickTalkBadges={[]}
      settings={settingsWith(chatrooms)}
      userChatroomInfo={{}}
      username="me"
      userId={9}
      donators={[]}
    />,
  );

const textOf = (node) => node?.textContent.replace(/\s+/g, ' ').trim();
const rowTexts = (container) => [...container.querySelectorAll('.chatMessageItem')].map(textOf);

beforeEach(() => {
  localStorage.clear();
  window.app = {
    kick: {
      getUserChatroomInfo: vi.fn(async (_slug, username) => ({ data: { id: 5, username, slug: username } })),
      getPinMessage: vi.fn(),
      sendMessage: vi.fn(),
      sendReply: vi.fn(),
    },
    store: { get: vi.fn(async () => ({ eventVisibility: {} })) },
    userDialog: { open: vi.fn() },
    reply: { open: vi.fn() },
    replyLogs: { get: vi.fn(async () => []) },
    logs: { add: vi.fn() },
    modActions: { getDeleteMessage: vi.fn() },
  };
  useChatStore.setState({
    messages: {},
    chatrooms: [{ id: ROOM, username: SLUG }],
    currentUser: { id: 9, username: 'me' },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('regular, reply and system lines', () => {
  it('renders regular chat lines in arrival order with each sender and body', () => {
    const { container } = renderList([
      chat('m1', 'alice', 'hello there', 1),
      chat('m2', 'bob', 'second line', 2),
      chat('m3', 'alice', 'third', 1),
    ]);

    expect(rowTexts(container)).toEqual(['alice: hello there', 'bob: second line', 'alice: third']);
  });

  it('shows a reply with the quoted original sender and text above the reply body', () => {
    const { container } = renderList([
      reply('r1', 'viewer_c', 'agreed', 3, { senderId: 2, username: 'viewer_b', content: 'first take' }),
    ]);

    expect(textOf(container.querySelector('.chatMessageReplyTextSenderUsername'))).toBe('@viewer_b:');
    expect(textOf(container.querySelector('.chatMessageReplyTextContent'))).toBe('first take');
    expect(textOf(container.querySelector('.chatMessageUsername'))).toBe('viewer_c:');
    expect(textOf(container.querySelector('.chatMessageContent'))).toBe('agreed');
  });

  it('shows system lines as their text and maps connection states to friendly labels', () => {
    const { container } = renderList([
      system('s1', 'connection-pending'),
      system('s2', 'connection-success'),
      system('s3', 'Refreshing 7TV emotes...'),
    ]);

    expect(rowTexts(container)).toEqual([
      'Connecting to Channel...',
      'Connected to Channel',
      'Refreshing 7TV emotes...',
    ]);
  });

  it('drops rows from other chatrooms and chat from silenced users, but keeps system lines', () => {
    localStorage.setItem('silencedUsers', JSON.stringify({ data: [{ id: 2, username: 'bob' }] }));

    const { container } = renderList([
      chat('m1', 'alice', 'visible', 1),
      chat('m2', 'bob', 'silenced line', 2),
      { ...chat('m3', 'viewer_c', 'other room', 3), chatroom_id: 99 },
      system('s1', 'Connected to Channel'),
    ]);

    expect(rowTexts(container)).toEqual(['alice: visible', 'Connected to Channel']);
  });

  it('keeps a deleted line in place with its text, and offers no reply action for it', () => {
    const { container, getByLabelText, queryByLabelText } = renderList([
      chat('m1', 'alice', 'gone soon', 1),
      { ...chat('m2', 'bob', 'still here', 2), deleted: true },
      chat('m3', 'viewer_c', 'after', 3),
    ]);

    expect(rowTexts(container)).toEqual(['alice: gone soon', 'bob: still here', 'viewer_c: after']);
    expect(getByLabelText('Reply to alice')).toBeTruthy();
    expect(queryByLabelText('Reply to bob')).toBeNull();
  });
});

describe('event visibility and filtering', () => {
  const timeoutRow = support('t', 'moderation', { action: 'timed_out', moderator: 'mod1', target_user: 'troll', duration: 10 });
  const banRow = support('b', 'moderation', { action: 'banned', moderator: 'mod1', target_user: 'troll' });

  const visibilityCases = [
    {
      label: 'subscription',
      key: 'subscriptions',
      row: support('s', 'subscription', { username: 'viewer_e', months: 3 }),
      text: 'viewer_e subscribed for 3 months!',
    },
    {
      label: 'reward',
      key: 'rewards',
      row: support('r', 'reward', { username: 'erin', reward_title: 'Hydrate' }),
      text: 'erin has redeemed Hydrate',
    },
    {
      label: 'stream start',
      key: 'streamStatus',
      row: support('l', 'stream_live', { streamer: 'streamer', stream_title: 'Speedruns' }),
      text: 'streamer is now live: Speedruns',
    },
    {
      label: 'host',
      key: 'hosts',
      row: support('h', 'host', { username: 'channel-three', numberOfViewers: 30, type: 'hosting' }),
      text: 'channel-three is now hosting for 30 viewers',
    },
    {
      label: 'goal progress',
      key: 'goalProgress',
      row: support('g', 'goal_progress', { goal_type: 'followers', current_value: 25, target_value: 100 }),
      text: 'Follower Goal progress: 25 / 100 (25% complete)',
    },
    { label: 'timeout', key: 'timeouts', row: timeoutRow, text: 'mod1 timed out troll for 10 minutes' },
    { label: 'ban', key: 'bans', row: banRow, text: 'mod1 banned troll' },
  ];

  it.each(visibilityCases)('shows $label rows unless their $key setting is off', ({ row, key, text }) => {
    const shown = renderList([row]);
    expect(rowTexts(shown.container)).toEqual([text]);
    shown.unmount();

    const hidden = renderList([row], { eventVisibility: { [key]: false } });
    expect(rowTexts(hidden.container)).toEqual([]);
  });

  it('hides bans without hiding timeouts when only the bans setting is off', () => {
    const { container } = renderList([timeoutRow, banRow], { eventVisibility: { bans: false } });

    expect(rowTexts(container)).toEqual(['mod1 timed out troll for 10 minutes']);
  });

  it('hides raid rows only while raid events are turned off', () => {
    const raid = support('rd', 'raid', { hosted: { username: 'channel-two', viewers_count: 888 } }, { id: 7, username: 'channel-two' });

    expect(rowTexts(renderList([raid]).container)).toHaveLength(1);
    cleanup();
    expect(rowTexts(renderList([raid], { eventVisibility: { raids: false } }).container)).toEqual([]);
  });

  it('hides mod action rows only while showModActions is off', () => {
    const ban = modBan('ma1');

    expect(rowTexts(renderList([ban]).container)).toEqual(['mod1 permanently banned troll']);
    cleanup();
    expect(rowTexts(renderList([ban], { showModActions: false }).container)).toEqual([]);
  });

  it('reads metadata stored as a JSON string for both the text and the visibility rule', () => {
    const row = support('s1', 'subscription', '{"username":"viewer_e","months":3}');

    expect(rowTexts(renderList([row]).container)).toEqual(['viewer_e subscribed for 3 months!']);
    cleanup();
    expect(rowTexts(renderList([row], { eventVisibility: { subscriptions: false } }).container)).toEqual([]);
  });
});

describe('support event text', () => {
  it.each([
    {
      label: 'a multi-recipient gift',
      row: support('g1', 'subscription', { username: 'gifter', gifted_usernames: ['a', 'b', 'c'], gifter_total: 12 }),
      text: 'gifter gifted 3 subscriptions to a, b, c (12 total)!',
    },
    {
      label: 'a single gift',
      row: support('g2', 'subscription', { username: 'gifter', gifted_usernames: ['a'] }),
      text: 'gifter gifted 1 subscription to a!',
    },
    {
      label: 'a tiered resubscription',
      row: support('s1', 'subscription', { username: 'viewer_e', months: 3, tier: 2 }),
      text: 'viewer_e subscribed (Tier 2) for 3 months!',
    },
    {
      label: 'a channel reward with cost and viewer input',
      row: support('r1', 'reward', { username: 'erin', reward_title: 'Hydrate', reward: { cost: 500 }, user_input: 'drink now' }),
      text: 'erin has redeemed Hydrate (500 points): drink now',
    },
    {
      label: 'a stream end',
      row: support('e1', 'stream_end', { streamer: 'streamer' }),
      text: 'streamer has ended the stream',
    },
    {
      label: 'a Kick gift',
      row: support('k1', 'kick_gift', { username: 'viewer_d', gift: { name: 'Rocket', amount: 5 } }),
      text: 'viewer_d sent Rocket 5',
    },
  ])('renders $label as its readable sentence', ({ row, text }) => {
    expect(rowTexts(renderList([row]).container)).toEqual([text]);
  });

  it('renders a support line as the username button that opens that user’s card', async () => {
    const { getByText } = renderList([support('s1', 'subscription', { username: 'viewer_e', months: 3 }, { id: 7, username: 'viewer_e' })]);

    fireEvent.click(getByText('viewer_e'));

    expect(window.app.kick.getUserChatroomInfo).toHaveBeenCalledWith(SLUG, 'viewer_e');
    await waitFor(() =>
      expect(window.app.userDialog.open).toHaveBeenCalledWith(
        expect.objectContaining({ sender: expect.objectContaining({ id: 5, username: 'viewer_e' }), chatroomId: ROOM }),
      ),
    );
  });

  it('keeps mixed line types in arrival order', () => {
    const { container } = renderList([
      system('s1', 'Connected to Channel'),
      chat('m1', 'alice', 'hi', 1),
      support('g1', 'subscription', { username: 'viewer_e', months: 3 }),
      support('h1', 'host', { username: 'channel-three', numberOfViewers: 30, type: 'hosting' }),
      support('m2', 'moderation', { action: 'banned', moderator: 'mod1', target_user: 'troll' }),
    ]);

    expect(rowTexts(container)).toEqual([
      'Connected to Channel',
      'alice: hi',
      'viewer_e subscribed for 3 months!',
      'channel-three is now hosting for 30 viewers',
      'mod1 banned troll',
    ]);
  });
});

describe('raid and host events from the chat store', () => {
  // Captured ChatMoveToSupportedChannelEvent sample (scripts/event-collection/kick-event-definitions-2025-09-16.md):
  // `channel` is channel-one (673 viewers) and `hosted` is channel-two (888 viewers).
  const raidSample = {
    channel: {
      id: 9001,
      slug: 'channel-one',
      current_livestream: { is_live: true, viewer_count: 673 },
    },
    slug: 'channel-two',
    hosted: {
      id: 9002,
      username: 'channel-two',
      slug: 'channel-two',
      viewers_count: 888,
      is_live: true,
    },
  };

  // Bug: the raider and target are swapped. channel-one raids channel-two, but the row reads "channel-two is raiding channel-one".
  // Repro: ChatProvider.handleChatMoveToSupportedChannelEvent maps `hosted` to the raider and `channel` to the target,
  // and SupportEventMessage renders that raider first. Card: "Fix: Raid events show raider and target the wrong way round".
  it.fails('raid rows name the raiding channel first and the channel it raids second', async () => {
    await useChatStore.getState().handleChatMoveToSupportedChannelEvent(ROOM, raidSample);
    const { container } = renderList(useChatStore.getState().messages[ROOM]);

    expect(rowTexts(container)).toHaveLength(1);
    expect(rowTexts(container)[0]).toMatch(/^channel-one is raiding channel-two/);
  });

  it('records no raid row when raid events are turned off', async () => {
    window.app.store.get.mockResolvedValueOnce({ eventVisibility: { raids: false } });

    await useChatStore.getState().handleChatMoveToSupportedChannelEvent(ROOM, raidSample);

    expect(useChatStore.getState().messages[ROOM] ?? []).toEqual([]);
  });

  it.each([
    {
      label: 'a host from another channel (StreamHostEvent)',
      action: 'handleStreamHostEvent',
      payload: { chatroom_id: 668, optional_message: null, number_viewers: 30, host_username: 'channel-three' },
      text: 'channel-three is now hosting for 30 viewers',
    },
    {
      label: 'a channel hosted by this room (StreamHostedEvent)',
      action: 'handleStreamHostedEvent',
      payload: {
        message: { id: 'h-1', numberOfViewers: 30, optionalMessage: null, createdAt: CREATED_AT },
        user: { id: 9003, username: 'channel-three', isSuperAdmin: false, verified: false },
      },
      text: 'channel-three is hosting this channel for 30 viewers',
    },
  ])('names the hosting channel as the actor for $label', async ({ action, payload, text }) => {
    await useChatStore.getState()[action](ROOM, payload);

    expect(rowTexts(renderList(useChatStore.getState().messages[ROOM]).container)).toEqual([text]);
  });
});
