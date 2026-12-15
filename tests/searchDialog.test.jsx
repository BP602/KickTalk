import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import Search from "../src/renderer/src/components/Dialogs/Search";

vi.mock("../src/renderer/src/components/Messages/ModActions", () => ({ default: () => null }));
vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  clearChatroomEmoteCache: vi.fn(),
  MessageParser: ({ message }) => message.content,
}));
// jsdom cannot measure a scroll viewport; render all items with the real row renderer.
vi.mock("react-virtuoso", async () => {
  const { Fragment, createElement, forwardRef } = await import("react");
  return {
    Virtuoso: forwardRef(({ data, itemContent, computeItemKey }, _ref) =>
      data.map((item, index) =>
        createElement(Fragment, { key: computeItemKey(index, item) }, itemContent(index, item)),
      ),
    ),
  };
});

const TWITCH_ROOM = { id: "twitch:42", username: "twitch_room", displayName: "Twitch Room", slug: "twitch_room" };
const settings = { general: { timestampFormat: "disabled" }, chatrooms: { eventVisibility: { messageRemovals: true } }, sevenTV: {} };

const kickRow = (id, content, extra = {}) => ({
  id,
  chatroom_id: 42,
  type: "message",
  created_at: "2026-01-01T00:00:01.000Z",
  content,
  sender: { id: 5, username: "kick_chatter", slug: "kick_chatter", identity: {} },
  ...extra,
});
const twitchRow = (id, content, extra = {}) => ({
  id,
  platform: "twitch",
  chatroom_id: "twitch:42",
  type: "message",
  created_at: "2026-01-01T00:00:02.000Z",
  content,
  fragments: [{ type: "text", text: content }],
  badges: [],
  sender: { id: "twitch:13", username: "alice", displayName: "Alice", identity: { color: "#ff0000" } },
  ...extra,
});

const combined = (messages) => ({
  scope: "combined",
  messages,
  settings,
  chatroomId: 42,
  chatroomSlug: "kick_room",
  chatroomName: "KickRoom",
  twitch: { room: TWITCH_ROOM, badges: {}, emoteSets: [], userStyles: {} },
});

let send;

beforeEach(() => {
  window.app = {
    searchDialog: {
      onData: (handler) => {
        send = (data) => act(() => handler(data));
        return () => {};
      },
      close: vi.fn(),
    },
    kick: { getUserChatroomInfo: vi.fn() },
    userDialog: { open: vi.fn() },
    reply: { open: vi.fn() },
  };
});

afterEach(() => {
  cleanup();
  delete window.app;
});

const results = () => [...document.querySelectorAll(".searchResultItem")];
const type = (value) => fireEvent.change(screen.getByRole("searchbox", { name: "Search messages" }), { target: { value } });

it("lists both platforms in arrival order with platform labels, and searches by user or text", async () => {
  render(<Search />);
  send(
    combined([
      kickRow("same", "first from kick"),
      twitchRow("same", "second from twitch"),
      twitchRow("reply", "third reply", { type: "reply", reply: { parent_user_name: "bob", parent_message_body: "hi" } }),
    ]),
  );

  expect(results().map((item) => item.dataset.platform)).toEqual(["kick", "twitch", "twitch"]);
  expect(within(results()[0]).getByText("Kick")).toBeTruthy();
  expect(within(results()[1]).getByText("Twitch")).toBeTruthy();
  expect(within(results()[1]).getByText("second from twitch")).toBeTruthy();

  type("ALICE");
  await waitFor(() => expect(results().map((item) => item.dataset.platform)).toEqual(["twitch", "twitch"]));
  type("FIRST FROM");
  await waitFor(() => expect(results().map((item) => item.textContent)).toEqual([expect.stringContaining("first from kick")]));
});

it("renders Twitch results read-only", () => {
  render(<Search />);
  send(combined([twitchRow("t", "hello twitch")]));

  const row = results()[0];
  expect(within(row).getByText("hello twitch")).toBeTruthy();
  expect(within(row).queryByRole("button", { name: /reply|mute|copy/i })).toBeNull();
  expect(within(row).getByRole("link", { name: "Alice" }).getAttribute("href")).toBe("https://www.twitch.tv/alice");
});

it("never shows rows of other rooms or platforms, or rows hidden by Message removals", () => {
  render(<Search />);
  send(
    combined([
      kickRow("k", "kick kept"),
      kickRow("k-other", "kick other room", { chatroom_id: 7 }),
      kickRow("k-banned", "kick banned", { deleted: true, modAction: "banned" }),
      twitchRow("t", "twitch kept"),
      twitchRow("t-other", "twitch other room", { chatroom_id: "twitch:99" }),
      twitchRow("t-removed", "twitch removed", { deleted: true }),
      twitchRow("t-event", "twitch raid", { type: "system" }),
    ]),
  );

  expect(results().map((item) => item.textContent.replace(/^(Kick|Twitch)/, "").trim())).toEqual([
    expect.stringContaining("kick kept"),
    expect.stringContaining("twitch kept"),
  ]);
});

it("replaces the previous scope and query when the window is reopened", async () => {
  render(<Search />);
  send(combined([kickRow("k", "old kick"), twitchRow("t", "old twitch")]));
  type("old twitch");
  await waitFor(() => expect(results().map((item) => item.textContent)).toEqual([expect.stringContaining("old twitch")]));

  send({ scope: "twitch", messages: [twitchRow("n", "new twitch"), kickRow("k2", "stale kick")], settings, twitch: { ...{ room: { ...TWITCH_ROOM, id: "twitch:42" }, badges: {}, emoteSets: [], userStyles: {} } } });

  expect(screen.getByRole("searchbox", { name: "Search messages" }).value).toBe("");
  expect(results().map((item) => item.textContent)).toEqual([expect.stringContaining("new twitch")]);
  expect(screen.queryByText("Kick")).toBeNull();
  expect(screen.getByText("Twitch Room")).toBeTruthy();

  send({ scope: "kick", messages: [kickRow("k3", "kick again"), twitchRow("t3", "no longer here")], settings, chatroomId: 42, chatroomName: "KickRoom" });
  expect(results().map((item) => item.textContent)).toEqual([expect.stringContaining("kick again")]);
});
