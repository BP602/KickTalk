import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';
import { expandStoredRoom as expandStoredRoomStatic } from '../src/renderer/src/providers/chatroomStorage.js';

const memoryStorage = (initial = {}, options = {}) => {
  const values = new Map(Object.entries(initial));
  const ops = { reads: 0, writes: 0 };
  const stats = { setCalls: 0, writesByKey: {}, removed: [] };
  let failures = 0;
  let failKey = 'chatrooms';
  let failAll = false;
  let failCall = null;
  let limit = options.limit ?? Number.POSITIVE_INFINITY;
  const totalWith = (key, value) => {
    let total = key.length + value.length;
    for (const [storedKey, storedValue] of values) {
      if (storedKey === key) continue;
      total += storedKey.length + storedValue.length;
    }
    return total;
  };
  const setItem = (key, value) => {
    const text = String(value);
    stats.setCalls++;
    if (failCall !== null && stats.setCalls === failCall.call) {
      const message = failCall.message;
      failCall = null;
      throw new Error(message);
    }
    if (failAll || (failures > 0 && (failKey === '*' || key === failKey))) {
      if (!failAll) {
        failures--;
        if (failures === 0) failKey = 'chatrooms';
      }
      throw new Error('QuotaExceededError');
    }
    if (totalWith(key, text) > limit) {
      const quotaError = new Error('QuotaExceededError');
      quotaError.name = 'QuotaExceededError';
      throw quotaError;
    }
    if (key === 'chatrooms') ops.writes++;
    stats.writesByKey[key] = (stats.writesByKey[key] || 0) + 1;
    values.set(key, text);
  };
  const storage = {
    getItem: (key) => {
      if (key === 'chatrooms') ops.reads++;
      return values.has(key) ? values.get(key) : null;
    },
    setItem,
    removeItem: (key) => {
      stats.removed.push(key);
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => Array.from(values.keys())[index] ?? null,
    get length() {
      return values.size;
    },
  };
  return {
    storage, values, ops, stats,
    failNextWrite: (count = 1, key = 'chatrooms') => { failures = count; failKey = key; },
    failAllWrites: () => { failAll = true; },
    allowWrites: () => { failAll = false; },
    failOnSetCall: (call, message = 'QuotaExceededError') => {
      stats.setCalls = 0;
      failCall = { call, message };
    },
    setLimit: (next) => { limit = next; },
    totalChars: () => {
      let total = 0;
      for (const [key, value] of values) total += key.length + value.length;
      return total;
    },
    externalSet: (key, value) => {
      if (value === null) values.delete(key);
      else values.set(key, String(value));
    },
  };
};

const loadStorageModule = async (storage) => {
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
  return import('../src/renderer/src/providers/chatroomStorage.js');
};

const room = (id, extra = {}) => ({ id, platform: 'kick', key: `kick:${id}`, username: `room${id}`, ...extra });

const roomWithEmotes = (id, extra = {}) => room(id, {
  slug: `room${id}`,
  displayName: `Room ${id}`,
  order: id - 1,
  streamerData: {
    id: 100 + id, user_id: 1000 + id, slug: `room${id}`,
    user: { id: 1000 + id, username: `room${id}`, profile_pic: `https://images.kick.com/avatar/${id}.webp` },
    livestream: { id: 2000 + id, is_live: true, session_title: `Stream ${id}` },
  },
  channel7TVEmotes: [
    { type: 'global', setInfo: { id: 'global', name: 'Global' }, emotes: [{ id: 'g1', name: 'GlobalOne' }, { id: 'g2', name: 'GlobalTwo' }] },
    {
      type: 'channel', user: { id: 1 }, setInfo: { id: `set-${id}`, name: `Set ${id}` },
      emotes: [{ id: `e-${id}`, name: `Emote${id}` }],
    },
  ],
  emotes: [{ name: 'channel_set', emotes: [{ id: `k-${id}`, name: `Kick${id}` }] }],
  isStreamerLive: true,
  last7TVSetUpdated: '2026-01-01T00:00:00.000Z',
  lastKickEmoteRefresh: '2026-01-01T00:00:00.000Z',
  ...extra,
});

const expandedStoredRooms = (memory) =>
  JSON.parse(memory.values.get('chatrooms')).map((stored) => expandStoredRoomStatic(stored));

const storedMetadata = (room) => {
  const { channel7TVEmotes, emotes, last7TVSetUpdated, lastKickEmoteRefresh, emotesKey, ...rest } = room;
  return rest;
};

let useChatStore;
let capturedCallbacks;

const installWindow = () => {
  vi.stubGlobal('window', {
    location: { pathname: '/fixture.html' },
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    app: {
      store: { get: vi.fn(async () => ({})) },
      logs: { add: vi.fn(), updateDeleted: vi.fn() },
      replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
      telemetry: { recordError: vi.fn() },
      kick: {
        getChannelChatroomInfo: vi.fn(), getSelfInfo: vi.fn(async () => ({ id: 9, username: 'viewer' })),
        getEmotes: vi.fn(async () => []),
      },
    },
  });
};

const loadProvider = async (memory, { withCallbacks = false } = {}) => {
  vi.stubGlobal('localStorage', memory.storage);
  installWindow();
  vi.resetModules();
  capturedCallbacks = null;
  if (withCallbacks) {
    const ConnectionManager = (await import('../utils/services/connectionManager')).default;
    ConnectionManager.mockImplementation(function () {
      this.chatrooms = new Map();
      this.initializeConnections = vi.fn(async (_rooms, _handlers, callbacks) => { capturedCallbacks = callbacks; });
      this.syncTwitchStvRooms = vi.fn();
      this.cleanup = vi.fn();
      this.addChatroom = vi.fn(async () => {});
      this.removeChatroom = vi.fn(async () => {});
      this.fetchChatroomEmotes = vi.fn();
      this.getConnectionStatus = vi.fn(() => ({}));
      this.fetchInitialChatroomInfo = vi.fn();
      this.refreshRoomInfoOnConnect = vi.fn();
      this.kickRealtime = { addChatroom: vi.fn(), retry: vi.fn() };
    });
  }
  ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
  return useChatStore;
};

describe('chatroom storage slice cache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reuses untouched room slices byte-for-byte and only rewrites the matching room', async () => {
    const first = '{"id":1,"quote":"a\\"b]c","nested":[1,{"x":2}],"emotes":["One","Two"]}';
    const third = '{"id":3,"emotes":["Three"]}';
    const raw = `[${first},{"id":2,"value":"old"},${third}]`;
    const memory = memoryStorage({ chatrooms: raw, chatrooms_version: '3' });
    const { updateSavedChatrooms } = await loadStorageModule(memory.storage);

    updateSavedChatrooms((id) => id === 2, (saved) => ({ ...saved, value: 'new' }));

    expect(memory.values.get('chatrooms')).toBe(`[${first},{"id":2,"value":"new"},${third}]`);
    expect(memory.ops).toEqual({ reads: 1, writes: 1 });
  });

  it('rebuilds from an external write, keeping its changes and order', async () => {
    const memory = memoryStorage({ chatrooms: JSON.stringify([room(1, { emotes: ['a'] }), room(2, { emotes: ['b'] })]), chatrooms_version: '3' });
    const { updateSavedChatrooms } = await loadStorageModule(memory.storage);

    updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'first' }));
    const external = [room(2, { displayName: 'from another window', emotes: ['other'] }), room(1), room(3, { emotes: ['added'] })];
    memory.externalSet('chatrooms', JSON.stringify(external));

    updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'updated here' }));

    expect(JSON.parse(memory.values.get('chatrooms'))).toEqual([
      external[0],
      { ...external[1], displayName: 'updated here' },
      external[2],
    ]);
  });

  it('keeps the cache at the last stored snapshot when a quota write fails', async () => {
    const memory = memoryStorage({ chatrooms: JSON.stringify([room(1), room(2)]), chatrooms_version: '3' });
    const { updateSavedChatrooms } = await loadStorageModule(memory.storage);

    memory.failNextWrite();
    expect(() => updateSavedChatrooms((id) => id === 2, () => room(2, { displayName: 'lost' }))).toThrow('QuotaExceededError');
    expect(JSON.parse(memory.values.get('chatrooms'))).toEqual([room(1), room(2)]);

    updateSavedChatrooms((id) => id === 1, () => room(1, { displayName: 'kept' }));
    expect(JSON.parse(memory.values.get('chatrooms'))).toEqual([room(1, { displayName: 'kept' }), room(2)]);
  });

  it('tracks membership and reorder, and skips a write when nothing matches', async () => {
    const memory = memoryStorage({ chatrooms: '[]', chatrooms_version: '4' });
    const { replaceSavedChatrooms, updateSavedChatrooms } = await loadStorageModule(memory.storage);

    replaceSavedChatrooms([room(3), room(1), room(2)]);
    updateSavedChatrooms((id) => id === 2, (saved) => ({ ...saved, displayName: 'two' }));
    expect(JSON.parse(memory.values.get('chatrooms'))).toEqual([room(3), room(1), room(2, { displayName: 'two' })]);

    const writes = memory.ops.writes;
    replaceSavedChatrooms([room(3), room(1)]);
    const before = memory.values.get('chatrooms');
    updateSavedChatrooms((id) => id === 2, () => room(2, { displayName: 'gone' }));
    expect(memory.values.get('chatrooms')).toBe(before);
    expect(memory.ops.writes).toBe(writes + 1);
  });

  it('updates every duplicate legacy ID in place', async () => {
    const memory = memoryStorage({
      chatrooms: JSON.stringify([{ id: '7', value: 1 }, { id: 7, value: 2 }, { id: 8, value: 3 }]),
      chatrooms_version: '3',
    });
    const { updateSavedChatrooms } = await loadStorageModule(memory.storage);

    updateSavedChatrooms((id) => String(id) === '7', (saved) => ({ ...saved, touched: true }));

    expect(JSON.parse(memory.values.get('chatrooms'))).toEqual([
      { id: '7', value: 1, touched: true },
      { id: 7, value: 2, touched: true },
      { id: 8, value: 3 },
    ]);
  });
});

describe('chatroom storage format and recovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps slim room metadata in chatrooms and restores identical state from emote keys', async () => {
    const memory = memoryStorage();
    const mod = await loadStorageModule(memory.storage);
    const { replaceSavedChatrooms, expandStoredRoom } = mod;
    const kick = roomWithEmotes(1, {
      pinDetails: { content: 'pin' }, pollDetails: { title: 'poll' }, predictionDetails: { id: 'p' }, chatters: [{ id: 1 }],
    });
    const twitch = {
      id: 'twitch:42', platform: 'twitch', key: 'twitch:42', broadcasterId: '42', username: 'same', displayName: 'Same',
      live: true, viewers: 99, pinDetails: { content: 'pin' }, pollDetails: { title: 'poll' }, predictionDetails: { id: 'p' }, chatters: [],
    };

    replaceSavedChatrooms([kick, twitch]);

    const stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored).toHaveLength(2);
    expect(stored[0]).not.toHaveProperty('channel7TVEmotes');
    expect(stored[0]).not.toHaveProperty('emotes');
    expect(stored[0]).not.toHaveProperty('last7TVSetUpdated');
    expect(stored[0]).not.toHaveProperty('pinDetails');
    expect(stored[0].emotesKey).toMatch(/^chatroom_emotes:/);
    expect(stored[1]).toEqual({
      id: 'twitch:42', platform: 'twitch', key: 'twitch:42', broadcasterId: '42', username: 'same', displayName: 'Same',
    });
    expect(memory.values.get('chatrooms_version')).toBe('4');
    const { pinDetails: _pin, pollDetails: _poll, predictionDetails: _prediction, chatters: _chatters, ...expectedKick } = kick;
    expect(expandStoredRoom(stored[0])).toEqual(expectedKick);
    expect(expandStoredRoom(stored[1])).toEqual(stored[1]);
  });

  it('stores identical sets once and only rewrites the changed room emote keys', async () => {
    const memory = memoryStorage();
    const mod = await loadStorageModule(memory.storage);
    const { replaceSavedChatrooms, expandStoredRoom, updateSavedRoomEmotes } = mod;
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    replaceSavedChatrooms([first, second]);

    const setKeys = () => Array.from(memory.values.keys()).filter((key) => key.startsWith('chatroom_emote_set:'));
    expect(setKeys()).toHaveLength(5); // shared global set, two channel sets, two Kick channel sets
    const globalKey = setKeys().find((key) => memory.values.get(key).includes('GlobalOne'));
    expect(setKeys().filter((key) => memory.values.get(key).includes('GlobalOne'))).toHaveLength(1);
    const globalRaw = memory.values.get(globalKey);
    const globalWrites = memory.stats.writesByKey[globalKey];
    const beforeSetKeys = new Set(setKeys());

    const newChannel = [{ type: 'channel', setInfo: { id: 'set-1-new', name: 'New' }, emotes: [{ id: 'new', name: 'NewEmote' }] }];
    const writesBefore = memory.stats.setCalls;
    updateSavedRoomEmotes((id) => id === 1, { channel7TVEmotes: newChannel, last7TVSetUpdated: '2026-02-01T00:00:00.000Z' });
    expect(memory.stats.writesByKey[globalKey]).toBe(globalWrites);
    expect(memory.values.get(globalKey)).toBe(globalRaw);
    // Global set preserved, old channel set removed, new channel set written once.
    const afterSetKeys = new Set(setKeys());
    expect(afterSetKeys.has(globalKey)).toBe(true);
    expect(afterSetKeys.size).toBe(5);
    expect(Array.from(afterSetKeys).filter((key) => !beforeSetKeys.has(key))).toHaveLength(1);
    expect(memory.stats.setCalls - writesBefore).toBeLessThanOrEqual(3); // new set + record, maybe old set removal no write
    const saved = JSON.parse(memory.values.get('chatrooms')).map((stored) => expandStoredRoom(stored));
    expect(saved[0].channel7TVEmotes).toEqual(newChannel);
    expect(saved[0].emotes).toEqual(first.emotes);
    expect(saved[1]).toEqual(second);
    // Kick emote global/channel arrays with identical serialized sets share keys too.
    const kickSetKeys = setKeys().filter((key) => memory.values.get(key).includes('Kick1') || memory.values.get(key).includes('Kick2'));
    expect(kickSetKeys).toHaveLength(2);
  });

  it('persists in-place edits to a shared global set when room membership changes', async () => {
    const memory = memoryStorage();
    const { replaceSavedChatrooms, expandStoredRoom } = await loadStorageModule(memory.storage);
    const shared = { type: 'global', emotes: [{ id: 'g1', name: 'GlobalOne' }] };
    const rooms = [1, 2, 3].map((id) => roomWithEmotes(id, { channel7TVEmotes: [shared] }));
    replaceSavedChatrooms(rooms.slice(0, 2));

    shared.emotes[0].name = 'Renamed';
    replaceSavedChatrooms(rooms);
    const restored = JSON.parse(memory.values.get('chatrooms')).map((entry) => expandStoredRoom(entry, new Map()));
    expect(restored.map((room) => room.channel7TVEmotes[0].emotes[0].name)).toEqual(['Renamed', 'Renamed', 'Renamed']);
  });

  it('leaves an untouched legacy Twitch slice as-is during a Kick room update', async () => {
    const twitchRaw = '{"id":"twitch:42","platform":"twitch","live":true,"viewers":12}';
    const raw = `[{"id":1,"slug":"legacy","channel7TVEmotes":[]},${twitchRaw}]`;
    const memory = memoryStorage({ chatrooms: raw });
    const { primeSavedChatrooms, updateSavedChatrooms } = await loadStorageModule(memory.storage);
    primeSavedChatrooms(raw, JSON.parse(raw));

    updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'fresh' }));

    expect(memory.values.get('chatrooms')).toBe(`[{"id":1,"slug":"legacy","channel7TVEmotes":[],"displayName":"fresh"},${twitchRaw}]`);
  });

  it('treats missing, null and cleared saved data like the previous reader', async () => {
    for (const initial of [{}, { chatrooms: 'null' }]) {
      const memory = memoryStorage(initial);
      const { updateSavedChatrooms } = await loadStorageModule(memory.storage);
      updateSavedChatrooms((id) => id === 1, () => room(1));
      expect(memory.values.get('chatrooms')).toBe('[]');
    }

    const memory = memoryStorage({ chatrooms: JSON.stringify([room(1)]), chatrooms_version: '3' });
    const { updateSavedChatrooms } = await loadStorageModule(memory.storage);
    updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'cached' }));
    memory.externalSet('chatrooms', null);
    updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'after clear' }));
    expect(memory.values.get('chatrooms')).toBe('[]');
  });
});

describe('chatroom storage migration and runtime format', () => {
  const oldSeed = (rooms) => ({ chatrooms: JSON.stringify(rooms), chatrooms_version: '3' });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('migrates v3 rooms to slim metadata with separate emote keys and keeps state identical', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2, {
      channel7TVEmotes: [
        { type: 'global', setInfo: { id: 'global', name: 'Global' }, emotes: [{ id: 'g1', name: 'GlobalOne' }, { id: 'g2', name: 'GlobalTwo' }] },
        { type: 'channel', setInfo: { id: 'set-2', name: 'Set 2' }, emotes: [{ id: 'e-2', name: 'Emote2' }] },
      ],
    });
    const twitch = { id: 'twitch:42', platform: 'twitch', key: 'twitch:42', broadcasterId: '42', username: 'same', displayName: 'Same', order: 3 };
    const memory = memoryStorage(oldSeed([first, second, twitch]));

    await loadProvider(memory);

    expect(useChatStore.getState().chatrooms).toEqual([first, second, twitch]);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    const stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored).toHaveLength(3);
    expect(stored[0]).not.toHaveProperty('channel7TVEmotes');
    expect(stored[0].emotesKey).toBe('chatroom_emotes:kick%3A1');
    expect(stored[1].emotesKey).toBe('chatroom_emotes:kick%3A2');
    expect(stored[2]).toEqual(twitch);
    const setKeys = Array.from(memory.values.keys()).filter((key) => key.startsWith('chatroom_emote_set:'));
    expect(setKeys.filter((key) => memory.values.get(key).includes('GlobalOne'))).toHaveLength(1);
    expect(setKeys).toHaveLength(5); // global once, channel+global kick arrays (empty), etc.
  });

  it('shares immutable restored sets across rooms on startup and preserves them through store updates', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    await loadProvider(memory); // migrate legacy inline rooms to v4 shared set keys
    await loadProvider(memory); // restore shared sets from v4 storage
    let [first, second] = useChatStore.getState().chatrooms;
    expect(first.channel7TVEmotes[0]).toBe(second.channel7TVEmotes[0]);
    expect(first.channel7TVEmotes[0].emotes[0]).toBe(second.channel7TVEmotes[0].emotes[0]);
    expect(Object.isFrozen(first.channel7TVEmotes[0])).toBe(true);
    expect(Object.isFrozen(first.channel7TVEmotes[0].emotes)).toBe(true);
    expect(first.channel7TVEmotes[1]).not.toBe(second.channel7TVEmotes[1]);

    const globalSet = Object.freeze({
      type: 'global',
      setInfo: { id: 'global', name: 'Global' },
      emotes: Object.freeze([{ id: 'g1', name: 'GlobalOne' }, { id: 'g2', name: 'GlobalTwo' }]),
    });
    const makeSets = (channelId, channelEmotes) => [globalSet, {
      type: 'channel', setInfo: { id: channelId, name: channelId }, emotes: channelEmotes,
    }];
    const { setChatroomChannel7TVEmotes } = useChatStore.getState();
    setChatroomChannel7TVEmotes(1, makeSets('set-1', [{ id: 'c1', name: 'ChannelOne' }]));
    setChatroomChannel7TVEmotes(2, makeSets('set-2', [{ id: 'c2', name: 'ChannelTwo' }]));
    [first, second] = useChatStore.getState().chatrooms;
    expect(first.channel7TVEmotes[0]).toBe(globalSet);
    expect(second.channel7TVEmotes[0]).toBe(globalSet);
    expect(first.channel7TVEmotes[0].emotes).toBe(globalSet.emotes);
    expect(first.channel7TVEmotes[1].setInfo.id).toBe('set-1');
    expect(second.channel7TVEmotes[1].setInfo.id).toBe('set-2');

    setChatroomChannel7TVEmotes(1, makeSets('set-1b', [{ id: 'c3', name: 'ChannelThree' }]));
    [first, second] = useChatStore.getState().chatrooms;
    expect(first.channel7TVEmotes[0]).toBe(globalSet);
    expect(second.channel7TVEmotes[0]).toBe(globalSet);
    expect(second.channel7TVEmotes[1].setInfo.id).toBe('set-2');

    // Filtering a duplicate name creates a per-room channel set without mutating the shared global.
    setChatroomChannel7TVEmotes(2, makeSets('set-2b', [
      { id: 'dupe', name: 'GlobalOne' }, { id: 'keep', name: 'Kept' },
    ]));
    second = useChatStore.getState().chatrooms[1];
    expect(second.channel7TVEmotes[0]).toBe(globalSet);
    expect(second.channel7TVEmotes[1].emotes.map((emote) => emote.id)).toEqual(['keep']);
    expect(globalSet.emotes.map((emote) => emote.id)).toEqual(['g1', 'g2']);
  });

  it('is idempotent across repeated starts and leaves v4 storage untouched', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    await loadProvider(memory);
    const snapshot = Object.fromEntries(memory.values);
    const writesAfterMigration = memory.stats.setCalls;

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms).toEqual(rooms);
    expect(Object.fromEntries(memory.values)).toEqual(snapshot);
    expect(memory.stats.setCalls).toBe(writesAfterMigration);
    expect(memory.values.get('chatrooms_version')).toBe('4');
  });

  it('drops unreferenced partial emote keys and finishes the upgrade when migration runs out of space', async () => {
    const bigEmotes = (id) => ({
      channel7TVEmotes: [{
        type: 'channel', setInfo: { id: `set-${id}`, name: `Set ${id}` },
        emotes: Array.from({ length: 30 }, (_, index) => ({ id: `e-${id}-${index}`, name: `Emote${id}Name${index}` })),
      }],
      emotes: [{
        name: 'channel_set',
        emotes: Array.from({ length: 30 }, (_, index) => ({ id: `k-${id}-${index}`, name: `Kick${id}Name${index}` })),
      }],
    });
    const rooms = [roomWithEmotes(1, bigEmotes(1)), roomWithEmotes(2, bigEmotes(2))];
    const seed = oldSeed(rooms);
    const seedTotal = Object.entries(seed).reduce((total, [key, value]) => total + key.length + value.length, 0);
    // Tight enough that writing the emote copies beside the inline rooms overflows,
    // but the slim rooms alone fit.
    const memory = memoryStorage(seed, { limit: seedTotal - 200 });

    await loadProvider(memory, { withCallbacks: true });
    expect(useChatStore.getState().chatrooms.map((entry) => entry.id)).toEqual([1, 2]);
    expect(useChatStore.getState().chatrooms.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'channel7TVEmotes'))).toBe(true);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    const stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored.map((entry) => entry.id)).toEqual([1, 2]);
    expect(stored.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'channel7TVEmotes'))).toBe(true);
    expect(stored.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'emotes'))).toBe(true);
    expect(stored.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'emotesKey'))).toBe(true);
    expect(Array.from(memory.values.keys()).filter((key) => key.startsWith('chatroom_emote'))).toEqual([]);

    // Adding a room works afterwards: the subscriber save and connection registration both run.
    await useChatStore.getState().initializeConnections();
    const manager = useChatStore.getState().getConnectionManagerInstance();
    expect(useChatStore.getState().addRooms({ kick: { chatroom: { id: 99 }, user: { username: 'newbie' }, slug: 'newbie' } })).toEqual({ id: 99 });
    expect(useChatStore.getState().chatrooms.map((entry) => entry.id)).toEqual([1, 2, 99]);
    expect(JSON.parse(memory.values.get('chatrooms')).map((entry) => entry.id)).toEqual([1, 2, 99]);
    expect(manager.addChatroom).toHaveBeenCalledWith(expect.objectContaining({ id: 99 }));

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms.map((entry) => entry.id)).toEqual([1, 2, 99]);
  });

  it('migrates inline emotes even when the stored version already says 4', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage({ chatrooms: JSON.stringify(rooms), chatrooms_version: '4' });

    await loadProvider(memory);

    expect(useChatStore.getState().chatrooms).toEqual(rooms);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    const stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'channel7TVEmotes'))).toBe(true);
    expect(stored.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'emotes'))).toBe(true);
    expect(stored.every((entry) => typeof entry.emotesKey === 'string')).toBe(true);
    expect(expandedStoredRooms(memory)).toEqual(rooms);
  });

  it('resumes correctly after an interruption at every single migration write', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2), roomWithEmotes(3)];
    const probe = memoryStorage(oldSeed(rooms));
    await loadProvider(probe);
    const totalWrites = probe.stats.setCalls;
    expect(totalWrites).toBeGreaterThan(3);

    for (let failAt = 1; failAt <= totalWrites; failAt++) {
      const memory = memoryStorage(oldSeed(rooms));
      const before = memory.values.get('chatrooms');
      memory.failOnSetCall(failAt);
      await loadProvider(memory);
      // Startup never throws and the rooms are still fully expanded and usable.
      expect(useChatStore.getState().chatrooms).toEqual(rooms);
      expect(memory.values.get('chatrooms_version')).not.toBe('4');
      if (failAt < totalWrites) expect(memory.values.get('chatrooms')).toBe(before);

      // Retry the next start with writes allowed.
      await loadProvider(memory);
      expect(useChatStore.getState().chatrooms).toEqual(rooms);
      expect(memory.values.get('chatrooms_version')).toBe('4');
      const storedRaw = JSON.parse(memory.values.get('chatrooms'));
      expect(storedRaw.every((stored) => !Object.prototype.hasOwnProperty.call(stored, 'channel7TVEmotes'))).toBe(true);
      expect(memory.values.get('chatrooms').length).toBeLessThan(JSON.stringify(rooms).length);
      expect(expandedStoredRooms(memory)).toEqual(rooms);
    }
  });

  it('leaves the old format usable and retries after a quota failure on startup', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    const before = memory.values.get('chatrooms');
    memory.failAllWrites();

    await loadProvider(memory);
    expect(memory.values.get('chatrooms')).toBe(before);
    expect(memory.values.get('chatrooms_version')).toBe('3');
    expect(useChatStore.getState().chatrooms).toEqual(rooms);

    // Writes still fail while quota is exhausted, as before; once it frees the old format remains usable.
    expect(() => useChatStore.getState().setInitialChatroomInfo(1, { slug: 'room1' })).toThrow('QuotaExceededError');
    memory.allowWrites();
    useChatStore.getState().setInitialChatroomInfo(1, { slug: 'room1', livestream: { id: 2001, is_live: true, session_title: 'Still old' } });
    expect(memory.values.get('chatrooms_version')).toBe('3');
    const oldStored = JSON.parse(memory.values.get('chatrooms'));
    expect(oldStored[0].channel7TVEmotes).toEqual(rooms[0].channel7TVEmotes);
    expect(oldStored[0].streamerData.livestream.session_title).toBe('Still old');

    await loadProvider(memory);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    expect(useChatStore.getState().chatrooms[0].streamerData.livestream.session_title).toBe('Still old');
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(rooms[0].channel7TVEmotes);
    expect(useChatStore.getState().chatrooms[1]).toEqual(rooms[1]);
  });

  it('keeps a room healthy emote field when only one referenced set is missing', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    await loadProvider(memory);
    const missingSetKey = Array.from(memory.values.keys()).find(
      (key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('Emote1'),
    );
    expect(missingSetKey).toBeTruthy();
    memory.externalSet(missingSetKey, null);

    await loadProvider(memory);
    const loaded = useChatStore.getState().chatrooms;
    expect(loaded[0]).toMatchObject({ id: 1, slug: 'room1', displayName: 'Room 1' });
    expect(loaded[0].channel7TVEmotes).toBeUndefined();
    expect(loaded[0].emotes).toEqual(rooms[0].emotes);
    expect(loaded[0].lastKickEmoteRefresh).toBe('2026-01-01T00:00:00.000Z');
    expect(loaded[1]).toEqual(rooms[1]);
  });

  it('loads a room with no emotes when its emote key or a referenced set is missing or corrupt, then refetches', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    await loadProvider(memory);
    const stored = JSON.parse(memory.values.get('chatrooms'));
    const key1 = stored[0].emotesKey;
    const key2 = stored[1].emotesKey;

    memory.externalSet(key1, '{broken');
    const setKey = Array.from(memory.values.keys()).find((key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('Emote2'));
    memory.externalSet(setKey, null);

    await loadProvider(memory);
    const loaded = useChatStore.getState().chatrooms;
    expect(loaded.map((entry) => entry.id)).toEqual([1, 2]);
    expect(loaded[0]).toMatchObject({ id: 1, slug: 'room1', displayName: 'Room 1' });
    expect(loaded[0].channel7TVEmotes).toBeUndefined();
    expect(loaded[0].emotes).toBeUndefined();
    expect(loaded[1]).toMatchObject({ id: 2, slug: 'room2' });
    expect(loaded[1].channel7TVEmotes).toBeUndefined();
    expect(loaded[1].emotes).toEqual(rooms[1].emotes);
    expect(loaded[1].lastKickEmoteRefresh).toBe('2026-01-01T00:00:00.000Z');

    const fresh = [{ type: 'channel', setInfo: { id: 'fresh', name: 'Fresh' }, emotes: [{ id: 'fresh', name: 'FreshEmote' }] }];
    useChatStore.getState().setChatroomChannel7TVEmotes(1, fresh);
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(fresh);
    expect(Array.from(memory.values.values()).some((value) => value.includes('FreshEmote'))).toBe(true);
    expect(memory.values.has(key2)).toBe(true);

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(fresh);
    expect(useChatStore.getState().chatrooms[1].channel7TVEmotes).toBeUndefined();
  });

  it('deletes room emote keys and unreferenced shared sets on removal, keeping shared sets for other rooms', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage(oldSeed(rooms));
    await loadProvider(memory, { withCallbacks: true });
    const stored = JSON.parse(memory.values.get('chatrooms'));
    const key1 = stored[0].emotesKey;
    const key2 = stored[1].emotesKey;
    const globalSet = Array.from(memory.values.keys()).find((key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('GlobalOne'));
    const channelSet1 = Array.from(memory.values.keys()).find((key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('Emote1'));
    const channelSet2 = Array.from(memory.values.keys()).find((key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('Emote2'));
    expect(globalSet && channelSet1 && channelSet2).toBeTruthy();

    useChatStore.getState().removeChatroom(1);
    expect(memory.values.has(key1)).toBe(false);
    expect(memory.values.has(key2)).toBe(true);
    expect(memory.values.has(globalSet)).toBe(true);
    expect(memory.values.has(channelSet1)).toBe(false);
    expect(memory.values.has(channelSet2)).toBe(true);
    expect(useChatStore.getState().chatrooms.map((entry) => entry.id)).toEqual([2]);

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms).toEqual([rooms[1]]);

    useChatStore.getState().removeChatroom(2);
    expect(memory.values.has(key2)).toBe(false);
    expect(memory.values.has(globalSet)).toBe(false);
    expect(memory.values.get('chatrooms')).toBe('[]');
  });

  it('preserves emote keys and records across reorder, order update and rename', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    const memory = memoryStorage(oldSeed([first, second]));
    const store = await loadProvider(memory);
    const stored = JSON.parse(memory.values.get('chatrooms'));
    const key1 = stored[0].emotesKey;
    const key2 = stored[1].emotesKey;
    const records = [memory.values.get(key1), memory.values.get(key2)];
    const emoteWrites = Object.fromEntries(
      Object.entries(memory.stats.writesByKey).filter(([key]) => key.startsWith('chatroom_emote')),
    );

    store.getState().reorderChatrooms([store.getState().chatrooms[1], store.getState().chatrooms[0]]);
    expect(JSON.parse(memory.values.get('chatrooms')).map((entry) => entry.id)).toEqual([2, 1]);
    expect(JSON.parse(memory.values.get('chatrooms')).map((entry) => entry.emotesKey)).toEqual([key2, key1]);
    store.getState().updateChatroomOrder(2, 7);
    store.getState().renameChatroom(1, 'Renamed room');
    expect(memory.values.get(key1)).toBe(records[0]);
    expect(memory.values.get(key2)).toBe(records[1]);
    for (const key of Object.keys(emoteWrites)) {
      expect(memory.stats.writesByKey[key]).toBe(emoteWrites[key]);
    }

    await loadProvider(memory);
    const loaded = useChatStore.getState().chatrooms;
    expect(loaded.map((entry) => entry.id)).toEqual([2, 1]);
    expect(loaded[0]).toMatchObject({ order: 7 });
    expect(loaded[1]).toMatchObject({ displayName: 'Renamed room', order: 1 });
    expect(loaded[0].channel7TVEmotes).toEqual(second.channel7TVEmotes);
    expect(loaded[1].channel7TVEmotes).toEqual(first.channel7TVEmotes);
  });

  it('downgrade sees every room, and upgrading after an old-version save cleans stale emote keys', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    const memory = memoryStorage(oldSeed([first, second]));
    await loadProvider(memory);
    const storedAfterNew = JSON.parse(memory.values.get('chatrooms'));
    const oldKeys = Array.from(memory.values.keys()).filter((key) => key.startsWith('chatroom_emote'));

    // What 1f355df getInitialState sees: a JSON array of all rooms, with no heavy emote fields.
    const downgradedRooms = JSON.parse(memory.values.get('chatrooms'));
    expect(downgradedRooms.map((entry) => entry.id)).toEqual([1, 2]);
    expect(downgradedRooms[0]).not.toHaveProperty('channel7TVEmotes');
    expect(downgradedRooms[1]).not.toHaveProperty('emotes');

    // The old app refetches emotes and saves full inline rooms (unknown emotesKey retained by spread).
    const refetchedFirst = {
      ...storedAfterNew[0],
      channel7TVEmotes: [
        { type: 'global', setInfo: { id: 'global', name: 'Global' }, emotes: [{ id: 'g-new', name: 'GlobalNew' }] },
        { type: 'channel', setInfo: { id: 'set-1-old', name: 'Old App' }, emotes: [{ id: 'old-app', name: 'OldAppEmote' }] },
      ],
      emotes: [{ name: 'channel_set', emotes: [{ id: 'old-kick', name: 'OldKick' }] }],
    };
    // Old app removed room 2 and never knew about its emote key/sets, so those keys go stale.
    memory.externalSet('chatrooms', JSON.stringify([refetchedFirst]));
    memory.externalSet('chatrooms_version', '3');

    await loadProvider(memory);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    const { last7TVSetUpdated: _tv, lastKickEmoteRefresh: _kick, ...firstBase } = first;
    expect(useChatStore.getState().chatrooms).toEqual([
      { ...firstBase, channel7TVEmotes: refetchedFirst.channel7TVEmotes, emotes: refetchedFirst.emotes },
    ]);
    const storedAfterUpgrade = JSON.parse(memory.values.get('chatrooms'));
    expect(storedAfterUpgrade).toHaveLength(1);
    expect(storedAfterUpgrade[0].emotesKey).toBe(storedAfterNew[0].emotesKey);
    const remainingKeys = Array.from(memory.values.keys()).filter((key) => key.startsWith('chatroom_emote'));
    expect(remainingKeys.some((key) => key === 'chatroom_emotes:kick%3A2')).toBe(false);
    expect(remainingKeys.some((key) => memory.values.get(key).includes('Emote2'))).toBe(false);
    expect(remainingKeys.some((key) => memory.values.get(key).includes('Emote1'))).toBe(false);
    expect(oldKeys.length).toBeGreaterThan(remainingKeys.length);
    expect(remainingKeys.every((key) => !key.includes('kick%3A2'))).toBe(true);
  });

  it('supports cross-window reads of expanded rooms and keeps other-window writes on metadata updates', async () => {
    const rooms = [roomWithEmotes(1), roomWithEmotes(2)];
    const memory = memoryStorage();
    const storageModule = await loadStorageModule(memory.storage);
    storageModule.replaceSavedChatrooms(rooms);
    expect(storageModule.readSavedChatroom(1)).toEqual(rooms[0]);
    expect(storageModule.readSavedChatroom('2')).toEqual(rooms[1]);

    const stored = JSON.parse(memory.values.get('chatrooms'));
    const external = JSON.parse(memory.values.get('chatrooms'));
    external[1] = { ...external[1], displayName: 'Other window name' };
    const emoteKey2 = external[1].emotesKey;
    const emoteRaw2 = memory.values.get(emoteKey2);
    memory.externalSet('chatrooms', JSON.stringify(external));

    memory.externalSet('chatrooms_version', '4');
    const externalModule = await loadStorageModule(memory.storage);
    expect(externalModule.readSavedChatroom(2).displayName).toBe('Other window name');
    externalModule.updateSavedChatrooms((id) => id === 1, (saved) => ({ ...saved, displayName: 'Window A' }));
    expect(JSON.parse(memory.values.get('chatrooms'))[1]).toEqual(external[1]);
    expect(memory.values.get(emoteKey2)).toBe(emoteRaw2);
    expect(storageModule.readSavedChatroom(1).displayName).toBe('Window A');
    expect(storageModule.readSavedChatroom(1).channel7TVEmotes).toEqual(rooms[0].channel7TVEmotes);
    expect(stored).toHaveLength(2);
  });
});

describe('production chatroom callbacks with external changes and quota failures', () => {
  let memory;

  const readExpanded = async () => {
    const mod = await loadStorageModule(memory.storage);
    return expandedStoredRooms(memory, mod.expandStoredRoom);
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const seedMigrated = async (rooms) => {
    memory = memoryStorage({ chatrooms: JSON.stringify(rooms), chatrooms_version: '3' });
    await loadProvider(memory);
    expect(memory.values.get('chatrooms_version')).toBe('4');
    return useChatStore.getState();
  };

  const externalSlimUpdate = (id, changes) => {
    const stored = JSON.parse(memory.values.get('chatrooms'));
    const index = stored.findIndex((entry) => entry.id === id);
    stored[index] = { ...stored[index], ...changes };
    memory.externalSet('chatrooms', JSON.stringify(stored));
  };

  it('room info, stream status and thumbnail writes preserve another window write to another room', async () => {
    const target = roomWithEmotes(1);
    const other = roomWithEmotes(2);
    const store = await seedMigrated([target, other]);
    const otherEmoteKey = JSON.parse(memory.values.get('chatrooms'))[1].emotesKey;
    const otherEmoteRaw = memory.values.get(otherEmoteKey);

    externalSlimUpdate(2, { displayName: 'Other from window' });
    store.setInitialChatroomInfo(1, { chatroom: { id: 1, slug: 'room1' }, slug: 'room1', livestream: { id: 2001, is_live: true, session_title: 'Info' } });
    let stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored[1]).toMatchObject({ id: 2, displayName: 'Other from window' });
    expect(memory.values.get(otherEmoteKey)).toBe(otherEmoteRaw);
    expect(stored[0]).toMatchObject({ id: 1, initialChatroomInfo: { slug: 'room1' }, isStreamerLive: true });
    expect((await readExpanded())[0].channel7TVEmotes).toEqual(target.channel7TVEmotes);
    expect((await readExpanded())[1].displayName).toBe('Other from window');

    externalSlimUpdate(2, { displayName: 'Other from window 2' });
    store.handleStreamStatus(1, { livestream: { id: 2001, session_title: 'Live event', viewer_count: 7 } }, true);
    stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored[1]).toMatchObject({ id: 2, displayName: 'Other from window 2' });
    expect(stored[0]).toMatchObject({
      isStreamerLive: true,
      streamerData: { livestream: { is_live: true, session_title: 'Live event', viewer_count: 7 } },
    });
    expect((await readExpanded())[0].channel7TVEmotes).toEqual(target.channel7TVEmotes);

    externalSlimUpdate(2, { displayName: 'Other from window 3' });
    expect(store.setLiveThumbnail(1, { url: 'https://images.kick.com/thumb/1.webp' })).toBe(true);
    stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored[1]).toMatchObject({ id: 2, displayName: 'Other from window 3' });
    expect(stored[0].streamerData.livestream.thumbnail.url).toBe('https://images.kick.com/thumb/1.webp');
    expect((await readExpanded())[0].channel7TVEmotes).toEqual(target.channel7TVEmotes);
  });

  it('emote callbacks write only the target room emote record and keep global sets shared', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    memory = memoryStorage({ chatrooms: JSON.stringify([first, second]), chatrooms_version: '3' });
    await loadProvider(memory, { withCallbacks: true });
    await useChatStore.getState().initializeConnections();
    expect(capturedCallbacks).toBeTruthy();

    const stored = JSON.parse(memory.values.get('chatrooms'));
    const key2 = stored[1].emotesKey;
    const chatroomsRaw = memory.values.get('chatrooms');
    const record2 = memory.values.get(key2);
    const globalKey = Array.from(memory.values.keys()).find((key) => key.startsWith('chatroom_emote_set:') && memory.values.get(key).includes('GlobalOne'));
    const globalWrites = memory.stats.writesByKey[globalKey];
    const freshSets = [
      { type: 'global', setInfo: { id: 'global', name: 'Global' }, emotes: [{ id: 'g1', name: 'GlobalOne' }, { id: 'g2', name: 'GlobalTwo' }] },
      { type: 'channel', setInfo: { id: 'set-1', name: 'Set 1' }, emotes: [{ id: 'e-1-new', name: 'Emote1New' }] },
    ];
    const beforeUpdateCalls = memory.stats.setCalls;
    capturedCallbacks.updateChannel7TVEmotes(1, freshSets);
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(freshSets);
    expect(memory.values.get('chatrooms')).toBe(chatroomsRaw);
    expect(memory.values.get(key2)).toBe(record2);
    expect(memory.values.get(globalKey)).toContain('GlobalOne');
    expect(memory.stats.writesByKey[globalKey]).toBe(globalWrites);
    expect(memory.stats.setCalls - beforeUpdateCalls).toBeLessThanOrEqual(2);
    expect(Array.from(memory.values.values()).some((value) => value.includes('Emote1New'))).toBe(true);

    const kickSet = [{ name: 'channel_set', emotes: [{ id: 'kick-new', name: 'KickNew' }] }];
    const beforeKickCalls = memory.stats.setCalls;
    capturedCallbacks.setKickEmotes(2, kickSet);
    expect(useChatStore.getState().chatrooms[1].emotes).toEqual(kickSet);
    expect(memory.values.get('chatrooms')).toBe(chatroomsRaw);
    expect(Array.from(memory.values.values()).some((value) => value.includes('Emote1New'))).toBe(true);
    expect(Array.from(memory.values.values()).some((value) => value.includes('KickNew'))).toBe(true);
    expect(memory.stats.setCalls - beforeKickCalls).toBeLessThanOrEqual(2);

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(freshSets);
    expect(useChatStore.getState().chatrooms[1].emotes).toEqual(kickSet);
  });

  it('removes a set written before a quota failure in an emote update', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    memory = memoryStorage({ chatrooms: JSON.stringify([first, second]), chatrooms_version: '3' });
    await loadProvider(memory);
    const storedBefore = memory.values.get('chatrooms');
    const stored = JSON.parse(storedBefore);
    const key1 = stored[0].emotesKey;
    memory.setLimit(memory.totalChars() + 400);
    // The new channel set fits, but the emote record that follows it does not.
    const newChannel = [{
      type: 'channel', setInfo: { id: 'set-1-new', name: 'New' },
      emotes: [{ id: 'new', name: 'NewEmote' }],
    }];

    const { updateSavedRoomEmotes } = await loadStorageModule(memory.storage);
    updateSavedRoomEmotes((id) => id === 1, {
      channel7TVEmotes: newChannel,
      last7TVSetUpdated: 'x'.repeat(500),
    });

    expect(memory.values.get('chatrooms')).toBe(storedBefore);
    // The failed write drops the room's emote record, as over-quota updates already did;
    // the set written before the failure must be pruned too, not left orphaned.
    expect(memory.values.has(key1)).toBe(false);
    expect(Array.from(memory.values.values()).some((value) => value.includes('NewEmote'))).toBe(false);
    expect(useChatStore.getState().chatrooms[0]).toEqual(first);
  });

  it('over-quota emote updates keep room metadata and state without throwing', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    memory = memoryStorage({ chatrooms: JSON.stringify([first, second]), chatrooms_version: '3' });
    await loadProvider(memory, { withCallbacks: true });
    await useChatStore.getState().initializeConnections();
    expect(capturedCallbacks).toBeTruthy();

    const storedBefore = memory.values.get('chatrooms');
    const stored = JSON.parse(storedBefore);
    const key1 = stored[0].emotesKey;
    const key2 = stored[1].emotesKey;
    const record2 = memory.values.get(key2);
    const limit = memory.totalChars();
    memory.setLimit(limit);

    const hugeChannel = [{
      type: 'channel', setInfo: { id: 'huge' },
      emotes: Array.from({ length: 200 }, (_, index) => ({ id: `huge-${index}`, name: `Huge${index}`, data: 'x'.repeat(200) })),
    }];
    expect(() => useChatStore.getState().setChatroomChannel7TVEmotes(1, hugeChannel)).not.toThrow();
    expect(useChatStore.getState().chatrooms[0].channel7TVEmotes).toEqual(hugeChannel);
    expect(memory.values.get('chatrooms')).toBe(storedBefore);
    expect(memory.values.has(key1)).toBe(false);
    expect(memory.values.get(key2)).toBe(record2);

    const hugeKick = [{
      name: 'channel_set',
      emotes: Array.from({ length: 200 }, (_, index) => ({ id: `kick-huge-${index}`, name: `KickHuge${index}`, data: 'y'.repeat(200) })),
    }];
    expect(() => capturedCallbacks.setKickEmotes(2, hugeKick)).not.toThrow();
    expect(useChatStore.getState().chatrooms[1].emotes).toEqual(hugeKick);
    expect(memory.values.get('chatrooms')).toBe(storedBefore);
    expect(memory.values.has(key2)).toBe(false);
    expect(memory.totalChars()).toBeLessThanOrEqual(limit);

    await loadProvider(memory);
    const reloaded = useChatStore.getState().chatrooms;
    expect(reloaded.map((room) => room.id)).toEqual([1, 2]);
    expect(reloaded.map(storedMetadata)).toEqual([first, second].map(storedMetadata));
    expect(reloaded[0].channel7TVEmotes).toBeUndefined();
    expect(reloaded[1].emotes).toBeUndefined();
  });

  it('a quota failure in room info leaves the stored rooms intact and the next write applies only its own change', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    const store = await seedMigrated([first, second]);
    const before = memory.values.get('chatrooms');

    memory.failNextWrite();
    expect(() => store.setInitialChatroomInfo(2, { slug: 'room2', livestream: { id: 2002, is_live: false } })).toThrow('QuotaExceededError');
    expect(memory.values.get('chatrooms')).toBe(before);

    store.handleStreamStatus(1, { livestream: { id: 2001, session_title: 'After failure' } }, true);
    const stored = JSON.parse(memory.values.get('chatrooms'));
    expect(stored[0].streamerData.livestream.session_title).toBe('After failure');
    const expanded = await readExpanded();
    expect(expanded[0].channel7TVEmotes).toEqual(first.channel7TVEmotes);
    expect(expanded[1]).toEqual(second);
  });

  it('persists user chatroom info when the connection callback reports it', async () => {
    const first = roomWithEmotes(1);
    const second = roomWithEmotes(2);
    memory = memoryStorage({ chatrooms: JSON.stringify([first, second]), chatrooms_version: '3' });
    await loadProvider(memory, { withCallbacks: true });
    await useChatStore.getState().initializeConnections();
    expect(capturedCallbacks).toBeTruthy();
    const storedBefore = memory.values.get('chatrooms');
    const stored = JSON.parse(storedBefore);
    const key1 = stored[0].emotesKey;
    const key2 = stored[1].emotesKey;
    const record1 = memory.values.get(key1);
    const record2 = memory.values.get(key2);

    capturedCallbacks.setUserChatroomInfo(1, { isModerator: true, isFollower: true, isSubscriber: false });

    expect(useChatStore.getState().chatrooms[0].userChatroomInfo).toEqual({
      isModerator: true, isFollower: true, isSubscriber: false,
    });
    const saved = JSON.parse(memory.values.get('chatrooms'));
    expect(saved[0]).toMatchObject({ id: 1, userChatroomInfo: { isModerator: true, isFollower: true, isSubscriber: false } });
    expect(saved[1]).toEqual(stored[1]);
    expect(memory.values.get(key1)).toBe(record1);
    expect(memory.values.get(key2)).toBe(record2);

    await loadProvider(memory);
    expect(useChatStore.getState().chatrooms[0].userChatroomInfo).toEqual({
      isModerator: true, isFollower: true, isSubscriber: false,
    });
  });

  it('a cleared storage snapshot is not resurrected from the slice cache', async () => {
    const target = roomWithEmotes(1);
    const store = await seedMigrated([target]);
    memory.externalSet('chatrooms', null);

    store.setInitialChatroomInfo(1, { slug: 'room1', livestream: { id: 2001, is_live: true } });
    expect(memory.values.get('chatrooms')).toBe('[]');
  });
});
