import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { createTwitchSlice, startTwitch } from "../src/renderer/src/providers/twitchSlice.js";

const ACCOUNT = { id: "7", login: "viewer" };
const OTHER = { id: "8", login: "other" };
const room = (id) => ({
  id: `twitch:${id}`, key: `twitch:${id}`, platform: "twitch", broadcasterId: id,
  username: "chan", displayName: "Chan", slug: "chan",
});

const cleanups = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.unstubAllGlobals();
});

const flush = async (ticks = 80) => { for (let i = 0; i < ticks; i++) await Promise.resolve(); };
// Ten rooms at a time, each with one history and one settings request.
const BOUND = 10;
const FULL = BOUND * 2;
const idsFrom = (first, count) => Array.from({ length: count }, (_, index) => first + index);

// Gated bridge: every history/chatSettings call records its start and waits for release.
function gated() {
  const pending = [];
  let inflight = 0;
  let peak = 0;
  const track = (kind, id, value) => {
    inflight++;
    peak = Math.max(peak, inflight);
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    pending.push({ kind, id, release: (v) => { inflight--; release(v); } });
    return promise.then(() => value);
  };
  return {
    pending,
    get inflight() { return inflight; },
    get peak() { return peak; },
    history: (query) => track("history", query.broadcasterId, { ok: true, events: [], incomplete: false, truncated: false }),
    chatSettings: (id) => track("chatSettings", id, { slow_mode: false }),
    releaseAll() {
      const all = pending.splice(0);
      for (const entry of all) entry.release();
    },
  };
}

async function boot({ ids = idsFrom(101, 30), current = "twitch:106", splits = ["twitch:102"] } = {}) {
  const statuses = new Set();
  const events = new Set();
  const gate = gated();
  const bridge = {
    status: async () => ({ configured: true, account: ACCOUNT, pending: false, sessionOnly: true }),
    onStatus: (cb) => { statuses.add(cb); return () => statuses.delete(cb); },
    onEvent: (cb) => { events.add(cb); return () => events.delete(cb); },
    setRooms: vi.fn(async () => true),
    resolve: async () => null,
    badges: async () => ({}),
    emotes: async () => [],
    retry: async () => true,
    history: vi.fn(async () => ({ ok: false, reason: "disabled" })),
    chatSettings: vi.fn(async () => null),
  };
  const stv = { getChannelEmotesResult: async () => ({ emotes: [], failed: false }) };
  globalThis.window = {
    app: { twitch: bridge, stv, store: { get: async () => ({ recentMessages: true }), onUpdate: () => () => {} } },
  };
  const store = createStore((set, get) => ({
    chatrooms: ids.map(room),
    pairs: [],
    messages: {},
    mentions: {},
    draftMessages: new Map(),
    chatHistorySettings: { chatHistoryLength: 400 },
    currentChatroomId: current,
    splitPaneChatrooms: splits,
    ...createTwitchSlice(set, get),
  }));
  const stop = startTwitch(store);
  cleanups.push(stop);
  await flush();
  // Swap in the gated bridges for recovery traffic, and drop hydrate noise.
  bridge.history = vi.fn((query) => gate.history(query));
  bridge.chatSettings = vi.fn((id) => gate.chatSettings(id));
  const publish = (payload) => { for (const cb of events) cb(payload); };
  const reconnect = (id) => {
    publish({ kind: "state", broadcasterId: id, state: "reconnecting", gap: true });
    publish({ kind: "state", broadcasterId: id, state: "connected" });
  };
  const connect = (id, from = "connecting") => {
    publish({ kind: "state", broadcasterId: id, state: from });
    publish({ kind: "state", broadcasterId: id, state: "connected" });
  };
  const login = (account) => { for (const cb of statuses) cb({ configured: true, account, pending: false, sessionOnly: !!account }); };
  const gapHistory = () => bridge.history.mock.calls.filter(([query]) => "after" in query).map(([query]) => query.broadcasterId);
  return { store, bridge, gate, ids, reconnect, connect, login, gapHistory, get: store.getState, set: store.setState };
}

describe("Twitch reconnect recovery queue", () => {
  it("bounds recovery to ten rooms at a time and restores every room once", async () => {
    const h = await boot();
    for (const id of h.ids) h.reconnect(id);
    expect(h.gate.pending).toHaveLength(FULL);
    expect(h.gate.inflight).toBe(FULL);
    expect(h.gate.peak).toBe(FULL);
    expect(new Set(h.gate.pending.map((entry) => entry.id))).toEqual(new Set(idsFrom(101, BOUND)));
    // Three batches of ten: each release starts the next batch and never exceeds the bound.
    for (let batch = 0; batch < 2; batch++) {
      h.gate.releaseAll();
      await flush();
      expect(h.gate.pending).toHaveLength(FULL);
      expect(h.gate.inflight).toBe(FULL);
    }
    h.gate.releaseAll();
    await flush();
    expect(h.gate.pending).toHaveLength(0);
    expect(h.gate.peak).toBe(FULL);
    expect(h.gate.inflight).toBe(0);
    expect(h.gapHistory().map(String).sort()).toEqual([...h.ids].map(String).sort());
    expect(new Set(h.bridge.chatSettings.mock.calls.map(([id]) => String(id)))).toEqual(new Set(h.ids.map(String)));
  });

  it("loads only chat settings on a connect that missed nothing", async () => {
    const h = await boot({ ids: [501], current: "twitch:501", splits: [] });
    h.connect(501);
    await flush();
    expect(h.bridge.chatSettings).toHaveBeenCalledOnce();
    expect(h.bridge.history).not.toHaveBeenCalled();
  });

  it("keeps a queued room's missed messages when it connects again without a new gap", async () => {
    const h = await boot({ ids: idsFrom(601, 11), current: "twitch:601", splits: [] });
    for (const id of h.ids) h.reconnect(id);
    h.connect(611, "reconnecting");
    h.gate.releaseAll();
    await flush();
    h.gate.releaseAll();
    await flush();
    expect(h.gapHistory().map(String)).toContain("611");
  });

  it("starts visible rooms before queued ones when a slot frees", async () => {
    const h = await boot({ ids: idsFrom(201, 14), current: "twitch:214", splits: [] });
    for (const id of idsFrom(201, 13)) h.reconnect(id);
    expect(h.gate.pending).toHaveLength(FULL);
    // The visible room queues behind 211-213, then one batch frees.
    h.reconnect(214);
    expect(h.gate.pending).toHaveLength(FULL);
    expect(h.gate.pending.map((entry) => String(entry.id))).not.toContain("214");
    h.gate.releaseAll();
    await flush();
    // Visible first: 214 is the first room in the next batch.
    expect(h.gate.pending[0].id).toBe(214);
    h.gate.releaseAll();
    await flush();
    h.gate.releaseAll();
    await flush();
    expect(h.gate.pending).toHaveLength(0);
    expect(h.gapHistory().map(String).sort()).toEqual(idsFrom(201, 14).map(String));
  });

  it("drops a queued room that was removed and restores a re-queued room only once", async () => {
    const h = await boot({ ids: idsFrom(301, 12), current: "twitch:301", splits: [] });
    for (const id of h.ids) h.reconnect(id);
    expect(h.gate.pending).toHaveLength(FULL);
    // 311 and 312 are queued. Remove 311; reconnect 312 twice while it is still queued.
    h.set({ chatrooms: h.store.getState().chatrooms.filter((entry) => entry.id !== "twitch:311") });
    h.reconnect(312);
    h.reconnect(312);
    h.gate.releaseAll();
    await flush();
    expect(h.gate.pending).toHaveLength(2);
    expect(h.gate.pending.map((entry) => entry.id)).toEqual([312, 312]);
    h.gate.releaseAll();
    await flush();
    expect(h.gate.pending).toHaveLength(0);
    expect(h.gapHistory().map(String).sort()).toEqual([...idsFrom(301, 10), 312].map(String));
  });

  it("clears queued restores on account switch; queued rooms never restore for the old account", async () => {
    const h = await boot({ ids: idsFrom(401, 12), current: "twitch:401", splits: [] });
    for (const id of h.ids) h.reconnect(id);
    expect(h.gate.pending).toHaveLength(FULL);
    const before = h.gapHistory().length;
    h.login(null);
    h.login(OTHER);
    await flush();
    // The ten in-flight restores are still gated; the two queued ones (411, 412)
    // never started. The new account's hydrate uses the same gated bridge, so its
    // history calls are ungapped (no `after`) and must not count as restores.
    expect(h.gate.pending).toHaveLength(FULL + 12);
    expect(h.gapHistory()).toHaveLength(before);
    expect(h.gapHistory().map(String)).not.toContain("411");
    expect(h.gapHistory().map(String)).not.toContain("412");
    h.gate.releaseAll();
    await flush();
    expect(h.gate.pending).toHaveLength(0);
    expect(h.gapHistory()).toHaveLength(before);
  });
});
