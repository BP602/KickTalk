import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';
import { createChatFeed } from '../src/renderer/src/components/Chat/chatFeed.js';

const ROOM = 42;
const BASE = Date.parse('2026-04-04T14:00:00Z');
const room = (id = ROOM) => ({
  id,
  username: `room${id}`,
  streamerData: { id: id * 10, slug: `room${id}`, user: { username: `room${id}` } },
});
const row = (id, offset, extra = {}) => ({
  id,
  chatroom_id: ROOM,
  type: 'message',
  content: String(id),
  created_at: new Date(BASE + offset).toISOString(),
  sender: { id: 8, username: 'viewer' },
  metadata: '{}',
  ...extra,
});
const history = (...messages) => ({ ok: true, value: { data: { data: { messages } } } });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

let store;
let load;
const rows = (id = ROOM) => store.getState().messages[id] ?? [];
const ids = () => rows().map(({ id }) => id);
const gaps = (id = ROOM) => rows(id).filter(({ content }) => content.includes('Some messages may be missing'));
const transition = (state, details = {}, id = ROOM) =>
  store.getState().handleKickConnection({
    chatroomId: id,
    attempt: 0,
    state,
    ...details,
  });
const publish = (entry) =>
  store.getState().handleKickMessage(ROOM, { event: 'ChatMessageEvent', data: JSON.stringify(entry) });
const start = async () => {
  transition('connected');
  const boundary = row('boundary', 0);
  await publish(boundary);
  return boundary;
};
const drop = () => transition('reconnecting', { attempt: 1 });
const reconnect = () => transition('connected');
// The bridge can settle synchronously in tests; the queue dispatch and the merge each await it.
const drain = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(async () => {
  vi.resetModules();
  load = vi.fn(async () => history());
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    app: {
      kick: { initialLoad: { messages: load } },
      store: { get: vi.fn(async (key) => (key === 'notifications' ? { enabled: true, phrases: ['offline'] } : {})) },
      logs: { add: vi.fn(), updateDeleted: vi.fn() },
      replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
    },
  });
  ({ default: store } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  store.setState({ chatrooms: [room()] });
});

afterEach(() => {
  store?.getState().cleanupConnections();
  vi.unstubAllGlobals();
});

it('adds history in both feeds, keeping live overlaps and ignoring repeats or private warnings', async () => {
  const boundary = await start();
  const { nextArrival } = await import('../src/renderer/src/providers/roomViews.js');
  const twitchBefore = { id: 'twitch-before', arrival: nextArrival() };
  transition('connected', { reason: 'realtime_private_subscription_denied', code: 103 });
  expect(load).not.toHaveBeenCalled();
  expect(gaps()).toEqual([]);

  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  drop();
  transition('reconnecting', { attempt: 2 });
  reconnect();
  transition('connected', { reason: 'realtime_private_subscription_denied' });
  await publish(row(102, 3));
  const twitchAfter = { id: 'twitch-after', arrival: nextArrival() };
  store.setState((state) => ({ messages: { ...state.messages, 'twitch:42': [twitchBefore, twitchAfter] } }));
  const live = rows()[1];
  const missed = row('offline-a', 1);
  // The overlap has an equivalent string ID and the same timestamp as the row after it.
  held.resolve(history(row('offline-c', 3), row('102', 3), row('offline-b', 2), missed, missed, boundary));
  await drain();

  expect(load.mock.calls).toEqual([[420]]);
  expect(ids()).toEqual(['boundary', 'offline-a', 'offline-b', 102, 'offline-c']);
  expect(rows()[3]).toBe(live);
  expect(rows().filter(({ isRead }) => !isRead)).toEqual([rows()[0], live]);
  expect(store.getState().mentions).toEqual({});
  expect(window.app.logs.add.mock.calls.map(([entry]) => entry.message.id)).toEqual(['boundary', 102]);
  expect(
    createChatFeed(store, ROOM, 'twitch:42')
      .getSnapshot()
      .map(({ id }) => id),
  ).toEqual(['boundary', 'twitch-before', 'offline-a', 'offline-b', 102, 'offline-c', 'twitch-after']);
});

it('does not confirm an optimistic send from HTTP history', async () => {
  const boundary = await start();
  const pending = row('pending', 1, {
    content: 'same content',
    isOptimistic: true,
    state: 'optimistic',
    tempId: 'pending',
  });
  store.getState().addMessage(ROOM, pending);
  const echo = row('history-copy', 2, { content: pending.content });
  drop();
  load.mockResolvedValueOnce(history(echo, boundary));
  reconnect();
  await drain();
  expect(rows()).toEqual([
    expect.objectContaining({ id: 'boundary' }),
    expect.objectContaining({ id: 'pending', isOptimistic: true, state: 'optimistic' }),
    expect.objectContaining({ id: 'history-copy', isRead: true, kickRecovered: true }),
  ]);
  await publish(echo);
  expect(ids()).toEqual(['boundary', echo.id]);
  expect(rows()[1]).toMatchObject({ isOptimistic: false, state: 'confirmed' });
});

it('recovers provably newer rows from an incomplete window without importing malformed or old rows', async () => {
  await start();
  drop();
  load.mockResolvedValueOnce(
    history(
      row('valid', 5),
      row('invalid-metadata', 4, { metadata: '{' }),
      row('wrong-room', 3, { chatroom_id: 7 }),
      { content: 'no ID' },
      row('too-old', -1),
      row('unproven-tie', 0),
    ),
  );
  reconnect();
  await drain();
  expect(gaps()).toEqual([expect.objectContaining({ type: 'system', isRead: true })]);
  expect(ids()).toEqual(['boundary', gaps()[0].id, 'valid']);
});

it.each([
  ['a failed response', () => Promise.resolve({ ok: false })],
  ['a rejected request', () => Promise.reject(new Error('private upstream text'))],
  ['a malformed envelope', () => Promise.resolve({ ok: true, value: { data: [] } })],
  ['an empty history window', () => Promise.resolve(history())],
])('reports the missing interval for %s without leaking error text', async (_label, respond) => {
  await start();
  drop();
  load.mockImplementationOnce(respond);
  reconnect();
  await publish(row('after', 10));
  await drain();
  expect(rows()).toEqual([
    expect.objectContaining({ id: 'boundary' }),
    expect.objectContaining({ type: 'system', content: 'Some messages may be missing after chat reconnected.' }),
    expect.objectContaining({ id: 'after' }),
  ]);
});

it('skips rows deleted before or during a request, including a deletion with no local row', async () => {
  const boundary = await start();
  const alreadyDeleted = row('already-deleted', 2);
  await publish(alreadyDeleted);
  await publish(row('last-before', 3));
  store.getState().handleMessageDelete(ROOM, alreadyDeleted.id);
  drop();
  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  reconnect();
  const liveDeleted = row('live-deleted', 4);
  await publish(liveDeleted);
  store.getState().handleMessageDelete(ROOM, liveDeleted.id);
  store.getState().handleMessageDelete(ROOM, 23);
  held.resolve(history(row('valid', 6), row('23', 5), liveDeleted, row('last-before', 3), alreadyDeleted, boundary));
  await drain();
  expect(ids()).toEqual(['boundary', 'already-deleted', 'last-before', 'live-deleted', 'valid']);
  expect(
    rows()
      .filter(({ deleted }) => deleted)
      .map(({ id }) => id),
  ).toEqual([alreadyDeleted.id, liveDeleted.id]);
});

it('cannot bring back a clear with an in-flight recovery, delayed initial history, or another gap without a post-clear anchor', async () => {
  const boundary = await start();
  drop();
  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  reconnect();
  await store.getState().handleKickMessage(ROOM, { event: 'ChatroomClearEvent', data: '{}' });
  const cleared = rows()[0];
  held.resolve(history(row('missing', 1), boundary));
  await drain();
  store.getState().addInitialChatroomMessages(ROOM, [boundary]);
  expect(rows()).toEqual([cleared]);
  drop();
  load.mockResolvedValueOnce(history(row('uncertain', 2), boundary));
  reconnect();
  await drain();
  expect(rows()).toEqual([
    cleared,
    expect.objectContaining({ content: expect.stringContaining('Some messages may be missing') }),
  ]);
});

it('retries the original interval on a second drop without applying the stale fetch', async () => {
  const boundary = await start();
  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  drop();
  reconnect();
  await publish(row('between-drops', 2));
  drop();
  const latest = deferred();
  load.mockReturnValueOnce(latest.promise);
  reconnect();
  held.resolve(history(row('stale-response-only', 1), boundary));
  await drain();
  expect(ids()).toEqual(['boundary', 'between-drops']);
  latest.resolve(history(row('second-gap', 3), row('between-drops', 2), row('first-gap', 1), boundary));
  await drain();
  expect(ids()).toEqual(['boundary', 'first-gap', 'between-drops', 'second-gap']);
});

it.each(['remove and re-add', 'cleanup'])('discards pending history after %s', async (action) => {
  const boundary = await start();
  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  drop();
  reconnect();
  if (action === 'remove and re-add') {
    store.getState().removeChatroom(ROOM);
    store.setState({ chatrooms: [room()] });
  } else {
    store.getState().cleanupConnections();
  }
  reconnect();
  held.resolve(history(row('old-session', 2), boundary));
  await drain();
  expect(ids()).toEqual(action === 'cleanup' ? ['boundary'] : []);
  expect(load.mock.calls).toEqual([[420]]);
});

it('bounds concurrent requests across rooms and never fetches a removed queued room', async () => {
  const rooms = Array.from({ length: 10 }, (_, index) => room(ROOM + index));
  store.setState({ chatrooms: rooms });
  const pending = [];
  load.mockImplementation(() => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  });
  for (const { id } of rooms) {
    transition('connected', {}, id);
    transition('reconnecting', { attempt: 1 }, id);
    transition('connected', {}, id);
  }
  expect(pending.length).toBeGreaterThan(1);
  expect(pending.length).toBeLessThan(rooms.length);
  const removed = rooms.at(-1);
  store.getState().removeChatroom(removed.id);
  for (let index = 0; index < pending.length; index += 1) {
    pending[index].resolve(history());
    await drain();
  }
  expect(load.mock.calls.map(([channelId]) => channelId)).toEqual(
    rooms.slice(0, -1).map(({ streamerData }) => streamerData.id),
  );
  for (const { id } of rooms.slice(0, -1)) expect(gaps(id)).toHaveLength(1);
  expect(rows(removed.id)).toEqual([]);
});

it.each([
  [false, 3],
  [true, 4],
])('applies retention when rebuilding history (paused=%s)', async (paused, retained) => {
  store.getState().updateChatHistorySettings({ chatHistoryLength: 3 });
  store.getState().handleChatroomPause(ROOM, paused);
  const boundary = await start();
  drop();
  const available = Array.from({ length: 7 }, (_, index) => row(`missed-${index}`, index + 1));
  load.mockResolvedValueOnce(history(...available.slice().reverse(), boundary));
  reconnect();
  await drain();
  expect(ids()).toEqual(available.slice(-retained).map(({ id }) => id));
});

it('uses the last server ID when a local row has aged it out of the display window', async () => {
  store.getState().updateChatHistorySettings({ chatHistoryLength: 1 });
  const boundary = await start();
  store.getState().addMessage(ROOM, { id: 'notice', type: 'system', content: 'Local notice' });
  expect(ids()).toEqual(['notice']);
  drop();
  load.mockResolvedValueOnce(history(row('missed', 1), boundary));
  reconnect();
  await drain();
  expect(ids()).toEqual(['missed']);
});

it('keeps the gap visible when new live rows fill the history limit', async () => {
  store.getState().updateChatHistorySettings({ chatHistoryLength: 2 });
  await start();
  drop();
  const held = deferred();
  load.mockReturnValueOnce(held.promise);
  reconnect();
  await publish(row('new-one', 1));
  await publish(row('new-two', 2));
  held.resolve({ ok: false });
  await drain();
  expect(ids()).toEqual([gaps()[0]?.id, 'new-two']);
  expect(gaps()).toHaveLength(1);
});
