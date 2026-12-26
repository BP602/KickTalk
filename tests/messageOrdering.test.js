import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

const ROOM = 42;
const BASE = Date.parse('2026-04-04T14:00:00Z');
let store;
let app;

const iso = (offset) => new Date(BASE + offset).toISOString();
const row = (id, offset, extra = {}) => ({
  id,
  type: 'message',
  content: String(id),
  sender: { id: 7, username: 'viewer' },
  created_at: iso(offset),
  ...extra,
});
const pendingRow = (id, offset, content = 'pending', extra = {}) => ({
  id,
  tempId: id,
  type: 'message',
  content,
  sender: { id: 9, username: 'me' },
  created_at: iso(offset),
  isOptimistic: true,
  state: 'optimistic',
  ...extra,
});
const replyRow = (id, offset, rootId, content, extra = {}) => ({
  ...row(id, offset, { content, sender: { id: 9, username: 'me' }, ...extra }),
  type: 'reply',
  metadata: {
    original_message: { id: rootId, content: 'root' },
    original_sender: { username: 'viewer' },
  },
});
const rows = () => store.getState().messages[ROOM] || [];
const ids = () => rows().map(({ id }) => id);
const messageTime = (message) => new Date(message.created_at || message.timestamp).getTime();

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  app = {
    kick: {
      sendMessage: vi.fn(),
      sendReply: vi.fn(),
      initialLoad: { messages: vi.fn(async () => ({ ok: false })) },
    },
    store: { get: vi.fn(async () => ({ enabled: false })) },
    auth: { getToken: () => null, getKickAccountId: () => null },
    telemetry: { recordSendOutcome: vi.fn(), recordError: vi.fn() },
    logs: { add: vi.fn() },
    replyLogs: { add: vi.fn() },
  };
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    app,
  });
  ({ default: store } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  store.setState({
    messages: {},
    chatrooms: [{ id: ROOM, username: 'streamer' }],
    currentUser: { id: 9, username: 'me' },
    chatHistorySettings: { chatHistoryLength: 200 },
    isChatroomPaused: {},
    kickConnectionStates: {},
    mentions: {},
    currentChatroomId: null,
    splitPaneChatrooms: [],
    pairs: [],
  });
});

afterEach(() => {
  store?.getState().cleanupConnections();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps stable timestamp order for ordered, out-of-order, equal and prepended mixed rows', () => {
  const { addMessage } = store.getState();
  addMessage(ROOM, row('h1', 0));
  addMessage(ROOM, row('h2', 10));
  addMessage(ROOM, pendingRow('pending', 20));
  addMessage(ROOM, row('h3', 30));
  expect(ids()).toEqual(['h1', 'h2', 'pending', 'h3']);

  addMessage(ROOM, row('older', 5));
  addMessage(ROOM, row('tie-a', 10));
  addMessage(ROOM, row('tie-b', 10));
  expect(ids()).toEqual(['h1', 'older', 'h2', 'tie-a', 'tie-b', 'pending', 'h3']);

  addMessage(ROOM, { ...row('old-tie', 10), is_old: true });
  expect(ids()).toEqual(['h1', 'older', 'old-tie', 'h2', 'tie-a', 'tie-b', 'pending', 'h3']);
});

it('matches native stable sort when any mixed timestamp is invalid or NaN', () => {
  const reference = (candidate) => candidate.slice().sort((a, b) => messageTime(a) - messageTime(b)).map(({ id }) => id);
  const initial = [
    row('good-0', 0),
    row('bad-a', 0, { created_at: 'not-a-date' }),
    row('bad-b', 0, { created_at: undefined, timestamp: undefined }),
    pendingRow('opt-bad', 0, 'pending', { created_at: 'nope' }),
    row('good-10', 10),
  ];
  store.setState({ messages: { [ROOM]: initial } });
  let current = initial;
  for (const incoming of [
    row('good-5', 5),
    row('bad-c', 0, { created_at: 'still-bad' }),
    { ...row('old-bad', 0, { created_at: 'bad-old' }), is_old: true },
    row('good-20', 20),
  ]) {
    const candidate = incoming.is_old ? [
      { ...incoming, chatroom_id: ROOM, deleted: false, isRead: true },
      ...current,
    ] : [...current, { ...incoming, chatroom_id: ROOM, deleted: false, isRead: false }];
    const expected = reference(candidate);
    store.getState().addMessage(ROOM, incoming);
    current = rows();
    expect(current.map(({ id }) => id)).toEqual(expected);
  }

  store.setState({ messages: { [ROOM]: [] } });
  store.getState().addMessage(ROOM, row('a', 0));
  store.getState().addMessage(ROOM, row('b', 10));
  store.getState().addMessage(ROOM, pendingRow('p', 5));
  store.getState().addMessage(ROOM, row('c', 20));
  expect(ids()).toEqual(['a', 'p', 'b', 'c']);
  current = rows();
  for (const incoming of [
    row('invalid', 0, { created_at: 'not-a-date' }),
    row('next', 15),
  ]) {
    const candidate = [...current, { ...incoming, chatroom_id: ROOM, deleted: false, isRead: false }];
    const expected = reference(candidate);
    store.getState().addMessage(ROOM, incoming);
    current = rows();
    expect(current.map(({ id }) => id)).toEqual(expected);
  }
});

it('keeps duplicate live, stale recovered, and late echo confirmation semantics', () => {
  const { addMessage } = store.getState();
  addMessage(ROOM, row('live-id', 0, { content: 'live' }));
  addMessage(ROOM, { ...row('live-id', 0, { content: 'stale' }), is_old: true });
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ id: 'live-id', content: 'live' });
  expect(rows()[0]).not.toHaveProperty('is_old');

  store.setState({ messages: { [ROOM]: [] } });
  addMessage(ROOM, { ...row('shared', 10, { content: 'history' }), is_old: true, kickRecovered: true });
  addMessage(ROOM, row('shared', 20, { content: 'live copy' }));
  expect(rows()).toEqual([expect.objectContaining({ id: 'shared', content: 'history', kickRecovered: true })]);

  addMessage(ROOM, pendingRow('pending-send', 15, 'echo body'));
  const pendingArrival = rows().find(({ tempId }) => tempId === 'pending-send').arrival;
  addMessage(ROOM, row('shared', 20, { content: 'echo body', sender: { id: 9, username: 'me' } }));
  expect(rows()).toEqual([
    expect.objectContaining({
      id: 'shared', content: 'echo body', state: 'confirmed', isOptimistic: false, arrival: pendingArrival,
    }),
  ]);
  expect(rows()[0]).not.toHaveProperty('kickRecovered');
});

it('does not confirm a definitive failure but confirms a timed-out send in place', async () => {
  app.kick.sendMessage.mockResolvedValueOnce({ sendError: { code: 'SLOW_MODE_ERROR' } });
  vi.setSystemTime(BASE + 10);
  expect(await store.getState().sendMessage(ROOM, 'definitive')).toBe(false);
  expect(rows()[0]).toMatchObject({ state: 'failed', failureCode: 'SLOW_MODE_ERROR' });
  store.getState().addMessage(ROOM, row('later-same', 30, {
    content: 'definitive', sender: { id: 9, username: 'me' },
  }));
  expect(rows().map(({ state }) => state)).toEqual(['failed', undefined]);
  expect(ids()[1]).toBe('later-same');

  store.setState({ messages: { [ROOM]: [] } });
  store.getState().addMessage(ROOM, row('before', 0));
  store.getState().addMessage(ROOM, row('after', 20));
  vi.setSystemTime(BASE + 10);
  app.kick.sendMessage.mockResolvedValueOnce({ status: 200 });
  expect(await store.getState().sendMessage(ROOM, 'late echo')).toBe(true);
  const pending = rows()[1];
  expect(pending).toMatchObject({ state: 'optimistic', content: 'late echo' });
  expect(ids()[0]).toBe('before');
  expect(ids()[2]).toBe('after');
  await vi.advanceTimersByTimeAsync(30000);
  expect(rows()[1]).toMatchObject({ state: 'failed', failureCode: 'SEND_TIMEOUT' });
  store.getState().addMessage(ROOM, row('server-echo', 30, {
    content: 'late echo', sender: { id: 9, username: 'me' },
  }));
  expect(ids()).toEqual(['before', 'server-echo', 'after']);
  expect(rows()[1]).toMatchObject({
    id: 'server-echo', state: 'confirmed', isOptimistic: false, arrival: pending.arrival,
  });
  expect(rows()[1]).not.toHaveProperty('failureCode');
  expect(app.telemetry.recordSendOutcome.mock.calls.map(([event]) => event.outcome)).toEqual([
    'attempted', 'rejected', 'attempted', 'api_accepted', 'unconfirmed', 'confirmed',
  ]);
});

it('matches reply roots and confirms a timed-out reply in place without sorting', async () => {
  app.kick.sendReply.mockResolvedValueOnce({ status: 200 });
  vi.setSystemTime(BASE + 10);
  const metadata = {
    original_message: { id: 'root-a', content: 'root' },
    original_sender: { username: 'viewer' },
  };
  expect(await store.getState().sendReply(ROOM, 'reply body', metadata)).toBe(true);
  store.getState().addMessage(ROOM, replyRow('wrong-root', 20, 'root-b', 'reply body'));
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toMatchObject({ state: 'optimistic', type: 'reply' });
  expect(rows()[1].id).toBe('wrong-root');
  expect(rows()[1]).not.toHaveProperty('state');
  await vi.advanceTimersByTimeAsync(30000);
  expect(rows()[0]).toMatchObject({ state: 'failed', failureCode: 'SEND_TIMEOUT' });
  store.getState().addMessage(ROOM, replyRow('right-root', 30, 'root-a', 'reply body'));
  expect(ids()).toEqual(['right-root', 'wrong-root']);
  expect(rows()[0]).toMatchObject({ state: 'confirmed', isOptimistic: false, type: 'reply' });
});

it('keeps order across paused eviction and releases an evicted pending timeout', async () => {
  store.getState().updateChatHistorySettings({ chatHistoryLength: 3 });
  store.getState().handleChatroomPause(ROOM, true);
  const { addMessage } = store.getState();
  addMessage(ROOM, row('h1', 0));
  addMessage(ROOM, row('h2', 10));
  addMessage(ROOM, row('h3', 20));
  addMessage(ROOM, pendingRow('pending', 25));
  addMessage(ROOM, row('h4', 30));
  addMessage(ROOM, row('h5', 40));
  addMessage(ROOM, row('h6', 50));
  expect(ids()).toEqual(['pending', 'h4', 'h5', 'h6']);
  addMessage(ROOM, row('back', 15));
  expect(ids()).toEqual(['back', 'pending', 'h4', 'h5', 'h6']);

  store.setState({ messages: { [ROOM]: [] } });
  store.getState().updateChatHistorySettings({ chatHistoryLength: 2 });
  app.kick.sendMessage.mockResolvedValueOnce({ status: 200 });
  expect(await store.getState().sendMessage(ROOM, 'paused pending')).toBe(true);
  const pending = rows()[0];
  for (let index = 0; index < 4; index += 1) {
    addMessage(ROOM, row(`n${index}`, 10 + index * 10));
  }
  expect(rows().some(({ tempId }) => tempId === pending.tempId)).toBe(false);
  expect(ids()).toEqual(['n1', 'n2', 'n3']);
  await vi.advanceTimersByTimeAsync(60000);
  expect(app.telemetry.recordSendOutcome.mock.calls.map(([event]) => event.outcome)).toEqual([
    'attempted', 'api_accepted',
  ]);
});
