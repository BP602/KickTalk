import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";
import { readSavedLayout } from "../src/renderer/src/utils/splitPaneLayout";
import { expandStoredRoom } from "../src/renderer/src/providers/chatroomStorage.js";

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
    this.syncTwitchStvRooms = vi.fn();
    this.fetchChatroomEmotes = vi.fn();
    this.fetchInitialChatroomInfo = vi.fn();
    this.refreshRoomInfoOnConnect = vi.fn();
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
const expandedSavedRooms = () => savedRooms().map((room) => expandStoredRoom(room));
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

describe("personal 7TV sets in main chat", () => {
  const personalSet = (id, ...names) => ({
    type: "personal",
    setInfo: { id },
    emotes: names.map((name) => ({ id: name, name })),
  });
  const names = () => useChatStore.getState().personalEmoteSets.flatMap(({ emotes }) => emotes.map(({ name }) => name));
  let publish;

  beforeEach(() => {
    vi.useFakeTimers();
    const app = window.app;
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { pathname: "/index.html" }, app }));
  });

  afterEach(() => {
    window.dispatchEvent(new Event("beforeunload"));
    vi.useRealTimers();
  });

  const setBridge = (initial) => {
    window.app.auth = {
      onPersonalEmoteSets: (callback) => {
        publish = callback;
        callback(initial);
        return () => { publish = undefined; };
      },
    };
  };

  it("uses validated updates instead of a stale disk snapshot and retains realtime updates between publications", async () => {
    setBridge([]);
    await loadStore({ stvPersonalEmoteSets: JSON.stringify([personalSet("other", "OtherAccount")]) });
    expect(names()).toEqual([]);

    publish([personalSet("own", "Initial")]);
    expect(names()).toEqual(["Initial"]);
    useChatStore.getState().handleStvMessage({
      type: "emote_set.update",
      body: { id: "own", pulled: ["Initial"], pushed: [{ value: { id: "socket", name: "Socket" } }] },
      chatroomIds: [],
      isPersonalEmoteSet: true,
    });
    expect(names()).toEqual(["Socket"]);
    expect(JSON.parse(storage.get("stvPersonalEmoteSets"))[0].emotes[0].name).toBe("Socket");

    publish([personalSet("new", "NewSet")]);
    expect(names()).toEqual(["NewSet"]);
    publish([]);
    expect(names()).toEqual([]);
  });

  it.each([
    ["validated", { stvPersonalEmoteSetsKickAccountId: "9" }, ["Own"]],
    ["unvalidated", {}, []],
  ])("starts a reply thread from saved personal sets only when validated (%s)", async (_name, owner, expected) => {
    window.location.pathname = "/renderer/replyThread.html";
    await loadStore({
      ...owner,
      stvPersonalEmoteSets: JSON.stringify([personalSet("own", "Own")]),
    });
    expect(names()).toEqual(expected);
  });

  it("starts with the current validated snapshot if it subscribes late", async () => {
    setBridge([personalSet("own", "AlreadyLoaded")]);
    await loadStore();
    expect(names()).toEqual(["AlreadyLoaded"]);
  });
});

describe("storage migration", () => {
  it("migrates v2 Kick storage twice without changing rooms, layouts or pairs", async () => {
    await loadStore(v2Seed());
    const migrated = useChatStore.getState();
    expect(migrated.chatrooms).toEqual([keyed(SAME), keyed(OTHER)]);
    expect(migrated.splitPaneChatrooms).toEqual([7]);
    expect(migrated.pairs).toEqual([]);
    expect(storage.get("chatrooms_version")).toBe("4");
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
    expect(expandedSavedRooms()).toEqual(migrated.chatrooms);
  });

  it("migrates a v3 Kick-only profile once, leaves later starts untouched, and sends all of it to the Kick transport", async () => {
    const rooms = [keyed(SAME), keyed(OTHER)];
    const seed = { chatrooms: JSON.stringify(rooms), chatrooms_version: "3", splitPaneChatrooms: JSON.stringify([7]) };
    await loadStore(seed);
    const store = useChatStore.getState();
    expect(store.chatrooms).toEqual(rooms);
    expect(store.pairs).toEqual([]);
    expect(store.splitPaneChatrooms).toEqual([7]);
    expect(storage.get("chatrooms_version")).toBe("4");
    expect(savedRooms().every((room) => !Object.prototype.hasOwnProperty.call(room, "channel7TVEmotes"))).toBe(true);
    expect(expandedSavedRooms()).toEqual(rooms);
    const migrated = snapshot();

    await loadStore(migrated);
    expect(useChatStore.getState().chatrooms).toEqual(rooms);
    expect(snapshot()).toEqual(migrated);

    const reloaded = useChatStore.getState();
    await reloaded.initializeConnections();
    expect(manager.initializeConnections.mock.calls[0][0]).toEqual(rooms);

    reloaded.removeChatroom(7);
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

describe("room events in paired chats", () => {
  const setId = "shared-emote-set";
  const channelSet = (emotes) => ({ type: "channel", setInfo: { id: setId, name: "Fixture Set" }, emotes });
  const globalSet = { type: "global", setInfo: { id: "global-set" }, emotes: [{ id: "global", name: "FixtureGlobal" }] };

  it("clears the Kick half's messages and mentions without disturbing its Twitch half or another Kick room", async () => {
    await loadStore(pairedSeed());
    const twitchRows = [{ id: "twitch-line", isRead: true }];
    const otherRows = [{ id: "other-line" }];
    const twitchMentions = [{ id: "twitch-ping" }];
    const otherMentions = [{ id: "other-ping" }];
    useChatStore.setState((state) => ({
      chatrooms: [...state.chatrooms, keyed(OTHER)],
      messages: { 42: [{ id: "old-kick-line" }], 7: otherRows, "twitch:42": twitchRows },
      mentions: { 42: [{ id: "old-kick-ping" }], 7: otherMentions, "twitch:42": twitchMentions },
    }));

    await useChatStore.getState().handleKickMessage(42, {
      event: "App\\Events\\ChatroomClearEvent",
      data: "{}",
    });

    const { messages, mentions } = useChatStore.getState();
    expect(messages[42]).toEqual([expect.objectContaining({
      type: "system", content: "Chat was cleared by a moderator",
    })]);
    expect(messages["twitch:42"]).toBe(twitchRows);
    expect(messages[7]).toBe(otherRows);
    expect(mentions).not.toHaveProperty("42");
    expect(mentions["twitch:42"]).toBe(twitchMentions);
    expect(mentions[7]).toBe(otherMentions);
  });

  it.each([true, false])("updates both sets, with exactly one announcement per pane (combined=%s)", async (combined) => {
    await loadStore(pairedSeed());
    await useChatStore.getState().initializeConnections();
    const startingEmotes = [{ id: "to-remove", name: "Gone" }, { id: "to-rename", name: "Before" }];
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) => room.id === 42
        ? { ...room, channel7TVEmotes: [channelSet(startingEmotes)] }
        : room),
      pairs: state.pairs.map((pair) => ({ ...pair, combined })),
      twitchStvEmotes: { "twitch:42": [globalSet, channelSet(startingEmotes)] },
    }));
    const stv = manager.initializeConnections.mock.calls[0][1].onStvMessage;
    const dispatch = (body) => stv({ detail: {
      type: "emote_set.update", chatroomIds: ["twitch:42", 42], isPersonalEmoteSet: false,
      body: { id: setId, actor: { display_name: "Editor" }, ...body },
    } });
    const first = {
      pushed: [{ value: { id: "new", name: "Fresh", flags: 1 } }],
      pulled: ["to-remove"],
      updated: [{ old_value: { id: "to-rename", name: "Before" }, value: { id: "to-rename", name: "After" } }],
    };
    dispatch(first);
    dispatch(first);

    let state = useChatStore.getState();
    const names = (set) => set.emotes.map(({ name }) => name);
    expect(names(state.chatrooms[0].channel7TVEmotes[0])).toEqual(["After", "Fresh"]);
    expect(names(expandedSavedRooms()[0].channel7TVEmotes[0])).toEqual(["After", "Fresh"]);
    expect(state.twitchStvEmotes["twitch:42"][0]).toBe(globalSet);
    expect(names(state.twitchStvEmotes["twitch:42"][1])).toEqual(["After", "Fresh"]);
    expect(state.twitchStvEmotes["twitch:42"][1].emotes[1].flags).toBe(1);
    expect(state.messages[42]).toEqual([expect.objectContaining({ type: "stvEmoteSetUpdate" })]);
    if (combined) {
      expect(state.messages["twitch:42"]).toBeUndefined();
    } else {
      expect(state.messages["twitch:42"]).toEqual([expect.objectContaining({
        platform: "twitch", type: "system", content: "7TV: Editor added Fresh; removed Gone; renamed Before → After",
      })]);
    }

    // An immediate but different event for this same set is not a replay.
    dispatch({ pulled: ["new"] });
    state = useChatStore.getState();
    expect(names(state.chatrooms[0].channel7TVEmotes[0])).toEqual(["After"]);
    expect(names(state.twitchStvEmotes["twitch:42"][1])).toEqual(["After"]);
    expect(state.messages[42]).toHaveLength(2);
    expect(state.messages["twitch:42"]?.length ?? 0).toBe(combined ? 0 : 2);
  });

  it("registers cosmetics before Twitch emote hydration and releases both on room removal", async () => {
    const seed = pairedSeed();
    seed.chatrooms = JSON.stringify(JSON.parse(seed.chatrooms).slice(1));
    await loadStore(seed);
    await useChatStore.getState().initializeConnections();

    expect(manager.initializeConnections.mock.calls[0][0]).toEqual([]);
    expect(manager.syncTwitchStvRooms).toHaveBeenLastCalledWith(new Map([
      ["twitch:42", { broadcasterId: "42", setId: "0" }],
    ]));
    useChatStore.setState({ twitchStvEmotes: { "twitch:42": [channelSet([])] } });
    expect(manager.syncTwitchStvRooms).toHaveBeenLastCalledWith(new Map([
      ["twitch:42", { broadcasterId: "42", setId }],
    ]));
    useChatStore.getState().removeChatroom("twitch:42");
    expect(manager.syncTwitchStvRooms).toHaveBeenLastCalledWith(new Map());
    expect(manager.removeChatroom).not.toHaveBeenCalled();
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
    expect(expandedSavedRooms()[0]).toEqual(keyed(SAME));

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
