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
const publish = (name, data, room = ROOM) => store.getState().handleKickMessage(room, {
  event: `App\\Events\\${name}`, data: JSON.stringify(data),
});
const publishRow = (entry, room) => publish('ChatMessageEvent', entry, room);

// Drive the browser task boundary, not the queue: no frames or fake-clock wakeups are needed.
const captureTasks = () => {
  const tasks = [];
  vi.stubGlobal('scheduler', {
    postTask(run, options) {
      const { promise, resolve, reject } = Promise.withResolvers();
      tasks.push({ run: () => Promise.resolve(run()).then(resolve, reject), options });
      return promise;
    },
  });
  return {
    tasks,
    step: () => tasks.shift()?.run(),
    async drain() {
      while (tasks.length) await tasks.shift().run();
    },
  };
};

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
    logs: { add: vi.fn(), updateDeleted: vi.fn() },
    replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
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

it('applies a sparse publication inline and yields a hidden-window burst without starving another room', async () => {
  const otherRoom = 43;
  const { step, drain, tasks } = captureTasks();
  vi.stubGlobal('document', { visibilityState: 'hidden' });
  store.setState({ chatrooms: [...store.getState().chatrooms, { id: otherRoom, username: 'other' }] });
  const sparse = publishRow(row('sparse', 0));
  expect(ids()).toEqual(['sparse']);
  expect(tasks).toHaveLength(0);
  await sparse;

  const burst = Array.from({ length: 72 }, (_, i) => row(`burst-${i}`, i + 1));
  const settled = vi.fn();
  const receipts = burst.map((entry) => publishRow(entry).then(settled));
  const otherReceipt = publishRow(row('other-room', 1), otherRoom);
  const errors = [];
  const invalid = store.getState().handleKickMessage(ROOM, { event: 'ChatMessageEvent', data: '{' })
    .catch((error) => errors.push(error));
  const tail = publishRow(row('after-invalid', 80));

  expect(ids().length).toBeLessThan(burst.length);
  expect(tasks).toHaveLength(1);
  // Deferred slices run at background priority so they never starve input or ingress.
  expect(tasks[0].options).toEqual({ priority: 'background' });
  await step();
  await step();
  expect(settled.mock.calls.length).toBeGreaterThan(0);
  expect(settled.mock.calls.length).toBeLessThan(burst.length);
  expect(store.getState().messages[otherRoom].map(({ id }) => id)).toEqual(['other-room']);

  await drain();
  await Promise.all([...receipts, invalid, tail, otherReceipt]);
  expect(errors).toEqual([expect.any(SyntaxError)]);
  expect(ids()).toEqual(['sparse', ...burst.map(({ id }) => id), 'after-invalid']);
});

it('bounds a push-only backlog by applying its oldest room work without dropping publications', async () => {
  const { drain } = captureTasks();
  // Exceeds the 2048-entry backlog cap, so overflow forces oldest-room progress.
  const burst = Array.from({ length: 2600 }, (_, i) => row(`overload-${i}`, i));
  store.setState({ chatHistorySettings: { chatHistoryLength: burst.length } });
  const receipts = burst.map((entry) => publishRow(entry));
  expect(ids()).toContain('overload-100');
  expect(ids()).toContain('overload-500');
  expect(ids().length).toBeGreaterThan(512);
  expect(ids().length).toBeLessThan(burst.length);
  expect(ids()).not.toContain('overload-2599');

  await drain();
  await Promise.all(receipts);
  expect(ids()).toEqual(burst.map(({ id }) => id));
});

it('orders queued deletes and clears with live rows, without replaying logs or alerts', async () => {
  const { drain } = captureTasks();
  // The consumer is the logged-in user (id 9, 'me'): fresh is a reply from
  // another sender whose root has no sender id, so it is a phrase highlight,
  // not a reply to the consumer's own message.
  const storage = new Map([['kickId', '9'], ['kickUsername', 'me']]);
  vi.stubGlobal('localStorage', {
    getItem: (key) => storage.get(key) ?? null,
    setItem: vi.fn(),
  });
  app.store.get.mockImplementation(async (key) => key === 'notifications' ? { enabled: true, phrases: ['ping'] } : {});
  const observedDeletes = [];
  app.logs.updateDeleted.mockImplementation((roomId, messageId) => {
    observedDeletes.push(store.getState().messages[roomId].find(({ id }) => id === messageId));
  });

  const previous = row('to-delete', 20, { content: 'ping before clear' });
  const fresh = replyRow('after-clear', 30, 'root', 'ping after clear', { sender: { id: 7, username: 'viewer' } });
  const receipts = Array.from({ length: 24 }, (_, i) => publishRow(row(`filler-${i}`, i)));
  receipts.push(
    publishRow(previous),
    publish('MessageDeletedEvent', { message: { id: previous.id } }),
    publishRow(previous),
    publish('ChatroomClearEvent', {}),
    publishRow(fresh),
    publishRow(fresh),
  );

  await drain();
  await Promise.all(receipts);
  expect(observedDeletes).toEqual([expect.objectContaining({ id: previous.id, deleted: true })]);
  expect(app.replyLogs.updateDeleted).toHaveBeenCalledWith(ROOM, previous.id);
  expect(rows()).toEqual([
    expect.objectContaining({ type: 'system', content: 'Chat was cleared by a moderator' }),
    expect.objectContaining({ id: fresh.id, deleted: false }),
  ]);
  expect(rows()[0].arrival).toBeLessThan(rows()[1].arrival);
  expect(app.logs.add.mock.calls.slice(-2).map(([{ message }]) => message.id)).toEqual([previous.id, fresh.id]);
  expect(app.replyLogs.add.mock.calls.map(([{ message }]) => message.id)).toEqual([fresh.id]);
  expect(store.getState().mentions[ROOM].map(({ messageId, type }) => [messageId, type])).toEqual([[fresh.id, 'highlight']]);
});

it('does not use a queued publication from before a send as its echo, or time out an echo received before its deadline', async () => {
  const { drain } = captureTasks();
  const sender = { id: 9, username: 'me' };
  const fills = Array.from({ length: 24 }, (_, i) => publishRow(row(`padding-${i}`, i)));
  const older = publishRow(row('other-send', 25, { sender, content: 'same content' }));
  expect(ids()).not.toContain('other-send');

  app.kick.sendMessage.mockResolvedValueOnce({ status: 200 });
  expect(await store.getState().sendMessage(ROOM, 'same content')).toBe(true);
  const pending = rows().find(({ isOptimistic }) => isOptimistic);
  vi.setSystemTime(BASE + 29_999);
  const echo = publishRow(row('actual-echo', 29_999, { sender, content: 'same content' }));
  await vi.advanceTimersByTimeAsync(1);
  expect(rows()).toContain(pending);

  await drain();
  await Promise.all([...fills, older, echo]);
  expect(rows().find(({ id }) => id === 'other-send')).not.toHaveProperty('state');
  expect(rows().find(({ id }) => id === 'actual-echo')).toMatchObject({
    state: 'confirmed', isOptimistic: false, arrival: pending.arrival,
  });
  expect(app.telemetry.recordSendOutcome.mock.calls.map(([event]) => event.outcome)).toEqual([
    'attempted', 'api_accepted', 'confirmed',
  ]);
});

it('settles discarded work and never applies it or pending event effects after a room is reopened', async () => {
  // Subscription notices are the async setting read that used to outlive a clear.
  const { drain } = captureTasks();
  const settings = Promise.withResolvers();
  app.store.get.mockImplementation((key) => {
    if (key === 'notifications') return Promise.resolve({ enabled: false });
    return key === 'chatrooms' ? settings.promise : Promise.resolve({});
  });
  const support = publish('SubscriptionEvent', { id: 'old-subscription', username: 'subscriber' });
  const old = Array.from({ length: 40 }, (_, i) => publishRow(row(`old-${i}`, i)));
  expect(ids().length).toBeGreaterThan(0);
  expect(ids()).not.toContain('old-39');

  store.getState().removeChatroom(ROOM);
  store.setState({ chatrooms: [{ id: ROOM, username: 'streamer' }] });
  const fresh = publishRow(row('reopened', 45));
  await Promise.all(old);

  settings.resolve({});
  await drain();
  await Promise.all([support, fresh]);
  expect(ids()).toEqual(['reopened']);
  expect(app.logs.add.mock.calls.at(-1)[0].message.id).toBe('reopened');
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

it('keeps a local send made after a queued clear, confirms its echo, and drops older rows', async () => {
  const { drain } = captureTasks();
  // Queue a burst so the clear waits in the background lane while the user sends.
  const receipts = Array.from({ length: 24 }, (_, i) => publishRow(row(`before-${i}`, i)));
  receipts.push(publish('ChatroomClearEvent', {}));
  app.kick.sendMessage.mockResolvedValueOnce({ status: 200 });
  expect(await store.getState().sendMessage(ROOM, 'after clear')).toBe(true);
  const pending = rows().find(({ isOptimistic }) => isOptimistic);
  expect(pending).toMatchObject({ content: 'after clear', state: 'optimistic' });

  await drain();
  await Promise.all(receipts);
  expect(rows()).toHaveLength(2);
  expect(rows().some(({ id }) => id.startsWith('before-'))).toBe(false);
  const notice = rows()[0];
  expect(notice).toMatchObject({ type: 'system', content: 'Chat was cleared by a moderator' });
  expect(notice.arrival).toBeLessThan(pending.arrival);
  expect(rows()[1]).toMatchObject({ id: pending.id, state: 'optimistic', isOptimistic: true });

  const echo = publishRow(row('echo', 40, { sender: { id: 9, username: 'me' }, content: 'after clear' }));
  await drain();
  await echo;
  expect(rows()).toHaveLength(2);
  expect(rows()[1]).toMatchObject({ id: 'echo', state: 'confirmed', isOptimistic: false, arrival: pending.arrival });
});

it('does not let a late settings read undo a ban queued after an unban', async () => {
  const { step } = captureTasks();
  const settings = Promise.withResolvers();
  app.store.get.mockImplementation((key) => key === 'chatrooms' ? settings.promise : Promise.resolve({}));
  store.getState().addMessage(ROOM, row('banned-row', 0, { sender: { id: 7, username: 'viewer' } }));
  const receipts = Array.from({ length: 24 }, (_, i) => publishRow(row(`fill-${i}`, i + 1)));
  receipts.push(
    publish('UserUnbannedEvent', { user: { id: 7, username: 'viewer' }, unbanned_by: { username: 'mod' } }),
    publish('UserBannedEvent', { user: { id: 7, username: 'viewer' }, banned_by: { username: 'mod' }, permanent: true }),
  );
  // Both apply in one slice; neither may wait for the held settings read.
  const slice = step();
  expect(rows().find(({ id }) => id === 'banned-row')).toMatchObject({ deleted: true, modAction: 'banned' });
  settings.resolve({});
  await slice;
  await Promise.all(receipts);
  const banned = rows().find(({ id }) => id === 'banned-row');
  expect(banned).toMatchObject({ deleted: true, modAction: 'banned' });
  const notices = rows().filter(({ type }) => type === 'moderation');
  expect(notices.map(({ metadata }) => metadata.action)).toEqual(['unbanned', 'banned']);
  expect(notices[0].arrival).toBeLessThan(notices[1].arrival);
  expect(app.store.get).not.toHaveBeenCalledWith('chatrooms');
});

it('logs a live reply once when its existing row is only a history copy, not when deleted', async () => {
  const history = replyRow('history-reply', 10, 'root', 'live reply', {
    sender: { id: 7, username: 'viewer' },
    is_old: true,
  });
  store.getState().addMessage(ROOM, history);
  expect(app.replyLogs.add).not.toHaveBeenCalled();

  const live = replyRow('history-reply', 10, 'root', 'live reply', { sender: { id: 7, username: 'viewer' } });
  await publishRow(live);
  expect(app.replyLogs.add.mock.calls.map(([{ message }]) => message.id)).toEqual(['history-reply']);
  expect(app.logs.add.mock.calls.filter(([{ message }]) => message.id === 'history-reply')).toHaveLength(1);

  store.getState().addMessage(ROOM, { ...replyRow('deleted-reply', 20, 'root', 'gone', { sender: { id: 7, username: 'viewer' } }), is_old: true });
  publish('MessageDeletedEvent', { message: { id: 'deleted-reply' } });
  const replay = replyRow('deleted-reply', 20, 'root', 'gone', { sender: { id: 7, username: 'viewer' } });
  await publishRow(replay);
  expect(app.replyLogs.add.mock.calls.map(([{ message }]) => message.id)).toEqual(['history-reply']);
  expect(app.logs.add.mock.calls.filter(([{ message }]) => message.id === 'deleted-reply')).toHaveLength(0);
});

it('applies visible current and split floods inline without a deferred burst', async () => {
  const { tasks } = captureTasks();
  const flood = Array.from({ length: 300 }, (_, i) => row(`visible-${i}`, i));

  store.setState({ currentChatroomId: ROOM, chatHistorySettings: { chatHistoryLength: flood.length } });
  const currentReceipts = flood.map((entry) => publishRow(entry));
  expect(ids()).toEqual(flood.map(({ id }) => id));
  expect(tasks).toHaveLength(0);
  await Promise.all(currentReceipts);

  store.setState({ messages: {}, currentChatroomId: null, splitPaneChatrooms: [ROOM] });
  const splitReceipts = flood.map((entry) => publishRow(entry));
  expect(ids()).toEqual(flood.map(({ id }) => id));
  expect(tasks).toHaveLength(0);
  await Promise.all(splitReceipts);
});

it('does not let visible messages overtake a queued background backlog for the same room', async () => {
  const { drain } = captureTasks();
  const backlog = Array.from({ length: 24 }, (_, i) => row(`background-${i}`, i));
  const receipts = backlog.map((entry) => publishRow(entry));
  expect(ids().length).toBeLessThan(backlog.length);
  const late = publishRow(row('late-visible', 24));
  store.setState({ currentChatroomId: ROOM });
  const afterSwitch = Array.from({ length: 5 }, (_, i) => row(`after-switch-${i}`, 25 + i));
  const visibleReceipts = afterSwitch.map((entry) => publishRow(entry));

  // New visible messages stay queued behind the pre-switch backlog.
  expect(ids()).not.toContain('late-visible');
  expect(ids()).not.toContain('after-switch-0');

  await drain();
  await Promise.all([...receipts, late, ...visibleReceipts]);
  expect(ids()).toEqual([...backlog.map(({ id }) => id), 'late-visible', ...afterSwitch.map(({ id }) => id)]);
});
