import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { registerTwitchIpc, TWITCH_CHANNELS } from "../src/main/services/twitch/ipc.js";
import { createTwitchBridge } from "../src/preload/twitch.js";
import { createTwitchSlice, startTwitch } from "../src/renderer/src/providers/twitchSlice.js";
import { twitchMutedIds } from "../src/renderer/src/providers/twitchMessages.js";

const ACCOUNT = { id: "7", login: "viewer" };
const OTHER_ACCOUNT = { id: "8", login: "other" };
const AMY = { id: "10", username: "amy" };
const BO = { id: "20", username: "Bo" };
const invalid = "invalid_twitch_request";

describe("Twitch muted users in main", () => {
  function fixture({ account = ACCOUNT, withMain = true } = {}) {
    const handlers = new Map();
    const received = { main: [], settings: [] };
    const contents = (name) => ({
      name,
      isDestroyed: () => false,
      mainFrame: {},
      send: (channel, payload) => received[name].push([channel, payload]),
    });
    const main = contents("main");
    const settings = contents("settings");
    // The real policy: the chat window may use everything, Settings only what is scoped to both.
    const authorize = (event, scope) => {
      if (event.sender === main) return;
      if (event.sender === settings && scope === "main+settings") return;
      throw new Error("Twitch IPC is restricted to trusted windows");
    };
    let status = { account };
    let onChange;
    const twitch = registerTwitchIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: () => {} },
      authorize,
      getMainContents: () => (withMain ? main : null),
      getSettingsContents: () => settings,
      authOptions: {},
      services: {
        createAuth: (options) => {
          onChange = options.onChange;
          return { status: () => status, dispose() {} };
        },
        createHelix: () => ({}),
        createEventSub: () => ({ setAccess() {}, setRooms() {}, close() {}, retry() {} }),
        createRecentMessages: () => ({ load: vi.fn() }),
      },
    });
    const as = (window) => (channel, ...args) => handlers.get(channel)({ sender: window, senderFrame: window.mainFrame }, ...args);
    const mainCall = as(main);
    const settingsCall = as(settings);
    return {
      twitch,
      received,
      mainCall,
      settingsCall,
      publish: (users, accountId = ACCOUNT.id) => mainCall(TWITCH_CHANNELS.mutedPublish, { accountId, users }),
      list: () => settingsCall(TWITCH_CHANNELS.muted),
      unmute: (userId, accountId = ACCOUNT.id) => settingsCall(TWITCH_CHANNELS.unmute, { accountId, userId }),
      // A real status change, announced the way auth does.
      setAccount(next) {
        status = { account: next };
        onChange(status);
      },
      // The account changes without the change notification having arrived yet.
      setAccountSilently(next) {
        status = { account: next };
      },
    };
  }

  it("relays the chat window's list to Settings, per account, and keeps other senders out", async () => {
    const h = fixture();
    expect(await h.list()).toEqual({ revision: 0, accountId: "7", users: [] });

    expect(await h.publish([BO, AMY, { ...AMY }])).toBe(true);
    const shown = { revision: 1, accountId: "7", users: [BO, AMY] };
    expect(await h.list()).toEqual(shown);
    expect(h.received.settings).toEqual([[TWITCH_CHANNELS.mutedChanged, shown]]);
    // Nothing goes back to the window that published it.
    expect(h.received.main).toEqual([]);

    await expect(h.settingsCall(TWITCH_CHANNELS.mutedPublish, { accountId: "7", users: [] })).rejects.toThrow("restricted");
    expect(await h.list()).toEqual(shown);
  });

  it.each([
    ["extra fields", { accountId: "7", users: [], token: "x" }],
    ["a non-numeric account", { accountId: "seven", users: [] }],
    ["a list that is not an array", { accountId: "7", users: "amy" }],
    ["a non-numeric user id", { accountId: "7", users: [{ id: "amy", username: "amy" }] }],
    ["a missing username", { accountId: "7", users: [{ id: "10", username: "" }] }],
    ["an oversized username", { accountId: "7", users: [{ id: "10", username: "x".repeat(65) }] }],
    ["extra user fields", { accountId: "7", users: [{ id: "10", username: "amy", login: "amy" }] }],
    ["too many users", { accountId: "7", users: Array.from({ length: 1001 }, (_, i) => ({ id: String(i + 1), username: "u" })) }],
  ])("rejects a published list with %s", async (_, payload) => {
    const h = fixture();
    await expect(h.mainCall(TWITCH_CHANNELS.mutedPublish, payload)).rejects.toThrow(invalid);
    expect(h.received.settings).toEqual([]);
  });

  it("ignores a list for an account that is no longer signed in, even before the change notification arrives", async () => {
    const h = fixture();
    h.setAccountSilently(OTHER_ACCOUNT);
    expect(await h.publish([AMY])).toBe(false);
    expect(await h.list()).toEqual({ revision: 0, accountId: "8", users: [] });
    expect(h.received.settings).toEqual([]);

    const signedOut = fixture({ account: null });
    await expect(signedOut.publish([AMY], "7")).resolves.toBe(false);
    expect(await signedOut.list()).toEqual({ revision: 0, accountId: null, users: [] });
  });

  it("asks the chat window to unmute and answers once its next list no longer holds the user", async () => {
    const h = fixture();
    await h.publish([AMY, BO]);
    h.received.settings.length = 0;

    const first = h.unmute("10");
    const again = h.unmute("10");
    expect(h.received.main).toEqual([[TWITCH_CHANNELS.unmuteRequest, { accountId: "7", userId: "10" }]]);

    // Publishing an unrelated change does not finish it.
    let settled = false;
    void first.then(() => (settled = true));
    await h.publish([AMY, BO, { id: "30", username: "Cy" }]);
    await Promise.resolve();
    expect(settled).toBe(false);

    await h.publish([BO, { id: "30", username: "Cy" }]);
    await expect(first).resolves.toEqual({ ok: true });
    await expect(again).resolves.toEqual({ ok: true });
    expect(h.received.main).toHaveLength(1);
    expect((await h.list()).users).toEqual([BO, { id: "30", username: "Cy" }]);
    expect(h.received.settings.at(-1)[1].users).toEqual([BO, { id: "30", username: "Cy" }]);
  });

  it("validates unmute requests and treats an unlisted user as already unmuted without bothering the chat window", async () => {
    const h = fixture();
    await h.publish([AMY]);
    for (const bad of [
      { accountId: "7" },
      { accountId: "7", userId: "amy" },
      { accountId: "x", userId: "10" },
      { accountId: "7", userId: "10", extra: true },
      "10",
    ]) {
      await expect(h.settingsCall(TWITCH_CHANNELS.unmute, bad)).rejects.toThrow(invalid);
    }
    expect(await h.unmute("10", "8")).toEqual({ ok: false, reason: "account_changed" });
    expect(await h.unmute("99")).toEqual({ ok: true });
    expect(h.received.main).toEqual([]);
  });

  it("fails an unmute when the chat window is gone or never answers, and ignores a late answer", async () => {
    const gone = fixture({ withMain: false });
    await gone.publish([AMY]);
    expect(await gone.unmute("10")).toEqual({ ok: false, reason: "unavailable" });

    vi.useFakeTimers();
    try {
      const h = fixture();
      await h.publish([AMY]);
      const request = h.unmute("10");
      await vi.advanceTimersByTimeAsync(5000);
      expect(await request).toEqual({ ok: false, reason: "timeout" });
      // A new request is possible again afterwards.
      const retry = h.unmute("10");
      await h.publish([]);
      expect(await retry).toEqual({ ok: true });
      expect(h.received.main).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the list on an account swap or sign-out and fails what was waiting on the old account", async () => {
    const h = fixture();
    await h.publish([AMY]);
    const waiting = h.unmute("10");

    h.setAccount(OTHER_ACCOUNT);
    await expect(waiting).resolves.toEqual({ ok: false, reason: "account_changed" });
    expect(await h.list()).toEqual({ revision: 2, accountId: "8", users: [] });
    expect(h.received.settings.at(-1)).toEqual([TWITCH_CHANNELS.mutedChanged, { revision: 2, accountId: "8", users: [] }]);
    // The old account's window may still publish once more; it is not shown for the new account.
    expect(await h.publish([AMY], "7")).toBe(false);
    expect(await h.unmute("10", "7")).toEqual({ ok: false, reason: "account_changed" });

    await h.publish([BO], "8");
    h.setAccount(null);
    expect(await h.list()).toEqual({ revision: 4, accountId: null, users: [] });
    // Signing back in as the first account does not bring its old list back.
    h.setAccount(ACCOUNT);
    expect((await h.list()).users).toEqual([]);
  });

  it("drops the relayed list until the chat window publishes again", async () => {
    const h = fixture();
    await h.publish([AMY]);
    const waiting = h.unmute("10");
    h.twitch.releaseRooms();

    await expect(waiting).resolves.toEqual({ ok: false, reason: "unavailable" });
    expect(await h.list()).toEqual({ revision: 2, accountId: "7", users: [] });
    expect(h.received.settings.at(-1)[1].users).toEqual([]);
  });

  it("reaches both windows through the preload bridge on the channels it names", async () => {
    const h = fixture();
    const bridge = (call) => createTwitchBridge({ invoke: call });
    const chat = bridge(h.mainCall);
    const settings = bridge(h.settingsCall);

    expect(await chat.publishMuted({ accountId: "7", users: [AMY] })).toBe(true);
    expect((await settings.muted()).users).toEqual([AMY]);
    const request = settings.unmute("7", "10");
    expect(h.received.main).toEqual([[TWITCH_CHANNELS.unmuteRequest, { accountId: "7", userId: "10" }]]);
    await chat.publishMuted({ accountId: "7", users: [] });
    expect(await request).toEqual({ ok: true });

    const listeners = {};
    const events = createTwitchBridge({
      invoke: () => {},
      on: (channel, handler) => (listeners[channel] = handler),
      removeListener: (channel) => delete listeners[channel],
    });
    const seen = [];
    const off = events.onMutedChanged((snapshot) => seen.push(snapshot));
    events.onUnmuteRequest((request) => seen.push(request));
    listeners[TWITCH_CHANNELS.mutedChanged]({}, { revision: 3 });
    listeners[TWITCH_CHANNELS.unmuteRequest]({}, { accountId: "7", userId: "10" });
    off();
    expect(seen).toEqual([{ revision: 3 }, { accountId: "7", userId: "10" }]);
    expect(listeners[TWITCH_CHANNELS.mutedChanged]).toBeUndefined();
  });
});

describe("Twitch muted ID index", () => {
  it("indexes prefixed IDs once per immutable list and separates platform and user IDs", () => {
    const list = [{ id: "13", username: "Alice" }, { id: "21", username: "Bob" }];
    const index = twitchMutedIds(list);
    expect(index).toBe(twitchMutedIds(list));
    expect([...index].sort()).toEqual(["twitch:13", "twitch:21"]);
    expect(index.has("twitch:13")).toBe(true);
    expect(index.has("13")).toBe(false);
    expect(index.has("kick:13")).toBe(false);
    expect(twitchMutedIds([{ id: 13, username: "Alice" }]).has("twitch:13")).toBe(true);
    expect(twitchMutedIds([{ id: "kick:13", username: "Alice" }]).has("twitch:13")).toBe(false);

    const replacement = [{ id: "21", username: "Bob" }];
    expect(twitchMutedIds(replacement)).not.toBe(index);
    expect(twitchMutedIds(replacement).has("twitch:13")).toBe(false);
    expect(twitchMutedIds(replacement).has("twitch:21")).toBe(true);
    for (const missing of [undefined, null, []]) expect(twitchMutedIds(missing).size).toBe(0);
  });
});

describe("Twitch muted users in the chat window", () => {
  const ROOM = { id: "twitch:42", key: "twitch:42", platform: "twitch", broadcasterId: "42", username: "old", displayName: "Old", slug: "old" };
  const ALICE = { chatter_user_id: "13", chatter_user_login: "alice", chatter_user_name: "Alice" };
  const BOB = { chatter_user_id: "14", chatter_user_login: "bob", chatter_user_name: "Bob" };
  const T1 = "2026-01-01T00:00:01.000Z";
  const T2 = "2026-01-01T00:00:02.000Z";
  const T3 = "2026-01-01T00:00:03.000Z";
  const status = (account) => ({ configured: true, account, pending: false, sessionOnly: !!account });
  const settle = () => new Promise((done) => setTimeout(done));
  const cleanups = [];

  afterEach(() => {
    for (const stop of cleanups.splice(0)) stop();
    vi.unstubAllGlobals();
  });

  async function boot({ account = ACCOUNT, profile = new Map() } = {}) {
    const statuses = new Set();
    const events = new Set();
    const unmuteRequests = new Set();
    const bridge = {
      status: vi.fn(() => Promise.resolve(status(account))),
      onStatus: (callback) => (statuses.add(callback), () => statuses.delete(callback)),
      onEvent: (callback) => (events.add(callback), () => events.delete(callback)),
      onUnmuteRequest: (callback) => (unmuteRequests.add(callback), () => unmuteRequests.delete(callback)),
      publishMuted: vi.fn(async () => true),
      setRooms: vi.fn(async () => true),
      resolve: vi.fn(async () => null),
      badges: vi.fn(async () => ({})),
      chatSettings: vi.fn(async () => null),
      retry: vi.fn(async () => true),
      send: vi.fn(async () => ({ ok: false, reason: "forbidden" })),
      history: vi.fn(async () => ({ ok: false, reason: "disabled" })),
    };
    vi.stubGlobal("window", {
      app: { twitch: bridge },
      localStorage: {
        getItem: (key) => profile.get(key) ?? null,
        setItem: (key, value) => profile.set(key, value),
        removeItem: (key) => profile.delete(key),
      },
    });
    const store = createStore((set, get) => ({
      chatrooms: [ROOM],
      pairs: [],
      messages: {},
      mentions: {},
      draftMessages: new Map(),
      chatHistorySettings: { chatHistoryLength: 400 },
      currentChatroomId: null,
      splitPaneChatrooms: [],
      ...createTwitchSlice(set, get),
    }));
    const stop = startTwitch(store);
    cleanups.push(stop);
    await settle();
    const chat = (id, text, author, timestamp) =>
      events.forEach((callback) =>
        callback({
          kind: "notification",
          broadcasterId: "42",
          type: "channel.chat.message",
          event: { message_id: id, ...author, message: { text, fragments: [] } },
          timestamp,
        }),
      );
    return {
      bridge,
      stop,
      get: store.getState,
      chat,
      rows: () => (store.getState().messages[ROOM.id] || []).map((row) => row.id),
      login: (next) => statuses.forEach((callback) => callback(status(next))),
      request: (payload) => unmuteRequests.forEach((callback) => callback(payload)),
      replay: async (...rows) => {
        bridge.history.mockResolvedValue({
          ok: true,
          incomplete: false,
          truncated: false,
          events: rows.map(([id, author, timestamp]) => ({
            type: "channel.chat.message",
            event: { message_id: id, ...author, message: { text: id, fragments: [] } },
            timestamp,
          })),
        });
        events.forEach((callback) => callback({ kind: "history" }));
        await settle();
      },
    };
  }

  const published = (h) => h.bridge.publishMuted.mock.calls.at(-1)[0];

  it("publishes each mute with the name seen in chat and unmutes when Settings asks", async () => {
    const h = await boot();
    expect(h.bridge.publishMuted.mock.calls).toEqual([[{ accountId: "7", users: [] }]]);

    h.chat("a1", "hello", ALICE, T1);
    h.chat("b1", "hi", BOB, T1);
    h.get().muteTwitchUser("twitch:13");
    expect(h.rows()).toEqual(["b1"]);
    expect(published(h)).toEqual({ accountId: "7", users: [{ id: "13", username: "Alice" }] });

    h.get().muteTwitchUser("twitch:13");
    expect(h.bridge.publishMuted).toHaveBeenCalledTimes(2);

    h.chat("a2", "still muted", ALICE, T2);
    expect(h.rows()).toEqual(["b1"]);

    // Another account's request is not acted on; the right one is.
    h.request({ accountId: "8", userId: "13" });
    expect(h.bridge.publishMuted).toHaveBeenCalledTimes(2);
    h.request({ accountId: "7", userId: "13" });
    expect(published(h)).toEqual({ accountId: "7", users: [] });
    expect(h.rows()).toEqual(["b1"]);

    h.chat("a3", "back", ALICE, T3);
    expect(h.rows()).toEqual(["b1", "a3"]);
    // Answering a request for someone not muted still publishes, so main can finish the wait.
    h.request({ accountId: "7", userId: "13" });
    expect(h.bridge.publishMuted).toHaveBeenCalledTimes(4);
  });

  it("keeps rows hidden while muted hidden after an unmute, even when history replays them", async () => {
    const h = await boot();
    h.chat("seen-before", "hello", ALICE, T1);
    h.get().muteTwitchUser("twitch:13");
    h.chat("while-muted", "dropped", ALICE, T2);
    h.get().unmuteTwitchUser("twitch:13");

    await h.replay(["seen-before", ALICE, T1], ["while-muted", ALICE, T2], ["from-bob", BOB, T2]);
    expect(h.rows()).toEqual(["from-bob"]);

    h.chat("after", "visible", ALICE, T3);
    expect(h.rows()).toEqual(["from-bob", "after"]);
  });

  it("keeps mutes private to their own account, including across sign-out", async () => {
    const h = await boot();
    h.chat("a1", "hello", ALICE, T1);
    h.get().muteTwitchUser("twitch:13");
    h.bridge.publishMuted.mockClear();

    h.login(null);
    expect(h.get().twitchMutedUsers).toEqual([]);
    expect(h.bridge.publishMuted).not.toHaveBeenCalled();
    h.login(OTHER_ACCOUNT);
    expect(h.bridge.publishMuted.mock.calls).toEqual([[{ accountId: "8", users: [] }]]);

    h.chat("a2", "visible to the new account", ALICE, T2);
    expect(h.rows()).toEqual(["a2"]);
    h.login(ACCOUNT);
    h.chat("a3", "hidden from the original account", ALICE, T3);
    expect(h.rows()).toEqual([]);
    expect(published(h)).toEqual({ accountId: "7", users: [{ id: "13", username: "Alice" }] });
  });

  it("restores mutes ahead of live chat and history after a restart, and retains an unmute", async () => {
    const profile = new Map();
    const before = await boot({ profile });
    before.chat("a1", "mute from chat", ALICE, T1);
    before.get().muteTwitchUser("twitch:13");
    before.stop();

    const after = await boot({ profile });
    expect(published(after)).toEqual({ accountId: "7", users: [{ id: "13", username: "Alice" }] });
    after.chat("a2", "hidden immediately", ALICE, T2);
    await after.replay(["history-alice", ALICE, T1], ["history-bob", BOB, T1]);
    expect(after.rows()).toEqual(["history-bob"]);

    after.request({ accountId: "7", userId: "13" });
    after.stop();

    const unmuted = await boot({ profile });
    expect(published(unmuted)).toEqual({ accountId: "7", users: [] });
    unmuted.chat("a3", "visible after unmute and restart", ALICE, T3);
    expect(unmuted.rows()).toEqual(["a3"]);
  });

  it.each(["{invalid", '[null, {"id":"not-an-id","username":"Alice"}, {"id":"7","username":"viewer"}]'])(
    "does not block chat with a bad saved list (%s)",
    async (data) => {
      const h = await boot({ profile: new Map([["twitchMutedUsers:7", data]]) });
      expect(published(h)).toEqual({ accountId: "7", users: [] });
      h.chat("a1", "still visible", ALICE, T1);
      expect(h.rows()).toEqual(["a1"]);
    },
  );

  it("falls back to the id when no row shows who was muted", async () => {
    const h = await boot();
    h.get().muteTwitchUser("twitch:13");
    expect(published(h)).toEqual({ accountId: "7", users: [{ id: "13", username: "13" }] });
  });

  it("does nothing while signed out", async () => {
    const h = await boot({ account: null });
    h.get().muteTwitchUser("twitch:13");
    h.get().unmuteTwitchUser("twitch:13");
    expect(h.bridge.publishMuted).not.toHaveBeenCalled();
  });
});
