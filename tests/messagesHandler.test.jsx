import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';
import './support/componentStubs';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import MessagesHandler from '../src/renderer/src/components/Messages/MessagesHandler';
import Message from '../src/renderer/src/components/Messages/Message';
import { ComposerIdentityContext } from '../src/renderer/src/components/Chat/composerIdentity';

// Emote parsing is outside this suite: each message renders its plain content.
vi.mock('../src/renderer/src/utils/MessageParser', () => ({
  MessageParser: ({ message }) => message?.content ?? null,
}));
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
  chatrooms: { ...chatrooms },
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

const listElement = (messages, chatrooms) => (
  <ComposerIdentityContext.Provider value="main">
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
    />
  </ComposerIdentityContext.Provider>
);

const renderList = (messages, chatrooms) => render(listElement(messages, chatrooms));

const textOf = (node) => node?.textContent.replace(/\s+/g, ' ').trim();
const rowTexts = (container) => [...container.querySelectorAll('.chatMessageItem')].map(textOf);

beforeEach(() => {
  localStorage.clear();
  window.app = {
    kick: {
      getUserChatroomInfo: vi.fn(async (_slug, username) => ({ data: { id: 5, username, slug: username } })),
      getPinMessage: vi.fn(),
      getSilenceUser: vi.fn(),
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
    chatters: {},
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

    expect(rowTexts(container)).toEqual(['alice hello there', 'bob second line', 'alice third']);
  });

  it('shows a reply with the quoted original sender and text above the reply body', () => {
    const { container } = renderList([
      reply('r1', 'viewer_c', 'agreed', 3, { senderId: 2, username: 'viewer_b', content: 'first take' }),
    ]);

    expect(textOf(container.querySelector('.chatMessageReplyTextSenderUsername'))).toBe('@viewer_b');
    expect(textOf(container.querySelector('.chatMessageReplyTextContent'))).toBe('first take');
    expect(textOf(container.querySelector('.chatMessageUsername'))).toBe('viewer_c');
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

    expect(rowTexts(container)).toEqual(['alice visible', 'Connected to Channel']);
  });

  it('keeps a deleted line in place with its text, and offers no reply action for it', () => {
    const { container, getByLabelText, queryByLabelText } = renderList([
      chat('m1', 'alice', 'gone soon', 1),
      { ...chat('m2', 'bob', 'still here', 2), deleted: true },
      chat('m3', 'viewer_c', 'after', 3),
    ]);

    expect(rowTexts(container)).toEqual(['alice gone soon', 'bob still here', 'viewer_c after']);
    expect(getByLabelText('Reply to alice')).toBeTruthy();
    expect(queryByLabelText('Reply to bob')).toBeNull();
  });
});

describe('Kick account mute from a live message', () => {
  it('mutes the replier rather than the quoted sender and only hides their rows after Kick confirms', async () => {
    const request = Promise.withResolvers();
    const mute = window.app.kick.getSilenceUser.mockReturnValue(request.promise);
    const { container, getByRole, getByText, queryByText } = renderList([
      chat('m1', 'alice', 'original line', 1),
      chat('m2', 'bob', 'earlier from bob', 2),
      reply('r1', 'bob', 'reply from bob', 2, { senderId: 1, username: 'alice', content: 'original line' }),
    ]);
    const row = (id) => within(container.querySelector(`[data-message-id="${id}"]`));

    fireEvent.click(row('r1').getByRole('button', { name: 'Mute bob' }));
    expect(row('r1').getByRole('button', { name: 'Muting bob…' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(row('m2').getByRole('button', { name: 'Mute bob' }));
    expect(mute).toHaveBeenCalledExactlyOnceWith(2);
    expect(localStorage.getItem('silencedUsers')).toBeNull();
    expect(queryByText('reply from bob')).not.toBeNull();

    await act(async () => request.resolve({ status: 204 }));
    expect(queryByText('reply from bob')).toBeNull();
    expect(queryByText('earlier from bob')).toBeNull();
    expect(getByRole('button', { name: 'Mute alice' })).toBeTruthy();

    // A card or Settings unmute writes in a different window, which sends the native event.
    act(() => {
      localStorage.setItem('silencedUsers', JSON.stringify({ data: [] }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'silencedUsers' }));
    });
    expect(getByText('reply from bob')).toBeTruthy();
    expect(getByText('earlier from bob')).toBeTruthy();
  });

  it('keeps a failed mute local to its row and merges a retry with a concurrent successful mute', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const mute = window.app.kick.getSilenceUser
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({ status: 200 });
    const { container, getByRole, queryByText } = renderList([
      chat('m1', 'alice', 'plain alice line', 1),
      chat('m2', 'bob', 'plain bob line', 2),
    ]);

    fireEvent.click(getByRole('button', { name: 'Mute alice' }));
    fireEvent.click(getByRole('button', { name: 'Mute bob' }));
    await act(async () => second.resolve({ status: 204 }));
    await act(async () => first.reject(new Error('private transport payload')));

    const row = within(container.querySelector('[data-message-id="m1"]'));
    expect(row.getByRole('alert').textContent).toBe("Couldn't mute this user. Try again.");
    expect(queryByText('plain bob line')).toBeNull();

    await act(async () => fireEvent.click(row.getByRole('button', { name: 'Mute alice' })));
    expect(queryByText('plain alice line')).toBeNull();
    expect(mute.mock.calls).toEqual([[1], [2], [1]]);
    expect(JSON.parse(localStorage.getItem('silencedUsers'))).toEqual({
      data: [{ id: 2, username: 'bob' }, { id: 1, username: 'alice' }],
    });
  });

  it('offers mute on retained chat but not self, deleted or system rows or while signed out', () => {
    const { getAllByRole, queryByRole } = renderList([
      chat('m1', 'alice', 'plain line', 1),
      chat('m2', 'me', 'my line', '9'),
      { ...chat('m3', 'archived', 'old line', 3), is_old: true },
      { ...chat('m4', 'removed', 'deleted line', 4), deleted: true },
      system('s1', 'connection-success'),
    ]);

    expect(getAllByRole('button', { name: /^Mute / }).map((button) => button.getAttribute('aria-label')))
      .toEqual(['Mute alice', 'Mute archived']);
    act(() => useChatStore.setState({ currentUser: null }));
    expect(queryByRole('button', { name: /^Mute / })).toBeNull();
  });

  it('uses the verified preload identity before the renderer account cache is populated', () => {
    useChatStore.setState({ currentUser: null });
    window.app.auth = { getKickAccountId: () => '9' };
    const { getByRole, queryByRole } = renderList([
      chat('m1', 'alice', 'plain line', 1),
      chat('m2', 'me', 'my line', 9),
    ]);
    expect(getByRole('button', { name: 'Mute alice' })).toBeTruthy();
    expect(queryByRole('button', { name: 'Mute me' })).toBeNull();
  });

  it('does not expose a mute in the detached reply-thread history', () => {
    const line = chat('m1', 'alice', 'thread line', 1);
    const { getByText, queryByRole } = render(
      <Message type="replyThread" message={line} chatroomId={ROOM} settings={settingsWith()} />,
    );
    expect(getByText('thread line')).toBeTruthy();
    expect(queryByRole('button', { name: /^Mute / })).toBeNull();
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

  it.each([
    { permanent: false, key: 'timeouts', specific: 'mod1 timed out troll for 10 minutes' },
    { permanent: true, key: 'bans', specific: 'mod1 banned troll' },
  ])('uses the shared removal switch for Kick $key without adding a second notice', ({ permanent, key, specific }) => {
    useChatStore.setState({
      messages: {
        [ROOM]: [
          chat('affected', 'troll', 'affected chat line', 13),
          { ...chat('single-delete', 'other', 'individually deleted line', 14), deleted: true },
        ],
      },
    });
    useChatStore.getState().handleUserBanned(ROOM, {
      user: { id: 13, username: 'troll' },
      banned_by: { username: 'mod1' },
      permanent,
      duration: 10,
    });
    const rows = useChatStore.getState().messages[ROOM];
    const off = renderList(rows);
    expect(rowTexts(off.container)).toEqual(['troll affected chat line', 'other individually deleted line', specific]);
    expect(off.container.querySelector('[data-message-id="affected"].deleted')).not.toBeNull();
    off.unmount();

    const on = renderList(rows, { eventVisibility: { messageRemovals: true } });
    expect(rowTexts(on.container)).toEqual(['other individually deleted line', specific]);
    on.unmount();

    const fallback = renderList(rows, { eventVisibility: { messageRemovals: true, [key]: false } });
    expect(rowTexts(fallback.container)).toEqual([
      'other individually deleted line', "troll's messages were removed by a moderator",
    ]);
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

  it('reads metadata stored as a JSON string for both the text and the visibility rule', () => {
    const row = support('s1', 'subscription', '{"username":"viewer_e","months":3}');

    expect(rowTexts(renderList([row]).container)).toEqual(['viewer_e subscribed for 3 months!']);
    cleanup();
    expect(rowTexts(renderList([row], { eventVisibility: { subscriptions: false } }).container)).toEqual([]);
  });

  it('updates cached rows when settings, mutes and row replacements change without remounting', () => {
    const plain = chat('m1', 'alice', 'hello there', 1);
    const subscription = support('s1', 'subscription', { username: 'viewer_e', months: 3 });
    const target = chat('m2', 'troll', 'affected line', 13);
    const view = renderList([plain, subscription, target]);
    expect(rowTexts(view.container)).toEqual([
      'alice hello there',
      'viewer_e subscribed for 3 months!',
      'troll affected line',
    ]);

    view.rerender(listElement([plain, subscription, target], { eventVisibility: { subscriptions: false } }));
    expect(rowTexts(view.container)).toEqual(['alice hello there', 'troll affected line']);

    view.rerender(listElement([plain, subscription, target], { eventVisibility: { subscriptions: true, messageRemovals: true } }));
    expect(rowTexts(view.container)).toEqual([
      'alice hello there',
      'viewer_e subscribed for 3 months!',
      'troll affected line',
    ]);

    const banned = { ...target, deleted: true, modAction: 'banned' };
    view.rerender(listElement([plain, subscription, banned], { eventVisibility: { messageRemovals: true } }));
    expect(rowTexts(view.container)).toEqual(['alice hello there', 'viewer_e subscribed for 3 months!']);

    const unbanned = { ...target, deleted: false, modAction: 'unbanned' };
    view.rerender(listElement([plain, subscription, unbanned], { eventVisibility: { messageRemovals: true } }));
    expect(rowTexts(view.container)).toEqual([
      'alice hello there',
      'viewer_e subscribed for 3 months!',
      'troll affected line',
    ]);

    act(() => {
      localStorage.setItem('silencedUsers', JSON.stringify({ data: [{ id: 1, username: 'alice' }] }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'silencedUsers' }));
    });
    expect(rowTexts(view.container)).toEqual([
      'viewer_e subscribed for 3 months!',
      'troll affected line',
    ]);
  });

  it('keeps late history prepends in order when earlier rows were already cached', () => {
    const liveA = chat('m2', 'alice', 'live first', 1);
    const liveB = chat('m3', 'bob', 'live second', 2);
    const view = renderList([liveA, liveB], { eventVisibility: { subscriptions: false } });
    expect(rowTexts(view.container)).toEqual(['alice live first', 'bob live second']);

    const older = { ...chat('m1', 'carol', 'older line', 3), is_old: true };
    const hiddenEvent = { ...support('s1', 'subscription', { username: 'viewer_e', months: 3 }), is_old: true };
    view.rerender(listElement([hiddenEvent, older, liveA, liveB], { eventVisibility: { subscriptions: false } }));
    expect(rowTexts(view.container)).toEqual([
      'carol older line',
      'alice live first',
      'bob live second',
    ]);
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
      'alice hi',
      'viewer_e subscribed for 3 months!',
      'channel-three is now hosting for 30 viewers',
      'mod1 banned troll',
    ]);
  });
});

describe('raid and host events from the chat store', () => {
  // ChatMoveToSupportedChannelEvent in the captured shape (scripts/event-collection/kick-event-definitions-2025-09-16.md), names anonymised.
  // Kick publishes it on the raiding channel's own `channel.<id>` feed: `channel` is the raider (channel-one, this room),
  // `hosted` and the top-level `slug` are the channel being raided (channel-two). `hosted.viewers_count` is the raid size.
  const raidSample = {
    channel: {
      id: 9001,
      user_id: 9101,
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

  it('raid rows name the raiding channel first, the channel it raids second, and the raid size', async () => {
    await useChatStore.getState().handleChatMoveToSupportedChannelEvent(ROOM, raidSample);
    const { container } = renderList(useChatStore.getState().messages[ROOM]);

    expect(rowTexts(container)).toEqual(['channel-one is raiding channel-two with 888 viewers!']);
  });

  it('attributes the raid row, chatter and log entry to the raiding channel, and opens its user card', async () => {
    await useChatStore.getState().handleChatMoveToSupportedChannelEvent(ROOM, raidSample);
    const [row] = useChatStore.getState().messages[ROOM];

    expect(row.sender).toEqual({ id: 9101, username: 'channel-one' });
    expect(useChatStore.getState().chatters[ROOM]).toEqual([{ id: 9101, username: 'channel-one' }]);
    expect(window.app.logs.add).toHaveBeenCalledWith(expect.objectContaining({ chatroomId: ROOM, userId: 9101 }));

    const { getByText } = renderList([row]);
    fireEvent.click(getByText('channel-one'));

    expect(window.app.kick.getUserChatroomInfo).toHaveBeenCalledWith(SLUG, 'channel-one');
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
