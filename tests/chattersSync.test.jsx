import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import ChattersButton from "../src/renderer/src/components/Chat/ChattersButton";
import Chatters from "../src/renderer/src/components/Dialogs/Chatters";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import {
  applyChattersUpdate,
  chattersOpenPayload,
  chattersUpdatePayload,
  commitChattersUpdate,
  createChattersSession,
} from "../src/main/services/chattersPayload.js";
import { buildAppendDelta, hashList } from "../utils/chattersSync.js";

it("sends a full list when someone in the middle changed as others joined", () => {
  const list = stvUsers([1, 2, 3]);
  const next = list.map((user, index) => (index === 1 ? stvUsers([2], "paint-1")[0] : user)).concat(stvUsers([4]));
  expect(buildAppendDelta(list, next, "stv")).toBeNull();
  expect(buildAppendDelta(list, stvUsers([1, 2, 3, 4]), "stv")?.append).toEqual(stvUsers([4]));
});

vi.mock("react-virtuoso", async () => {
  const { Fragment, createElement } = await import("react");
  return {
    Virtuoso: ({ totalCount, itemContent, computeItemKey }) =>
      Array.from({ length: totalCount }, (_, index) => createElement(Fragment, { key: computeItemKey(index) }, itemContent(index))),
  };
});
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({ settings: {} }) }));

const stv = vi.hoisted(() => {
  const state = { list: [], listeners: new Set() };
  return {
    state,
    set(list) {
      state.list = list;
      for (const listener of [...state.listeners]) listener();
    },
  };
});
vi.mock("../src/renderer/src/utils/stvChannelPresence", () => ({
  getStvPresence: () => stv.state.list,
  subscribeStvPresence: (_channelId, listener) => {
    stv.state.listeners.add(listener);
    return () => stv.state.listeners.delete(listener);
  },
}));

const KICK_ROOM = 1;
const TWITCH_ROOM = "twitch:42";
const twitchRoomProp = { id: TWITCH_ROOM, platform: "twitch", username: "chan", live: true, viewers: 5 };
const chatters = (ids) => ids.map((id) => ({ id, username: `viewer${id}`, identity: { color: "#123456", badges: [] } }));
const stvUsers = (ids, painter = null) => ids.map((id) => ({
  kickId: String(id),
  username: `viewer${id}`,
  displayName: `Viewer ${id}`,
  paint: painter ? { id: painter, backgroundImage: "linear-gradient(90deg, #fff, #000)" } : null,
  badge: null,
}));
const twitchRows = (ids) => ids.map((id) => ({
  platform: "twitch",
  chatroom_id: TWITCH_ROOM,
  id: `row-${id}`,
  type: "message",
  state: "sent",
  sender: { id: `twitch:${id}`, username: `tw${id}`, displayName: `TW ${id}` },
}));

const createHarness = ({ ready = true } = {}) => {
  const openerListeners = { closed: new Set(), resync: new Set(), twitchUser: new Set() };
  const dialogListeners = { data: new Set(), update: new Set() };
  const state = {
    session: null,
    pendingData: null,
    ready,
    updatesSent: [],
    deliveredData: null,
    deliveredUpdates: [],
    dropNextOpenerUpdate: false,
    dropNextDialogUpdate: false,
    resyncFromMain: 0,
    resyncFromDialog: 0,
  };
  const deliverData = (data) => {
    state.deliveredData = data;
    for (const callback of [...dialogListeners.data]) callback(data);
  };
  const deliverUpdate = (update) => {
    if (state.dropNextDialogUpdate) {
      state.dropNextDialogUpdate = false;
      return;
    }
    state.deliveredUpdates.push(update);
    for (const callback of [...dialogListeners.update]) callback(update);
  };
  const markReady = () => {
    state.ready = true;
    if (state.pendingData && state.session) {
      const data = { ...state.pendingData, sequence: state.session.sequence };
      state.pendingData = null;
      deliverData(data);
    }
  };
  const bridge = {
    async open(raw) {
      const data = chattersOpenPayload(raw);
      if (!data) return false;
      if (state.session) {
        for (const callback of [...openerListeners.closed]) callback(state.session.id);
      }
      state.session = createChattersSession(data);
      state.pendingData = data;
      if (state.ready) markReady();
      return true;
    },
    update(sessionId, payload) {
      state.updatesSent.push({ sessionId, payload });
      if (state.dropNextOpenerUpdate) {
        state.dropNextOpenerUpdate = false;
        return;
      }
      if (!state.session || sessionId !== state.session.id) return;
      const update = chattersUpdatePayload({ ...payload, sessionId }, state.session);
      if (!update) {
        if (Number.isSafeInteger(payload?.sequence) && payload.sequence > state.session.sequence) {
          state.resyncFromMain += 1;
          for (const callback of [...openerListeners.resync]) callback({ sessionId });
        }
        return;
      }
      commitChattersUpdate(state.session, update);
      if (state.pendingData) applyChattersUpdate(state.pendingData, update);
      else deliverUpdate({ sessionId, ...update });
    },
    onClosed(callback) {
      openerListeners.closed.add(callback);
      return () => openerListeners.closed.delete(callback);
    },
    onResync(callback) {
      openerListeners.resync.add(callback);
      return () => openerListeners.resync.delete(callback);
    },
    onTwitchUser(callback) {
      openerListeners.twitchUser.add(callback);
      return () => openerListeners.twitchUser.delete(callback);
    },
    onData(callback) {
      dialogListeners.data.add(callback);
      return () => dialogListeners.data.delete(callback);
    },
    onUpdate(callback) {
      dialogListeners.update.add(callback);
      return () => dialogListeners.update.delete(callback);
    },
    requestResync(sessionId) {
      state.resyncFromDialog += 1;
      if (!state.session || sessionId !== state.session.id) return;
      for (const callback of [...openerListeners.resync]) callback({ sessionId });
    },
    openTwitchUser: vi.fn(),
    close: vi.fn(),
  };
  const close = () => {
    if (!state.session) return;
    const sessionId = state.session.id;
    for (const callback of [...openerListeners.closed]) callback(sessionId);
    state.session = null;
    state.pendingData = null;
  };
  const deliverRawUpdate = (update) => {
    for (const callback of [...dialogListeners.update]) callback(update);
  };
  window.app = { chattersDialog: bridge };
  return { state, bridge, markReady, close, deliverRawUpdate };
};

let harness;
const buttonProps = (chatroomId = KICK_ROOM, userId = 1, username = "channel1", extra = {}) => ({
  chatroomId,
  streamerData: {
    user_id: userId,
    user: { username },
    livestream: { id: null },
    subscriber_badges: [],
  },
  userChatroomInfo: null,
  channel7TVEmotes: [],
  kickViewers: 10,
  ...extra,
});
const setStore = (overrides = {}) => {
  useChatStore.setState({
    chatters: { [KICK_ROOM]: [], 2: [] },
    chatrooms: [{ id: TWITCH_ROOM, platform: "twitch", username: "chan", live: true, viewers: 5 }],
    messages: { [TWITCH_ROOM]: [] },
    twitchStatus: { configured: true, account: { id: "7", login: "me" }, pending: false, elevated: false, moderation: false },
    ...overrides,
  });
};
const renderFlow = async ({ twitch = false } = {}) => {
  const dialogView = render(<Chatters />);
  const buttonView = render(
    <ChattersButton {...buttonProps(KICK_ROOM, 1, "channel1", twitch ? { twitchRoom: twitchRoomProp } : {})} />,
  );
  await act(async () => {
    fireEvent.click(buttonView.container.querySelector(".chattersBtn"));
    await Promise.resolve();
  });
  return { dialogView, buttonView };
};
const syncNow = () => {
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
};
const setChatters = (list, chatroomId = KICK_ROOM) => {
  act(() => {
    useChatStore.setState((state) => ({ chatters: { ...state.chatters, [chatroomId]: list } }));
  });
};
const setStv = (list) => {
  act(() => {
    stv.set(list);
  });
};
const setTwitchMessages = (rows) => {
  act(() => {
    useChatStore.setState((state) => ({ messages: { ...state.messages, [TWITCH_ROOM]: rows } }));
  });
};
const chattedNames = (view) =>
  Array.from(view.container.querySelectorAll("#chatters-chatted .chatterListItem .chatterListItemUser"), (node) => node.textContent);
const watchingNames = (view) =>
  Array.from(view.container.querySelectorAll("#chatters-watching .chatterListItem .chatterListItemUser"), (node) => node.textContent);
const twitchNames = (view) =>
  Array.from(view.container.querySelectorAll("#chatters-twitch .chatterListItemUser > span:first-child"), (node) => node.textContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  stv.state.list = [];
  stv.state.listeners.clear();
  harness = createHarness();
  setStore();
});

afterEach(() => {
  act(() => {
    harness?.close();
  });
  cleanup();
  vi.useRealTimers();
  delete window.app;
});

it("sends append deltas for new Kick chatters and only sends the other lists when they change", async () => {
  const initialChatters = chatters([1, 2]);
  const initialStv = stvUsers([1, 3]);
  stv.state.list = initialStv;
  setStore({
    chatters: { [KICK_ROOM]: initialChatters, 2: [] },
    messages: { [TWITCH_ROOM]: twitchRows([10]) },
  });
  const { dialogView } = await renderFlow({ twitch: true });
  // Open the 7TV section so the incremental list is visible.
  fireEvent.click(dialogView.container.querySelectorAll(".chattersSectionToggle")[1]);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2"]);
  expect(watchingNames(dialogView)).toEqual(["Viewer 1", "Viewer 3"]);
  expect(twitchNames(dialogView)).toEqual(["TW 10"]);
  expect(harness.state.updatesSent).toEqual([]);

  // One new chatter in the chat window.
  const oneMore = chatters([3]);
  const grown = initialChatters.concat(oneMore);
  setChatters(grown);
  syncNow();
  expect(harness.state.updatesSent).toHaveLength(1);
  const first = harness.state.updatesSent[0].payload;
  expect(first.sequence).toBe(1);
  expect(first.kick).toEqual({
    chatroomId: KICK_ROOM,
    chatters: buildAppendDelta(initialChatters, grown, "kick", hashList(initialChatters, "kick")),
  });
  expect(first.kick.chatters.append).toEqual(oneMore);
  expect(first.twitch).toBeUndefined();
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3"]);
  expect(watchingNames(dialogView)).toEqual(["Viewer 1", "Viewer 3"]);
  expect(twitchNames(dialogView)).toEqual(["TW 10"]);
  // viewer3 already had 7TV presence before chatting; the new chatted row carries that mark.
  const chattedRows = () => Array.from(dialogView.container.querySelectorAll("#chatters-chatted .chatterListItem"));
  expect(chattedRows()[2].querySelector(".chatterListItemStv")).not.toBeNull();

  // Two appends between syncs arrive as one delta carrying both.
  const more = chatters([4, 5]);
  setChatters(grown.concat(more.slice(0, 1)));
  setChatters(grown.concat(more));
  syncNow();
  const second = harness.state.updatesSent[1].payload;
  expect(second.sequence).toBe(2);
  expect(second.kick.chatters.append).toEqual(more);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3", "viewer4", "viewer5"]);

  // A 7TV append is sent without the Kick chatters list.
  const stvGrown = initialStv.concat(stvUsers([4]));
  setStv(stvGrown);
  syncNow();
  const third = harness.state.updatesSent[2].payload;
  expect(third.sequence).toBe(3);
  expect(third.kick.chatters).toBeUndefined();
  expect(third.kick.stvUsers.append).toEqual(stvUsers([4]));
  expect(watchingNames(dialogView)).toEqual(["Viewer 1", "Viewer 3", "Viewer 4"]);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3", "viewer4", "viewer5"]);
  // viewer4 already chatted; the appended 7TV presence updates that existing row too.
  expect(chattedRows()[3].querySelector(".chatterListItemStv")).not.toBeNull();

  // A 7TV paint change without growth is a full replacement of only the 7TV list.
  const styled = stvUsers([1, 3, 4], "paint-1");
  setStv(styled);
  syncNow();
  const fourth = harness.state.updatesSent[3].payload;
  expect(fourth.kick.chatters).toBeUndefined();
  expect(fourth.kick.stvUsers).toEqual(styled);
  expect(watchingNames(dialogView)).toEqual(["Viewer 1", "Viewer 3", "Viewer 4"]);
  expect(dialogView.container.querySelectorAll("#chatters-watching .chatterListItemPaint")).toHaveLength(3);
  expect(chattedRows()[3].querySelector(".chatterListItemPaint")).not.toBeNull();

  // Twitch grows separately; existing chatters do not trigger a list payload.
  const twitchGrown = twitchRows([10, 11]);
  setTwitchMessages(twitchGrown);
  syncNow();
  const fifth = harness.state.updatesSent[4].payload;
  expect(fifth.kick).toBeUndefined();
  expect(fifth.twitch).toMatchObject({ status: "ready", live: true, viewers: 5 });
  expect(fifth.twitch.chatters.append).toHaveLength(1);
  expect(fifth.twitch.chatters.append[0]).toMatchObject({ id: "twitch:11", displayName: "TW 11" });
  expect(twitchNames(dialogView)).toEqual(["TW 10", "TW 11"]);

  const countBefore = harness.state.updatesSent.length;
  setTwitchMessages([...twitchGrown, { ...twitchGrown[0], id: "row-existing" }]);
  syncNow();
  expect(harness.state.updatesSent).toHaveLength(countBefore);
  expect(twitchNames(dialogView)).toEqual(["TW 10", "TW 11"]);
});

it("falls back to full snapshots for removals, replacements and another room", async () => {
  const initialChatters = chatters([1, 2, 3]);
  stv.state.list = stvUsers([1]);
  setStore({ chatters: { [KICK_ROOM]: initialChatters, 2: [] } });
  const { dialogView, buttonView } = await renderFlow();
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3"]);

  // Trim.
  const trimmed = initialChatters.slice(0, 2);
  setChatters(trimmed);
  syncNow();
  const trimUpdate = harness.state.updatesSent.at(-1).payload;
  expect(trimUpdate.kick.chatters).toEqual(trimmed);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2"]);

  // Replacement with different identity and more rows (endpoint proof fails, so full snapshot).
  const replaced = chatters([7, 8, 9, 10]);
  setChatters(replaced);
  syncNow();
  const replaceUpdate = harness.state.updatesSent.at(-1).payload;
  expect(replaceUpdate.kick.chatters).toEqual(replaced);
  expect(chattedNames(dialogView)).toEqual(["viewer7", "viewer8", "viewer9", "viewer10"]);

  // Reopen for another room: fresh session and full snapshot; old session updates are ignored.
  const oldSessionId = harness.state.session.id;
  const oldPayload = harness.state.updatesSent.at(-1).payload;
  setStore({
    chatters: { [KICK_ROOM]: replaced, 2: chatters([20, 21]) },
    chatrooms: [],
    twitchStatus: { configured: true, account: null, pending: false, elevated: false, moderation: false },
  });
  const secondButton = render(<ChattersButton {...buttonProps(2, 2, "channel2")} />);
  await act(async () => {
    fireEvent.click(secondButton.container.querySelector(".chattersBtn"));
    await Promise.resolve();
  });
  expect(harness.state.session.id).not.toBe(oldSessionId);
  expect(chattedNames(dialogView)).toEqual(["viewer20", "viewer21"]);
  const count = harness.state.updatesSent.length;
  act(() => {
    harness.bridge.update(oldSessionId, { ...oldPayload, sequence: 99 });
  });
  expect(harness.state.updatesSent).toHaveLength(count + 1);
  expect(harness.state.session.id).not.toBe(oldSessionId);
  expect(chattedNames(dialogView)).toEqual(["viewer20", "viewer21"]);
  buttonView.unmount();
  secondButton.unmount();
});

it("folds updates into pending data and delivers them with their sequence when the dialog becomes ready", async () => {
  harness = createHarness({ ready: false });
  const initialChatters = chatters([1]);
  setStore({ chatters: { [KICK_ROOM]: initialChatters, 2: [] } });
  const dialogView = render(<Chatters />);
  const buttonView = render(<ChattersButton {...buttonProps()} />);
  await act(async () => {
    fireEvent.click(buttonView.container.querySelector(".chattersBtn"));
    await Promise.resolve();
  });
  expect(harness.state.deliveredData).toBeNull();
  const grown = initialChatters.concat(chatters([2]));
  setChatters(grown);
  syncNow();
  expect(harness.state.updatesSent).toHaveLength(1);
  expect(harness.state.deliveredData).toBeNull();
  expect(harness.state.session.sequence).toBe(1);

  act(() => {
    harness.markReady();
  });
  expect(harness.state.deliveredData.sequence).toBe(1);
  expect(harness.state.deliveredData.kick.chatters).toEqual(grown);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2"]);

  // A new open while still pending replaces the session and pending snapshot; old updates are ignored.
  harness = createHarness({ ready: false });
  const first = render(<ChattersButton {...buttonProps(3, 3, "channel3")} />);
  setStore({ chatters: { 3: chatters([30]), 4: chatters([40]) } });
  await act(async () => {
    fireEvent.click(first.container.querySelector(".chattersBtn"));
    await Promise.resolve();
  });
  const firstSession = harness.state.session.id;
  setChatters(chatters([30]).concat(chatters([31])), 3);
  syncNow();
  expect(harness.state.session.sequence).toBe(1);
  const dialog = render(<Chatters />);
  const second = render(<ChattersButton {...buttonProps(4, 4, "channel4")} />);
  await act(async () => {
    fireEvent.click(second.container.querySelector(".chattersBtn"));
    await Promise.resolve();
  });
  expect(harness.state.session.id).not.toBe(firstSession);
  expect(harness.state.session.sequence).toBe(0);
  act(() => {
    harness.bridge.update(firstSession, { sequence: 2, kick: { chatroomId: 3, chatters: [] } });
  });
  expect(harness.state.session.sequence).toBe(0);
  act(() => {
    harness.markReady();
  });
  expect(harness.state.deliveredData.kick.chatroomId).toBe(4);
  expect(harness.state.deliveredData.kick.chatters).toEqual(chatters([40]));
  expect(dialog.container.querySelectorAll("#chatters-chatted .chatterListItem")).toHaveLength(1);
  first.unmount();
  second.unmount();
  buttonView.unmount();
});

it("recovers from a dropped update at main and from a dropped update at the dialog", async () => {
  const initial = chatters([1]);
  setStore({ chatters: { [KICK_ROOM]: initial, 2: [] } });
  const { dialogView } = await renderFlow();

  // Sender update dropped before main: main asks for a full snapshot on the next update.
  harness.state.dropNextOpenerUpdate = true;
  const afterOne = initial.concat(chatters([2]));
  setChatters(afterOne);
  syncNow();
  expect(chattedNames(dialogView)).toEqual(["viewer1"]);
  expect(harness.state.session.sequence).toBe(0);
  const afterTwo = afterOne.concat(chatters([3]));
  setChatters(afterTwo);
  syncNow();
  expect(harness.state.resyncFromMain).toBeGreaterThanOrEqual(1);
  expect(harness.state.updatesSent.some(({ payload }) => Array.isArray(payload.kick?.chatters))).toBe(true);
  expect(harness.state.session.sequence).toBeGreaterThanOrEqual(3);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3"]);

  // Main -> dialog update dropped: dialog detects the sequence gap and asks for a resync.
  harness.state.dropNextDialogUpdate = true;
  const countBeforeDrop = harness.state.session.sequence;
  const afterDropped = afterTwo.concat(chatters([4]));
  setChatters(afterDropped);
  syncNow();
  expect(harness.state.session.sequence).toBe(countBeforeDrop + 1);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3"]);
  const next = afterDropped.concat(chatters([5]));
  setChatters(next);
  syncNow();
  expect(harness.state.resyncFromDialog).toBeGreaterThanOrEqual(1);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3", "viewer4", "viewer5"]);

  // A stale replay at main or the dialog is ignored without another resync.
  const sentBefore = harness.state.updatesSent.length;
  const resyncBefore = harness.state.resyncFromMain + harness.state.resyncFromDialog;
  const sessionId = harness.state.session.id;
  const stalePayload = { ...harness.state.updatesSent[0].payload };
  act(() => {
    harness.bridge.update(sessionId, stalePayload);
    harness.deliverRawUpdate({ sessionId, ...stalePayload });
  });
  expect(harness.state.session.sequence).toBeGreaterThan(stalePayload.sequence);
  expect(harness.state.resyncFromMain + harness.state.resyncFromDialog).toBe(resyncBefore);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2", "viewer3", "viewer4", "viewer5"]);
  expect(harness.state.updatesSent.length).toBe(sentBefore + 1);
});

it("rejects a malformed delta at main and still converges after the resync", async () => {
  const initial = chatters([1]);
  setStore({ chatters: { [KICK_ROOM]: initial, 2: [] } });
  const { dialogView } = await renderFlow();
  const sessionId = harness.state.session.id;
  const malformed = {
    sequence: 1,
    kick: {
      chatroomId: KICK_ROOM,
      chatters: { base: 1, first: { id: 1, username: "viewer1" }, last: { id: 1, username: "viewer1" }, hash: 0, append: chatters([2]) },
    },
  };
  act(() => {
    harness.bridge.update(sessionId, malformed);
  });
  // Main rejected it and asked the opener for a full snapshot, which the opener delivered.
  expect(harness.state.updatesSent.some(({ payload }) => Array.isArray(payload.kick?.chatters))).toBe(true);
  expect(chattedNames(dialogView)).toEqual(["viewer1"]);
  expect(harness.state.session.sequence).toBeGreaterThanOrEqual(1);
});

it("keeps paired Kick and Twitch rooms in sync through separate metadata and list updates", async () => {
  const initialChatters = chatters([1]);
  stv.state.list = stvUsers([1]);
  setStore({
    chatters: { [KICK_ROOM]: initialChatters, 2: [] },
    messages: { [TWITCH_ROOM]: twitchRows([10]) },
  });
  const { dialogView } = await renderFlow({ twitch: true });
  expect(chattedNames(dialogView)).toEqual(["viewer1"]);
  expect(twitchNames(dialogView)).toEqual(["TW 10"]);

  // Viewership-only change on the Twitch room sends metadata, not the chatter list.
  act(() => {
    useChatStore.setState({
      chatrooms: [{ id: TWITCH_ROOM, platform: "twitch", username: "chan", live: true, viewers: 12 }],
    });
  });
  syncNow();
  const metaUpdate = harness.state.updatesSent.at(-1).payload;
  expect(metaUpdate.twitch).toEqual({ status: "ready", live: true, viewers: 12 });
  expect(dialogView.container.querySelector(".chattersStats").textContent).toContain("12");

  // Kick and Twitch appends in the same sync are carried as independent deltas.
  const kickGrown = initialChatters.concat(chatters([2]));
  setChatters(kickGrown);
  setTwitchMessages(twitchRows([10, 11]));
  syncNow();
  const pairedUpdate = harness.state.updatesSent.at(-1).payload;
  expect(pairedUpdate.kick.chatters.append).toEqual(chatters([2]));
  expect(pairedUpdate.twitch.chatters.append).toHaveLength(1);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2"]);
  expect(twitchNames(dialogView)).toEqual(["TW 10", "TW 11"]);

  // Signing out clears Twitch chatters with a full empty snapshot while Kick stays.
  act(() => {
    useChatStore.setState({
      twitchStatus: { configured: true, account: null, pending: false, elevated: false, moderation: false },
    });
  });
  syncNow();
  const signedOut = harness.state.updatesSent.at(-1).payload;
  expect(signedOut.twitch).toEqual({ status: "signed-out", live: null, viewers: null, chatters: [] });
  expect(twitchNames(dialogView)).toEqual([]);
  expect(parseInt(dialogView.container.querySelectorAll(".chattersSectionCount")[2].textContent, 10)).toBe(0);
  expect(chattedNames(dialogView)).toEqual(["viewer1", "viewer2"]);
});

it("matches the full snapshot after randomised appends, replacements, trims and 7TV style changes", async () => {
  let seed = 0x1234abcd;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max) => Math.floor(rand() * max);
  let nextId = 1;
  const makeChatter = (id) => ({ id, username: `viewer${id}`, identity: { color: `#00000${id % 10}`, badges: [] } });
  const makeStv = (id, style = 0) => ({
    kickId: String(id), username: `viewer${id}`, displayName: `Viewer ${id}`,
    paint: style ? { id: `paint${style}`, backgroundImage: "linear-gradient(90deg, #fff, #000)" } : null,
    badge: null,
  });
  let chatterList = Array.from({ length: 3 }, () => makeChatter(nextId++));
  let stvList = Array.from({ length: 2 }, () => makeStv(nextId++));
  stv.state.list = stvList;
  setStore({ chatters: { [KICK_ROOM]: chatterList, 2: [] } });
  const { dialogView } = await renderFlow();
  fireEvent.click(dialogView.container.querySelectorAll(".chattersSectionToggle")[1]);

  for (let step = 0; step < 45; step++) {
    const operations = rand() < 0.3 ? 2 : 1;
    for (let opIndex = 0; opIndex < operations; opIndex++) {
      const op = rand();
      if (op < 0.4) {
        const count = 1 + int(2);
        chatterList = chatterList.concat(Array.from({ length: count }, () => makeChatter(nextId++)));
        setChatters(chatterList);
      } else if (op < 0.55) {
        chatterList = chatterList.slice(1 + int(Math.max(1, chatterList.length - 1)));
        setChatters(chatterList);
      } else if (op < 0.7) {
        const count = 1 + int(4);
        chatterList = Array.from({ length: count }, () => makeChatter(nextId++));
        setChatters(chatterList);
      } else if (op < 0.88) {
        const count = 1 + int(2);
        stvList = stvList.concat(Array.from({ length: count }, () => makeStv(nextId++)));
        setStv(stvList);
      } else if (stvList.length > 0) {
        const index = int(stvList.length);
        stvList = stvList.map((user, at) => (at === index ? { ...user, paint: { id: `paint${step}-${opIndex}`, backgroundImage: "linear-gradient(90deg, #fff, #000)" } } : user));
        setStv(stvList);
      }
    }
    syncNow();
    expect(chattedNames(dialogView)).toEqual(chatterList.map((chatter) => chatter.username));
    expect(watchingNames(dialogView)).toEqual(stvList.map((user) => user.displayName));
  }
});
