import { afterEach, describe, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';

const ROOM = 42;
const BASE = Date.parse('2026-04-04T14:00:00Z');

const row = (id, offset, senderId = 100 + offset, extra = {}) => ({
  id,
  chatroom_id: ROOM,
  type: 'message',
  content: `message ${id}`,
  created_at: new Date(BASE + offset * 1000).toISOString(),
  sender: { id: senderId, username: `user${senderId}` },
  metadata: '{}',
  ...extra,
});

const storageFor = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  };
};

async function loadStore({ historyLength = 400, paused = false } = {}) {
  vi.resetModules();
  const storage = storageFor();
  const logs = [];
  const notifications = [];
  const notify = vi.fn((chatroomId, message) => {
    notifications.push([chatroomId, message]);
  });
  const storeGet = vi.fn(async (key) => (key === 'notifications' ? { enabled: false } : {}));
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    app: {
      kick: {
        sendMessage: vi.fn(),
        sendReply: vi.fn(),
        initialLoad: { messages: vi.fn(async () => ({ ok: true, value: { data: { data: { messages: [] } } } })) },
      },
      store: { get: storeGet },
      logs: { add: vi.fn((entry) => logs.push(entry)), updateDeleted: vi.fn() },
      replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
      telemetry: { recordSendOutcome: vi.fn(), recordError: vi.fn() },
    },
  });
  const [{ default: store }, { nextArrival }, { kickMessageKey }] = await Promise.all([
    import('../src/renderer/src/providers/ChatProvider.jsx'),
    import('../src/renderer/src/providers/roomViews.js'),
    import('../src/renderer/src/providers/kickHistoryRecovery.js'),
  ]);
  const handleNotification = store.getState().handleNotification;
  store.setState({
    messages: {},
    chatters: {},
    mentions: {},
    chatrooms: [{
      id: ROOM,
      username: 'room42',
      slug: 'room42',
      platform: 'kick',
      streamerData: { id: 420, slug: 'room42', user: { username: 'room42' } },
    }],
    chatHistorySettings: { chatHistoryLength: historyLength },
    isChatroomPaused: paused ? { [ROOM]: true } : {},
    currentChatroomId: null,
    splitPaneChatrooms: [],
    pairs: [],
    kickConnectionStates: {},
    handleNotification: notify,
  });
  return { store, nextArrival, kickMessageKey, storage, logs, notifications, notify, storeGet, handleNotification };
}

// The original per-row loop, kept as the oracle for batched behavior.
function applyReference(store, data, { deletedIds, nextArrival, kickMessageKey }) {
  const key = String(ROOM);
  const existing = new Set();
  for (const existingRow of store.getState().messages[key] || []) existing.add(kickMessageKey(existingRow.id));
  for (const message of data) message.arrival = nextArrival();
  for (let index = data.length - 1; index >= 0; index--) {
    const message = data[index];
    const id = kickMessageKey(message.id);
    if (existing.has(id) || deletedIds?.has(id)) continue;
    existing.add(id);
    message.is_old = true;
    message.metadata = JSON.parse(message.metadata);
    store.getState().addChatter(ROOM, message?.sender);
    window.app.logs.add({
      chatroomId: ROOM,
      userId: message?.sender?.id,
      message,
    });
    store.getState().addMessage(ROOM, message);
  }
}

const snapshot = ({ store, logs, notifications }, data) => {
  const state = store.getState();
  return {
    messages: (state.messages[ROOM] || []).map((message) => ({ ...message })),
    chatters: (state.chatters[ROOM] || []).map((chatter) => ({ ...chatter })),
    mentions: state.mentions,
    logs: logs.map(({ chatroomId, userId, message }) => ({ chatroomId, userId, message: { ...message } })),
    notifications: notifications.map(([chatroomId, message]) => [chatroomId, { ...message }]),
    arrivals: data.map((message) => message?.arrival),
    hasMessages: Object.hasOwn(state.messages, ROOM),
    hasChatters: Object.hasOwn(state.chatters, ROOM),
  };
};

async function runMode(mode, scenario) {
  const api = await loadStore(scenario.options);
  scenario.setup?.(api);
  for (const id of scenario.deletedBefore || []) api.store.getState().handleMessageDelete(ROOM, id);
  const data = scenario.data(api);
  let publications = 0;
  const unsubscribe = api.store.subscribe(() => {
    publications += 1;
  });
  let error;
  try {
    if (mode === 'batch') {
      api.store.getState().addInitialChatroomMessages(ROOM, data);
    } else {
      const deletedIds = new Set((scenario.deletedBefore || []).map(api.kickMessageKey));
      applyReference(api.store, data, { deletedIds, ...api });
    }
  } catch (caught) {
    error = { name: caught.name, message: caught.message };
  } finally {
    unsubscribe();
  }
  return { error, publications, snapshot: snapshot(api, data) };
}

const scenarios = [
  {
    name: 'cold history with duplicate senders and metadata',
    publications: 1,
    data: () => [
      row('h1', 0, 1, { metadata: '{"v":1}' }),
      row('h2', 1, 2, { metadata: '{"v":2}' }),
      row('h3', 2, 1, { metadata: '{"v":3}' }),
      row('h4', 3, 3, { metadata: '{"v":4}' }),
    ],
    expectedIds: ['h1', 'h2', 'h3', 'h4'],
  },
  {
    name: 'preexisting live rows, deletions, overlaps and duplicate ids',
    publications: 1,
    deletedBefore: ['deleted-live', 'deleted-history'],
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: [
            { ...row('live-overlap', -3, 7), arrival: nextArrival(), isRead: false, deleted: false, live: true },
            { ...row('deleted-live', -2, 8), arrival: nextArrival(), isRead: true, deleted: false },
          ],
        },
        chatters: { [ROOM]: [{ id: 2, username: 'existing2' }, { id: 1, username: 'existing1' }] },
      });
    },
    data: () => [
      row('old-dup', 0, 1),
      row('dup', 1, 2, { metadata: '{"v":1}' }),
      row('deleted-history', 2, 9),
      row('live-overlap', 3, 9),
      row('deleted-live', 4, 9),
      row('dup', 5, 3, { metadata: '{"v":2}' }),
      row('new', 6, 4),
    ],
    expectedIds: ['old-dup', 'dup', 'new', 'live-overlap', 'deleted-live'],
  },
  {
    name: 'normal trim keeps the newest suffix across history and live rows',
    options: { historyLength: 4 },
    publications: 1,
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: [
            { ...row('live1', -2, 21), arrival: nextArrival(), isRead: true },
            { ...row('live2', -1, 22), arrival: nextArrival(), isRead: true },
          ],
        },
      });
    },
    data: () => [row('h1', 0), row('h2', 1), row('h3', 2), row('h4', 3)],
    expectedIds: ['h3', 'h4', 'live1', 'live2'],
  },
  {
    name: 'normal trim drops history when live rows already fill the window',
    options: { historyLength: 3 },
    publications: 1,
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: ['live1', 'live2', 'live3', 'live4'].map((id, index) => ({
            ...row(id, -4 + index, 30 + index),
            arrival: nextArrival(),
            isRead: true,
          })),
        },
      });
    },
    data: () => [row('h1', 0), row('h2', 1)],
    expectedIds: ['live2', 'live3', 'live4'],
  },
  {
    name: 'paused window adds history without trimming below the paused limit',
    options: { historyLength: 4, paused: true },
    publications: 1,
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: ['live1', 'live2'].map((id, index) => ({
            ...row(id, -2 + index, 40 + index),
            arrival: nextArrival(),
            isRead: true,
          })),
        },
      });
    },
    data: () => [row('h1', 0), row('h2', 1), row('h3', 2)],
    expectedIds: ['h1', 'h2', 'h3', 'live1', 'live2'],
  },
  {
    name: 'paused trim boundary trims incrementally in one publish',
    options: { historyLength: 4, paused: true },
    publications: 1,
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: Array.from({ length: 7 }, (_, index) => ({
            ...row(`live${index + 1}`, -7 + index, 50 + index),
            arrival: nextArrival(),
            isRead: true,
          })),
        },
      });
    },
    data: () => [row('h1', 0), row('h2', 1), row('h3', 2), row('h4', 3)],
    expectedIds: ['h1', 'h2', 'live2', 'live3', 'live4', 'live5', 'live6', 'live7'],
  },
  {
    name: 'active optimistic rows batch without confirming the pending send',
    options: { historyLength: 10 },
    publications: 1,
    setup({ store, nextArrival }) {
      store.setState({
        messages: {
          [ROOM]: [
            { ...row('live-confirmed', -2, 60), arrival: nextArrival(), isOptimistic: false, state: 'confirmed' },
            {
              id: 'temp-1',
              tempId: 'temp-1',
              type: 'message',
              content: 'pending',
              sender: { id: 9, username: 'me' },
              created_at: new Date(BASE + 2000).toISOString(),
              arrival: nextArrival(),
              chatroom_id: ROOM,
              metadata: {},
              isOptimistic: true,
              state: 'optimistic',
            },
          ],
        },
      });
    },
    data: () => [row('h1', -1, 61), row('h2', 3, 62)],
    expectedIds: ['live-confirmed', 'h1', 'temp-1', 'h2'],
  },
  {
    name: 'malformed retained metadata falls back with the same partial effects',
    options: { historyLength: 10 },
    publications: 'same',
    data: () => [row('old-valid', 0), row('bad', 1, 100, { metadata: '{' }), row('new-valid', 2)],
    expectedIds: ['new-valid'],
  },
  {
    name: 'malformed metadata on a skipped duplicate is ignored',
    options: { historyLength: 10 },
    publications: 1,
    data: () => [
      row('dup', 0, 1, { metadata: '{' }),
      row('dup', 1, 2, { metadata: '{"newer":true}' }),
    ],
    expectedIds: ['dup'],
  },
  {
    name: 'missing sender falls back with the same partial effects',
    options: { historyLength: 10 },
    publications: 'same',
    data: () => [row('ok', 0), row('no-sender', 1, 100, { sender: null }), row('newer', 2)],
    expectedIds: ['newer'],
  },
  {
    name: 'empty history does not publish or touch existing rows',
    options: { historyLength: 4 },
    publications: 0,
    setup({ store, nextArrival }) {
      store.setState({
        messages: { [ROOM]: [{ ...row('live1', 0, 70), arrival: nextArrival(), isRead: false }] },
      });
    },
    data: () => [],
    expectedIds: ['live1'],
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('batched Kick initial history matches the per-row reference', () => {
  it.each(scenarios.map((scenario) => [scenario.name, scenario]))('%s', async (_name, scenario) => {
    const batch = await runMode('batch', scenario);
    const reference = await runMode('reference', scenario);

    expect(batch.error).toEqual(reference.error);
    expect(batch.snapshot).toEqual(reference.snapshot);
    expect(batch.snapshot.messages.map(({ id }) => id)).toEqual(scenario.expectedIds);
    if (scenario.publications === 'same') expect(batch.publications).toBe(reference.publications);
    else expect(batch.publications).toBe(scenario.publications);
  });
});

describe('batched Kick initial history at the store boundary', () => {
  it('publishes messages and chatters once while keeping ordering, identity, dedup and side effects', async () => {
    const api = await loadStore({ historyLength: 400 });
    const existingChatter = { id: 1, username: 'user1' };
    const liveRow = {
      ...row('live', -1, 9),
      arrival: api.nextArrival(),
      isRead: false,
      deleted: true,
      live: true,
    };
    api.store.setState({
      messages: { [ROOM]: [liveRow] },
      chatters: { [ROOM]: [existingChatter] },
    });
    api.store.getState().handleMessageDelete(ROOM, 'gone');
    api.store.getState().handleMessageDelete(ROOM, 'gone-absent');

    const data = [
      row('h1', 0, 1, { metadata: '{"edited":true}' }),
      row('h2', 1, 2),
      row('dup', 2, 3, { metadata: '{"winner":false}' }),
      row('gone', 3, 4),
      row('dup', 4, 5, { metadata: '{"winner":true}' }),
      row('live', 5, 9),
    ];
    let publications = 0;
    let messageUpdates = 0;
    let chatterUpdates = 0;
    const unsubscribe = api.store.subscribe((state, previous) => {
      publications += 1;
      if (state.messages !== previous.messages) messageUpdates += 1;
      if (state.chatters !== previous.chatters) chatterUpdates += 1;
    });
    api.store.getState().addInitialChatroomMessages(ROOM, data);
    unsubscribe();

    expect({ publications, messageUpdates, chatterUpdates }).toEqual({
      publications: 1,
      messageUpdates: 1,
      chatterUpdates: 1,
    });
    const rows = api.store.getState().messages[ROOM];
    expect(rows.map(({ id }) => id)).toEqual(['h1', 'h2', 'dup', 'live']);
    expect(rows.at(-1)).toBe(liveRow);
    expect(rows.at(-1)).toMatchObject({ isRead: false, deleted: true, live: true });
    expect(rows.slice(0, 3)).toEqual([
      expect.objectContaining({ id: 'h1', is_old: true, isRead: true, deleted: false, metadata: { edited: true }, arrival: data[0].arrival }),
      expect.objectContaining({ id: 'h2', is_old: true, isRead: true, deleted: false, metadata: {}, arrival: data[1].arrival }),
      expect.objectContaining({ id: 'dup', is_old: true, isRead: true, deleted: false, metadata: { winner: true }, arrival: data[4].arrival }),
    ]);
    expect(data.map(({ arrival }) => arrival)).toEqual([...data.map(({ arrival }) => arrival)].sort((a, b) => a - b));
    expect(new Set(data.map(({ arrival }) => arrival)).size).toBe(data.length);
    expect(data[2].metadata).toBe('{"winner":false}');
    expect(data[3].metadata).toBe('{}');
    expect(data[5].metadata).toBe('{}');

    const chatters = api.store.getState().chatters[ROOM];
    expect(chatters.map(({ id }) => id)).toEqual([1, 5, 2]);
    expect(chatters[0]).toBe(existingChatter);
    expect(api.logs.map(({ userId, message }) => [userId, message.id])).toEqual([
      [5, 'dup'],
      [2, 'h2'],
      [1, 'h1'],
    ]);
    expect(api.logs[0].message).toBe(data[4]);
    expect(api.notifications.map(([, message]) => message.id)).toEqual(['dup', 'h2', 'h1']);
    expect(api.store.getState().mentions).toEqual({});
  });

  it('runs history notifications and mentions on recent live-shaped rows', async () => {
    const api = await loadStore();
    api.store.setState({ handleNotification: api.handleNotification });
    api.storage.values.set('kickId', '9');
    api.storage.values.set('kickUsername', 'watcher');
    api.storeGet.mockImplementation(async (key) => (key === 'notifications' ? { enabled: true } : {}));
    const now = new Date().toISOString();
    const data = [
      row('reply-old', 0, 5, { type: 'reply', content: 'hi @watcher', created_at: now }),
      row('recent', 1, 6, { content: 'hey @watcher', created_at: now }),
    ];

    api.store.getState().addInitialChatroomMessages(ROOM, data);
    for (let index = 0; index < 5; index++) await Promise.resolve();

    expect(api.store.getState().mentions[ROOM]).toEqual([
      expect.objectContaining({
        messageId: 'recent',
        type: 'mention',
        message: expect.objectContaining({ content: 'hey @watcher' }),
      }),
    ]);
    expect(api.logs.map(({ message }) => message.id)).toEqual(['recent', 'reply-old']);
  });

  // Deterministic PRNG so failures reproduce.
  function mulberry32(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function generatedScenario(seed) {
    const rand = mulberry32(seed);
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];
    const historyLength = pick([2, 3, 4, 5, 8, 10]);
    const paused = rand() < 0.4;
    const existingCount = Math.floor(rand() * 7);
    const dataCount = Math.floor(rand() * 9);
    const pool = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'live1', 'live2'];
    const usedExisting = new Set();
    const existing = [];
    for (let i = 0; i < existingCount; i++) {
      let id = pick(pool);
      if (usedExisting.has(id)) id = `unique${seed}-${i}`;
      usedExisting.add(id);
      const optimistic = rand() < 0.45;
      const offset = Math.floor(rand() * 8) - 4;
      existing.push({
        ...row(id, offset, 100 + Math.floor(rand() * 6)),
        arrival: undefined, // stamped below via nextArrival in setup
        isOptimistic: optimistic,
        ...(optimistic ? {
          tempId: `temp-${seed}-${i}`,
          state: rand() < 0.5 ? 'optimistic' : 'failed',
          failureCode: rand() < 0.5 ? 'SEND_TIMEOUT' : undefined,
        } : { isRead: rand() < 0.5 }),
      });
    }
    const data = [];
    for (let i = 0; i < dataCount; i++) {
      const id = rand() < 0.35 ? pick([...usedExisting, 'h1', 'h2']) : `g${seed}-${i}`;
      const extra = {};
      if (rand() < 0.25) extra.type = 'reply';
      if (rand() < 0.15) extra.metadata = '{"k":1}';
      if (rand() < 0.1) extra.created_at = 'not-a-date';
      data.push(row(id, Math.floor(rand() * 8) - 2, 100 + Math.floor(rand() * 6), extra));
    }
    return { historyLength, paused, existing, data };
  }

  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    'differential: generated state %i matches the per-row reference',
    async (seed) => {
      const { historyLength, paused, existing, data } = generatedScenario(seed);
      const build = async (mode) => {
        const api = await loadStore({ historyLength, paused });
        api.store.setState({
          messages: { [ROOM]: existing.map((r) => ({ ...r, arrival: api.nextArrival() })) },
          chatters: { [ROOM]: [{ id: 101, username: 'existing' }] },
        });
        const cloned = data.map((d) => ({ ...d, sender: { ...d.sender } }));
        let publications = 0;
        let error;
        const unsub = api.store.subscribe(() => { publications += 1; });
        try {
          if (mode === 'batch') api.store.getState().addInitialChatroomMessages(ROOM, cloned);
          else applyReference(api.store, cloned, { deletedIds: undefined, ...api });
        } catch (caught) {
          error = { name: caught.name, message: caught.message };
        } finally { unsub(); }
        return { error, publications, snapshot: snapshot(api, cloned) };
      };
      const batch = await build('batch');
      const reference = await build('reference');
      expect(batch.error ?? null).toEqual(reference.error ?? null);
      expect(batch.snapshot).toEqual(reference.snapshot);
      // Batched path must never publish more than once; the reference may be
      // per-row but never fewer when something changed.
      expect(batch.publications).toBeLessThanOrEqual(1);
    },
  );
});
