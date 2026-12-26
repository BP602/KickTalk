import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './support/memoryLocalStorage';
import './support/storeIsolation';

import { act, cleanup, renderHook } from '@testing-library/react';
import useChatStore from '../src/renderer/src/providers/ChatProvider';
import {
  computeAccessibleKickEmotes,
  useAccessibleKickEmotes,
} from '../src/renderer/src/components/Chat/Input/useAccessibleKickEmotes';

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

it('publishes late emotes when a room learns them after mount', () => {
  const pending = deferred();
  window.app.kick.getEmotes.mockReturnValue(pending.promise);
  setRooms([room(201)]);
  const { result } = renderHook(() => useAccessibleKickEmotes(201));
  expect(result.current).toEqual([]);

  setRooms([
    room(201, { emotes: [{ name: 'channel_set', emotes: [{ id: 'late-1', name: 'LateEmote' }] }] }),
  ]);
  expect(result.current).toHaveLength(1);
  expect(result.current[0].emotes[0].name).toBe('LateEmote');
});

it('updates active channel emote access when the subscription is gained and lost', () => {
  const emotes = [
    {
      name: 'channel_set',
      emotes: [
        { id: 'sub-1', name: 'SubOnly', subscribers_only: true },
        { id: 'pub-1', name: 'Public' },
      ],
    },
  ];
  setRooms([room(202, { emotes, userChatroomInfo: { subscription: false } })]);
  const { result } = renderHook(() => useAccessibleKickEmotes(202));
  const initial = result.current;
  expect(initial[0].allowSubscriberEmotes).toBe(false);
  expect(initial[0].emotes.find((emote) => emote.name === 'SubOnly').__allowUse).toBe(false);

  setRooms([room(202, { emotes, userChatroomInfo: { subscription: true } })]);
  const subscribed = result.current;
  expect(subscribed).not.toBe(initial);
  expect(subscribed[0].allowSubscriberEmotes).toBe(true);
  expect(subscribed[0].emotes.find((emote) => emote.name === 'SubOnly').__allowUse).toBe(true);

  setRooms([room(202, { emotes, userChatroomInfo: { subscription: false } })]);
  expect(result.current).not.toBe(subscribed);
  expect(result.current[0].allowSubscriberEmotes).toBe(false);
});

it('expires an active channel subscription that only carries ends_at', () => {
  const start = Date.parse('2030-02-01T00:00:00.000Z');
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(start);
  const endsAt = new Date(start + 30_000).toISOString();
  const rooms = [
    room(215, {
      emotes: [
        {
          name: 'channel_set',
          emotes: [
            { id: 'exp-1', name: 'ExpiringSub', subscribers_only: true },
            { id: 'exp-2', name: 'ExpiringPublic' },
          ],
        },
      ],
      userChatroomInfo: { subscription: { ends_at: endsAt } },
    }),
  ];

  const before = computeAccessibleKickEmotes(rooms, 215);
  expect(before[0].allowSubscriberEmotes).toBe(true);
  expect(before[0].emotes.find((emote) => emote.name === 'ExpiringSub').__allowUse).toBe(true);
  expect(computeAccessibleKickEmotes(rooms, 215)).toBe(before);

  nowSpy.mockReturnValue(start + 30_001);
  const after = computeAccessibleKickEmotes(rooms, 215);
  expect(after).not.toBe(before);
  expect(after[0].allowSubscriberEmotes).toBe(false);
  expect(after[0].emotes.find((emote) => emote.name === 'ExpiringSub').__allowUse).toBe(false);
});

it('adds and removes subscribed other-channel sections and expires ends_at subscriptions', () => {
  const start = Date.parse('2030-01-01T00:00:00.000Z');
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(start);
  const endsAt = new Date(start + 60_000).toISOString();
  const active = room(203, { emotes: [{ name: 'global_set', emotes: [{ id: 'g-1', name: 'Global' }] }] });
  const otherEmotes = [
    {
      name: 'channel_set',
      emotes: [
        { id: 'other-sub', name: 'OtherSub', subscribers_only: true },
        { id: 'other-pub', name: 'OtherPub' },
      ],
    },
  ];
  const other = (extra = {}) => room(204, { emotes: otherEmotes, ...extra });

  setRooms([active, other()]);
  const { result } = renderHook(() => useAccessibleKickEmotes(203));
  expect(result.current.map((section) => section.sectionKey)).toEqual(['global:global_set']);

  setRooms([active, other({ userChatroomInfo: { subscription: true } })]);
  const withOther = result.current;
  expect(withOther.map((section) => section.sectionKey)).toEqual(['channel:204', 'global:global_set']);
  expect(withOther[0].emotes.map((emote) => emote.name)).toEqual(['OtherSub']);

  const expiringRooms = [active, other({ userChatroomInfo: { subscription: { ends_at: endsAt } } })];
  const beforeExpiry = computeAccessibleKickEmotes(expiringRooms, 203);
  expect(beforeExpiry.map((section) => section.sectionKey)).toEqual(['channel:204', 'global:global_set']);
  expect(computeAccessibleKickEmotes(expiringRooms, 203)).toBe(beforeExpiry);

  nowSpy.mockReturnValue(start + 60_001);
  const afterExpiry = computeAccessibleKickEmotes(expiringRooms, 203);
  expect(afterExpiry).not.toBe(beforeExpiry);
  expect(afterExpiry.map((section) => section.sectionKey)).toEqual(['global:global_set']);

  setRooms([active, other({ userChatroomInfo: { subscription: false } })]);
  expect(result.current.map((section) => section.sectionKey)).toEqual(['global:global_set']);
  expect(result.current).not.toBe(withOther);
});

it('rebuilds sections when rooms are renamed or slugs change', () => {
  const activeEmotes = [{ name: 'channel_set', emotes: [{ id: 'r-1', name: 'Channel' }] }];
  const otherEmotes = [
    { name: 'channel_set', emotes: [{ id: 'r-2', name: 'OtherSub', subscribers_only: true }] },
  ];
  setRooms([
    room(205, { emotes: activeEmotes }),
    room(206, { emotes: otherEmotes, userChatroomInfo: { subscription: true } }),
  ]);
  const { result } = renderHook(() => useAccessibleKickEmotes(205));
  const before = result.current;
  expect(before.map((section) => section.sectionLabel)).toEqual(['Fixture 205', 'Fixture 206']);

  setRooms([
    room(205, { emotes: activeEmotes, displayName: 'Renamed Five', slug: 'renamed-five' }),
    room(206, { emotes: otherEmotes, userChatroomInfo: { subscription: true }, displayName: 'Renamed Six' }),
  ]);
  expect(result.current).not.toBe(before);
  expect(result.current.map((section) => section.sectionLabel)).toEqual(['Renamed Five', 'Renamed Six']);
  expect(result.current[0].sourceChatroomSlug).toBe('renamed-five');
  expect(result.current[0].emotes[0].__sectionLabel).toBe('Renamed Five');
});

it('handles rooms added, removed and reordered while reusing unchanged sections', () => {
  const active = room(207, { emotes: [{ name: 'channel_set', emotes: [{ id: 'a-1', name: 'Active' }] }] });
  const otherEmotes = (id) => [
    { name: 'channel_set', emotes: [{ id: `o-${id}`, name: `Other${id}`, subscribers_only: true }] },
  ];
  const r208 = room(208, { emotes: otherEmotes(208), userChatroomInfo: { subscription: true } });
  const r209 = room(209, { emotes: otherEmotes(209), userChatroomInfo: { subscription: true } });
  const r210 = room(210, { emotes: otherEmotes(210), userChatroomInfo: { subscription: true } });

  setRooms([active, r208, r209]);
  const { result } = renderHook(() => useAccessibleKickEmotes(207));
  const before = result.current;
  expect(before.map((section) => section.sectionKey)).toEqual(['channel:207', 'channel:208', 'channel:209']);
  const section208 = before.find((section) => section.sectionKey === 'channel:208');

  setRooms([active, r209, r208]);
  const reordered = result.current;
  expect(reordered).not.toBe(before);
  expect(reordered.map((section) => section.sectionKey)).toEqual(['channel:207', 'channel:209', 'channel:208']);
  expect(reordered.find((section) => section.sectionKey === 'channel:208')).toBe(section208);

  setRooms([active, r209, r208, r210]);
  const added = result.current;
  expect(added.map((section) => section.sectionKey)).toEqual([
    'channel:207',
    'channel:209',
    'channel:208',
    'channel:210',
  ]);
  expect(added.find((section) => section.sectionKey === 'channel:208')).toBe(section208);
  expect(added).not.toBe(reordered);

  setRooms([active, r208, r210]);
  expect(result.current.map((section) => section.sectionKey)).toEqual(['channel:207', 'channel:208', 'channel:210']);
  expect(result.current.find((section) => section.sectionKey === 'channel:208')).toBe(section208);
  expect(result.current).not.toBe(added);
});

it('switches sections with the active room and restores the previous arrays', () => {
  const rooms = [
    room(211, { emotes: [{ name: 'channel_set', emotes: [{ id: 'sw-1', name: 'Eleven' }] }] }),
    room(212, { emotes: [{ name: 'channel_set', emotes: [{ id: 'sw-2', name: 'Twelve' }] }] }),
  ];
  setRooms(rooms);
  const { result, rerender } = renderHook(({ chatroomId }) => useAccessibleKickEmotes(chatroomId), {
    initialProps: { chatroomId: 211 },
  });
  const eleven = result.current;
  expect(eleven[0].emotes[0].name).toBe('Eleven');

  rerender({ chatroomId: 212 });
  const twelve = result.current;
  expect(twelve[0].emotes[0].name).toBe('Twelve');
  expect(twelve).not.toBe(eleven);

  rerender({ chatroomId: 211 });
  expect(result.current).toBe(eleven);
  rerender({ chatroomId: 212 });
  expect(result.current).toBe(twelve);
});

it('shares one stable array across hook instances for the same active room', () => {
  const emotes = [{ name: 'channel_set', emotes: [{ id: 'shared-1', name: 'Shared' }] }];
  setRooms([room(213, { emotes })]);
  const first = renderHook(() => useAccessibleKickEmotes(213));
  const second = renderHook(() => useAccessibleKickEmotes(213));
  const third = renderHook(() => useAccessibleKickEmotes(213));
  const initial = first.result.current;
  expect(second.result.current).toBe(initial);
  expect(third.result.current).toBe(initial);

  setRooms([room(213, { emotes, unreadCount: 1 })]);
  expect(first.result.current).toBe(initial);
  expect(second.result.current).toBe(initial);
  expect(third.result.current).toBe(initial);

  setRooms([room(213, { emotes: structuredClone(emotes), unreadCount: 2 })]);
  expect(first.result.current).toBe(initial);
  expect(second.result.current).toBe(initial);
  expect(third.result.current).toBe(initial);
});

it('keeps Math.random fallback section keys stable per set object', () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const set = { name: '', emotes: [{ id: 'fb-1', name: 'FallbackEmote' }] };
  const first = computeAccessibleKickEmotes([room(214, { emotes: [set] })], 214);
  const expectedKey = `global:${(0.5).toString(36).slice(2)}`;
  expect(first[0].sectionKey).toBe(expectedKey);
  expect(randomSpy).toHaveBeenCalledTimes(1);

  const second = computeAccessibleKickEmotes([room(214, { emotes: [set] })], 214);
  expect(second).toBe(first);
  expect(randomSpy).toHaveBeenCalledTimes(1);

  randomSpy.mockReturnValue(0.75);
  const third = computeAccessibleKickEmotes([room(214, { emotes: structuredClone([set]) })], 214);
  expect(third[0].sectionKey).toBe(`global:${(0.75).toString(36).slice(2)}`);
  expect(third).not.toBe(first);
});

const legacyNormalizeSubscriptionStatus = (subscription) => {
  if (!subscription) return false;
  if (typeof subscription === 'boolean') return subscription;
  if (typeof subscription === 'string') {
    return subscription.toLowerCase() === 'active' || subscription.toLowerCase() === 'subscribed';
  }
  if (typeof subscription === 'number') return subscription > 0;
  if (typeof subscription === 'object') {
    if (typeof subscription.is_subscribed === 'boolean') return subscription.is_subscribed;
    if (typeof subscription.active === 'boolean') return subscription.active;
    if (typeof subscription.status === 'string') {
      const normalized = subscription.status.toLowerCase();
      return normalized === 'active' || normalized === 'subscribed' || normalized === 'renewed';
    }
    if (typeof subscription.state === 'string') {
      const normalized = subscription.state.toLowerCase();
      return normalized === 'active' || normalized === 'subscribed';
    }
    if (typeof subscription.current_state === 'string') {
      const normalized = subscription.current_state.toLowerCase();
      return normalized === 'active' || normalized === 'subscribed';
    }
    if (subscription.ends_at) {
      const endsAt = new Date(subscription.ends_at);
      if (!Number.isNaN(endsAt.getTime())) return endsAt.getTime() > Date.now();
    }
    return false;
  }
  return false;
};

// Verbatim calculation from 1f355df, without the hook's per-render stability wrapper.
const legacyComputeAccessibleKickEmotes = (chatrooms, activeChatroomId) => {
  if (!Array.isArray(chatrooms)) return [];
  const activeRoom = chatrooms.find((room) => room?.id === activeChatroomId);
  if (!activeRoom) return [];

  const currentChannelSections = [];
  const otherChannelSections = [];
  const globalSections = [];
  const emojiSections = [];
  const seenChannelKeys = new Set();

  const pushSet = (targetArray, room, set, overrides = {}) => {
    if (!set) return;
    const {
      sectionKind: overrideSectionKind,
      sectionKey: overrideSectionKey,
      sectionLabel: overrideSectionLabel,
      allowSubscriberEmotes: overrideAllowSubscriberEmotes,
      emoteFilter,
    } = overrides;
    const emotes = Array.isArray(set.emotes) ? set.emotes : [];
    const filteredEmotes = typeof emoteFilter === 'function' ? emotes.filter(emoteFilter) : emotes;
    if (filteredEmotes.length === 0) return;

    const sectionKind = overrideSectionKind || ((set.name || '').toLowerCase() === 'channel_set' ? 'channel' : 'global');
    const sectionKey =
      overrideSectionKey || `${sectionKind}:${room?.id ?? set.name ?? Math.random().toString(36).slice(2)}`;
    if (sectionKind === 'channel' && seenChannelKeys.has(sectionKey)) return;

    const sectionLabel =
      overrideSectionLabel ||
      (sectionKind === 'channel'
        ? room?.displayName || room?.streamerData?.user?.username || set?.user?.username || 'Channel Emotes'
        : set?.name || 'Kick Emotes');

    const allowSubscriberEmotes =
      typeof overrideAllowSubscriberEmotes === 'boolean'
        ? overrideAllowSubscriberEmotes
        : sectionKind !== 'channel' || legacyNormalizeSubscriptionStatus(room?.userChatroomInfo?.subscription);

    const clonedSet = {
      ...set,
      emotes: filteredEmotes.map((emote) => ({
        ...emote,
        __allowUse: !emote?.subscribers_only || allowSubscriberEmotes,
        __sectionKey: sectionKey,
        __sectionLabel: sectionLabel,
        __sectionKind: sectionKind,
        __sourceChatroomId: room?.id,
      })),
      sectionKey,
      sectionKind,
      sectionLabel,
      allowSubscriberEmotes,
      sourceChatroomId: room?.id,
      sourceChatroomSlug: room?.slug,
    };

    if (sectionKind === 'channel') {
      seenChannelKeys.add(sectionKey);
      clonedSet.user = clonedSet.user || room?.streamerData?.user || null;
    }

    targetArray.push(clonedSet);
  };

  const activeSubscription = legacyNormalizeSubscriptionStatus(activeRoom?.userChatroomInfo?.subscription);

  (activeRoom?.emotes || []).forEach((set) => {
    const lowerName = (set?.name || '').toLowerCase();
    if (lowerName === 'channel_set') {
      pushSet(currentChannelSections, activeRoom, set, {
        sectionKind: 'channel',
        sectionKey: `channel:${activeRoom.id}`,
        allowSubscriberEmotes: activeSubscription,
        sectionLabel:
          activeRoom.displayName ||
          activeRoom?.streamerData?.user?.username ||
          set?.user?.username ||
          'Channel Emotes',
      });
      return;
    }
    if (lowerName === 'emojis') {
      pushSet(emojiSections, activeRoom, set, {
        sectionKind: 'emoji',
        sectionKey: `emoji:${lowerName}`,
        sectionLabel: set?.name || 'Emojis',
        allowSubscriberEmotes: true,
      });
      return;
    }
    pushSet(globalSections, activeRoom, set, {
      sectionKind: 'global',
      sectionKey: `global:${lowerName || set?.id || Math.random().toString(36).slice(2)}`,
      sectionLabel: set?.name || 'Kick Emotes',
      allowSubscriberEmotes: true,
    });
  });

  chatrooms.forEach((room) => {
    if (!room || room.id === activeChatroomId) return;
    if (!legacyNormalizeSubscriptionStatus(room?.userChatroomInfo?.subscription)) return;
    const channelSet = (room.emotes || []).find((set) => (set?.name || '').toLowerCase() === 'channel_set');
    if (!channelSet?.emotes?.length) return;
    pushSet(otherChannelSections, room, channelSet, {
      sectionKind: 'channel',
      sectionKey: `channel:${room.id}`,
      sectionLabel:
        room.displayName ||
        room?.streamerData?.user?.username ||
        channelSet?.user?.username ||
        'Channel Emotes',
      allowSubscriberEmotes: true,
      emoteFilter: (emote) => Boolean(emote?.subscribers_only),
    });
  });

  return [...currentChannelSections, ...otherChannelSections, ...globalSections, ...emojiSections];
};

const createRng = (seed) => {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 0x100000000;
  };
};

const pick = (rng, values) => values[Math.floor(rng() * values.length)];

const randomSubscription = (rng, now) => {
  const kind = Math.floor(rng() * 9);
  if (kind === 0) return undefined;
  if (kind === 1) return pick(rng, [true, false]);
  if (kind === 2) return pick(rng, ['active', 'subscribed', 'renewed', 'inactive', 'cancelled', 1, 0, -1]);
  if (kind === 3) return { is_subscribed: rng() > 0.5 };
  if (kind === 4) return { active: rng() > 0.5 };
  if (kind === 5) return { status: pick(rng, ['active', 'subscribed', 'renewed', 'inactive', 'cancelled']) };
  if (kind === 6) {
    return pick(rng, [
      { state: 'active' },
      { state: 'inactive' },
      { current_state: 'subscribed' },
      { current_state: 'cancelled' },
    ]);
  }
  if (kind === 7) {
    return { ends_at: new Date(now + pick(rng, [-60_000, 60_000, 600_000])).toISOString() };
  }
  return {
    active: rng() > 0.5,
    ends_at: new Date(now + pick(rng, [-60_000, 60_000])).toISOString(),
  };
};

const randomEmoteSet = (rng, index) => {
  const kind = Math.floor(rng() * 4);
  const name =
    kind === 0
      ? pick(rng, ['channel_set', 'CHANNEL_SET', 'Emojis', 'emojis'])
      : kind === 1
        ? `Global ${index}`
        : kind === 2
          ? ''
          : pick(rng, ['MyEmotes', 'Other']);
  const set = {
    name,
    emotes: Array.from({ length: Math.floor(rng() * 4) }, (_, emoteIndex) => {
      const emote = { id: `e-${index}-${emoteIndex}`, name: `Emote${index}-${emoteIndex}` };
      if (rng() < 0.5) emote.subscribers_only = rng() < 0.7;
      return emote;
    }),
  };
  if (name === '' || rng() < 0.3) set.id = `set-${index}`;
  if (rng() < 0.2) set.user = { username: `set-user-${index}` };
  if (rng() < 0.08) set.emotes = null;
  return set;
};

const randomRooms = (rng, now) =>
  Array.from({ length: 1 + Math.floor(rng() * 4) }, (_, index) => ({
    id: 500 + index,
    slug: rng() < 0.9 ? `slug-${index}` : undefined,
    displayName: rng() < 0.7 ? `Room ${index}` : undefined,
    streamerData: rng() < 0.7 ? { user: { username: `user-${index}` } } : {},
    userChatroomInfo: { subscription: randomSubscription(rng, now) },
    emotes: Array.from({ length: Math.floor(rng() * 4) }, (_, setIndex) =>
      randomEmoteSet(rng, `${index}-${setIndex}`),
    ),
  }));

it('matches the 1f355df computation across randomised rooms and updates', () => {
  const nowSpy = vi.spyOn(Date, 'now');
  let currentNow = Date.parse('2030-06-01T00:00:00.000Z');
  const rng = createRng(0x51ecc7);

  for (let iteration = 0; iteration < 80; iteration++) {
    currentNow += Math.floor(rng() * 30_000);
    nowSpy.mockReturnValue(currentNow);
    const rooms = randomRooms(rng, currentNow);
    const activeId = rng() < 0.85 ? pick(rng, rooms).id : 9999;

    const expected = legacyComputeAccessibleKickEmotes(rooms, activeId);
    const actual = computeAccessibleKickEmotes(rooms, activeId);
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));

    const updateKind = Math.floor(rng() * 4);
    let updatedRooms;
    if (updateKind === 0) {
      updatedRooms = structuredClone(rooms);
    } else if (updateKind === 1) {
      const changedIndex = Math.floor(rng() * rooms.length);
      updatedRooms = rooms.map((roomItem, index) =>
        index === changedIndex ? { ...roomItem, unreadCount: (roomItem.unreadCount || 0) + 1 } : roomItem,
      );
    } else if (updateKind === 2) {
      const changedIndex = Math.floor(rng() * rooms.length);
      updatedRooms = rooms.map((roomItem, index) =>
        index === changedIndex
          ? {
              ...roomItem,
              displayName: `${roomItem.displayName || ''}x`,
              slug: roomItem.slug ? `${roomItem.slug}-x` : roomItem.slug,
              emotes: structuredClone(roomItem.emotes),
            }
          : roomItem,
      );
    } else {
      updatedRooms = [...rooms].reverse();
    }

    currentNow += Math.floor(rng() * 120_000);
    nowSpy.mockReturnValue(currentNow);
    const expectedUpdate = legacyComputeAccessibleKickEmotes(updatedRooms, activeId);
    const actualUpdate = computeAccessibleKickEmotes(updatedRooms, activeId);
    expect(actualUpdate).toEqual(expectedUpdate);
    expect(JSON.stringify(actualUpdate)).toBe(JSON.stringify(expectedUpdate));

    // Same array reference after time moves: the shared-result fast path must still honour ends_at expiry.
    currentNow += 900_000;
    nowSpy.mockReturnValue(currentNow);
    const expectedExpired = legacyComputeAccessibleKickEmotes(updatedRooms, activeId);
    const actualExpired = computeAccessibleKickEmotes(updatedRooms, activeId);
    expect(actualExpired).toEqual(expectedExpired);
    expect(JSON.stringify(actualExpired)).toBe(JSON.stringify(expectedExpired));
  }
});
