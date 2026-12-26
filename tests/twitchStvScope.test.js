import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { createTwitchSlice, startTwitch } from "../src/renderer/src/providers/twitchSlice.js";

const ACCOUNT = { id: "7", login: "viewer" };
const OTHER = { id: "8", login: "other" };
const room = (id) => ({
  id: `twitch:${id}`, key: `twitch:${id}`, platform: "twitch", broadcasterId: id,
  username: "chan", displayName: "Chan", slug: "chan",
});
const SETS = [{ setInfo: { id: "global" }, emotes: [], type: "global" }];

const cleanups = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.unstubAllGlobals();
});

const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await Promise.resolve(); };

async function boot({ ids = [101, 102, 103] } = {}) {
  const statuses = new Set();
  const events = new Set();
  const stv = {
    getChannelEmotesResult: vi.fn(async () => ({ emotes: SETS, failed: false })),
    begin7tvGlobalEmoteScope: vi.fn((() => { let n = 0; return () => ++n; })()),
    end7tvGlobalEmoteScope: vi.fn(),
  };
  const bridge = {
    status: async () => ({ configured: true, account: ACCOUNT, pending: false, sessionOnly: true }),
    onStatus: (cb) => { statuses.add(cb); return () => statuses.delete(cb); },
    onEvent: (cb) => { events.add(cb); return () => events.delete(cb); },
    setRooms: vi.fn(async () => true),
    resolve: async () => null,
    badges: async () => ({}),
    emotes: async () => [],
    retry: async () => true,
    history: async () => ({ ok: false, reason: "disabled" }),
    chatSettings: async () => null,
  };
  globalThis.window = { app: { twitch: bridge, stv, store: { get: async () => ({ recentMessages: false }), onUpdate: () => () => {} } } };
  const store = createStore((set, get) => ({
    chatrooms: ids.map(room),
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
  await flush();
  const login = (account) => { for (const cb of statuses) cb({ configured: true, account, pending: false, sessionOnly: !!account }); };
  return { store, bridge, stv, login, get: store.getState, set: store.setState };
}

describe("Twitch 7TV global scope", () => {
  it("hydrates every room through one scope opened on sign-in and closed on sign-out", async () => {
    const h = await boot();
    expect(h.stv.begin7tvGlobalEmoteScope).toHaveBeenCalledTimes(1);
    expect(h.stv.getChannelEmotesResult.mock.calls.map(([, , scope]) => scope)).toEqual([1, 1, 1]);
    expect(h.stv.getChannelEmotesResult.mock.calls.map(([id, platform]) => [id, platform])).toEqual([
      [101, "twitch"], [102, "twitch"], [103, "twitch"],
    ]);
    for (const id of [101, 102, 103]) expect(h.get().twitchStvEmotes[`twitch:${id}`]).toBe(SETS);

    h.login(null);
    expect(h.stv.end7tvGlobalEmoteScope).toHaveBeenCalledTimes(1);
    expect(h.stv.end7tvGlobalEmoteScope).toHaveBeenCalledWith(1);
  });

  it("opens a fresh scope on account switch and never reuses the previous account's", async () => {
    const h = await boot();
    h.login(null);
    h.login(OTHER);
    await flush();
    expect(h.stv.begin7tvGlobalEmoteScope).toHaveBeenCalledTimes(2);
    expect(h.stv.end7tvGlobalEmoteScope).toHaveBeenCalledTimes(1);
    expect(h.stv.end7tvGlobalEmoteScope).toHaveBeenCalledWith(1);
    expect(h.stv.getChannelEmotesResult.mock.calls.slice(-3).map(([, , scope]) => scope)).toEqual([2, 2, 2]);
  });

  it("keeps a manual 7TV refresh unscoped so it fetches fresh sets", async () => {
    const h = await boot({ ids: [101] });
    await flush();
    const fresh = [{ setInfo: { id: "global-fresh" }, emotes: [], type: "global" }];
    h.stv.getChannelEmotesResult.mockResolvedValueOnce({ emotes: fresh, failed: false });
    await h.get().refreshTwitchEmotes("twitch:101", "7tv");
    expect(h.stv.getChannelEmotesResult).toHaveBeenLastCalledWith(101, "twitch");
    expect(h.get().twitchStvEmotes["twitch:101"]).toBe(fresh);
    expect(h.stv.begin7tvGlobalEmoteScope).toHaveBeenCalledTimes(1);
  });

  it("works without the scope bridge, loading each room directly", async () => {
    const h = await boot({ ids: [101, 102] });
    delete h.stv.begin7tvGlobalEmoteScope;
    delete h.stv.end7tvGlobalEmoteScope;
    h.login(null);
    h.login(ACCOUNT);
    await flush();
    expect(h.stv.getChannelEmotesResult.mock.calls.slice(-2).map(([, , scope]) => scope)).toEqual([undefined, undefined]);
  });
});
