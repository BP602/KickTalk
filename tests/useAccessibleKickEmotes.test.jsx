// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Node's experimental localStorage shadows jsdom's and is unusable here, so the store gets an in-memory one.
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
import { act, cleanup, renderHook } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import { useAccessibleKickEmotes } from '../src/renderer/src/components/Chat/Input/useAccessibleKickEmotes';

// Keep unrelated startup services out of the real store.
vi.mock('../utils/fetchQueue', () => ({ default: vi.fn() }));
vi.mock('../utils/services/connectionManager', () => ({ default: vi.fn() }));
vi.mock('../src/renderer/src/providers/CosmeticsProvider', () => ({ default: vi.fn() }));
vi.mock('../utils/services/seventv/stvAPI', () => ({ sendUserPresence: vi.fn() }));
vi.mock('../utils/services/kick/kickAPI', () => ({ getKickTalkDonators: vi.fn() }));

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// Each test uses its own room id because the in-flight tracking outlives a single render.
const room = (id, extra = {}) => ({
  id,
  slug: `fixture-room-${id}`,
  displayName: `Fixture ${id}`,
  streamerData: { id, slug: `fixture-room-${id}`, user: { username: `fixture-${id}` } },
  userChatroomInfo: {},
  channel7TVEmotes: [],
  ...extra,
});

const rawKickList = [{ name: 'channel_set', emotes: [{ id: 'raw-1', name: 'RawEmote' }] }];

const setRooms = (rooms) => act(() => useChatStore.setState({ chatrooms: rooms }));
const roomById = (id) => useChatStore.getState().chatrooms.find((r) => r.id === id);

beforeEach(() => {
  window.app = { kick: { getEmotes: vi.fn() } };
});

afterEach(() => {
  cleanup();
  delete window.app;
  vi.restoreAllMocks();
});

it('requests missing Kick emotes once per room across hook instances and unrelated store updates', async () => {
  const pending = deferred();
  window.app.kick.getEmotes.mockReturnValue(pending.promise);
  setRooms([room(101)]);

  const first = renderHook(() => useAccessibleKickEmotes(101));
  const second = renderHook(() => useAccessibleKickEmotes(101));
  setRooms([room(101, { unreadCount: 1 })]);
  setRooms([room(101, { unreadCount: 2 })]);

  expect(window.app.kick.getEmotes).toHaveBeenCalledTimes(1);
  expect(window.app.kick.getEmotes).toHaveBeenCalledWith('fixture-room-101');

  pending.resolve(rawKickList);
  await act(() => pending.promise);
  first.unmount();
  second.unmount();
});

it('catches a failed request and does not retry it on unrelated store updates', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  window.app.kick.getEmotes.mockRejectedValue(new Error('fixture failure'));
  setRooms([room(102)]);

  renderHook(() => useAccessibleKickEmotes(102));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  setRooms([room(102, { unreadCount: 1 })]);
  setRooms([room(102, { unreadCount: 2 })]);
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  expect(window.app.kick.getEmotes).toHaveBeenCalledTimes(1);
  expect(roomById(102).emotes).toBeUndefined();
  expect(consoleError).toHaveBeenCalled();
});

it('never replaces emotes the provider published while the request was in flight', async () => {
  const pending = deferred();
  window.app.kick.getEmotes.mockReturnValue(pending.promise);
  setRooms([room(103)]);
  renderHook(() => useAccessibleKickEmotes(103));

  const published = [{ name: 'channel_set', emotes: [{ id: 'deduped-1', name: 'DedupedEmote' }] }];
  setRooms([room(103, { emotes: published })]);
  pending.resolve(rawKickList);
  await act(() => pending.promise);

  expect(roomById(103).emotes).toBe(published);
});

it('returns the same sections when only unrelated store fields change', () => {
  const emotes = [{ name: 'channel_set', emotes: [{ id: 'stable-1', name: 'StableEmote' }] }];
  setRooms([room(104, { emotes })]);
  const { result } = renderHook(() => useAccessibleKickEmotes(104));
  const before = result.current;

  setRooms([room(104, { emotes: structuredClone(emotes), unreadCount: 3 })]);
  expect(result.current).toBe(before);

  setRooms([room(104, { emotes: [{ name: 'channel_set', emotes: [{ id: 'stable-2', name: 'NewEmote' }] }] })]);
  expect(result.current).not.toBe(before);
  expect(result.current[0].emotes[0].name).toBe('NewEmote');
});
