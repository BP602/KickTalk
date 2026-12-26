import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import Mentions from "../src/renderer/src/components/Dialogs/Mentions";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

const hoisted = vi.hoisted(() => ({
  props: [],
  parserRenders: new Map(),
  twitchRenders: new Map(),
}));

// jsdom cannot measure a scroll viewport; render all items with the real row renderer, like the other Virtuoso tests.
vi.mock("react-virtuoso", async () => {
  const { Fragment, createElement } = await import("react");
  return {
    Virtuoso: (props) => {
      hoisted.props.push(props);
      const { data = [], itemContent, computeItemKey, className, style, firstItemIndex } = props;
      return createElement(
        "div",
        { className, style, "data-first-item-index": firstItemIndex },
        data.map((item, index) =>
          createElement(Fragment, { key: computeItemKey(index, item) }, itemContent(index, item)),
        ),
      );
    },
  };
});

vi.mock("../src/renderer/src/utils/MessageParser", () => ({
  MessageParser: ({ message }) => {
    hoisted.parserRenders.set(message.id, (hoisted.parserRenders.get(message.id) ?? 0) + 1);
    return message.content;
  },
}));

vi.mock("../src/renderer/src/components/Messages/TwitchMessage", () => ({
  default: ({ message, settings }) => {
    hoisted.twitchRenders.set(message.id, (hoisted.twitchRenders.get(message.id) ?? 0) + 1);
    return settings?.chatrooms?.linkPreviews === "off" ? message.content : `${message.content} (settings)`;
  },
}));

const KICK = { id: 42, username: "kick_room", displayName: "Kick Room", slug: "kick_room" };
const TWITCH = { id: "twitch:42", platform: "twitch", broadcasterId: "42", username: "twitch_room", displayName: "Twitch Room", slug: "twitch_room" };
const OTHER = { id: 7, username: "other_room", displayName: "Other Room", slug: "other_room" };
const EMPTY_ROOM = { id: 8, username: "empty_room", displayName: "Empty Room", slug: "empty_room" };
const PAIR = { kickId: KICK.id, twitchId: TWITCH.id, combined: true, target: "kick" };
const SETTINGS = { chatrooms: { linkPreviews: "off" } };
const ROOM_INFO = {
  [KICK.id]: { slug: KICK.slug, displayName: KICK.displayName, streamerUsername: "kick_streamer" },
  [OTHER.id]: { slug: OTHER.slug, displayName: OTHER.displayName, streamerUsername: "other_streamer" },
  [TWITCH.id]: { slug: TWITCH.slug, displayName: TWITCH.displayName, streamerUsername: "twitch_streamer" },
};
const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

const makeTimestamp = (offsetSeconds) => new Date(BASE_TIME + offsetSeconds * 1000).toISOString();
const makeMention = (chatroomId, index, { content, timestamp, isRead = false, type = "mention", id, messageId } = {}) => {
  const mentionId = id ?? `m-${chatroomId}-${index}`;
  const msgId = messageId ?? `msg-${mentionId}`;
  const time = timestamp ?? makeTimestamp(index);
  return {
    id: mentionId,
    messageId: msgId,
    chatroomId,
    type,
    message: {
      id: msgId,
      content: content ?? `content ${chatroomId} ${index}`,
      created_at: time,
      sender: { id: 100 + index, username: `user${index}`, identity: { badges: [], color: "#112233" } },
    },
    chatroomInfo: ROOM_INFO[chatroomId],
    timestamp: time,
    isRead,
  };
};

const latestProps = () => hoisted.props.at(-1);
const rowTexts = (view) => [...view.container.querySelectorAll(".mentionItem")].map((row) => row.textContent);
const selectRoom = (view, current, next) => {
  fireEvent.click(view.getByText(current));
  fireEvent.click(view.getByText(next));
};

const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: vi.fn() });
  hoisted.props.length = 0;
  hoisted.parserRenders.clear();
  hoisted.twitchRenders.clear();
  useChatStore.setState({
    chatrooms: [KICK, TWITCH, OTHER, EMPTY_ROOM],
    pairs: [PAIR],
    twitchBadges: { [TWITCH.id]: { vip: [] } },
    mentions: {},
    currentUser: { id: 9, username: "me" },
  });
});

afterEach(() => {
  cleanup();
  if (scrollIntoViewDescriptor) Object.defineProperty(Element.prototype, "scrollIntoView", scrollIntoViewDescriptor);
  else delete Element.prototype.scrollIntoView;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("caches getAllMentions and avoids reparsing timestamps until a mention changes", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
  const older = makeMention(KICK.id, 1, { timestamp: makeTimestamp(1) });
  const newer = makeMention(KICK.id, 2, { timestamp: makeTimestamp(2) });
  useChatStore.setState({ mentions: { [KICK.id]: [older, newer] } });

  const first = useChatStore.getState().getAllMentions();
  expect(first.map((mention) => mention.id)).toEqual([newer.id, older.id]);

  const parse = vi.spyOn(Date, "parse");
  expect(useChatStore.getState().getAllMentions()).toBe(first);
  useChatStore.setState({ pairs: [] });
  expect(useChatStore.getState().getAllMentions()).toBe(first);
  expect(parse).not.toHaveBeenCalled();

  parse.mockClear();
  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "live-1", content: "new mention", sender: { id: 7, username: "alice", identity: {} }, created_at: new Date().toISOString() },
    "mention",
  ));
  const next = useChatStore.getState().getAllMentions();
  expect(next[0].messageId).toBe("live-1");
  expect(next.slice(1)).toEqual(first);
  expect(parse).toHaveBeenCalledTimes(1);
});

it("orders, filters, clears and marks rows on both platforms with stable keys", () => {
  const kickOld = makeMention(KICK.id, 1, { content: "kick old", timestamp: makeTimestamp(1), isRead: true });
  const kickNew = makeMention(KICK.id, 2, { content: "kick new", timestamp: makeTimestamp(3), isRead: false });
  const twitchMid = makeMention(TWITCH.id, 3, { content: "twitch mention", timestamp: makeTimestamp(2), isRead: false });
  useChatStore.setState({ mentions: { [KICK.id]: [kickOld, kickNew], [TWITCH.id]: [twitchMid] } });

  const openRoom = vi.fn();
  const jump = vi.fn();
  const close = vi.fn();
  const view = render(
    <Mentions
      setActiveChatroom={openRoom}
      onJumpToMention={jump}
      settings={SETTINGS}
      showCloseButton
      onClose={close}
    />,
  );

  const props = latestProps();
  expect(props.fixedItemHeight).toBeUndefined();
  expect(props.itemSize).toBeUndefined();
  expect(props.computeItemKey(0, kickNew)).toBe(`${KICK.id}:${kickNew.id}`);
  expect(props.computeItemKey(1, twitchMid)).toBe(`${TWITCH.id}:${twitchMid.id}`);

  expect(rowTexts(view).map((text) => text.includes("kick new"))).toEqual([true, false, false]);
  expect(rowTexts(view)[1]).toContain("twitch mention");
  expect(rowTexts(view)[2]).toContain("kick old");

  const kickOldRow = view.getByText("kick old").closest(".mentionItem");
  const kickNewRow = view.getByText("kick new").closest(".mentionItem");
  const twitchRow = view.getByText("twitch mention").closest(".mentionItem");
  expect(within(kickOldRow).getByText("#Kick Room")).toBeTruthy();
  expect(within(twitchRow).getByText("#Twitch Room (Twitch)")).toBeTruthy();
  expect(kickOldRow.classList.contains("unread")).toBe(false);
  expect(kickNewRow.classList.contains("unread")).toBe(true);
  expect(twitchRow.classList.contains("unread")).toBe(true);

  fireEvent.click(within(kickNewRow).getByRole("button", { name: "Jump to message" }));
  expect(jump).toHaveBeenLastCalledWith({ chatroomId: KICK.id, platform: "kick", messageId: kickNew.messageId });
  fireEvent.click(within(twitchRow).getByRole("button", { name: "Jump to message" }));
  expect(jump).toHaveBeenLastCalledWith({ chatroomId: TWITCH.id, platform: "twitch", messageId: twitchMid.messageId });
  fireEvent.click(within(twitchRow).getByRole("button", { name: "Go to channel" }));
  expect(openRoom).toHaveBeenLastCalledWith(KICK.id);
  act(() => useChatStore.setState({ pairs: [{ ...PAIR, combined: false }] }));
  fireEvent.click(within(twitchRow).getByRole("button", { name: "Go to channel" }));
  expect(openRoom).toHaveBeenLastCalledWith(TWITCH.id);
  fireEvent.click(view.getByRole("button", { name: "Close main pane" }));
  expect(close).toHaveBeenCalledTimes(1);

  act(() => useChatStore.getState().markMentionAsRead(kickNew.id));
  expect(kickNewRow.classList.contains("unread")).toBe(false);

  selectRoom(view, "All Chatrooms", "Kick Room");
  expect(rowTexts(view)).toHaveLength(2);
  expect(rowTexts(view)[0]).toContain("kick old");
  expect(rowTexts(view)[1]).toContain("kick new");
  expect(view.queryByText("twitch mention")).toBeNull();

  selectRoom(view, "Kick Room", "Empty Room");
  expect(view.getByText("No mentions in this chatroom...")).toBeTruthy();
  expect(view.queryByTitle("Clear all mentions")).toBeNull();

  selectRoom(view, "Empty Room", "Kick Room");
  fireEvent.click(view.getByTitle("Clear all mentions"));
  expect(view.getByText("No mentions in this chatroom...")).toBeTruthy();
  expect(useChatStore.getState().mentions[TWITCH.id]).toHaveLength(1);

  selectRoom(view, "Kick Room", "All Chatrooms");
  expect(view.getByText("twitch mention")).toBeTruthy();
  fireEvent.click(view.getByTitle("Clear all mentions"));
  expect(view.getByText("No Mentions...")).toBeTruthy();
  expect(view.queryByTitle("Clear all mentions")).toBeNull();
});

it("does not rerender existing rows when a new mention arrives", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
  const kickMentions = Array.from({ length: 40 }, (_, index) =>
    makeMention(KICK.id, index, { content: `kick row ${index}` }),
  );
  const twitchMention = makeMention(TWITCH.id, 1, { content: "twitch row" });
  useChatStore.setState({ mentions: { [KICK.id]: kickMentions, [TWITCH.id]: [twitchMention] } });

  const view = render(<Mentions setActiveChatroom={() => {}} onJumpToMention={() => {}} settings={SETTINGS} />);
  for (const mention of kickMentions) expect(hoisted.parserRenders.get(mention.messageId)).toBe(1);
  expect(hoisted.twitchRenders.get(twitchMention.messageId)).toBe(1);
  const mountedRow = view.getByText("kick row 10").closest(".mentionItem");
  const focusedButton = within(mountedRow).getByRole("button", { name: "Jump to message" });
  focusedButton.focus();

  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "live-new", content: "live mention", sender: { id: 999, username: "new", identity: { badges: [], color: "#fff" } }, created_at: new Date().toISOString() },
    "mention",
  ));

  expect(view.container.querySelector(".mentionItem").textContent).toContain("live mention");
  expect(view.getByText("kick row 10").closest(".mentionItem")).toBe(mountedRow);
  expect(document.activeElement).toBe(focusedButton);
  for (const mention of kickMentions) expect(hoisted.parserRenders.get(mention.messageId)).toBe(1);
  expect(hoisted.twitchRenders.get(twitchMention.messageId)).toBe(1);
  expect(hoisted.parserRenders.get("live-new")).toBe(1);

  act(() => useChatStore.getState().markMentionAsRead(kickMentions[0].id));
  expect(hoisted.parserRenders.get(kickMentions[0].messageId)).toBe(2);
  for (const mention of kickMentions.slice(1)) expect(hoisted.parserRenders.get(mention.messageId)).toBe(1);
  expect(hoisted.twitchRenders.get(twitchMention.messageId)).toBe(1);
});

it("keeps revealing repeated arrivals at the top and anchors only while scrolled down", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
  const seeded = Array.from({ length: 20 }, (_, index) => makeMention(KICK.id, index, { content: `seeded ${index}` }));
  useChatStore.setState({ mentions: { [KICK.id]: seeded } });
  const view = render(<Mentions setActiveChatroom={() => {}} onJumpToMention={() => {}} settings={SETTINGS} />);

  const initialIndex = latestProps().firstItemIndex;
  expect(initialIndex).toBeGreaterThan(0);

  for (let count = 1; count <= 5; count += 1) {
    vi.setSystemTime(new Date(`2026-02-01T00:00:0${count}.000Z`));
    act(() => useChatStore.getState().addMention(
      KICK.id,
      { id: `top-${count}`, content: `top arrival ${count}`, sender: { id: count, username: `u${count}`, identity: {} }, created_at: new Date().toISOString() },
      "mention",
    ));
    expect(latestProps().firstItemIndex).toBe(initialIndex);
    expect(rowTexts(view)[0]).toContain(`top arrival ${count}`);
  }
  expect(rowTexts(view)[5]).toContain("seeded 19");

  act(() => latestProps().onScroll({ currentTarget: { scrollTop: 300 } }));
  vi.setSystemTime(new Date("2026-02-01T00:00:10.000Z"));
  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "live-6", content: "live six", sender: { id: 6, username: "u6", identity: {} }, created_at: new Date().toISOString() },
    "mention",
  ));
  expect(latestProps().firstItemIndex).toBe(initialIndex - 1);

  vi.setSystemTime(new Date("2026-02-01T00:00:11.000Z"));
  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "live-7", content: "live seven", sender: { id: 7, username: "u7", identity: {} }, created_at: new Date().toISOString() },
    "mention",
  ));
  expect(latestProps().firstItemIndex).toBe(initialIndex - 2);

  act(() => latestProps().onScroll({ currentTarget: { scrollTop: 0 } }));
  vi.setSystemTime(new Date("2026-02-01T00:00:12.000Z"));
  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "live-8", content: "live eight", sender: { id: 8, username: "u8", identity: {} }, created_at: new Date().toISOString() },
    "mention",
  ));
  expect(latestProps().firstItemIndex).toBe(initialIndex - 2);
  expect(rowTexts(view)[0]).toContain("live eight");
});

it("starts at the top again after the list was cleared while scrolled down", () => {
  const arrive = (index) => act(() => useChatStore.setState((state) => ({
    mentions: { ...state.mentions, [KICK.id]: [...(state.mentions[KICK.id] ?? []), makeMention(KICK.id, index)] },
  })));
  useChatStore.setState({ mentions: { [KICK.id]: Array.from({ length: 20 }, (_, index) => makeMention(KICK.id, index)) } });
  render(<Mentions setActiveChatroom={() => {}} onJumpToMention={() => {}} settings={SETTINGS} />);
  act(() => latestProps().onScroll({ currentTarget: { scrollTop: 300 } }));

  act(() => useChatStore.getState().clearAllMentions());
  arrive(30);
  const index = latestProps().firstItemIndex;
  arrive(31);
  expect(latestProps().firstItemIndex).toBe(index);
});

it("does not shift the anchor for filter changes, room appends, read marks or removals", () => {
  const kickMention = makeMention(KICK.id, 1, { content: "kick single", timestamp: makeTimestamp(1) });
  const otherMention = makeMention(OTHER.id, 2, { content: "other newer", timestamp: makeTimestamp(2) });
  useChatStore.setState({ mentions: { [KICK.id]: [kickMention], [OTHER.id]: [otherMention] } });
  const view = render(<Mentions setActiveChatroom={() => {}} onJumpToMention={() => {}} settings={SETTINGS} />);

  const initialIndex = latestProps().firstItemIndex;
  expect(rowTexts(view)[0]).toContain("other newer");

  // Switching from the single-room list [kick] to the all list [other, kick] looks like a prepend by keys alone.
  selectRoom(view, "All Chatrooms", "Kick Room");
  expect(latestProps().firstItemIndex).toBe(initialIndex);
  selectRoom(view, "Kick Room", "All Chatrooms");
  expect(latestProps().firstItemIndex).toBe(initialIndex);

  selectRoom(view, "All Chatrooms", "Kick Room");
  act(() => useChatStore.getState().addMention(
    KICK.id,
    { id: "append", content: "room append", sender: { id: 4, username: "four", identity: {} }, created_at: new Date().toISOString() },
    "mention",
  ));
  expect(latestProps().firstItemIndex).toBe(initialIndex);
  expect(rowTexts(view)[1]).toContain("room append");

  act(() => useChatStore.getState().markMentionAsRead(kickMention.id));
  expect(latestProps().firstItemIndex).toBe(initialIndex);

  act(() => useChatStore.getState().deleteMention(kickMention.id));
  expect(latestProps().firstItemIndex).toBe(initialIndex);
  expect(rowTexts(view)).toHaveLength(1);
});
