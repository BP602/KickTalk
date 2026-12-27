import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { mergeMessages, nextArrival } from "../src/renderer/src/providers/roomViews.js";
import { createTwitchSlice, startTwitch } from "../src/renderer/src/providers/twitchSlice.js";

const KICK = { id: 42, key: "kick:42", platform: "kick" };
const ORIGIN = room("42");
const DESTINATION = room("99");
const ACCOUNT = { id: "7", login: "viewer" };
const OTHER_ACCOUNT = { id: "8", login: "other" };
const ALICE = { chatter_user_id: "13", chatter_user_login: "alice", chatter_user_name: "Alice" };
const BOB = { chatter_user_id: "14", chatter_user_login: "bob", chatter_user_name: "Bob" };
const SELF = { chatter_user_id: ACCOUNT.id, chatter_user_login: ACCOUNT.login, chatter_user_name: "Viewer" };
const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";
const T3 = "2026-01-01T00:00:03.000Z";
const status = (account) => ({ configured: true, account, pending: false, sessionOnly: !!account });

function room(broadcasterId) {
  const id = `twitch:${broadcasterId}`;
  return { id, key: id, platform: "twitch", broadcasterId, username: "old", displayName: "Old", slug: "old" };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function deferredWithReject() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const cleanups = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = () => new Promise((done) => setTimeout(done));
const historyEvent = (id, text, timestamp, author = ALICE) => ({
  type: "channel.chat.message",
  event: { message_id: id, ...author, message: { text, fragments: [] } },
  timestamp,
});
const page = (events, extra = {}) => ({ ok: true, events, incomplete: false, truncated: false, ...extra });

// `notifications` is the stored alert setting the renderer mirrors (null: no store bridge). Dates read one second
// after T1 so rows stamped T1 are fresh live rows; later timestamps are in the future, which Kick also accepts.
async function boot({
  rooms = [KICK, ORIGIN],
  account = null,
  snapshot,
  limit = 400,
  stv = null,
  recentMessages = false,
  notifications = { enabled: true, sound: false },
} = {}) {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(T1) + 1000);
  }
  const statuses = new Set();
  const events = new Set();
  const updates = new Set();
  let stored = notifications;
  const bridge = {
    status: vi.fn(() => snapshot ?? Promise.resolve(status(account))),
    onStatus(callback) {
      statuses.add(callback);
      return () => statuses.delete(callback);
    },
    onEvent(callback) {
      events.add(callback);
      return () => events.delete(callback);
    },
    setRooms: vi.fn(async () => true),
    resolve: vi.fn(async () => null),
    badges: vi.fn(async () => ({})),
    chatSettings: vi.fn(async () => null),
    retry: vi.fn(async () => true),
    send: vi.fn(async () => ({ ok: false, reason: "forbidden" })),
    history: vi.fn(async () => ({ ok: false, reason: "disabled" })),
    emotes: vi.fn(async () => [{ id: "1", name: "Kappa" }]),
  };
  const play = vi.fn(async () => {});
  vi.stubGlobal(
    "Audio",
    class {
      play = play;
    },
  );
  vi.stubGlobal("window", {
    app: {
      twitch: bridge,
      ...(stv && { stv }),
      notificationSounds: { getSoundUrl: vi.fn(async () => "sound://ping") },
      ...(notifications && {
        store: {
          get: vi.fn(async (key) => key === "notifications" ? stored : key === "twitch" ? { recentMessages } : undefined),
          onUpdate(callback) {
            updates.add(callback);
            return () => updates.delete(callback);
          },
        },
      }),
    },
  });
  const store = createStore((set, get) => ({
    chatrooms: rooms,
    pairs: [],
    messages: {},
    mentions: {},
    draftMessages: new Map(),
    chatHistorySettings: { chatHistoryLength: limit },
    currentChatroomId: null,
    splitPaneChatrooms: [],
    ...createTwitchSlice(set, get),
  }));
  const stop = startTwitch(store);
  cleanups.push(stop);
  for (let tick = 0; tick < 5; tick++) await Promise.resolve();
  const publish = (payload) => {
    for (const callback of events) callback(payload);
  };
  const eventSub = (room, type, event, timestamp = T1, flags = {}) =>
    publish({ kind: "notification", broadcasterId: room.broadcasterId, type, event, timestamp, ...flags });
  const notification = (room, type, event, timestamp, flags) =>
    eventSub(room, `channel.chat.${type}`, event, timestamp, flags);
  const message = (room, id, text, { author = ALICE, timestamp = T1, fragments = [], ...extra } = {}) =>
    notification(room, "message", { message_id: id, ...author, message: { text, fragments }, ...extra }, timestamp);
  const connection = (room, state, extra = {}) =>
    publish({ kind: "state", broadcasterId: room.broadcasterId, state, ...extra });
  const login = (account) => {
    for (const callback of statuses) callback(status(account));
  };
  return {
    store,
    bridge,
    stop,
    login,
    publish,
    eventSub,
    message,
    notification,
    connection,
    play,
    // Mirrors main's `store:set` broadcast; `null` is a `store:delete`, after which the stored default is re-read.
    notify(value, after = value) {
      stored = after;
      for (const callback of updates) callback({ notifications: value });
    },
    get: store.getState,
    set: store.setState,
    rows: (room = ORIGIN) => store.getState().messages[room.id] || [],
    mentions: (room = ORIGIN) => store.getState().mentions[room.id] || [],
  };
}

describe("Twitch store transport", () => {
  it("syncs only native Twitch membership, then hydrates restored rooms after sign-in", async () => {
    const h = await boot();
    expect(h.bridge.setRooms.mock.calls).toEqual([[["42"]]]);
    expect(h.bridge.resolve).not.toHaveBeenCalled();
    expect(h.bridge.badges).not.toHaveBeenCalled();
    h.message(ORIGIN, "signed-out", "ignored");
    expect(h.rows()).toEqual([]);

    h.bridge.resolve.mockResolvedValue({
      id: "42",
      login: "renamed",
      displayName: "Renamed",
      avatar: "https://example.test/a",
      live: false,
    });
    h.bridge.badges.mockResolvedValue({ "vip/1": "https://example.test/b" });
    startTwitch(h.store);
    h.login(ACCOUNT);
    await Promise.resolve();
    expect(h.get().chatrooms[1]).toMatchObject({
      id: ORIGIN.id,
      username: "renamed",
      slug: "renamed",
      displayName: "Renamed",
      live: false,
    });
    expect(h.get().twitchBadges[ORIGIN.id]).toEqual({ "vip/1": "https://example.test/b" });
    expect(h.bridge.resolve.mock.calls).toEqual([[{ id: "42" }]]);
    // Sign-in resends the rooms so main re-announces states dropped while signed out.
    expect(h.bridge.setRooms.mock.calls).toEqual([[["42"]], [["42"]]]);
    h.connection(ORIGIN, "connected");
    expect(h.get().twitchStates[ORIGIN.id]).toMatchObject({ state: "connected" });

    h.set({ chatrooms: [DESTINATION, ...h.get().chatrooms] });
    h.set({ chatrooms: [KICK, h.get().chatrooms[2], DESTINATION] });
    h.set({ pairs: [{ kickId: 42, twitchId: ORIGIN.id, combined: true, target: "kick" }] });
    expect(h.bridge.setRooms.mock.calls).toEqual([[["42"]], [["42"]], [["99", "42"]]]);
    h.set({ chatrooms: [KICK, DESTINATION] });
    expect(h.bridge.setRooms.mock.lastCall).toEqual([["99"]]);
    expect(h.get().twitchBadges[ORIGIN.id]).toBeUndefined();
    h.stop();
    h.login(ACCOUNT);
    h.message(DESTINATION, "after-stop", "ignored");
    expect(h.get().twitchStatus.account).toBeNull();
    expect(h.rows(DESTINATION)).toEqual([]);
  });

  it("does not apply an older status snapshot or metadata from a removed room lease", async () => {
    const snapshot = deferred();
    const oldRoom = deferred();
    const oldBadges = deferred();
    const h = await boot({ snapshot: snapshot.promise });
    h.bridge.resolve.mockReturnValueOnce(oldRoom.promise).mockResolvedValue(null);
    h.bridge.badges.mockReturnValueOnce(oldBadges.promise).mockResolvedValue({ "new/1": "https://example.test/new" });
    h.login(ACCOUNT);
    snapshot.resolve(status(null));
    h.set({ chatrooms: [KICK] });
    h.message(ORIGIN, "removed", "discarded");
    h.set({ chatrooms: [KICK, ORIGIN] });
    oldRoom.resolve({ id: "42", login: "stale", displayName: "Stale" });
    oldBadges.resolve({ "stale/1": "https://example.test/stale" });
    await Promise.resolve();
    expect(h.get().twitchStatus.account).toEqual(ACCOUNT);
    expect(h.get().chatrooms[1].username).toBe("old");
    expect(h.get().twitchBadges[ORIGIN.id]).toEqual({ "new/1": "https://example.test/new" });
    expect(h.rows()).toEqual([]);
  });

  it("loads 7TV sets by Twitch account for signed-in rooms and drops them with the room", async () => {
    const stale = deferred();
    const sets = [{ setInfo: { id: "global" }, emotes: [{ id: "e1", name: "Clap" }], type: "global" }];
    const stv = {
      getChannelEmotesResult: vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue({ emotes: sets, failed: false }),
    };
    const h = await boot({ stv });
    expect(stv.getChannelEmotesResult).not.toHaveBeenCalled();

    h.login(ACCOUNT);
    h.set({ chatrooms: [KICK] });
    h.set({ chatrooms: [KICK, ORIGIN] });
    stale.resolve({ emotes: [{ setInfo: { id: "stale" }, emotes: [], type: "channel" }], failed: false });
    await settle();
    expect(stv.getChannelEmotesResult.mock.calls).toEqual([
      ["42", "twitch", undefined],
      ["42", "twitch", undefined],
    ]);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(sets);

    h.set({ chatrooms: [KICK] });
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBeUndefined();
  });

  it("keeps deliberate Twitch aliases across re-authentication while provider defaults follow the login", async () => {
    const alias = { ...room("42"), displayName: "My Pal", customDisplayName: true };
    const coincidence = { ...room("55"), displayName: "Provider 55", customDisplayName: true };
    const fresh = { ...room("99"), customDisplayName: false };
    const legacyAlias = { ...room("7"), displayName: "Legacy Alias" };
    const legacyDefault = { ...room("8"), displayName: "OLD" };
    const h = await boot({ rooms: [KICK, alias, coincidence, fresh, legacyAlias, legacyDefault] });
    const names = () =>
      Object.fromEntries(
        h
          .get()
          .chatrooms.slice(1)
          .map((entry) => [entry.broadcasterId, [entry.displayName, entry.customDisplayName, entry.slug]]),
      );
    const provide = (prefix) =>
      h.bridge.resolve.mockImplementation(async ({ id }) => ({
        id,
        login: `${prefix}${id}`,
        displayName: id === "55" && prefix === "first" ? "Provider 55" : `${prefix} ${id}`,
      }));
    const settle = () => new Promise((done) => setTimeout(done));

    provide("first");
    h.login(ACCOUNT);
    await settle();
    expect(names()).toEqual({
      42: ["My Pal", true, "first42"],
      55: ["Provider 55", true, "first55"],
      99: ["first 99", false, "first99"],
      7: ["Legacy Alias", true, "first7"],
      8: ["first 8", false, "first8"],
    });

    provide("second");
    h.login(null);
    h.login(ACCOUNT);
    await settle();
    expect(names()).toEqual({
      42: ["My Pal", true, "second42"],
      55: ["Provider 55", true, "second55"],
      99: ["second 99", false, "second99"],
      7: ["Legacy Alias", true, "second7"],
      8: ["second 8", false, "second8"],
    });
  });

  it("records one gap row without erasing history on reconnect, then clears on disconnect", async () => {
    const h = await boot({ account: ACCOUNT });
    h.connection(ORIGIN, "connected");
    h.message(ORIGIN, "before", "@viewer");
    h.connection(ORIGIN, "reconnecting");
    h.connection(ORIGIN, "connected");
    expect(h.rows().map(({ id }) => id)).toEqual(["before"]);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    expect(h.rows()[1]).toMatchObject({ type: "system", isRead: true, gapPending: true, content: "Reconnecting to Twitch" });
    h.connection(ORIGIN, "disconnected");
    h.message(ORIGIN, "in-flight", "ignore");
    expect(h.rows()).toEqual([]);
    expect(h.mentions()).toEqual([]);
    h.connection(ORIGIN, "connecting");
    h.message(ORIGIN, "new", "hello");
    expect(h.rows().map(({ id }) => id)).toEqual(["new"]);
  });
});

describe("Twitch emote cache and refresh", () => {
  const notices = (h, room = ORIGIN) => h.rows(room).filter((row) => row.type === "system").map((row) => row.content);
  const NATIVE = [{ id: "1", name: "Kappa" }];

  it("loads native emotes lazily once per room, shares the cache and retries only after a failure", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    expect(h.bridge.emotes).not.toHaveBeenCalled();

    const [a, b] = await Promise.all([h.get().loadTwitchEmotes(ORIGIN.id), h.get().loadTwitchEmotes(ORIGIN.id)]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(h.bridge.emotes.mock.calls).toEqual([["42", false]]);
    await h.get().loadTwitchEmotes(ORIGIN.id);
    expect(h.bridge.emotes).toHaveBeenCalledTimes(1);
    expect(h.get().twitchEmotes[ORIGIN.id]).toEqual({ list: NATIVE, loading: false, failed: false });
    expect(notices(h)).toEqual([]);

    h.set({ chatrooms: [KICK, ORIGIN, DESTINATION] });
    h.bridge.emotes.mockRejectedValueOnce(new Error("raw")).mockResolvedValueOnce([]);
    expect(await h.get().loadTwitchEmotes(DESTINATION.id)).toEqual({ ok: false, reason: "failed" });
    expect(h.get().twitchEmotes[DESTINATION.id]).toEqual({ list: null, loading: false, failed: true });
    expect(notices(h, DESTINATION)).toEqual([]);
    expect(await h.get().loadTwitchEmotes(DESTINATION.id)).toEqual({ ok: true });
    expect(h.get().twitchEmotes[DESTINATION.id].list).toEqual([]);
  });

  it("refreshes explicitly, dedups in flight, keeps the cache on failure and leaves drafts alone", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    await h.get().loadTwitchEmotes(ORIGIN.id);
    h.set({ draftMessages: new Map([[ORIGIN.id, "typing"]]) });

    const gate = deferred();
    const fresh = [{ id: "2", name: "Pog" }];
    h.bridge.emotes.mockReturnValueOnce(gate.promise);
    const first = h.get().refreshTwitchEmotes(ORIGIN.id);
    const second = h.get().refreshTwitchEmotes(ORIGIN.id, "native");
    gate.resolve(fresh);
    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
    expect(h.bridge.emotes).toHaveBeenCalledTimes(2);
    expect(h.get().twitchEmotes[ORIGIN.id].list).toBe(fresh);

    h.bridge.emotes.mockRejectedValueOnce(new Error("secret"));
    expect(await h.get().refreshTwitchEmotes(ORIGIN.id)).toEqual({ ok: false, reason: "failed" });
    expect(h.get().twitchEmotes[ORIGIN.id]).toEqual({ list: fresh, loading: false, failed: true });
    expect(h.get().draftMessages.get(ORIGIN.id)).toBe("typing");
    // A kept list is a good cache: passive loads do not refetch it.
    await h.get().loadTwitchEmotes(ORIGIN.id);
    expect(h.bridge.emotes).toHaveBeenCalledTimes(3);
  });

  it("uses the passive load result when an explicit refresh joins it", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    const gate = deferred();
    h.bridge.emotes.mockReturnValueOnce(gate.promise);
    const passive = h.get().loadTwitchEmotes(ORIGIN.id);
    const explicit = h.get().refreshTwitchEmotes(ORIGIN.id);
    gate.resolve(NATIVE);
    expect(await Promise.all([passive, explicit])).toEqual([{ ok: true }, { ok: true }]);
    expect(h.bridge.emotes).toHaveBeenCalledTimes(1);
    expect(h.get().twitchEmotes[ORIGIN.id].list).toBe(NATIVE);
  });

  it("drops late native results for a removed or reopened room and a switched account", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    const removed = deferred();
    h.bridge.emotes.mockReturnValueOnce(removed.promise);
    const late = h.get().refreshTwitchEmotes(ORIGIN.id);
    h.set({ chatrooms: [KICK] });
    h.set({ chatrooms: [KICK, ORIGIN] });
    removed.resolve(NATIVE);
    expect(await late).toEqual({ ok: false, reason: "stale" });
    expect(h.get().twitchEmotes[ORIGIN.id]).toBeUndefined();
    expect(notices(h)).toEqual([]);

    const old = deferred();
    h.bridge.emotes.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ id: "3", name: "New" }]);
    const stale = h.get().loadTwitchEmotes(ORIGIN.id);
    h.login(OTHER_ACCOUNT);
    expect(h.get().twitchEmotes[ORIGIN.id]).toBeUndefined();
    await h.get().loadTwitchEmotes(ORIGIN.id);
    old.resolve(NATIVE);
    expect(await stale).toEqual({ ok: false, reason: "stale" });
    expect(h.get().twitchEmotes[ORIGIN.id].list).toEqual([{ id: "3", name: "New" }]);

    h.login(null);
    expect(await h.get().refreshTwitchEmotes(ORIGIN.id)).toEqual({ ok: false, reason: "unauthenticated" });
    expect(await h.get().loadTwitchEmotes(ORIGIN.id)).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("refreshes only the selected room's 7TV sets and preserves them on partial failure", async () => {
    const old = [{ type: "global", emotes: [{ id: "o", name: "Old" }] }];
    const fresh = [{ type: "global", emotes: [{ id: "n", name: "New" }] }];
    const stv = { getChannelEmotesResult: vi.fn(async () => ({ emotes: old, failed: false })) };
    const h = await boot({ account: ACCOUNT, stv, rooms: [KICK, ORIGIN, DESTINATION] });
    await settle();
    const other = h.get().twitchStvEmotes[DESTINATION.id];

    stv.getChannelEmotesResult.mockResolvedValueOnce({ emotes: fresh, failed: false });
    expect(await h.get().refreshTwitchEmotes(ORIGIN.id, "7tv")).toEqual({ ok: true });
    expect(stv.getChannelEmotesResult).toHaveBeenCalledWith("42", "twitch");
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(fresh);
    expect(h.get().twitchStvEmotes[DESTINATION.id]).toBe(other);
    expect(h.bridge.emotes).not.toHaveBeenCalled();

    stv.getChannelEmotesResult.mockResolvedValueOnce({ emotes: [{ type: "global", emotes: [] }], failed: true });
    expect(await h.get().refreshTwitchEmotes(ORIGIN.id, "7tv")).toEqual({ ok: false, reason: "failed" });
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(fresh);
    stv.getChannelEmotesResult.mockRejectedValueOnce(new Error("raw"));
    expect(await h.get().refreshTwitchEmotes(ORIGIN.id, "7tv")).toEqual({ ok: false, reason: "failed" });
  });

  it("keeps a manual 7TV refresh when an older room hydration completes later", async () => {
    const initial = deferred();
    const refreshed = [{ type: "channel", emotes: [{ id: "new", name: "Refreshed" }] }];
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockReturnValueOnce(initial.promise)
        .mockResolvedValue({ emotes: refreshed, failed: false }),
    };
    const h = await boot({ account: ACCOUNT, stv });

    expect(await h.get().refreshTwitchEmotes(ORIGIN.id, "7tv")).toEqual({ ok: true });
    initial.resolve({ emotes: [{ type: "channel", emotes: [{ id: "old", name: "Stale" }] }], failed: false });
    await settle();
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(refreshed);
  });

  it("lets an explicit 7TV refresh win when a passive hydrate retry lands first", async () => {
    vi.useFakeTimers();
    const passive = deferred();
    const explicit = deferred();
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockResolvedValueOnce({ emotes: [], failed: true })
        .mockReturnValueOnce(passive.promise)
        .mockReturnValueOnce(explicit.promise),
    };
    const h = await boot({ account: ACCOUNT, stv });
    await vi.advanceTimersByTimeAsync(5_000);
    // The passive retry is out when the explicit refresh starts, so the explicit request
    // must fetch fresh sets instead of joining the passive one.
    const fresh = [{ type: "channel", emotes: [{ id: "fresh", name: "Fresh" }] }];
    const refresh = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    expect(stv.getChannelEmotesResult).toHaveBeenCalledTimes(3);
    // The passive retry lands first, but must defer to the explicit refresh in flight.
    passive.resolve({ emotes: [{ type: "channel", emotes: [{ id: "stale", name: "Stale" }] }], failed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBeUndefined();
    explicit.resolve({ emotes: fresh, failed: false });
    expect(await refresh).toEqual({ ok: true });
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(fresh);
  });

  it("keeps the passive 7TV sets when an explicit refresh in flight then fails, with no retry", async () => {
    vi.useFakeTimers();
    const passive = deferred();
    const explicit = deferredWithReject();
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockReturnValueOnce(passive.promise)
        .mockReturnValueOnce(explicit.promise),
    };
    const h = await boot({ account: ACCOUNT, stv });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    expect(stv.getChannelEmotesResult).toHaveBeenCalledTimes(2);
    const passiveSets = [{ type: "channel", emotes: [{ id: "p", name: "Passive" }] }];
    passive.resolve({ emotes: passiveSets, failed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBeUndefined();
    explicit.reject(new Error("raw"));
    expect(await refresh).toEqual({ ok: false, reason: "failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(passiveSets);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stv.getChannelEmotesResult).toHaveBeenCalledTimes(2);
  });

  it("keeps the refreshed 7TV sets when the explicit refresh succeeds over a retained passive result", async () => {
    vi.useFakeTimers();
    const passive = deferred();
    const explicit = deferred();
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockReturnValueOnce(passive.promise)
        .mockReturnValueOnce(explicit.promise),
    };
    const h = await boot({ account: ACCOUNT, stv });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    passive.resolve({ emotes: [{ type: "channel", emotes: [{ id: "p", name: "Passive" }] }], failed: false });
    await vi.advanceTimersByTimeAsync(0);
    const fresh = [{ type: "channel", emotes: [{ id: "f", name: "Fresh" }] }];
    explicit.resolve({ emotes: fresh, failed: false });
    expect(await refresh).toEqual({ ok: true });
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(fresh);
  });

  it("keeps a live 7TV edit when a retained passive result's refresh then fails", async () => {
    vi.useFakeTimers();
    const passive = deferred();
    const explicit = deferredWithReject();
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockReturnValueOnce(passive.promise)
        .mockReturnValueOnce(explicit.promise),
    };
    const h = await boot({ account: ACCOUNT, stv });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    passive.resolve({ emotes: [{ type: "channel", emotes: [{ id: "p", name: "Passive" }] }], failed: false });
    await vi.advanceTimersByTimeAsync(0);
    const live = [{ type: "channel", emotes: [{ id: "l", name: "Live" }] }];
    h.set({ twitchStvEmotes: { ...h.get().twitchStvEmotes, [ORIGIN.id]: live } });
    explicit.reject(new Error("raw"));
    expect(await refresh).toEqual({ ok: false, reason: "superseded" });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(live);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stv.getChannelEmotesResult).toHaveBeenCalledTimes(2);
  });

  it("replaces a partial refresh seed with the retained complete passive result", async () => {
    vi.useFakeTimers();
    const passive = deferred();
    const explicit = deferred();
    const stv = {
      getChannelEmotesResult: vi.fn()
        .mockReturnValueOnce(passive.promise)
        .mockReturnValueOnce(explicit.promise),
    };
    const h = await boot({ account: ACCOUNT, stv });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    const passiveSets = [{ type: "channel", emotes: [{ id: "p", name: "Passive" }] }];
    passive.resolve({ emotes: passiveSets, failed: false });
    await vi.advanceTimersByTimeAsync(0);
    // The refresh is still out, so the partial seed it lands with must yield to the retained passive result.
    explicit.resolve({ emotes: [{ type: "global", emotes: [{ id: "seed", name: "Seed" }] }], failed: true });
    expect(await refresh).toEqual({ ok: false, reason: "failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(passiveSets);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stv.getChannelEmotesResult).toHaveBeenCalledTimes(2);
  });

  it("drops a 7TV response that a live change or a newer hydration overtook", async () => {
    const stv = { getChannelEmotesResult: vi.fn(async () => ({ emotes: [], failed: false })) };
    const h = await boot({ account: ACCOUNT, stv });
    await settle();
    const gate = deferred();
    stv.getChannelEmotesResult.mockReturnValueOnce(gate.promise);
    const pending = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    const live = [{ type: "channel", emotes: [{ id: "l", name: "Live" }] }];
    h.set({ twitchStvEmotes: { ...h.get().twitchStvEmotes, [ORIGIN.id]: live } });
    gate.resolve({ emotes: [], failed: false });
    expect(await pending).toEqual({ ok: false, reason: "superseded" });
    expect(h.get().twitchStvEmotes[ORIGIN.id]).toBe(live);

    const stale = deferred();
    stv.getChannelEmotesResult.mockReturnValueOnce(stale.promise);
    const second = h.get().refreshTwitchEmotes(ORIGIN.id, "7tv");
    await h.get().retryTwitchConnection(ORIGIN.id);
    await settle();
    stale.resolve({ emotes: [{ type: "global", emotes: [] }], failed: false });
    expect(await second).toEqual({ ok: false, reason: "superseded" });
  });
});

describe("Twitch chat history", () => {
  it("merges opted-in history before live rows, without duplicates, mentions or unread rows", async () => {
    const h = await boot();
    const history = deferred();
    h.bridge.history.mockReturnValueOnce(history.promise);
    h.login(ACCOUNT);
    await settle();
    expect(h.bridge.history.mock.calls).toEqual([[{ broadcasterId: "42", login: "old", limit: 100 }]]);
    h.connection(ORIGIN, "connected");
    h.message(ORIGIN, "live", "now", { timestamp: T3 });
    history.resolve(
      page([historyEvent("old-1", "hi @viewer", T1), historyEvent("live", "now", T3), historyEvent("old-2", "yo", T2)]),
    );
    await settle();
    expect(h.rows().map(({ id }) => id)).toEqual(["old-1", "old-2", "live"]);
    expect(h.rows()[0]).toMatchObject({ is_old: true, isRead: true });
    expect(h.rows()[0].isMention).toBeUndefined();
    expect(h.mentions()).toEqual([]);
    const arrivals = h.rows().map(({ arrival }) => arrival);
    expect(arrivals).toEqual([...arrivals].sort((a, b) => a - b));
  });

  it("places history between combined Kick rows by time", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    const kick = [
      { id: "k1", created_at: T1, arrival: nextArrival() },
      { id: "k3", created_at: T3, arrival: nextArrival() },
    ];
    h.set({ pairs: [{ kickId: KICK.id, twitchId: ORIGIN.id, combined: true }], messages: { [KICK.id]: kick } });
    h.bridge.history.mockResolvedValueOnce(
      page([
        historyEvent("t0", "a", "2026-01-01T00:00:00.000Z"),
        historyEvent("t2", "b", T2),
        historyEvent("t4", "c", "2026-01-01T00:00:04.000Z"),
      ]),
    );
    h.publish({ kind: "history" });
    await settle();
    const merged = mergeMessages(h.get().messages[KICK.id], h.rows());
    expect(merged.map(({ id }) => id)).toEqual(["t0", "k1", "t2", "k3", "t4"]);
  });

  it("backfills a reconnect gap and reports whether it was covered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (seconds) => vi.setSystemTime(Date.parse(T1) + seconds * 1000);
    const h = await boot({ account: ACCOUNT, recentMessages: true });
    await settle();
    at(0);
    h.connection(ORIGIN, "connected");
    h.message(ORIGIN, "before", "x", { timestamp: T1 });
    at(5);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    at(8);
    const missed = deferred();
    h.bridge.history.mockReturnValueOnce(missed.promise);
    const noticeId = h.rows().at(-1).id;
    h.connection(ORIGIN, "connected");
    await Promise.resolve();
    expect(h.rows().at(-1)).toMatchObject({ id: noticeId, content: "Restoring missed Twitch chat", gapPending: true });
    expect(h.bridge.history.mock.lastCall[0]).toEqual({
      broadcasterId: "42",
      login: "old",
      limit: 90,
      after: Date.parse(T1),
      before: Date.parse(T1) + 8000,
    });
    h.message(ORIGIN, "after", "y", { timestamp: "2026-01-01T00:00:09.000Z" });
    missed.resolve(page([historyEvent("before", "x", T1), historyEvent("missed", "z", T2)]));
    await settle();
    expect(h.rows().map((row) => row.content)).toEqual([
      "x",
      "z",
      "Twitch reconnected. Restored 1 missed message.",
      "y",
    ]);
    expect(h.rows()[2]).toMatchObject({ id: noticeId, gapPending: false });

    // An incomplete result and a failed retry edit the same warning but don't claim full recovery.
    at(20);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    h.bridge.history.mockResolvedValueOnce(page([], { incomplete: true }));
    h.connection(ORIGIN, "connected");
    await settle();
    const incompleteId = h.rows().at(-1).id;
    expect(h.rows().at(-1)).toMatchObject({ content: "Twitch reconnected. Chat history may be incomplete.", gapPending: false });
    at(30);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    h.bridge.history.mockResolvedValueOnce({ ok: false, reason: "timeout" });
    h.connection(ORIGIN, "connected");
    await settle();
    expect(h.rows().slice(4)).toMatchObject([{
      id: incompleteId, content: "Twitch reconnected. Couldn’t restore missed chat.", gapPending: false,
    }]);
  });

  it.each([
    ["no messages", []],
    ["only messages already in chat", [historyEvent("before", "before", T1)]],
  ])("removes the reconnect notice when complete history has %s", async (_label, events) => {
    const h = await boot({ account: ACCOUNT, recentMessages: true });
    await settle();
    h.connection(ORIGIN, "connected");
    h.message(ORIGIN, "before", "before", { timestamp: T1 });
    h.connection(ORIGIN, "reconnecting", { gap: true });
    const missed = deferred();
    h.bridge.history.mockReturnValueOnce(missed.promise);
    h.connection(ORIGIN, "connected");
    await Promise.resolve();
    expect(h.rows().at(-1)).toMatchObject({ content: "Restoring missed Twitch chat", gapPending: true });

    h.message(ORIGIN, "after", "after", { timestamp: T3 });
    missed.resolve(page(events));
    await settle();
    expect(h.rows().map(({ id }) => id)).toEqual(["before", "after"]);
  });

  it("keeps one warning and recovers the full gap when reconnects happen before chat resumes", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    const start = Date.parse(T1);
    const at = (seconds) => vi.setSystemTime(start + seconds * 1000);
    const warning = "Reconnecting to Twitch";
    at(0);
    h.connection(ORIGIN, "connected");
    h.message(ORIGIN, "before", "before");
    at(1);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    const first = deferred();
    h.bridge.history.mockReturnValueOnce(first.promise);
    at(2);
    h.connection(ORIGIN, "connected");

    at(3);
    h.connection(ORIGIN, "reconnecting", { gap: true });
    h.connection(ORIGIN, "reconnecting", { gap: true });
    first.resolve(page([historyEvent("stale", "stale recovery", T2)]));
    await settle();
    expect(h.rows().map((row) => row.content)).toEqual(["before", warning]);

    at(4);
    h.bridge.history.mockResolvedValueOnce(page([historyEvent("missed", "missed", new Date(start + 500).toISOString())]));
    h.connection(ORIGIN, "connected");
    await settle();
    expect(h.bridge.history.mock.lastCall[0]).toMatchObject({ after: start, before: start + 4000 });
    expect(h.rows().map((row) => row.content)).toEqual([
      "before",
      "missed",
      "Twitch reconnected. Restored 1 missed message.",
    ]);
  });

  it("warns again if live chat resumed and the next connection drops", async () => {
    const h = await boot({ account: ACCOUNT });
    h.connection(ORIGIN, "connected");
    h.connection(ORIGIN, "reconnecting", { gap: true });
    h.connection(ORIGIN, "connected");
    await settle();
    h.message(ORIGIN, "resumed", "chat resumed");
    h.connection(ORIGIN, "reconnecting", { gap: true });
    expect(h.rows().map((row) => row.content)).toEqual([
      "Twitch reconnected. Some messages may have been missed.",
      "chat resumed",
      "Reconnecting to Twitch",
    ]);
  });

  it("stops the indicator on a failed reconnect and reuses the notice for a retry", async () => {
    const h = await boot({ account: ACCOUNT });
    h.connection(ORIGIN, "connected");
    h.connection(ORIGIN, "reconnecting", { gap: true });
    const { id } = h.rows()[0];
    h.connection(ORIGIN, "failed");
    expect(h.rows()).toMatchObject([{ id, content: "Couldn’t reconnect to Twitch. Some messages may have been missed.", gapPending: false }]);
    h.connection(ORIGIN, "connecting");
    expect(h.rows()).toMatchObject([{ id, content: "Reconnecting to Twitch", gapPending: true }]);
    h.connection(ORIGIN, "connected");
    await settle();
    expect(h.rows()).toMatchObject([{
      id, content: "Twitch reconnected. Some messages may have been missed.", gapPending: false,
    }]);
  });

  it("drops history for a cleared room and notes failures only when history is on", async () => {
    const h = await boot({ account: ACCOUNT });
    await settle();
    expect(h.rows()).toEqual([]);

    const late = deferred();
    h.bridge.history.mockReturnValueOnce(late.promise);
    h.publish({ kind: "history" });
    h.connection(ORIGIN, "disconnected");
    late.resolve(page([historyEvent("stale", "x", T1)]));
    await settle();
    expect(h.rows()).toEqual([]);

    h.connection(ORIGIN, "connecting");
    h.bridge.history.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    h.publish({ kind: "history" });
    await settle();
    expect(h.rows().map((row) => row.content)).toEqual(["Twitch chat history is unavailable."]);
  });
});

describe("Twitch chat rows", () => {
  it("uses native identities and source data, detects mentions/replies, and bounds both histories", async () => {
    const h = await boot({ account: ACCOUNT, limit: 3 });
    h.set({ currentChatroomId: KICK.id, pairs: [{ kickId: KICK.id, twitchId: ORIGIN.id, combined: true }] });
    const fragments = [
      { type: "mention", text: "@Viewer", mention: { user_id: ACCOUNT.id, user_login: ACCOUNT.login } },
    ];
    const badges = [{ set_id: "vip", id: "1", info: "" }];
    h.message(ORIGIN, "one", "hi @Viewer", {
      fragments,
      badges,
      color: "#123456",
      source_broadcaster_user_login: "shared",
    });
    expect(h.rows()[0]).toMatchObject({
      chatroom_id: ORIGIN.id,
      platform: "twitch",
      id: "one",
      created_at: T1,
      isRead: true,
      isMention: true,
      sourceLogin: "shared",
      fragments,
      badges,
      sender: { id: "twitch:13", username: "alice", displayName: "Alice", identity: { color: "#123456" } },
    });
    expect(h.mentions()[0]).toMatchObject({ chatroomId: ORIGIN.id, type: "mention", isRead: true });

    h.set({ currentChatroomId: null, splitPaneChatrooms: [KICK.id] });
    h.message(ORIGIN, "two", "not a mention: @viewer_more");
    h.set({ splitPaneChatrooms: [] });
    const reply = { parent_user_id: ACCOUNT.id, parent_message_id: "older", parent_message_body: "hello" };
    h.message(ORIGIN, "three", "agreed", { author: BOB, reply });
    expect(h.rows()[1]).toMatchObject({ id: "two", isRead: true });
    expect(h.rows()[1].isMention).toBeUndefined();
    expect(h.rows()[2]).toMatchObject({ type: "reply", reply, isRead: false });
    expect(h.mentions()[1]).toMatchObject({ type: "reply", isRead: false });
    h.message(ORIGIN, "four", "@VIEWER!");
    h.message(ORIGIN, "five", "@viewer");
    h.message(ORIGIN, "five", "@viewer");
    expect(h.rows().map(({ id }) => id)).toEqual(["three", "four", "five"]);
    expect(h.mentions().map(({ message }) => message.id)).toEqual(["three", "four", "five"]);
    expect(h.rows()[2].arrival).toBeGreaterThan(h.rows()[1].arrival);
  });

  it("lists a community gift's recipients on its row and keeps typed details of other notices", async () => {
    const h = await boot({ account: ACCOUNT });
    const notice = (id, type, extra = {}) =>
      h.notification(ORIGIN, "notification", {
        message_id: id,
        ...ALICE,
        notice_type: type,
        system_message: `${type} text`,
        ...extra,
      });
    notice("gift", "community_sub_gift", { community_sub_gift: { id: "cg-1", total: 2 } });
    notice("g1", "sub_gift", { sub_gift: { community_gift_id: "cg-1", recipient_user_name: "Bob" } });
    notice("g2", "sub_gift", { sub_gift: { community_gift_id: "cg-1", recipient_user_login: "carol" } });
    notice("solo", "sub_gift", { sub_gift: { community_gift_id: null, recipient_user_name: "Dave" } });
    notice("shared", "shared_chat_resub", { message: { text: "hi", fragments: [] }, shared_chat_resub: {} });
    notice("plain", "");
    expect(h.rows().map(({ id, type, notice }) => [id, type, notice])).toEqual([
      [
        "gift",
        "system",
        {
          type: "community_sub_gift",
          shared: false,
          system: "community_sub_gift text",
          text: "",
          giftId: "cg-1",
          recipients: ["Bob", "carol"],
        },
      ],
      ["solo", "system", { type: "sub_gift", shared: false, system: "sub_gift text", text: "" }],
      ["shared", "system", { type: "resub", shared: true, system: "shared_chat_resub text", text: "hi" }],
      ["plain", "system", undefined],
    ]);
    expect(h.mentions()).toEqual([]);
  });

  it("deletes shared copies and redacts replies even inside retained mentions", async () => {
    const h = await boot({ rooms: [KICK, DESTINATION, ORIGIN], account: ACCOUNT, limit: 2 });
    const kickRows = [{ id: "source", sender: { id: 13 }, content: "Keep Kick history" }];
    h.set({ messages: { [KICK.id]: kickRows } });
    h.message(ORIGIN, "source", "@viewer sensitive");
    const shared = { source_broadcaster_user_id: "42", source_message_id: "source" };
    h.message(DESTINATION, "local", "@viewer sensitive", shared);
    h.message(DESTINATION, "reply", "@viewer reminder", {
      author: BOB,
      timestamp: T2,
      reply: {
        parent_user_id: ALICE.chatter_user_id,
        parent_message_id: "local",
        parent_message_body: "@viewer sensitive",
      },
    });
    h.message(DESTINATION, "chatter", "hello", { timestamp: T2 });
    h.message(DESTINATION, "later", "hello", { timestamp: T2 });
    expect(h.rows(DESTINATION).map(({ id }) => id)).toEqual(["chatter", "later"]);
    h.notification(DESTINATION, "message_delete", { message_id: "local" }, T3);
    expect(h.rows()).toEqual([]);
    expect(h.mentions()).toEqual([]);
    expect(h.mentions(DESTINATION).map(({ message }) => message)).toEqual([
      expect.objectContaining({
        id: "reply",
        reply: expect.objectContaining({ parent_message_body: "", parent_message_deleted: true }),
      }),
    ]);
    h.message(DESTINATION, "new-copy", "@viewer sensitive", shared);
    expect(h.rows(DESTINATION).map(({ id }) => id)).toEqual(["chatter", "later"]);
    expect(h.get().messages[KICK.id]).toBe(kickRows);
  });

  it("dims already received shared copies without allowing replies, replay or resurrection after deletion", async () => {
    const h = await boot({ rooms: [ORIGIN, DESTINATION], account: ACCOUNT });
    const shared = { source_broadcaster_user_id: ORIGIN.broadcasterId, source_message_id: "source" };
    h.message(ORIGIN, "source", "@viewer original");
    h.message(DESTINATION, "copy", "@viewer copy", shared);
    const original = h.rows()[0];

    h.notification(DESTINATION, "clear_user_messages", {
      target_user_id: ALICE.chatter_user_id, target_user_name: "Alice", target_user_login: "alice",
    }, T2);
    expect(h.rows()).toEqual([expect.objectContaining({ id: "source", deleted: true })]);
    expect(h.rows(DESTINATION)[0]).toMatchObject({ id: "copy", deleted: true });
    expect(h.mentions()).toEqual([]);
    expect(h.mentions(DESTINATION)).toEqual([]);
    h.message(ORIGIN, "replay", "@viewer replay", { ...shared, timestamp: T3 });
    expect(h.rows().map(({ id }) => id)).toEqual(["source"]);
    expect(await h.get().sendTwitch(ORIGIN.id, "late reply", original)).toEqual({
      ok: false, reason: "reply_unavailable",
    });
    expect(h.bridge.send).not.toHaveBeenCalled();

    h.notification(ORIGIN, "message_delete", { message_id: "source" }, T3);
    expect(h.rows()).toEqual([]);
    expect(h.rows(DESTINATION).some(({ id }) => id === "copy")).toBe(false);
  });

  it("honors scoped user and room clears, and resets local mutes on logout", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT });
    h.message(ORIGIN, "alice", "@viewer first");
    h.message(ORIGIN, "bob", "@viewer second", { author: BOB });
    h.message(DESTINATION, "unrelated", "@viewer elsewhere");
    h.notification(ORIGIN, "clear_user_messages", {
      target_user_id: ALICE.chatter_user_id, target_user_name: "Alice", target_user_login: "alice",
    }, T2);
    h.message(ORIGIN, "late", "@viewer missed");
    h.message(ORIGIN, "after-clear", "new", { timestamp: T3 });
    expect(h.rows().map(({ content }) => content)).toEqual([
      "@viewer first", "@viewer second", "Alice's messages were removed by a moderator", "new",
    ]);
    expect(h.rows()[0]).toMatchObject({ deleted: true, isMention: false });
    expect(h.mentions().map(({ message }) => message.id)).toEqual(["bob"]);
    expect(h.rows(DESTINATION).map(({ id }) => id)).toEqual(["unrelated"]);
    h.notification(ORIGIN, "clear", {}, T3);
    h.notification(ORIGIN, "message_delete", { message_id: "bob" }, T3);
    expect(h.rows().map(({ content }) => content)).toEqual(["Chat was cleared by a moderator"]);
    expect(h.mentions()).toEqual([]);

    h.get().muteTwitchUser("twitch:13");
    h.message(DESTINATION, "muted", "@viewer muted", { timestamp: T3 });
    expect(h.rows(DESTINATION)).toEqual([]);
    expect(h.mentions(DESTINATION)).toEqual([]);
    h.login(null);
    h.login(ACCOUNT);
    h.message(DESTINATION, "unmuted", "hello", { timestamp: T3 });
    expect(h.rows(DESTINATION).map(({ id }) => id)).toEqual(["unmuted"]);
  });
});

describe("Twitch alerts", () => {
  const OWN_MENTION = "hi @viewer";
  const rowIds = (h, room = ORIGIN) => h.mentions(room).map(({ message }) => message.id);
  const plays = (h) => settle().then(() => h.play.mock.calls.length);

  it("classifies replies, @mentions and configured phrases like Kick, and plays one sound per alert", async () => {
    const h = await boot({ account: ACCOUNT, notifications: { enabled: true, sound: true, phrases: ["GG wp"] } });
    h.message(ORIGIN, "phrase", "that was gg WP indeed");
    h.message(ORIGIN, "mention", `${OWN_MENTION} gg wp`, { author: BOB });
    const reply = { parent_user_id: ACCOUNT.id, parent_message_id: "older", parent_message_body: "hello" };
    h.message(ORIGIN, "reply", "gg wp @viewer", { reply });
    h.message(ORIGIN, "plain", "nothing to see");
    expect(h.mentions().map(({ message, type }) => [message.id, type])).toEqual([
      ["phrase", "highlight"],
      ["mention", "mention"],
      ["reply", "reply"],
    ]);
    expect(h.rows().map(({ id, isMention }) => [id, isMention])).toEqual([
      ["phrase", undefined],
      ["mention", true],
      ["reply", true],
      ["plain", undefined],
    ]);
    expect(await plays(h)).toBe(3);
  });

  it("applies the master switch to entries and sound, but keeps the background mention flag", async () => {
    const h = await boot({ account: ACCOUNT, notifications: { enabled: false, sound: true, phrases: ["gg"] } });
    h.message(ORIGIN, "off-mention", OWN_MENTION);
    h.message(ORIGIN, "off-phrase", "gg");
    expect(h.mentions()).toEqual([]);
    expect(h.rows()[0].isMention).toBe(true);
    expect(await plays(h)).toBe(0);

    h.notify({ enabled: true, sound: false, phrases: [] });
    h.message(ORIGIN, "silent", OWN_MENTION);
    h.message(ORIGIN, "phrase-gone", "gg");
    expect(rowIds(h)).toEqual(["silent"]);
    expect(await plays(h)).toBe(0);

    h.notify({ sound: true, phrases: ["gg"] });
    h.message(ORIGIN, "on", "gg");
    expect(rowIds(h)).toEqual(["silent", "on"]);
    expect(await plays(h)).toBe(1);
  });

  it("re-reads the stored settings after a reset and has no alerts without a store bridge", async () => {
    const h = await boot({ account: ACCOUNT, notifications: { enabled: true, sound: true } });
    h.notify(null, { enabled: false });
    await settle();
    h.message(ORIGIN, "reset", OWN_MENTION);
    expect(h.mentions()).toEqual([]);

    const bare = await boot({ account: ACCOUNT, notifications: null });
    bare.message(ORIGIN, "bare", OWN_MENTION);
    expect(bare.mentions()).toEqual([]);
    expect(bare.rows()[0].isMention).toBe(true);
    expect(await plays(bare)).toBe(0);
  });

  it("alerts only for fresh, new rows from others, never for stale, own, echoed, duplicate, muted or deleted ones", async () => {
    const h = await boot({ account: ACCOUNT, notifications: { enabled: true, sound: true, phrases: ["gg"] } });
    h.message(ORIGIN, "stale", OWN_MENTION, { timestamp: "2025-12-31T23:59:50.000Z" });
    h.message(ORIGIN, "own", OWN_MENTION, { author: SELF });
    expect(h.mentions()).toEqual([]);
    expect(h.rows()[0].isMention).toBe(true);
    expect(await plays(h)).toBe(0);

    h.message(ORIGIN, "fresh", "gg", { author: BOB });
    h.message(ORIGIN, "fresh", "gg", { author: BOB });
    expect(rowIds(h)).toEqual(["fresh"]);
    expect(await plays(h)).toBe(1);

    h.get().muteTwitchUser("twitch:13");
    h.message(ORIGIN, "muted", OWN_MENTION);
    h.notification(ORIGIN, "message_delete", { message_id: "gone" }, T2);
    h.message(ORIGIN, "gone", OWN_MENTION, { author: BOB });
    expect(rowIds(h)).toEqual(["fresh"]);
    expect(await plays(h)).toBe(1);
  });

  it("keeps one entry per room for a Shared Chat message but plays its sound once", async () => {
    const h = await boot({
      rooms: [ORIGIN, DESTINATION],
      account: ACCOUNT,
      notifications: { enabled: true, sound: true },
    });
    const shared = { source_broadcaster_user_id: ORIGIN.broadcasterId, source_message_id: "source" };
    h.message(ORIGIN, "source", OWN_MENTION, shared);
    h.message(DESTINATION, "copy", OWN_MENTION, shared);
    expect(rowIds(h)).toEqual(["source"]);
    expect(rowIds(h, DESTINATION)).toEqual(["copy"]);
    expect(await plays(h)).toBe(1);

    h.message(DESTINATION, "other", OWN_MENTION, { source_broadcaster_user_id: "55", source_message_id: "other" });
    expect(await plays(h)).toBe(2);
  });
});

describe("Twitch EventSub coverage", () => {
  it("hydrates chat modes at connect and after a gap, without rolling back live settings", async () => {
    const h = await boot({ account: ACCOUNT });
    const slow = { slow_mode: true, slow_mode_wait_time_seconds: 30 };
    h.bridge.chatSettings.mockResolvedValueOnce(slow);
    h.connection(ORIGIN, "connected");
    await Promise.resolve();
    expect(h.get().twitchChatSettings[ORIGIN.id]).toEqual(slow);
    expect(h.rows()).toEqual([]);

    const stale = deferred();
    h.connection(ORIGIN, "reconnecting", { gap: true });
    h.bridge.chatSettings.mockReturnValueOnce(stale.promise);
    h.connection(ORIGIN, "connected");
    const unique = { slow_mode: false, slow_mode_wait_time_seconds: null, unique_chat_mode: true };
    h.eventSub(ORIGIN, "channel.chat_settings.update", unique);
    stale.resolve(slow);
    await Promise.resolve();
    expect(h.bridge.chatSettings.mock.calls).toEqual([["42"], ["42"]]);
    expect(h.get().twitchChatSettings[ORIGIN.id]).toEqual(unique);
    expect(h.rows().every((row) => row.type === "system" && !row.notice)).toBe(true);
  });

  it("keeps typed moderation authoritative while marking cleared chat messages", async () => {
    const h = await boot({ account: ACCOUNT });
    h.message(ORIGIN, "remove", "Removed message");
    const target = { user_id: "13", user_name: "Alice", user_login: "alice" };
    const moderation = (action, data) =>
      h.eventSub(ORIGIN, "channel.moderate", {
        action, moderator_user_name: "Moderator", source_broadcaster_user_login: "shared_room", [action]: data,
      }, T2);

    moderation("shared_chat_timeout", { ...target, expires_at: "2026-01-01T00:01:02Z", reason: "Spam" });
    h.notification(ORIGIN, "clear_user_messages", {
      target_user_id: "13", target_user_name: "Alice", target_user_login: "alice",
    }, T2, { typedModeration: true });
    moderation("clear");
    moderation("delete", { message_id: "remove" });
    moderation("shared_chat_delete", { message_id: "remove" });
    moderation("followers", { follow_duration_minutes: 10 });
    moderation("followersoff");
    expect(h.rows()).toEqual([
      expect.objectContaining({ id: "remove", deleted: true }),
      expect.objectContaining({
        notice: { type: "moderation", action: "timeout", shared: true, targetUser: "Alice" },
        sourceLogin: "shared_room",
        content: expect.stringMatching(/^Moderator timed out Alice for .+Spam$/),
      }),
    ]);
    moderation("ban", target);
    moderation("unban", target);
    moderation("shared_chat_untimeout", target);
    moderation("warn", { ...target, chat_rules_cited: ["Be respectful"] });
    expect(h.rows().slice(2).map(({ content }) => content)).toEqual([
      "Moderator banned Alice", "Moderator unbanned Alice", "Moderator removed the timeout on Alice",
      "Moderator warned Alice: Be respectful",
    ]);
  });

  it.each([true, false])("joins an input redemption with its chat message (redemption first: %s)", async (first) => {
    const h = await boot({ account: ACCOUNT });
    const type = "channel.channel_points_custom_reward_redemption.add";
    const reward = { id: "reward-id", title: "Ask a question", cost: 1000 };
    const redemption = { id: "redemption-1", user_id: "13", user_name: "Alice", user_login: "alice", reward, user_input: "My question" };
    h.message(ORIGIN, "unrelated", "Other question", { channel_points_custom_reward_id: reward.id });
    if (first) h.eventSub(ORIGIN, type, redemption, T2);
    h.message(ORIGIN, "points-chat", "My question", { timestamp: T2, channel_points_custom_reward_id: reward.id });
    if (!first) h.eventSub(ORIGIN, type, redemption, T2);
    h.eventSub(ORIGIN, type, redemption, T2);
    const standalone = { ...redemption, id: "redemption-2", user_input: "" };
    h.eventSub(ORIGIN, type, standalone, T3);
    h.eventSub(ORIGIN, type, standalone, T3);
    expect(h.rows()[0].rewardTitle).toBeUndefined();
    expect(h.rows()).toEqual([
      expect.objectContaining({ id: "unrelated", rewardId: reward.id }),
      expect.objectContaining({ id: "points-chat", rewardTitle: "Ask a question" }),
      expect.objectContaining({ notice: { type: "reward" }, content: expect.stringContaining("Alice redeemed Ask a question") }),
    ]);
  });

  it.each([true, false])("reconciles an AutoMod hold with a dropped send (hold first: %s)", async (first) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T1));
    const h = await boot({ account: ACCOUNT });
    const reply = deferred();
    h.bridge.send.mockReturnValueOnce(reply.promise);
    const result = h.get().sendTwitch(ORIGIN.id, "Review me");
    const event = {
      user_id: ACCOUNT.id, user_login: ACCOUNT.login, user_name: "Viewer", message_id: "held",
      message: { text: "Review me", fragments: [{ type: "text", text: "Review me" }] },
    };
    if (first) h.notification(ORIGIN, "user_message_hold", event, T2);
    reply.resolve({ ok: false, reason: "dropped" });
    await result;
    if (!first) h.notification(ORIGIN, "user_message_hold", event, T2);
    expect(h.rows()).toEqual([expect.objectContaining({ notice: expect.objectContaining({ text: "Review me" }) })]);
    h.notification(ORIGIN, "user_message_update", { ...event, status: "denied" }, T3);
    h.notification(ORIGIN, "user_message_hold", event, T2);
    expect(h.rows()).toEqual([expect.objectContaining({ content: "Your message was denied by a moderator" })]);
    h.notification(ORIGIN, "user_message_update", { ...event, message_id: "expired", status: "invalid" }, T3);
    expect(h.rows()[1].content).toBe("Your held message expired");
  });

  it.each([true, false])("shows the approved message once (visible chat message first: %s)", async (first) => {
    const h = await boot({ account: ACCOUNT });
    const event = { user_id: ACCOUNT.id, user_login: ACCOUNT.login, message_id: "held", message: { text: "Review me", fragments: [] } };
    h.notification(ORIGIN, "user_message_hold", event);
    if (first) h.message(ORIGIN, "held", "Review me", { author: SELF, timestamp: T2 });
    h.notification(ORIGIN, "user_message_update", { ...event, status: "approved" }, T2);
    if (!first) h.message(ORIGIN, "held", "Review me", { author: SELF, timestamp: T2 });
    expect(h.rows()).toEqual([expect.objectContaining({ id: "held", content: "Review me" })]);
  });

  it("announces hype-train milestones rather than progress ticks, and only meaningful charity and goal updates", async () => {
    const h = await boot({ account: ACCOUNT });
    const hype = (phase, level, progress = 0) => h.eventSub(ORIGIN, `channel.hype_train.${phase}`, { id: "train", level, progress });
    hype("begin", 1);
    hype("progress", 1, 200);
    hype("progress", 2);
    hype("progress", 2, 500);
    hype("end", 2);
    const goal = (phase, amount) => h.eventSub(ORIGIN, `channel.goal.${phase}`, {
      id: "goal", description: "Subs", current_amount: amount, target_amount: 10, is_achieved: amount >= 10,
    });
    goal("begin", 1);
    goal("progress", 1);
    goal("progress", 5);
    goal("end", 10);
    const charity = (phase, details) => h.eventSub(ORIGIN, `channel.charity_campaign.${phase}`, {
      id: "campaign", charity_name: "Test Fund", ...details,
    });
    const amount = { value: 2500, decimal_places: 2, currency: "USD" };
    charity("start");
    charity("progress", { current_amount: amount });
    charity("donate", { id: "donation", user_name: "Alice", amount });
    charity("donate", { id: "donation", user_name: "Alice", amount });
    charity("stop", { current_amount: amount });
    h.eventSub(ORIGIN, "channel.ad_break.begin", { duration_seconds: 30, is_automatic: true });
    h.eventSub(ORIGIN, "channel.shoutout.create", { to_broadcaster_user_name: "Bob" });
    h.eventSub(ORIGIN, "channel.shoutout.receive", { from_broadcaster_user_name: "Bob" });
    expect(h.rows().map(({ content }) => content)).toEqual([
      "Hype Train started at level 1", "Hype Train reached level 2", "Hype Train ended at level 2",
      "Subs started · 1 / 10", "Subs progress · 5 / 10", "Subs reached · 10 / 10",
      "Charity campaign started for Test Fund", expect.stringMatching(/^Alice donated .+25.+ to Test Fund$/),
      expect.stringContaining("raised"), expect.stringMatching(/^Scheduled ad break started/),
      "Shoutout sent to Bob", "Shoutout received from Bob",
    ]);
  });

  it("keeps the final poll and prediction results before clearing them, even if a poll is archived", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T1));
    const h = await boot({ account: ACCOUNT });
    const getRoom = () => h.get().chatrooms.find(({ id }) => id === ORIGIN.id);
    const poll = { id: "poll", title: "Choose", choices: [{ id: "yes", title: "Yes" }], started_at: T1, ends_at: T3 };
    const prediction = {
      id: "prediction", title: "Will it happen?", outcomes: [{ id: "yes", title: "Yes", channel_points: 500 }],
      started_at: T1, locks_at: T3,
    };
    h.eventSub(ORIGIN, "channel.poll.begin", poll);
    h.eventSub(ORIGIN, "channel.prediction.begin", prediction);
    expect(getRoom().pollDetails.options).toEqual([{ id: "yes", label: "Yes", votes: 0 }]);
    expect(getRoom().predictionDetails.prediction.state).toBe("ACTIVE");
    h.eventSub(ORIGIN, "channel.prediction.lock", prediction, T2);
    expect(getRoom().predictionDetails.prediction.state).toBe("LOCKED");

    h.eventSub(ORIGIN, "channel.poll.end", { ...poll, status: "completed", choices: [{ id: "yes", title: "Yes", votes: 12 }] }, T3);
    h.eventSub(ORIGIN, "channel.poll.end", { ...poll, status: "archived" }, T3);
    h.eventSub(ORIGIN, "channel.prediction.end", { ...prediction, status: "resolved", winning_outcome_id: "yes" }, T3);
    expect(getRoom().pollDetails).toMatchObject({ finished: true, options: [{ votes: 12 }] });
    expect(getRoom().predictionDetails.prediction).toMatchObject({ state: "RESOLVED", winning_outcome_id: "yes" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(getRoom().pollDetails).not.toBeNull();
    expect(getRoom().predictionDetails).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(getRoom()).toMatchObject({ pollDetails: null, predictionDetails: null });
    expect(h.bridge.setRooms.mock.lastCall).toEqual([["42"]]);
  });
});

describe("Twitch stream status", () => {
  it("fills in room status from stream reports and adds a row only for a change from a known status", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT });
    h.bridge.setRooms.mockClear();
    const stream = (extra, target = ORIGIN) =>
      h.publish({ kind: "stream", broadcasterId: target.broadcasterId, ...extra });
    const origin = () => h.get().chatrooms.find(({ id }) => id === ORIGIN.id);

    stream({ live: true, title: "First", viewers: 5 });
    expect(origin()).toMatchObject({ live: true, title: "First", viewers: 5 });
    stream({ live: true, title: "First", viewers: 9 });
    expect(origin().viewers).toBe(9);
    expect(h.rows()).toEqual([]);

    stream({ live: false });
    expect(origin()).toMatchObject({ live: false, title: "First" });
    expect("viewers" in origin()).toBe(false);
    stream({ live: false });
    stream({ live: "yes" });
    stream({ live: true, title: "Back", viewers: 1 });
    stream({ live: false }, { broadcasterId: "555" });
    expect(h.rows().map(({ type, notice }) => ({ type, notice }))).toEqual([
      { type: "system", notice: { type: "stream_end", shared: false, system: "", text: "" } },
      { type: "system", notice: { type: "stream_live", shared: false, system: "", text: "", title: "Back" } },
    ]);
    expect(h.rows(DESTINATION)).toEqual([]);
    expect(h.bridge.setRooms).not.toHaveBeenCalled();
  });

  it("keeps known status when a lookup lacks stream data, and forgets it when the account changes", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT });
    await settle();
    const origin = () => h.get().chatrooms.find(({ id }) => id === ORIGIN.id);
    h.publish({ kind: "stream", broadcasterId: ORIGIN.broadcasterId, live: true, title: "On", viewers: 5 });
    // Streams failed in main: identity only, no `live`.
    h.bridge.resolve.mockResolvedValueOnce({ id: "42", login: "renamed", displayName: "Renamed" });
    await h.get().retryTwitchConnection(ORIGIN.id);
    await settle();
    expect(origin()).toMatchObject({ username: "renamed", live: true, title: "On", viewers: 5 });

    h.login(null);
    await settle();
    expect(origin().live).toBeUndefined();
    expect(origin().viewers).toBeUndefined();
    expect(origin().title).toBe("On");
  });

  it("notifies once per fresh broadcast of an opted-in room, and not while its combined Kick room is live", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT });
    const show = vi.fn(async () => true);
    const values = { liveNotifications: { streamers: [ORIGIN.id, String(KICK.id)] }, notifications: { enabled: false } };
    Object.assign(window.app, { store: { get: vi.fn(async (key) => values[key]) }, liveNotification: { show } });
    const now = new Date().toISOString();
    const stream = (target, live, streamId, startedAt = now) =>
      h.publish({
        kind: "stream",
        broadcasterId: target.broadcasterId,
        ...(live ? { live, title: `title ${streamId}`, viewers: 1, streamId, startedAt } : { live }),
      });
    const shown = async () => {
      await settle();
      return show.mock.calls.map(([payload]) => payload);
    };

    // The first report only fills in the status, even when live.
    stream(ORIGIN, true, "100");
    expect(await shown()).toEqual([]);
    stream(ORIGIN, false);
    stream(ORIGIN, true, "101");
    expect(await shown()).toEqual([{ chatroomId: ORIGIN.id, streamerName: "Old", streamTitle: "title 101" }]);
    // The same broadcast reported again, a stale one, and a room that is not switched on stay silent.
    stream(ORIGIN, false);
    stream(ORIGIN, true, "101");
    stream(ORIGIN, false);
    stream(ORIGIN, true, "102", "2020-01-01T00:00:00Z");
    stream(DESTINATION, false);
    stream(DESTINATION, true, "200");
    expect(await shown()).toHaveLength(1);

    // Combined with a live Kick room, the tab is already live.
    h.set((state) => ({
      pairs: [{ kickId: KICK.id, twitchId: ORIGIN.id, combined: true }],
      chatrooms: state.chatrooms.map((room) => (room.id === KICK.id ? { ...room, isStreamerLive: true } : room)),
    }));
    stream(ORIGIN, false);
    stream(ORIGIN, true, "103");
    expect(await shown()).toHaveLength(1);
    h.set((state) => ({
      chatrooms: state.chatrooms.map((room) => (room.id === KICK.id ? { ...room, isStreamerLive: false } : room)),
    }));
    stream(ORIGIN, false);
    stream(ORIGIN, true, "104");
    expect((await shown()).map(({ streamTitle }) => streamTitle)).toEqual(["title 101", "title 104"]);
  });
});

describe("Twitch sends", () => {
  it("matches identical sends by server IDs, whether the notification or HTTP response arrives first", async () => {
    const h = await boot({ account: ACCOUNT });
    const first = deferred();
    const second = deferred();
    h.bridge.send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const sendingFirst = h.get().sendTwitch(ORIGIN.id, "same");
    const sendingSecond = h.get().sendTwitch(ORIGIN.id, "same");
    expect(h.rows().map(({ state }) => state)).toEqual(["pending", "pending"]);
    const arrivals = h.rows().map(({ arrival }) => arrival);
    h.message(ORIGIN, "server-second", "same", { author: SELF, color: "#223344" });
    second.resolve({ ok: true, messageId: "server-second" });
    await sendingSecond;
    first.resolve({ ok: true, messageId: "server-first" });
    await sendingFirst;
    h.message(ORIGIN, "server-first", "same", { author: SELF, color: "#112233" });
    h.message(ORIGIN, "server-first", "same", { author: SELF, color: "#112233" });
    expect(h.rows().map(({ id, state, arrival, sender }) => [id, state, arrival, sender.identity.color])).toEqual([
      ["server-first", "sent", arrivals[0], "#112233"],
      ["server-second", "sent", arrivals[1], "#223344"],
    ]);
  });

  it("preserves uncertainty without retrying or guessing an echo, and binds replies to their native room", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT });
    h.message(ORIGIN, "parent", "reply to this");
    const parent = h.rows()[0];
    expect(await h.get().sendTwitch(DESTINATION.id, "crosspost", parent)).toEqual({
      ok: false,
      reason: "reply_unavailable",
    });
    h.bridge.send.mockResolvedValueOnce({ ok: false, reason: "timeout", uncertain: true });
    const uncertain = await h.get().sendTwitch(ORIGIN.id, "reply", parent);
    expect(uncertain).toMatchObject({ ok: false, reason: "timeout", uncertain: true });
    expect(h.bridge.send.mock.calls).toEqual([
      [{ broadcasterId: "42", accountId: "7", text: "reply", replyId: "parent" }],
    ]);
    h.message(ORIGIN, "unassociated", "reply", { author: SELF });
    expect(h.rows()[1]).toMatchObject({ type: "reply", state: "uncertain", failureReason: "timeout" });
    expect(h.rows()[2].id).toBe("unassociated");
    h.notification(ORIGIN, "message_delete", { message_id: "parent" });
    expect(h.rows()[0].reply.parent_message_body).toBe("");
    expect(await h.get().sendTwitch(ORIGIN.id, "stale reply", parent)).toEqual({
      ok: false,
      reason: "reply_unavailable",
    });
    await h.get().sendTwitch(ORIGIN.id, "denied");
    expect(h.rows().at(-1)).toMatchObject({ state: "failed", failureReason: "forbidden" });
  });

  it("redacts a pending reply quote when its evicted shared parent is deleted or its author is muted", async () => {
    const h = await boot({ rooms: [KICK, ORIGIN, DESTINATION], account: ACCOUNT, limit: 1 });
    h.message(DESTINATION, "local", "@viewer sensitive", {
      source_broadcaster_user_id: "42",
      source_message_id: "source",
    });
    const sending = deferred();
    h.bridge.send.mockReturnValueOnce(sending.promise);
    const first = h.get().sendTwitch(DESTINATION.id, "quoting", h.rows(DESTINATION)[0]);
    expect(h.rows(DESTINATION).map(({ state }) => state)).toEqual(["pending"]);
    expect(h.rows(DESTINATION)[0].reply.parent_message_body).toBe("@viewer sensitive");

    h.notification(ORIGIN, "message_delete", { message_id: "source" }, T2);
    expect(h.rows(DESTINATION)[0].reply).toMatchObject({ parent_message_body: "", parent_message_deleted: true });
    sending.resolve({ ok: true, messageId: "ack-1" });
    await first;
    expect(h.rows(DESTINATION)[0]).toMatchObject({ id: "ack-1", state: "sent" });
    expect(h.rows(DESTINATION)[0].reply).toMatchObject({ parent_message_body: "", parent_message_deleted: true });

    h.message(DESTINATION, "second-parent", "also sensitive", { timestamp: T3 });
    h.bridge.send.mockReturnValueOnce(deferred().promise);
    void h.get().sendTwitch(DESTINATION.id, "quoting again", h.rows(DESTINATION)[0]);
    expect(h.rows(DESTINATION)[0].reply.parent_message_body).toBe("also sensitive");
    h.get().muteTwitchUser("twitch:13");
    expect(h.rows(DESTINATION)[0]).toMatchObject({ state: "pending" });
    expect(h.rows(DESTINATION)[0].reply).toMatchObject({ parent_message_body: "", parent_message_deleted: true });
  });

  it("drops pending work on account replacement and never resurrects a deleted send", async () => {
    const h = await boot({ account: ACCOUNT });
    const stale = deferred();
    h.bridge.send.mockReturnValueOnce(stale.promise);
    h.set({
      draftMessages: new Map([
        [KICK.id, "Kick draft"],
        [ORIGIN.id, "Twitch draft"],
      ]),
    });
    h.message(ORIGIN, "mention", "@viewer");
    const sending = h.get().sendTwitch(ORIGIN.id, "old account");
    h.login(OTHER_ACCOUNT);
    stale.resolve({ ok: true, messageId: "stale-id" });
    expect(await sending).toEqual({ ok: false, reason: "account_changed" });
    expect(h.rows()).toEqual([]);
    expect(h.mentions()).toEqual([]);
    expect([...h.get().draftMessages]).toEqual([[KICK.id, "Kick draft"]]);

    const pending = deferred();
    h.bridge.send.mockReturnValueOnce(pending.promise);
    const next = h.get().sendTwitch(ORIGIN.id, "deleted quickly");
    h.notification(ORIGIN, "message_delete", { message_id: "deleted-id" });
    pending.resolve({ ok: true, messageId: "deleted-id" });
    await next;
    h.message(ORIGIN, "deleted-id", "deleted quickly", { author: { ...SELF, chatter_user_id: OTHER_ACCOUNT.id } });
    expect(h.rows()).toEqual([]);
    expect(h.bridge.send.mock.lastCall[0].accountId).toBe(OTHER_ACCOUNT.id);
  });
});
