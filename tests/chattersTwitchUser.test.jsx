import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import Chatters from "../src/renderer/src/components/Dialogs/Chatters";
import useChatStore from "../src/renderer/src/providers/ChatProvider";
import { openTwitchChatterCard } from "../src/renderer/src/utils/twitchUserCard";
import { relayChattersTwitchUser } from "../src/main/services/chattersPayload.js";

// jsdom cannot measure a scroll viewport; render every item with the real row renderer.
vi.mock("react-virtuoso", async () => {
  const { Fragment, createElement } = await import("react");
  return {
    Virtuoso: ({ totalCount, itemContent, computeItemKey }) =>
      Array.from({ length: totalCount }, (_, index) => createElement(Fragment, { key: computeItemKey(index) }, itemContent(index))),
  };
});
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({ useSettings: () => ({ settings: {} }) }));

const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const ROOM = "twitch:42";
const ALICE = "twitch:13";
const row = (id, senderId, extra = {}) => ({
  platform: "twitch", chatroom_id: ROOM, id, type: "message", content: id,
  sender: { id: senderId, username: senderId === ALICE ? "alice" : "bob", displayName: senderId === ALICE ? "Alice" : "Bob" },
  ...extra,
});

afterEach(() => {
  cleanup();
  delete window.app;
});

it("asks the opener for the clicked Twitch chatter's card under this session", () => {
  let deliver;
  const openTwitchUser = vi.fn();
  window.app = {
    chattersDialog: {
      onData: (cb) => { deliver = cb; return () => {}; },
      onUpdate: () => () => {},
      openTwitchUser,
      close: vi.fn(),
    },
  };
  const view = render(<Chatters />);
  act(() => deliver({
    sessionId: SESSION,
    messagesPerSecond: 0,
    twitch: {
      name: "chan", status: "ready", live: true, viewers: 5,
      chatters: [{ id: ALICE, username: "alice", displayName: "Alice" }],
    },
  }));
  fireEvent.click(view.getByRole("button", { name: /Alice/ }));
  expect(openTwitchUser).toHaveBeenCalledExactlyOnceWith(SESSION, ALICE);
});

it("relays a Twitch chatter request only from the trusted dialog, for the live session and a valid sender", () => {
  const opener = {};
  const send = vi.fn();
  const session = { id: SESSION, kick: false, twitch: true };
  const relay = (overrides, payload = { sessionId: SESSION, userId: ALICE }) =>
    relayChattersTwitchUser({ fromDialog: true, session, opener, payload, ...overrides }, send);

  expect(relay({})).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(opener, { sessionId: SESSION, userId: ALICE });
  send.mockClear();

  expect(relay({ fromDialog: false })).toBe(false);
  expect(relay({ opener: null })).toBe(false);
  expect(relay({ session: { ...session, twitch: false } })).toBe(false);
  expect(relay({ session: null })).toBe(false);
  expect(relay({}, { sessionId: "other", userId: ALICE })).toBe(false);
  for (const userId of ["13", "kick:13", "twitch:", "twitch:1x", `twitch:${"1".repeat(33)}`, 13, null]) {
    expect(relay({}, { sessionId: SESSION, userId })).toBe(false);
  }
  expect(relay({}, "twitch:13")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("opens the card from the room's latest retained message by that sender and no other room's", () => {
  const open = vi.fn().mockResolvedValue(true);
  window.app = {
    userDialog: {
      open,
      invalidate: vi.fn(),
      update: vi.fn(),
      onClosed: () => () => {},
      onTwitchMuteRequest: () => () => {},
      onTwitchModerateRequest: () => () => {},
    },
  };
  const older = row("older", ALICE);
  const latest = row("latest", ALICE);
  useChatStore.setState({
    twitchStatus: { account: { id: "56", login: "me" } },
    chatrooms: [{ id: ROOM, platform: "twitch", username: "chan", displayName: "Chan" }, { id: "twitch:99", platform: "twitch", username: "x" }],
    messages: {
      [ROOM]: [older, row("bobs", "twitch:14"), latest],
      "twitch:99": [{ ...row("elsewhere", ALICE), chatroom_id: "twitch:99" }],
    },
    twitchBadges: {},
    twitchMutedUsers: [],
  });

  expect(openTwitchChatterCard({ roomId: ROOM, senderId: ALICE, settings: {} })).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
  const payload = open.mock.calls[0][0];
  expect(payload).toMatchObject({ platform: "twitch", chatroomId: ROOM, accountId: "56", sender: { id: ALICE } });
  expect(payload.logs.map((entry) => entry.id)).toEqual(["older", "latest"]);

  // A sender with no retained message in this room has no card to build.
  expect(openTwitchChatterCard({ roomId: ROOM, senderId: "twitch:77", settings: {} })).toBe(false);
  expect(openTwitchChatterCard({ roomId: "twitch:5", senderId: ALICE, settings: {} })).toBe(false);
  expect(open).toHaveBeenCalledTimes(1);
});
