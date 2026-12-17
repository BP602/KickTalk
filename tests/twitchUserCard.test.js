import { expect, it } from 'vitest';
import { TWITCH_CARD_ROWS, hidesTwitchCardRow, twitchCardRows } from '../src/renderer/src/utils/twitchCardRows.js';
import {
  TWITCH_USER_CARD_MAX_ROWS,
  twitchUserCardLogs,
  twitchUserCardOpenPayload,
} from '../src/main/services/twitchUserCardPayload.js';

const ROOM = 'twitch:42';
const ALICE = 'twitch:13';
const SESSION = '123e4567-e89b-42d3-a456-426614174000';
const sender = (id = ALICE) => ({ id, username: 'alice', displayName: 'Alice', identity: { color: '#123456' } });

const row = (id, extra = {}) => ({
  platform: 'twitch',
  chatroom_id: ROOM,
  id,
  created_at: '2026-01-01T00:00:01.000Z',
  type: 'message',
  content: `text ${id}`,
  sender: sender(),
  fragments: [],
  badges: [],
  reply: null,
  ...extra,
});

const ids = (rows) => rows.map((entry) => entry.id);

it('keeps only sent messages of this sender in this room, apart from other platforms with the same number', () => {
  const bob = sender('twitch:14');
  const messages = [
    row('kept'),
    row('sent', { state: 'sent' }),
    row('reply', { type: 'reply', reply: { parent_user_id: '14' } }),
    row('other-room', { chatroom_id: 'twitch:99' }),
    row('other-sender', { sender: bob }),
    // Another sender's reply that merely quotes Alice is not Alice's message.
    row('quotes-alice', { sender: bob, type: 'reply', reply: { parent_user_id: '13', parent_user_login: 'alice' } }),
    row('pending', { id: 'twitch-pending:1', state: 'pending' }),
    row('failed', { state: 'failed' }),
    row('uncertain', { state: 'uncertain' }),
    row('held', { id: 'twitch-hold:abc' }),
    row('notice', { type: 'system' }),
    { ...row('kick'), platform: 'kick', chatroom_id: 42, sender: { id: 13, username: 'alice' } },
    null,
  ];
  expect(ids(twitchCardRows(messages, ROOM, ALICE, false))).toEqual(['kept', 'sent', 'reply']);

  const seven = 'twitch:7';
  const sevens = [
    { ...row('kick-seven'), platform: 'kick', chatroom_id: 42, sender: { id: 7, username: 'kick_seven' } },
    { ...row('kick-string'), sender: { id: '7', username: 'kick_seven' } },
    row('twitch-seven', { sender: sender(seven) }),
  ];
  expect(ids(twitchCardRows(sevens, ROOM, seven, false))).toEqual(['twitch-seven']);
});

it('hides removed rows only while Chat Events hides message removals, and returns the retained row objects', () => {
  const removed = row('removed', { deleted: true });
  const kept = row('kept');
  const messages = [removed, kept];
  expect(twitchCardRows(messages, ROOM, ALICE, false)).toEqual([removed, kept]);
  expect(twitchCardRows(messages, ROOM, ALICE, false)[1]).toBe(kept);
  expect(twitchCardRows(messages, ROOM, ALICE, true)).toEqual([kept]);
  expect(hidesTwitchCardRow(removed, true)).toBe(true);
  expect(hidesTwitchCardRow(removed, false)).toBe(false);
  expect(hidesTwitchCardRow(kept, true)).toBe(false);
});

it('returns the latest hundred rows oldest first and nothing for a missing room or sender', () => {
  const messages = Array.from({ length: TWITCH_CARD_ROWS + 20 }, (_, index) => row(`m${index}`));
  const rows = twitchCardRows(messages, ROOM, ALICE, false);
  expect(rows).toHaveLength(TWITCH_CARD_ROWS);
  expect(rows[0].id).toBe('m20');
  expect(rows.at(-1).id).toBe(`m${TWITCH_CARD_ROWS + 19}`);
  expect(twitchCardRows(undefined, ROOM, ALICE, false)).toEqual([]);
  expect(twitchCardRows(messages, ROOM, '', false)).toEqual([]);
  expect(TWITCH_USER_CARD_MAX_ROWS).toBe(TWITCH_CARD_ROWS);
});

const open = (extra = {}) => ({
  platform: 'twitch',
  sessionId: SESSION,
  chatroomId: ROOM,
  accountId: '7',
  room: { username: 'twitch_room', displayName: 'Twitch Room' },
  sender: sender(),
  badges: [{ set_id: 'vip', id: '1', info: 'extra' }],
  badgeMap: { 'vip/1': 'https://static-cdn.jtvnw.net/badges/v1/vip/2' },
  userStyle: null,
  emoteSets: [],
  logs: [row('a')],
  cords: [10, 20],
  ...extra,
});

it('accepts a well-formed card and keeps the account in the session instead of the window data', () => {
  const { session, data } = twitchUserCardOpenPayload(open());
  expect(session).toEqual({ id: SESSION, accountId: '7', chatroomId: ROOM, senderId: ALICE });
  expect(data).toEqual({
    platform: 'twitch',
    sessionId: SESSION,
    chatroomId: ROOM,
    room: { username: 'twitch_room', displayName: 'Twitch Room' },
    sender: sender(),
    badges: [{ set_id: 'vip', id: '1' }],
    badgeMap: { 'vip/1': 'https://static-cdn.jtvnw.net/badges/v1/vip/2' },
    userStyle: null,
    emoteSets: [],
    logs: [row('a')],
    canMute: true,
    canModerate: false,
    muted: false,
    cords: [10, 20],
  });
});

it('offers moderation only when the opener allows it and the sender is not the account itself', () => {
  expect(twitchUserCardOpenPayload(open({ canModerate: true })).data.canModerate).toBe(true);
  for (const canModerate of [undefined, false, 'yes', 1, {}]) {
    expect(twitchUserCardOpenPayload(open({ canModerate })).data.canModerate).toBe(false);
  }
  expect(twitchUserCardOpenPayload(open({ canModerate: true, accountId: '13' })).data.canModerate).toBe(false);
});

it.each([
  ['another platform', { platform: 'kick' }],
  ['a session ID that is not a UUID', { sessionId: 'session-1' }],
  ['a Kick room', { chatroomId: '42' }],
  ['a room without a number', { chatroomId: 'twitch:' }],
  ['a numeric account', { accountId: 7 }],
  ['a non-numeric account', { accountId: 'seven' }],
  ['a bare sender ID', { sender: { ...sender(), id: '13' } }],
  ['a sender ID that is not a number', { sender: { ...sender(), id: 'twitch:abc' } }],
  ['a sender login with spaces', { sender: { ...sender(), username: 'bad name' } }],
  ['a room login with a path', { room: { username: '../x', displayName: 'X' } }],
  ['one coordinate', { cords: [1] }],
  ['a non-finite coordinate', { cords: [Number.NaN, 1] }],
  ['logs that are not a list', { logs: { length: 1 } }],
  ['more logs than a card holds', { logs: Array.from({ length: TWITCH_USER_CARD_MAX_ROWS + 1 }, (_, i) => row(`m${i}`)) }],
])('refuses a card with %s', (_, extra) => {
  expect(twitchUserCardOpenPayload(open(extra))).toBeNull();
});

it('refuses anything that is not a record', () => {
  for (const value of [null, undefined, 'twitch', 7, [], () => {}]) expect(twitchUserCardOpenPayload(value)).toBeNull();
});

it('drops rows that are not the session sender\'s sent messages and strips every other field', () => {
  const session = { id: SESSION, accountId: '7', chatroomId: ROOM, senderId: ALICE };
  const rich = row('rich', {
    token: 'secret-token',
    sender: { ...sender(), email: 'a@example.test', identity: { color: '#123456', badges: [{ x: 1 }] } },
    fragments: [{ type: 'text', text: 'hi ', cheermote: null, emote: null, href: 'javascript:alert(1)' },
      { type: 'emote', text: 'Kappa', emote: { id: '25', owner_id: 'x' } },
      { type: 'emote', text: 'bad', emote: { id: '../other' } },
      { type: 'gif', text: '[Wave]', gif: { url: 'https://media4.giphy.com/media/fixture/giphy.gif?cid=one&ct=g', other: 'secret-token' } },
      { type: 'gif', text: '[Unsupported]', gif: { url: 'https://example.test/image.gif' } }],
    badges: [{ set_id: 'vip', id: '1', info: 'x' }, { set_id: '', id: '1' }, null],
    cheerBits: 100,
    rewardTitle: 'Hydrate',
    sourceLogin: 'other_room',
    sourceBroadcasterId: '99',
    deleted: true,
  });
  const logs = twitchUserCardLogs([
    rich,
    row('sent', { state: 'sent' }),
    row('rich'),
    row('other-room', { chatroom_id: 'twitch:99' }),
    row('other-sender', { sender: sender('twitch:14') }),
    row('kick', { platform: 'kick' }),
    row('pending', { state: 'pending' }),
    row('failed', { state: 'failed' }),
    row('uncertain', { state: 'uncertain' }),
    row('pending-id', { id: 'twitch-pending:1' }),
    row('hold-id', { id: 'twitch-hold:1' }),
    row('system', { type: 'system' }),
    row('too-long', { content: 'x'.repeat(2001) }),
    'text',
    null,
  ], session);

  expect(ids(logs)).toEqual(['rich', 'sent']);
  expect(logs[0]).toEqual({
    platform: 'twitch',
    chatroom_id: ROOM,
    id: 'rich',
    created_at: '2026-01-01T00:00:01.000Z',
    type: 'message',
    content: 'text rich',
    sender: sender(),
    fragments: [
      { type: 'text', text: 'hi ' },
      { type: 'emote', text: 'Kappa', emote: { id: '25' } },
      { type: 'emote', text: 'bad' },
      { type: 'gif', text: '[Wave]', gif: { url: 'https://media4.giphy.com/media/fixture/giphy.gif?cid=one&ct=g' } },
      { type: 'gif', text: '[Unsupported]' },
    ],
    badges: [{ set_id: 'vip', id: '1' }],
    reply: null,
    deleted: true,
    cheerBits: 100,
    rewardTitle: 'Hydrate',
    sourceLogin: 'other_room',
    sourceBroadcasterId: '99',
  });
  expect(JSON.stringify(logs)).not.toMatch(/secret-token|example\.test|javascript:/);
});

it('copies a reply\'s quote only for reply rows', () => {
  const session = { id: SESSION, accountId: '7', chatroomId: ROOM, senderId: ALICE };
  const quote = {
    parent_message_id: 'parent', parent_message_body: 'Original', parent_user_id: '14', parent_user_name: 'Bob',
    parent_user_login: 'bob', stray: 'x',
  };
  const [reply, message] = twitchUserCardLogs([
    row('reply', { type: 'reply', reply: quote }),
    row('message', { reply: quote }),
  ], session);
  expect(reply.reply).toEqual({
    parent_message_id: 'parent', parent_message_body: 'Original', parent_user_id: '14', parent_user_name: 'Bob',
    parent_user_login: 'bob',
  });
  expect(message.reply).toBeNull();
  expect(twitchUserCardLogs(Array.from({ length: TWITCH_USER_CARD_MAX_ROWS }, (_, i) => row(`m${i}`)), session))
    .toHaveLength(TWITCH_USER_CARD_MAX_ROWS);
  expect(twitchUserCardLogs('rows', session)).toBeNull();
});

it('keeps only https badge assets and well-formed 7TV data', () => {
  const emote = (id, extra = {}) => ({
    id, name: `Emote${id}`, flags: 0, file: { name: '1x.webp', width: 28, height: 28, url: 'http://x' }, secret: 'x', ...extra,
  });
  const { data } = twitchUserCardOpenPayload(open({
    badgeMap: {
      'vip/1': 'https://static-cdn.jtvnw.net/badges/v1/vip/2',
      'plain/1': 'http://static-cdn.jtvnw.net/badges/v1/plain/2',
      'script/1': 'javascript:alert(1)',
      'nokey': 'https://example.test/x',
    },
    userStyle: {
      badge: { id: 'b', title: 'Badge', url: 'http://example.test/b.webp' },
      paint: { id: 'p', backgroundImage: 'linear-gradient(red, blue)', shadows: null, extra: 'x' },
    },
    emoteSets: [
      { emotes: [emote('1'), { id: '2' }, null], name: 'ignored' },
      ...Array.from({ length: 20 }, (_, i) => ({ emotes: [emote(`s${i}`)] })),
    ],
  }));
  expect(data.badgeMap).toEqual({ 'vip/1': 'https://static-cdn.jtvnw.net/badges/v1/vip/2' });
  expect(data.userStyle).toEqual({ paint: { id: 'p', backgroundImage: 'linear-gradient(red, blue)', shadows: null } });
  expect(data.emoteSets).toHaveLength(16);
  expect(data.emoteSets[0]).toEqual({ emotes: [{ id: '1', name: 'Emote1', flags: 0, file: { name: '1x.webp', width: 28, height: 28 } }] });
  expect(twitchUserCardOpenPayload(open({ userStyle: { badge: { id: 'b', url: 'http://example.test/b.webp' } } })).data.userStyle)
    .toBeNull();
});
