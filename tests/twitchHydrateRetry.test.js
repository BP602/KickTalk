import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { createTwitchSlice, startTwitch } from "../src/renderer/src/providers/twitchSlice.js";

const ID = "twitch:42";
const ORIGIN = { id: ID, key: ID, platform: "twitch", broadcasterId: "42", username: "old", displayName: "Old", slug: "old" };
const ACCOUNT = { id: "7", login: "viewer" };
const T1 = "2026-01-01T00:00:01.000Z";
const NOTICE = "Twitch chat history is unavailable.";
const BADGES = { "vip/1": "https://example.test/vip" };
const SETS = [{ setInfo: { id: "global" }, emotes: [{ id: "e1", name: "Clap" }], type: "global" }];
const OFFLINE = new Error("offline");

const cleanups = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const historyPage = (id) => ({
  ok: true,
  incomplete: false,
  truncated: false,
  events: [
    {
      type: "channel.chat.message",
      event: {
        message_id: id,
        chatter_user_id: "13",
        chatter_user_login: "alice",
        chatter_user_name: "Alice",
        message: { text: "hi", fragments: [] },
      },
      timestamp: T1,
    },
  ],
});

// `window` is an EventTarget so the transport's `online` listener can be driven like the browser's.
async function boot({ rooms = [ORIGIN] } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(T1) + 1000);
  const statuses = new Set();
  const bridge = {
    status: vi.fn(async () => ({ configured: true, account: ACCOUNT, pending: false, sessionOnly: true })),
    onStatus(callback) {
      statuses.add(callback);
      return () => statuses.delete(callback);
    },
    onEvent: () => () => {},
    setRooms: vi.fn(async () => true),
    resolve: vi.fn(async () => null),
    badges: vi.fn(async () => BADGES),
    chatSettings: vi.fn(async () => null),
    retry: vi.fn(async () => true),
    history: vi.fn(async () => ({ ok: false, reason: "disabled" })),
    emotes: vi.fn(async () => []),
  };
  const result = vi.fn(async () => ({ emotes: SETS, failed: false }));
  const stv = {
    getChannelEmotesResult: result,
    getChannelEmotes: vi.fn(async (...args) => (await result(...args)).emotes),
  };
  const recordFailure = vi.fn(async () => true);
  const win = Object.assign(new EventTarget(), {
    app: { twitch: bridge, stv, telemetry: { recordTwitchHydrateFailure: recordFailure } },
  });
  vi.stubGlobal("window", win);
  const store = createStore((set, get) => ({
    chatrooms: rooms,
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
  await vi.advanceTimersByTimeAsync(0);
  return {
    store,
    bridge,
    stv: result,
    recordFailure,
    stop,
    get: store.getState,
    set: store.setState,
    elapse: (ms) => vi.advanceTimersByTimeAsync(ms),
    online: async () => {
      win.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    },
    signOut: async () => {
      for (const callback of statuses) callback({ configured: true, account: null, pending: false, sessionOnly: false });
      await vi.advanceTimersByTimeAsync(0);
    },
    rows: () => store.getState().messages[ID] || [],
    notices: () => (store.getState().messages[ID] || []).filter((row) => row.content === NOTICE),
  };
}

describe("Twitch hydrate retry", () => {
  it("loads badges, 7TV sets and room metadata that failed at hydrate after the 5 s retry, and only those", async () => {
    const h = await boot();
    expect(h.bridge.badges).toHaveBeenCalledTimes(1);
    h.bridge.resolve.mockRejectedValueOnce(OFFLINE).mockResolvedValueOnce({ id: "42", login: "renamed", displayName: "Renamed" });
    h.bridge.badges.mockRejectedValueOnce(OFFLINE);
    h.stv.mockRejectedValueOnce(OFFLINE);
    h.set({ twitchBadges: {}, twitchStvEmotes: {} });
    h.bridge.history.mockClear();
    h.bridge.resolve.mockClear();
    h.bridge.badges.mockClear();
    h.stv.mockClear();
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.get().twitchBadges[ID]).toBeUndefined();
    expect(h.get().twitchStvEmotes[ID]).toBeUndefined();

    await h.elapse(4_999);
    expect(h.bridge.badges).toHaveBeenCalledTimes(1);
    await h.elapse(1);
    expect(h.get().twitchBadges[ID]).toEqual(BADGES);
    expect(h.get().twitchStvEmotes[ID]).toBe(SETS);
    expect(h.get().chatrooms[0]).toMatchObject({ username: "renamed", displayName: "Renamed" });
    // Only what failed was asked for again; the default history outcome (not opted in) is never retried.
    expect(h.bridge.resolve).toHaveBeenCalledTimes(2);
    expect(h.bridge.history).toHaveBeenCalledTimes(1);
    expect(h.bridge.badges).toHaveBeenCalledTimes(2);
    expect(h.stv).toHaveBeenCalledTimes(2);
    await h.elapse(600_000);
    expect(h.bridge.badges).toHaveBeenCalledTimes(2);
  });

  it("retries only the failed part and backs off 5 s, 15 s, 45 s", async () => {
    const h = await boot();
    h.bridge.resolve.mockClear();
    h.bridge.badges.mockClear();
    h.stv.mockClear();
    h.bridge.badges.mockRejectedValue(OFFLINE);
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    for (const [delay, calls] of [[5_000, 2], [15_000, 3], [45_000, 4]]) {
      await h.elapse(delay - 1);
      expect(h.bridge.badges).toHaveBeenCalledTimes(calls - 1);
      await h.elapse(1);
      expect(h.bridge.badges).toHaveBeenCalledTimes(calls);
    }
    expect(h.bridge.resolve).toHaveBeenCalledTimes(1);
    expect(h.stv).toHaveBeenCalledTimes(1);
  });

  it("reports each failed attempt once, ends the ladder as exhausted, and sends only bounded codes", async () => {
    const h = await boot();
    h.bridge.badges.mockRejectedValue(Object.assign(new Error("token abc123 for viewer"), { code: "ECONNRESET" }));
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    for (const delay of [5_000, 15_000, 45_000, 120_000, 300_000]) await h.elapse(delay);
    await h.elapse(600_000);
    const payloads = h.recordFailure.mock.calls.map(([payload]) => payload);
    expect(payloads).toEqual(
      [1, 2, 3, 4, 5, 6].map((attempt) => ({
        broadcasterId: "42",
        part: "badges",
        attempt,
        exhausted: attempt === 6,
        errorType: "ECONNRESET",
      })),
    );
    expect(JSON.stringify(payloads)).not.toMatch(/token|abc123|viewer|twitch:/);
  });

  it("reports main's code from an Electron invoke rejection, which carries it only in the message", async () => {
    const h = await boot();
    h.bridge.badges.mockRejectedValue(new Error("Error invoking remote method 'twitch:badges': Error: rate_limited"));
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.recordFailure.mock.calls.map(([p]) => [p.part, p.errorType])).toEqual([["badges", "rate_limited"]]);
  });

  it("numbers parts that fail in the same round alike and codes rejections without a code as other", async () => {
    const h = await boot();
    h.bridge.badges.mockRejectedValue(new Error("no code"));
    h.stv.mockRejectedValue(new Error("no code"));
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.recordFailure.mock.calls.map(([p]) => [p.part, p.attempt, p.exhausted, p.errorType]).sort()).toEqual([
      ["badges", 1, false, "other"],
      ["stv", 1, false, "other"],
    ]);
    h.recordFailure.mockClear();
    await h.elapse(5_000);
    expect(h.recordFailure.mock.calls.map(([p]) => [p.part, p.attempt]).sort()).toEqual([["badges", 2], ["stv", 2]]);
  });

  it("reports a failed history result by its reason but not an expected outcome, and survives a failing telemetry call", async () => {
    const h = await boot();
    h.recordFailure.mockRejectedValue(new Error("ipc down"));
    h.bridge.history.mockResolvedValueOnce({ ok: false, reason: "disabled" });
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.recordFailure).not.toHaveBeenCalled();
    h.bridge.history.mockResolvedValueOnce({ ok: false, reason: "twitch_failed" });
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.recordFailure.mock.calls.map(([p]) => [p.part, p.errorType])).toEqual([["history", "twitch_failed"]]);
    h.recordFailure.mockImplementation(() => {
      throw new Error("sync");
    });
    h.bridge.history.mockRejectedValueOnce(OFFLINE);
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.notices()).toHaveLength(1);
  });

  it("treats a partial 7TV result as failed: seeds an empty room, retries, and never replaces sets that worked", async () => {
    const h = await boot();
    const partial = [{ type: "global", emotes: [{ id: "g", name: "Global" }] }];
    h.stv.mockClear();
    h.stv.mockResolvedValueOnce({ emotes: partial, failed: true }).mockResolvedValueOnce({ emotes: SETS, failed: false });
    h.set({ twitchStvEmotes: {} });
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.get().twitchStvEmotes[ID]).toBe(partial);
    await h.elapse(5_000);
    expect(h.stv).toHaveBeenCalledTimes(2);
    expect(h.get().twitchStvEmotes[ID]).toBe(SETS);

    h.set({ twitchStvEmotes: { [ID]: SETS } });
    h.stv.mockResolvedValueOnce({ emotes: partial, failed: true });
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.get().twitchStvEmotes[ID]).toBe(SETS);
  });

  it("does not let a retried 7TV response overwrite sets that changed while it was out", async () => {
    const h = await boot();
    h.stv.mockClear();
    h.stv.mockResolvedValueOnce({ emotes: [], failed: true });
    h.set({ twitchStvEmotes: {} });
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    let release;
    h.stv.mockReturnValueOnce(new Promise((done) => (release = done)));
    await h.elapse(5_000);
    expect(h.stv).toHaveBeenCalledTimes(2);
    const live = [{ type: "channel", emotes: [{ id: "l", name: "Live" }] }];
    h.set({ twitchStvEmotes: { [ID]: live } });
    release({ emotes: SETS, failed: false });
    await h.elapse(0);
    expect(h.get().twitchStvEmotes[ID]).toBe(live);
  });

  it("loads history that failed on retry, keeping a single notice that is removed on success", async () => {
    const h = await boot({ rooms: [] });
    h.bridge.history.mockRejectedValueOnce(OFFLINE);
    h.set({ chatrooms: [ORIGIN] });
    await h.elapse(0);
    expect(h.bridge.history).toHaveBeenCalledTimes(1);
    expect(h.notices()).toHaveLength(1);
    const notice = h.notices()[0].id;

    h.bridge.history.mockResolvedValueOnce({ ok: false, reason: "twitch_failed" });
    await h.elapse(5_000);
    expect(h.bridge.history).toHaveBeenCalledTimes(2);
    expect(h.notices().map(({ id }) => id)).toEqual([notice]);

    h.bridge.history.mockRejectedValueOnce(OFFLINE);
    await h.elapse(15_000);
    expect(h.bridge.history).toHaveBeenCalledTimes(3);
    expect(h.notices().map(({ id }) => id)).toEqual([notice]);

    h.bridge.history.mockResolvedValueOnce(historyPage("h1"));
    await h.elapse(45_000);
    expect(h.bridge.history).toHaveBeenCalledTimes(4);
    expect(h.rows().map(({ id }) => id)).toEqual(["h1"]);
    await h.elapse(600_000);
    expect(h.bridge.history).toHaveBeenCalledTimes(4);
  });

  it("does not retry history that is off, signed out or closed", async () => {
    const h = await boot();
    for (const reason of ["disabled", "unauthenticated", "room_closed", "account_changed"]) {
      h.bridge.history.mockClear();
      h.bridge.history.mockResolvedValue({ ok: false, reason });
      await h.get().retryTwitchConnection(ID);
      await h.elapse(600_000);
      await h.online();
      expect(h.bridge.history).toHaveBeenCalledTimes(1);
    }
    expect(h.notices()).toEqual([]);
  });

  it("retries a given-up part on `online` and restarts the backoff", async () => {
    const h = await boot();
    h.bridge.resolve.mockClear();
    h.bridge.badges.mockClear();
    h.bridge.badges.mockRejectedValue(OFFLINE);
    await h.get().retryTwitchConnection(ID);
    await h.elapse(485_000);
    expect(h.bridge.badges).toHaveBeenCalledTimes(6);
    await h.elapse(3_600_000);
    expect(h.bridge.badges).toHaveBeenCalledTimes(6);

    await h.online();
    expect(h.bridge.badges).toHaveBeenCalledTimes(7);
    // Still offline: the backoff starts again at 5 s.
    await h.elapse(4_999);
    expect(h.bridge.badges).toHaveBeenCalledTimes(7);
    h.bridge.badges.mockResolvedValue(BADGES);
    await h.elapse(1);
    expect(h.bridge.badges).toHaveBeenCalledTimes(8);
    expect(h.get().twitchBadges[ID]).toEqual(BADGES);
    expect(h.bridge.resolve).toHaveBeenCalledTimes(1);
    await h.online();
    expect(h.bridge.badges).toHaveBeenCalledTimes(8);
  });

  it("retries pending parts on `online` immediately and cancels their waiting timer", async () => {
    const h = await boot();
    h.bridge.badges.mockClear();
    h.bridge.badges.mockRejectedValue(OFFLINE);
    await h.get().retryTwitchConnection(ID);
    await h.elapse(1_000);
    expect(h.bridge.badges).toHaveBeenCalledTimes(1);
    await h.online();
    expect(h.bridge.badges).toHaveBeenCalledTimes(2);
    // The 5 s timer from the first failure is gone; the next attempt is 5 s after the `online` retry.
    await h.elapse(4_500);
    expect(h.bridge.badges).toHaveBeenCalledTimes(2);
    await h.elapse(500);
    expect(h.bridge.badges).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["the room is removed", (h) => h.set({ chatrooms: [] })],
    ["the transport stops", (h) => h.stop()],
    ["the account signs out", (h) => h.signOut()],
    ["the room is hydrated again", async (h) => {
      h.bridge.badges.mockResolvedValue(BADGES);
      h.stv.mockResolvedValue({ emotes: SETS, failed: false });
      h.bridge.history.mockResolvedValue(historyPage("again"));
      await h.get().retryTwitchConnection(ID);
    }],
  ])("stops retrying when %s", async (_name, act) => {
    const h = await boot();
    h.bridge.badges.mockClear();
    h.stv.mockClear();
    h.bridge.history.mockClear();
    h.bridge.badges.mockRejectedValue(OFFLINE);
    h.stv.mockRejectedValue(OFFLINE);
    h.bridge.history.mockRejectedValue(OFFLINE);
    await h.get().retryTwitchConnection(ID);
    await h.elapse(0);
    expect(h.bridge.badges).toHaveBeenCalledTimes(1);
    await act(h);
    await h.elapse(0);
    const calls = [h.bridge.badges, h.stv, h.bridge.history].map((fn) => fn.mock.calls.length);
    await h.elapse(600_000);
    await h.online();
    expect([h.bridge.badges, h.stv, h.bridge.history].map((fn) => fn.mock.calls.length)).toEqual(calls);
  });
});
