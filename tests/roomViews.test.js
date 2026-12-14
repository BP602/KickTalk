import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { createRoomViews, mergeMessages, nextArrival, roomWithKey } from "../src/renderer/src/providers/roomViews.js";

const kick = (id, name = `kick-${id}`) => ({
  chatroom: { id },
  user: { username: name },
  slug: name,
});
const twitch = (id, name = `twitch-${id}`) => ({ id: String(id), login: name, displayName: name });

const makeStore = (rooms = [], currentChatroomId = null, splitPaneChatrooms = []) => {
  const chatrooms = rooms.map(roomWithKey);
  return createStore((set, get) => ({
    chatrooms,
    currentChatroomId,
    splitPaneChatrooms,
    draftMessages: new Map(),
    registerKickRoom: vi.fn(),
    ...createRoomViews(set, get, chatrooms),
  }));
};

beforeEach(() => {
  const values = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("room identity", () => {
  it("migrates a legacy Kick room idempotently without rewriting native data or its alias", () => {
    const legacy = {
      id: 42,
      username: "same",
      displayName: "My alias",
      slug: "same",
      streamerData: kick(42, "same"),
      channel7TVEmotes: [{ name: "wave" }],
      order: 6,
    };
    const migrated = roomWithKey(legacy);
    expect(migrated).toEqual({ ...legacy, platform: "kick", key: "kick:42" });
    expect(migrated.streamerData).toBe(legacy.streamerData);
    expect(roomWithKey(migrated)).toEqual(migrated);
  });

  it("adds Kick and Twitch with identical IDs and names as independent rooms", () => {
    const store = makeStore();
    const resolved = { kick: kick(42, "same"), twitch: twitch(42, "same") };
    expect(store.getState().addRooms(resolved)).toEqual({ id: 42 });
    const [kickRoom, twitchRoom] = store.getState().chatrooms;
    expect(kickRoom).toMatchObject({ platform: "kick", key: "kick:42", id: 42, username: "same" });
    expect(twitchRoom).toMatchObject({
      platform: "twitch",
      key: "twitch:42",
      id: "twitch:42",
      broadcasterId: "42",
      username: "same",
    });
    expect(twitchRoom).not.toHaveProperty("streamerData");
    expect(roomWithKey(twitchRoom)).toEqual(twitchRoom);
    expect(store.getState().pairs).toEqual([{ kickId: 42, twitchId: "twitch:42", combined: true, target: "kick" }]);

    const drafts = new Map([
      [42, "Kick draft"],
      ["twitch:42", "Twitch draft"],
    ]);
    store.setState({ chatrooms: [{ ...kickRoom, displayName: "My alias" }, twitchRoom], draftMessages: drafts });
    expect(store.getState().addRooms(resolved)).toEqual({ id: 42 });
    expect(store.getState().addRooms({ twitch: resolved.twitch })).toEqual({ id: 42 });
    expect(store.getState().chatrooms.map(({ key, displayName }) => [key, displayName])).toEqual([
      ["kick:42", "My alias"],
      ["twitch:42", "same"],
    ]);
    expect(store.getState().draftMessages).toEqual(drafts);
    expect(store.getState().registerKickRoom.mock.calls).toEqual([[kickRoom]]);
  });
});

describe("pair layout", () => {
  it("promotes the combined anchor when its Twitch child was main and avoids a duplicate split", () => {
    const store = makeStore([{ id: 2 }, { id: 3 }]);
    const { addRooms, setPair, setPairTarget } = store.getState();
    expect(addRooms({ kick: kick(1), twitch: twitch(1), combined: false })).toEqual({ id: 1 });
    expect(store.getState().pairs[0].combined).toBe(false);
    store.setState({ currentChatroomId: "twitch:1", splitPaneChatrooms: [3, 1, 2] });
    setPairTarget(1, "twitch");

    setPair(1, "twitch:1");
    expect(store.getState().currentChatroomId).toBe(1);
    expect(store.getState().splitPaneChatrooms).toEqual([3, 2]);
    setPair(1, "twitch:1", false);
    expect(store.getState().currentChatroomId).toBe(1);
    expect(store.getState().splitPaneChatrooms).toEqual([3, 2]);

    const restarted = makeStore(store.getState().chatrooms);
    expect(restarted.getState().pairs).toEqual([
      { kickId: 1, twitchId: "twitch:1", combined: false, target: "twitch" },
    ]);
    restarted.getState().setPair(1, "twitch:1");
    expect(restarted.getState().pairs).toEqual([{ kickId: 1, twitchId: "twitch:1", combined: true, target: "twitch" }]);
  });

  it("re-pairs without moving unrelated rooms or inheriting the old send target or profile icon", () => {
    const store = makeStore([{ id: 3 }, { id: 4 }, { id: 5 }]);
    const { addRooms, setPair, setPairTarget, setPairAvatar } = store.getState();
    addRooms({ kick: kick(1), twitch: twitch(1) });
    setPairAvatar(1, "twitch:1", "twitch");
    setPair(1, "twitch:1", false);
    addRooms({ kick: kick(2), twitch: twitch(2), combined: false });
    setPairTarget(1, "twitch");
    setPairTarget(2, "twitch");
    store.setState({ currentChatroomId: 3, splitPaneChatrooms: [4, "twitch:2", 5] });

    setPair(1, "twitch:2");
    const { currentChatroomId, splitPaneChatrooms, pairs, chatrooms } = store.getState();
    expect(currentChatroomId).toBe(3);
    expect(splitPaneChatrooms).toEqual([4, 1, 5]);
    expect(pairs).toEqual([{ kickId: 1, twitchId: "twitch:2", combined: true, target: "kick" }]);
    expect(chatrooms.map((room) => room.key)).toEqual([
      "kick:3",
      "kick:4",
      "kick:5",
      "kick:1",
      "twitch:1",
      "kick:2",
      "twitch:2",
    ]);
    expect(makeStore(chatrooms).getState().pairs).toEqual(pairs);
  });

  it("remembers the send target per channel pair after the pair is closed and added again", () => {
    const store = makeStore();
    const { addRooms, setPairTarget } = store.getState();
    addRooms({ kick: kick(1), twitch: twitch(1) });
    addRooms({ kick: kick(2), twitch: twitch(2) });
    setPairTarget(1, "twitch");
    setPairTarget(2, "twitch");
    setPairTarget(2, "kick");
    // Closing a tab ends its pair (removeChatroom drops it); the channels' preference stays.
    store.setState({ chatrooms: [], pairs: [] });

    addRooms({ kick: kick(1), twitch: twitch(1) });
    addRooms({ kick: kick(2), twitch: twitch(2) });
    expect(store.getState().pairs).toEqual([
      { kickId: 1, twitchId: "twitch:1", combined: true, target: "twitch" },
      { kickId: 2, twitchId: "twitch:2", combined: true, target: "kick" },
    ]);
    // The preference belongs to the exact channel pair, not to either channel alone.
    store.setState({ chatrooms: [], pairs: [] });
    addRooms({ kick: kick(1), twitch: twitch(2) });
    expect(store.getState().pairs).toEqual([{ kickId: 1, twitchId: "twitch:2", combined: true, target: "kick" }]);
    // A new process reads the same preference.
    store.setState({ chatrooms: [], pairs: [] });
    const restarted = makeStore();
    restarted.getState().addRooms({ kick: kick(1), twitch: twitch(1) });
    expect(restarted.getState().pairs[0].target).toBe("twitch");
  });

  it("drops the child split rather than moving an anchor already in a different split", () => {
    const store = makeStore([{ id: 2 }, { id: 3 }]);
    const pair = { kick: kick(1), twitch: twitch(1), combined: false };
    store.getState().addRooms(pair);
    store.setState({ currentChatroomId: 2, splitPaneChatrooms: ["twitch:1", 3, 1] });
    store.getState().addRooms({ ...pair, combined: true });
    expect(store.getState().currentChatroomId).toBe(2);
    expect(store.getState().splitPaneChatrooms).toEqual([3, 1]);
  });

  it("restores by stable room key and never pairs a replacement that only shares the old name", () => {
    const store = makeStore();
    store.getState().addRooms({ kick: kick(1, "same"), twitch: twitch(1, "same") });
    const [kickRoom, twitchRoom] = store.getState().chatrooms;
    const renamed = [kickRoom, { ...twitchRoom, username: "renamed", displayName: "Renamed" }];
    expect(makeStore(renamed).getState().pairs).toEqual(store.getState().pairs);

    const replacement = { ...twitchRoom, broadcasterId: "2" };
    expect(makeStore([kickRoom, replacement]).getState().pairs).toEqual([]);
    expect(makeStore([twitchRoom]).getState().pairs).toEqual([]);
  });
});

it("limits each platform separately and atomically, so a full Kick list still accepts Twitch pairs", () => {
  const rooms = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, username: `kick-${i + 1}`, order: i }));
  const store = makeStore(rooms);
  const ids = () => store.getState().chatrooms.map((room) => room.id);
  const { addRooms, setRoomLimits, registerKickRoom } = store.getState();
  expect(addRooms({ kick: kick(21), twitch: twitch(1) })).toEqual({
    error: "LIMIT_REACHED",
    message: "Kick chatroom limit reached (20). Change it in Settings → Performance.",
  });
  expect(ids()).toEqual(rooms.map((room) => room.id));
  expect(store.getState().pairs).toEqual([]);
  expect(registerKickRoom).not.toHaveBeenCalled();

  // 20 Kick rooms plus a Twitch room exceeds the old shared limit of 20.
  expect(addRooms({ kick: kick(20), twitch: twitch(1) })).toEqual({ id: 20 });
  expect(store.getState().pairs).toEqual([{ kickId: 20, twitchId: "twitch:1", combined: true, target: "kick" }]);

  setRoomLimits({ maxKickRooms: 21, maxTwitchRooms: 1 });
  expect(addRooms({ kick: kick(21) })).toEqual({ id: 21 });
  expect(addRooms({ twitch: twitch(2) })).toMatchObject({ error: "LIMIT_REACHED", message: expect.stringMatching(/^Twitch .*\(1\)/) });

  // Lowering a limit keeps open rooms and only blocks new ones.
  setRoomLimits({ maxKickRooms: 5, maxTwitchRooms: 1 });
  expect(addRooms({ kick: kick(22) })).toMatchObject({ error: "LIMIT_REACHED", message: expect.stringContaining("(5)") });
  expect(ids()).toEqual([...rooms.map((room) => room.id), "twitch:1", 21]);
  expect(registerKickRoom).toHaveBeenCalledTimes(1);
});

it("clamps room limits to each platform's ceiling and ignores invalid values", () => {
  const store = makeStore();
  const { setRoomLimits } = store.getState();
  setRoomLimits({ maxKickRooms: 500, maxTwitchRooms: 500 });
  expect(store.getState().roomLimits).toEqual({ kick: 50, twitch: 60 });
  setRoomLimits({ maxKickRooms: 0, maxTwitchRooms: 2.5 });
  expect(store.getState().roomLimits).toEqual({ kick: 20, twitch: 20 });
  setRoomLimits(undefined);
  expect(store.getState().roomLimits).toEqual({ kick: 20, twitch: 20 });
});

it("merges by stable arrival rather than server time without reordering either native list", () => {
  const a = { id: "a", arrival: nextArrival(), created_at: "2026-03-01T22:00:00Z" };
  const b = { id: "b", arrival: nextArrival(), created_at: "2026-03-01T21:59:00Z" };
  const c = { id: "c", arrival: nextArrival(), created_at: "2026-03-01T21:58:00Z" };
  const tied = { id: "tied", arrival: c.arrival };
  const kickRows = [c, a];
  const twitchRows = [b, tied];
  expect(mergeMessages(kickRows, twitchRows)).toEqual([a, b, c, tied]);
  expect(mergeMessages(kickRows, [])).toEqual([a, c]);
  expect(kickRows).toEqual([c, a]);
  expect(twitchRows).toEqual([b, tied]);
});
