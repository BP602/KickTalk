import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";
import { readSavedLayout } from "../src/renderer/src/utils/splitPaneLayout";

let useChatStore;
let storage;
let manager;

const streamerData = (id, name) => ({ id: id * 10, user_id: id * 100, slug: name, user: { username: name } });
const legacyKick = (id, name, order, extra = {}) => ({
  id,
  username: name,
  displayName: name,
  slug: name,
  streamerData: streamerData(id, name),
  channel7TVEmotes: [],
  order,
  ...extra,
});
const keyed = (room) => ({ ...room, platform: "kick", key: `kick:${room.id}` });
const kickApi = (id, name) => ({ chatroom: { id }, user: { username: name }, slug: name });
const twitchApi = (id, name) => ({ id: String(id), login: name, displayName: name });

const SAME = legacyKick(42, "same", 0, { displayName: "My alias" });
const OTHER = legacyKick(7, "other", 1);
const V2_LAYOUT = JSON.stringify({ mainChatroomId: 42, keys: ["main", "split-7"], sizes: [60, 40] });
const v2Seed = () => ({
  chatrooms: JSON.stringify([SAME, OTHER]),
  chatrooms_version: "2",
  splitPaneChatrooms: JSON.stringify([7]),
  splitPaneLayout: V2_LAYOUT,
});

// Stands in for the Kick transport so the tests see exactly which rooms reach it.
const installManager = async () => {
  const { default: ConnectionManager } = await import("../utils/services/connectionManager");
  ConnectionManager.mockImplementation(function () {
    manager = this;
    this.chatrooms = new Map();
    this.initializeConnections = vi.fn(async (rooms) => {
      this.chatrooms = new Map(rooms.map((room) => [String(room.id), room]));
    });
    this.addChatroom = vi.fn(async (room) => {
      this.chatrooms.set(String(room.id), room);
    });
    this.removeChatroom = vi.fn(async (id) => {
      this.chatrooms.delete(String(id));
    });
    this.fetchChatroomEmotes = vi.fn();
    this.fetchInitialChatroomInfo = vi.fn();
    this.cleanup = vi.fn();
    this.getConnectionStatus = vi.fn(() => ({}));
    this.kickRealtime = { retry: vi.fn(), addChatroom: vi.fn() };
  });
};

const loadStore = async (seed = {}) => {
  vi.resetModules();
  manager = undefined;
  storage = new Map(Object.entries(seed));
  vi.stubGlobal("localStorage", {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  });
  await installManager();
  ({ default: useChatStore } = await import("../src/renderer/src/providers/ChatProvider.jsx"));
  return useChatStore;
};

const snapshot = () => Object.fromEntries(storage);
const savedRooms = () => JSON.parse(storage.get("chatrooms"));
const ids = (rooms) => rooms.map((room) => room.id);

const pairedSeed = () => ({
  chatrooms: JSON.stringify([
    keyed(SAME),
    {
      platform: "twitch",
      key: "twitch:42",
      id: "twitch:42",
      broadcasterId: "42",
      username: "same",
      displayName: "same",
      slug: "same",
      order: 1,
    },
  ]),
  chatrooms_version: "3",
  chatroomPairs: JSON.stringify([{ kickKey: "kick:42", twitchKey: "twitch:42", combined: true, target: "kick" }]),
});

beforeEach(() => {
  vi.stubGlobal("window", {
    location: { pathname: "/fixture.html" },
    app: {
      store: { get: vi.fn(async () => ({})) },
      logs: { add: vi.fn(), updateDeleted: vi.fn() },
      replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
      telemetry: { recordError: vi.fn() },
      kick: {
        getSelfInfo: vi.fn(async () => ({ id: 9, username: "viewer" })),
        sendMessage: vi.fn(),
        sendReply: vi.fn(),
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("storage migration", () => {
  it("migrates v2 Kick storage twice without changing rooms, layouts or pairs", async () => {
    await loadStore(v2Seed());
    const migrated = useChatStore.getState();
    expect(migrated.chatrooms).toEqual([keyed(SAME), keyed(OTHER)]);
    expect(migrated.splitPaneChatrooms).toEqual([7]);
    expect(migrated.pairs).toEqual([]);
    expect(storage.get("chatrooms_version")).toBe("3");
    expect(storage.get("splitPaneLayout")).toBe(V2_LAYOUT);
    expect(readSavedLayout()).toMatchObject({
      mainChatroomKey: "kick:42",
      keys: ["main", "split-kick:7"],
      sizes: [60, 40],
    });

    expect(migrated.addRooms({ kick: kickApi(42, "same"), twitch: twitchApi(42, "same") })).toEqual({ id: 42 });
    expect(useChatStore.getState().pairs).toEqual([
      { kickId: 42, twitchId: "twitch:42", combined: true, target: "kick" },
    ]);
    const afterFirst = snapshot();
    expect(JSON.parse(afterFirst.chatroomPairs)).toEqual([
      { kickKey: "kick:42", twitchKey: "twitch:42", combined: true, target: "kick" },
    ]);

    await loadStore(afterFirst);
    const second = useChatStore.getState();
    expect(ids(second.chatrooms)).toEqual([42, 7, "twitch:42"]);
    expect(second.chatrooms[0]).toEqual(keyed(SAME));
    expect(second.pairs).toEqual([{ kickId: 42, twitchId: "twitch:42", combined: true, target: "kick" }]);
    expect(second.splitPaneChatrooms).toEqual([7]);
    expect(snapshot()).toEqual(afterFirst);
    expect(readSavedLayout()).toMatchObject({ mainChatroomKey: "kick:42", keys: ["main", "split-kick:7"] });

    // The original v2 snapshot migrates to the same rooms every time.
    await loadStore(v2Seed());
    expect(useChatStore.getState().chatrooms).toEqual(migrated.chatrooms);
    expect(savedRooms()).toEqual(migrated.chatrooms);
  });

  it("leaves an already migrated Kick-only profile untouched and sends all of it to the Kick transport", async () => {
    const rooms = [keyed(SAME), keyed(OTHER)];
    const seed = { chatrooms: JSON.stringify(rooms), chatrooms_version: "3", splitPaneChatrooms: JSON.stringify([7]) };
    await loadStore(seed);
    const store = useChatStore.getState();
    expect(store.chatrooms).toEqual(rooms);
    expect(store.pairs).toEqual([]);
    expect(store.splitPaneChatrooms).toEqual([7]);
    expect(snapshot()).toEqual(seed);

    await store.initializeConnections();
    expect(manager.initializeConnections.mock.calls[0][0]).toEqual(rooms);

    store.removeChatroom(7);
    expect(manager.removeChatroom).toHaveBeenCalledExactlyOnceWith(7);
    expect(ids(savedRooms())).toEqual([42]);
    expect(storage.has("chatroomPairs")).toBe(false);
  });
});

describe("same ID and name on both platforms", () => {
  it("keeps the Kick and Twitch rooms and their rows independent", async () => {
    await loadStore(pairedSeed());
    const store = useChatStore.getState();
    expect(ids(store.chatrooms)).toEqual([42, "twitch:42"]);
    expect(store.chatrooms.map((room) => room.username)).toEqual(["same", "same"]);
    await store.initializeConnections();

    const event = {
      event: "App\\Events\\ChatMessageEvent",
      data: JSON.stringify({ id: "k1", type: "message", content: "hello", sender: { id: 1, username: "viewer" } }),
    };
    await store.handleKickMessage(42, event);
    const { messages } = useChatStore.getState();
    expect(messages[42].map((row) => row.id)).toEqual(["k1"]);
    expect(messages["twitch:42"]).toBeUndefined();
    expect(window.app.logs.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatroomId: 42 }));
  });
});

describe("closing and restoring a pair", () => {
  it("removes only the closed room, ends the pair, and restores it from the same identities", async () => {
    await loadStore(pairedSeed());
    const store = useChatStore.getState();
    await store.initializeConnections();
    store.setCurrentChatroom(42);
    store.addToSplitPane("twitch:42");
    store.saveDraftMessage(42, "kick draft");
    store.saveDraftMessage("twitch:42", "twitch draft");

    store.removeChatroom("twitch:42");
    let state = useChatStore.getState();
    expect(ids(state.chatrooms)).toEqual([42]);
    expect(state.pairs).toEqual([]);
    expect(state.splitPaneChatrooms).toEqual([]);
    expect([...state.draftMessages.keys()]).toEqual([42]);
    expect(manager.removeChatroom).not.toHaveBeenCalled();
    expect(JSON.parse(storage.get("chatroomPairs"))).toEqual([]);
    expect(ids(savedRooms())).toEqual([42]);

    // Restoring pairs the surviving Kick room again; it is not re-registered with the transport.
    expect(state.addRooms({ kick: kickApi(42, "same"), twitch: twitchApi(42, "same") })).toEqual({ id: 42 });
    state = useChatStore.getState();
    expect(ids(state.chatrooms)).toEqual([42, "twitch:42"]);
    expect(state.pairs).toEqual([{ kickId: 42, twitchId: "twitch:42", combined: true, target: "kick" }]);
    expect(JSON.parse(storage.get("chatroomPairs"))).toEqual([
      { kickKey: "kick:42", twitchKey: "twitch:42", combined: true, target: "kick" },
    ]);
    expect(manager.addChatroom).not.toHaveBeenCalled();

    // Closing the Kick half leaves the Twitch room as an ordinary tab and releases the Kick transport.
    state.removeChatroom(42);
    state = useChatStore.getState();
    expect(manager.removeChatroom).toHaveBeenCalledExactlyOnceWith(42);
    expect(ids(state.chatrooms)).toEqual(["twitch:42"]);
    expect(state.pairs).toEqual([]);

    expect(state.addRooms({ kick: kickApi(42, "same") })).toEqual({ id: 42 });
    expect(manager.addChatroom).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 42, platform: "kick" }));
    expect(manager.addChatroom.mock.calls[0][0].streamerData).toEqual(kickApi(42, "same"));
  });
});

describe("Twitch rooms and the Kick transport", () => {
  it("never reaches Kick startup, sends, initial loads, realtime handlers or logs", async () => {
    await loadStore(pairedSeed());
    const store = useChatStore.getState();
    const twitchRoom = store.chatrooms[1];
    await store.initializeConnections();
    expect(ids(manager.initializeConnections.mock.calls[0][0])).toEqual([42]);

    expect(await store.sendMessage("twitch:42", "hi")).toBe(false);
    expect(await store.sendReply("twitch:42", "hi", { original_message: { id: "x" } })).toBe(false);
    expect(window.app.kick.sendMessage).not.toHaveBeenCalled();
    expect(window.app.kick.sendReply).not.toHaveBeenCalled();

    store.addInitialChatroomMessages("twitch:42", [{ id: "old", metadata: "{}", sender: { id: 1, username: "u" } }]);
    store.addMessage("twitch:42", { id: "direct", type: "message", content: "x", sender: { id: 1 } });
    store.addMessage(42, { id: "tagged", platform: "twitch", type: "message", content: "x", sender: { id: 1 } });
    await store.handleKickMessage("twitch:42", {
      event: "App\\Events\\ChatMessageEvent",
      data: JSON.stringify({ id: "k1", type: "message", content: "x", sender: { id: 1, username: "u" } }),
    });
    store.handleKickConnection({ chatroomId: "twitch:42", state: "connected", attempt: 0 });
    store.handleStreamStatus("twitch:42", { livestream: { id: 1 } }, true);
    await store.retryKickConnection("twitch:42");
    store.registerKickRoom(twitchRoom);

    const state = useChatStore.getState();
    expect(state.messages).toEqual({});
    expect(state.kickConnectionStates).toEqual({});
    expect(state.chatrooms[1]).toBe(twitchRoom);
    expect(window.app.logs.add).not.toHaveBeenCalled();
    expect(window.app.replyLogs.add).not.toHaveBeenCalled();
    expect(manager.addChatroom).not.toHaveBeenCalled();
    expect(manager.fetchChatroomEmotes).not.toHaveBeenCalled();
    expect(manager.fetchInitialChatroomInfo).not.toHaveBeenCalled();
    expect(manager.kickRealtime.retry).not.toHaveBeenCalled();
    expect(manager.chatrooms.has("twitch:42")).toBe(false);
  });
});

describe("Twitch room names and moderation", () => {
  it("persists an explicit Twitch rename as a custom name and leaves Kick renames unmarked", async () => {
    await loadStore(pairedSeed());
    const store = useChatStore.getState();

    store.renameChatroom("twitch:42", "same");
    expect(useChatStore.getState().chatrooms[1].customDisplayName).toBeUndefined();

    store.renameChatroom("twitch:42", "Alias");
    const twitch = useChatStore.getState().chatrooms[1];
    expect(twitch).toMatchObject({ displayName: "Alias", customDisplayName: true });
    expect(savedRooms()[1]).toMatchObject({ id: "twitch:42", displayName: "Alias", customDisplayName: true });
    expect(savedRooms()[0]).toEqual(keyed(SAME));

    store.renameChatroom(42, "Kick alias");
    expect(useChatStore.getState().chatrooms[0]).toMatchObject({ id: 42, displayName: "Kick alias" });
    expect(useChatStore.getState().chatrooms[0]).not.toHaveProperty("customDisplayName");
    expect(savedRooms()[0]).not.toHaveProperty("customDisplayName");
    expect(useChatStore.getState().chatrooms[1]).toBe(twitch);
  });

  it("keeps a Twitch deletion away from Kick rows and logs", async () => {
    await loadStore(pairedSeed());
    const store = useChatStore.getState();
    store.addMessage(42, { id: "same-id", type: "message", content: "kick", sender: { id: 1, username: "u" } });
    const before = useChatStore.getState().messages;

    store.handleMessageDelete("twitch:42", "same-id");
    expect(useChatStore.getState().messages).toBe(before);
    expect(window.app.logs.updateDeleted).not.toHaveBeenCalled();
    expect(window.app.replyLogs.updateDeleted).not.toHaveBeenCalled();
  });
});
