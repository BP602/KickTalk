import { expect, it } from 'vitest';
import {
  TWITCH_REPLY_MAX_LENGTH,
  TWITCH_REPLY_THREAD_MAX_ROWS,
  twitchReplyThreadOpenPayload,
  twitchReplyThreadSendRequest,
  twitchReplyThreadSendResult,
  twitchReplyThreadUpdate,
} from '../src/main/services/twitchReplyThreadPayload.js';

const ROOM = 'twitch:42';
const SESSION = '123e4567-e89b-42d3-a456-426614174000';
const ALICE = { id: 'twitch:13', username: 'alice', displayName: 'Alice', identity: { color: '#123456' } };

const row = (id, extra = {}) => ({
  platform: 'twitch',
  chatroom_id: ROOM,
  id,
  created_at: '2026-01-01T00:00:01.000Z',
  type: 'message',
  content: `text ${id}`,
  sender: ALICE,
  fragments: [],
  badges: [],
  reply: null,
  ...extra,
});
const replyRow = (id, extra = {}) =>
  row(id, { type: 'reply', reply: { parent_message_id: 'm1', thread_message_id: 'm1', parent_message_body: 'quote' }, ...extra });

const target = (id = 'm1', kind = 'root') => ({ id, kind, name: 'Alice' });
const thread = (extra = {}) => ({ root: { row: row('m1') }, rows: [replyRow('r1')], target: target(), ...extra });
const opening = (extra = {}) => ({
  platform: 'twitch',
  sessionId: SESSION,
  chatroomId: ROOM,
  accountId: '7',
  threadId: 'm1',
  anchorId: 'r1',
  room: { username: 'twitch_room', displayName: 'Twitch Room' },
  badgeMap: {},
  emoteSets: [],
  thread: thread(),
  ...extra,
});
const session = (extra = {}) => ({ id: SESSION, chatroomId: ROOM, target: 'm1', ...extra });
const ids = (rows) => rows.map((entry) => entry.id);

it('opens only a well-formed Twitch thread, keeping the account to the session and the window to its own data', () => {
  const opened = twitchReplyThreadOpenPayload(opening());
  expect(opened.session).toEqual({
    id: SESSION,
    accountId: '7',
    chatroomId: ROOM,
    threadId: 'm1',
    anchorId: 'r1',
    target: 'm1',
  });
  expect(opened.data).toMatchObject({
    platform: 'twitch',
    sessionId: SESSION,
    chatroomId: ROOM,
    threadId: 'm1',
    room: { username: 'twitch_room', displayName: 'Twitch Room' },
    thread: { target: target() },
  });
  expect(opened.data).not.toHaveProperty('accountId');

  for (const bad of [
    null,
    'thread',
    opening({ platform: 'kick' }),
    opening({ sessionId: 'x' }),
    opening({ chatroomId: '42' }),
    opening({ chatroomId: 'kick:42' }),
    opening({ accountId: 'abc' }),
    opening({ threadId: '' }),
    opening({ anchorId: 'twitch-pending:1' }),
    opening({ room: { username: 'not a login' } }),
    opening({ thread: null }),
    opening({ thread: { ...thread(), rows: 'rows' } }),
  ]) {
    expect(twitchReplyThreadOpenPayload(bad)).toBeNull();
  }
});

it('copies rows field by field and keeps only this room\'s sent, pending, failed or uncertain chat messages', () => {
  const opened = twitchReplyThreadOpenPayload(
    opening({
      badgeMap: { 'vip/1': 'http://insecure.example.test/vip.png' },
      thread: thread({
        root: { row: row('m1', { token: 'secret-token' }) },
        rows: [
          replyRow('r1', { token: 'secret-token', state: 'sent' }),
          replyRow('r2', { chatroom_id: 'twitch:99' }),
          replyRow('r3', { platform: 'kick' }),
          replyRow('twitch-hold:abc'),
          row('notice', { type: 'system' }),
          replyRow('r4', { state: 'held' }),
          replyRow('r5', { sender: { ...ALICE, id: 'kick:13' } }),
          replyRow('twitch-pending:1', { state: 'pending' }),
          replyRow('r6', { state: 'failed' }),
          replyRow('r7', { state: 'uncertain' }),
          replyRow('r1', { content: 'duplicate' }),
          // The original is shown once, as the original.
          replyRow('m1'),
        ],
      }),
    }),
  );
  expect(ids(opened.data.thread.rows)).toEqual(['r1', 'twitch-pending:1', 'r6', 'r7']);
  expect(opened.data.thread.rows[0].content).toBe('text r1');
  expect(JSON.stringify(opened.data)).not.toMatch(/secret-token|insecure/);
});

it('preserves the native GIF and caption through the detached thread payload', () => {
  const gif = { type: 'gif', text: '[Wave]', gif: { url: 'https://media.giphy.com/media/fixture/giphy.gif?cid=abc&ct=g' } };
  const opened = twitchReplyThreadOpenPayload(opening({
    thread: thread({ root: { row: row('m1', { fragments: [gif] }) } }),
  }));
  expect(opened.data.thread.root.row.fragments).toEqual([gif]);
});

it('drops a removed original\'s body and refuses a malformed root', () => {
  const removed = twitchReplyThreadOpenPayload(
    opening({ thread: thread({ root: { snapshot: { name: 'Alice', login: 'alice', body: 'removed text', deleted: true } }, target: target('r1', 'anchor') }) }),
  );
  expect(removed.data.thread.root).toEqual({ snapshot: { name: 'Alice', login: 'alice', body: '', deleted: true } });
  expect(JSON.stringify(removed.data)).not.toContain('removed text');

  const unknown = twitchReplyThreadOpenPayload(opening({ thread: thread({ root: null, target: target('r1', 'anchor') }) }));
  expect(unknown.data.thread.root).toBeNull();

  for (const root of [undefined, 'm1', {}, { row: row('m1'), snapshot: { name: 'x' } }, { row: row('m1', { chatroom_id: 'twitch:99' }) }]) {
    expect(twitchReplyThreadOpenPayload(opening({ thread: thread({ root }) }))).toBeNull();
  }
});

it('accepts only a reply target that is one of the thread\'s repliable rows, as root exactly when it is the original', () => {
  const as = (value, extra = {}) => twitchReplyThreadOpenPayload(opening({ thread: thread({ target: value, ...extra }) }));
  expect(as(null).session.target).toBeNull();
  expect(as(target('r1', 'anchor')).session.target).toBe('r1');
  expect(as(target('m1', 'root')).session.target).toBe('m1');

  expect(as(target('r1', 'root'))).toBeNull();
  expect(as(target('m1', 'anchor'))).toBeNull();
  expect(as(target('elsewhere', 'anchor'))).toBeNull();
  expect(as(target('r1', 'sideways'))).toBeNull();
  expect(as({ kind: 'root' })).toBeNull();
  expect(as('m1')).toBeNull();
  // A removed, unsent or placeholder row is never an address.
  expect(as(target('m1'), { root: { row: row('m1', { deleted: true }) } })).toBeNull();
  expect(as(target('r1', 'anchor'), { rows: [replyRow('r1', { state: 'failed' })] })).toBeNull();
  expect(as(target('r1', 'anchor'), { rows: [replyRow('r1', { state: 'pending' })] })).toBeNull();
  expect(as(target('twitch-pending:1', 'anchor'), { rows: [replyRow('twitch-pending:1', { state: 'sent' })] })).toBeNull();
  expect(as(target('m1'), { root: { snapshot: { name: 'Alice' } } })).toBeNull();
});

it('holds a thread to the retained amount and replaces it whole on an update', () => {
  const many = (count) => Array.from({ length: count }, (_, i) => replyRow(`r${i}`));
  const full = twitchReplyThreadUpdate(thread({ rows: many(TWITCH_REPLY_THREAD_MAX_ROWS) }), session());
  expect(full.rows).toHaveLength(TWITCH_REPLY_THREAD_MAX_ROWS);
  expect(twitchReplyThreadUpdate(thread({ rows: many(TWITCH_REPLY_THREAD_MAX_ROWS + 1) }), session())).toBeNull();

  // Rows are checked against the session's room, not against anything the update names.
  expect(twitchReplyThreadUpdate(thread(), session({ chatroomId: 'twitch:99' }))).toBeNull();
  expect(twitchReplyThreadUpdate(null, session())).toBeNull();
  expect(twitchReplyThreadUpdate({ rows: [] }, session())).toBeNull();
  expect(twitchReplyThreadUpdate(thread({ root: null, rows: [], target: null }), session())).toEqual({
    root: null,
    rows: [],
    target: null,
  });
});

it('relays a reply only for the open session and its current target, within Twitch\'s message limit', () => {
  const request = (extra = {}) => ({ sessionId: SESSION, text: 'hello', targetId: 'm1', ...extra });
  expect(twitchReplyThreadSendRequest(request(), session())).toEqual({ ok: true, text: 'hello', targetId: 'm1' });
  // The text is relayed as typed; Twitch trims it.
  expect(twitchReplyThreadSendRequest(request({ text: '  hi  ' }), session())).toMatchObject({ ok: true, text: '  hi  ' });

  expect(twitchReplyThreadSendRequest(request({ targetId: 'r1' }), session())).toEqual({ ok: false, reason: 'reply_unavailable' });
  expect(twitchReplyThreadSendRequest(request(), session({ target: null }))).toEqual({ ok: false, reason: 'reply_unavailable' });
  expect(twitchReplyThreadSendRequest(request({ text: '   ' }), session())).toEqual({ ok: false, reason: 'empty' });
  for (const bad of [null, 'hello', request({ sessionId: 'another' }), request({ text: 5 }), request({ targetId: '' }), request({ targetId: null })]) {
    expect(twitchReplyThreadSendRequest(bad, session())).toEqual({ ok: false, reason: 'invalid' });
  }

  const limit = TWITCH_REPLY_MAX_LENGTH;
  expect(twitchReplyThreadSendRequest(request({ text: 'x'.repeat(limit) }), session()).ok).toBe(true);
  expect(twitchReplyThreadSendRequest(request({ text: 'x'.repeat(limit + 1) }), session())).toEqual({ ok: false, reason: 'too_long' });
  // Twitch counts code points: 500 astral characters fit although they are 1000 UTF-16 units.
  expect(twitchReplyThreadSendRequest(request({ text: '😀'.repeat(limit) }), session()).ok).toBe(true);
  expect(twitchReplyThreadSendRequest(request({ text: '😀'.repeat(limit + 1) }), session())).toEqual({ ok: false, reason: 'too_long' });
  expect(twitchReplyThreadSendRequest(request({ text: ' '.repeat(100_000) }), session())).toEqual({ ok: false, reason: 'too_long' });
});

it('reduces the main window\'s answer to its outcome, and reads anything else as uncertain', () => {
  expect(twitchReplyThreadSendResult({ ok: true, messageId: 'twitch-pending:1', token: 'secret' })).toEqual({
    ok: true,
    messageId: 'twitch-pending:1',
  });
  expect(twitchReplyThreadSendResult({ ok: true })).toEqual({ ok: true });
  expect(twitchReplyThreadSendResult({ ok: false, reason: 'unauthenticated', stack: 'secret' })).toEqual({
    ok: false,
    reason: 'unauthenticated',
  });
  expect(twitchReplyThreadSendResult({ ok: false, reason: 'network', uncertain: true })).toEqual({
    ok: false,
    reason: 'network',
    uncertain: true,
  });
  expect(twitchReplyThreadSendResult({ ok: false, reason: 'x'.repeat(201) })).toEqual({ ok: false, reason: '' });

  for (const bad of [undefined, null, 'ok', { ok: 'yes' }, {}]) {
    expect(twitchReplyThreadSendResult(bad)).toEqual({ ok: false, reason: 'network', uncertain: true });
  }
});
