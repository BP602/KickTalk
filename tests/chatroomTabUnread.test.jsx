import { Profiler } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/componentStubs";
import "./support/messageStubs";
import { act, cleanup, render, screen } from "@testing-library/react";
import ChatroomTab from "../src/renderer/src/components/Navbar/ChatroomTab";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

const kickRoom = {
  id: 42,
  platform: "kick",
  username: "kick_room",
  displayName: "Kick Room",
  streamerData: { user: { username: "kick_room" } },
};
const twitchRoom = {
  id: "twitch:42",
  platform: "twitch",
  broadcasterId: "42",
  username: "twitch_room",
  displayName: "Twitch Room",
  slug: "twitch_room",
};
const singleRoom = { ...kickRoom, id: 7, username: "single", displayName: "Single" };

const row = (id, extra = {}) => ({
  id,
  chatroom_id: 42,
  type: "message",
  content: `row ${id}`,
  sender: { id: 1, username: "chatter" },
  isRead: false,
  ...extra,
});

const tabProps = (chatroom, extra = {}) => ({
  chatroom,
  twitchChild: null,
  combineTargets: [],
  onCombine: vi.fn(),
  onSeparate: vi.fn(),
  index: 0,
  currentChatroomId: 999,
  onSelectChatroom: vi.fn(),
  onRemoveChatroom: vi.fn(),
  onRename: vi.fn(),
  editingChatroomId: null,
  editingName: "",
  setEditingName: vi.fn(),
  onRenameSubmit: vi.fn(),
  setEditingChatroomId: vi.fn(),
  renameInputRef: { current: null },
  settings: { general: { showTabImages: false }, customTheme: { current: "default" } },
  onOpenInSplitPane: vi.fn(),
  canOpenInSplitPane: true,
  ...extra,
});

const renderTab = (chatroom, extra) => render(<ChatroomTab {...tabProps(chatroom, extra)} />);
const unread = () => screen.getByRole("tab").querySelector(".unreadCountIndicator").textContent;
const tab = () => screen.getByRole("tab");

beforeEach(() => {
  window.app = {
    store: { get: vi.fn(async () => ({})), onUpdate: vi.fn(() => () => {}) },
    logs: { add: vi.fn(), updateDeleted: vi.fn() },
    replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
    telemetry: { recordError: vi.fn() },
  };
  useChatStore.setState({
    chatrooms: [kickRoom, twitchRoom, singleRoom],
    pairs: [{ kickId: 42, twitchId: "twitch:42", combined: true, target: "kick" }],
    messages: {},
    currentChatroomId: null,
    splitPaneChatrooms: [],
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.app;
});

it("counts both halves of a paired tab and clears both when the room is read", () => {
  vi.useFakeTimers();
  useChatStore.setState({
    messages: {
      42: [row("k1"), row("k2", { isRead: true }), row("k3", { type: "system" })],
      "twitch:42": [row("t1"), row("t2"), row("t3", { type: "system" })],
    },
  });
  renderTab(kickRoom, { twitchChild: twitchRoom });

  expect(unread()).toBe("3 unread messages");
  expect(tab().classList.contains("hasUnread")).toBe(true);
  expect(tab().getAttribute("aria-describedby")).toContain("chatroom-unread-42");

  // Rolling a combined pair on screen reads its Twitch half; the combined tab drops to the Kick half's count.
  act(() => useChatStore.getState().setCurrentChatroom(42));
  expect(useChatStore.getState().messages[42].some((message) => !message.isRead)).toBe(true);
  expect(useChatStore.getState().messages["twitch:42"].every((message) => message.isRead)).toBe(true);
  expect(unread()).toBe("3 unread messages");
  act(() => vi.advanceTimersByTime(1000));
  expect(unread()).toBe("1 unread messages");

  act(() => useChatStore.getState().markChatroomMessagesAsRead(42));

  expect(useChatStore.getState().messages[42].every((message) => message.isRead)).toBe(true);
  expect(useChatStore.getState().messages["twitch:42"].every((message) => message.isRead)).toBe(true);
  expect(unread()).toBe("");
  expect(tab().classList.contains("hasUnread")).toBe(false);
  expect(tab().getAttribute("aria-describedby")).not.toContain("chatroom-unread-42");

  // Replacing the paired room's list must refresh the combined count, not reuse the old list's count.
  act(() => {
    useChatStore.setState((state) => ({
      messages: {
        ...state.messages,
        "twitch:42": [...state.messages["twitch:42"], row("t4", { chatroom_id: "twitch:42" })],
      },
    }));
  });

  expect(unread()).toBe("1 unread messages");
  expect(tab().classList.contains("hasUnread")).toBe(true);

  act(() => useChatStore.getState().markChatroomMessagesAsRead(42));

  expect(unread()).toBe("");
  expect(tab().classList.contains("hasUnread")).toBe(false);
});

it("marks read without cloning already-read rows or republishing an unchanged list", () => {
  const read = row("r1", { isRead: true });
  const unread = row("u1");
  const twitchRead = row("t1", { isRead: true });
  useChatStore.setState({
    messages: { 42: [read, unread], "twitch:42": [twitchRead] },
  });
  let publications = 0;
  const unsub = useChatStore.subscribe(() => { publications++; });

  act(() => useChatStore.getState().markChatroomMessagesAsRead(42));

  const messages = useChatStore.getState().messages;
  expect(messages[42][0]).toBe(read);
  expect(messages[42][1]).not.toBe(unread);
  expect(messages[42][1].isRead).toBe(true);
  expect(messages["twitch:42"][0]).toBe(twitchRead);
  expect(publications).toBe(1);

  act(() => useChatStore.getState().markChatroomMessagesAsRead(42));
  expect(useChatStore.getState().messages[42][1]).toBe(messages[42][1]);
  expect(useChatStore.getState().messages).toBe(messages);
  expect(publications).toBe(1);
  unsub();
});

it("recomputes after a list is replaced, missing, or reopened with new rows", () => {
  renderTab(singleRoom);

  expect(unread()).toBe("");

  act(() => {
    useChatStore.setState({ messages: { 7: [row("s1", { chatroom_id: 7, type: "system" })] } });
  });
  expect(unread()).toBe("");

  const unreadList = [row("u1", { chatroom_id: 7 }), row("u2", { chatroom_id: 7, isRead: true })];
  act(() => useChatStore.setState({ messages: { 7: unreadList } }));
  expect(unread()).toBe("1 unread messages");

  // A fresh list for the same room with every row read must not keep the prior list's cached count.
  act(() => {
    useChatStore.setState({
      messages: { 7: [row("u1", { chatroom_id: 7, isRead: true }), row("u2", { chatroom_id: 7, isRead: true })] },
    });
  });
  expect(unread()).toBe("");

  // Close drops the room's list; reopening with fresh rows starts a new count.
  act(() => {
    useChatStore.setState((state) => {
      const { 7: _closed, ...messages } = state.messages;
      return { messages };
    });
  });
  expect(unread()).toBe("");

  act(() => {
    useChatStore.setState({ messages: { 7: [row("reopen", { chatroom_id: 7 })] } });
  });
  expect(unread()).toBe("1 unread messages");
});

it("does not render for unrelated writes, same-count replacements, or a coalesced count change", () => {
  vi.useFakeTimers();
  useChatStore.setState({
    messages: { 7: [row("a", { chatroom_id: 7 }), row("b", { chatroom_id: 7 })] },
  });
  const onRender = vi.fn();
  render(
    <Profiler id="chatroom-tab" onRender={onRender}>
      <ChatroomTab {...tabProps(singleRoom)} />
    </Profiler>,
  );
  expect(unread()).toBe("2 unread messages");
  onRender.mockClear();

  act(() => useChatStore.setState({ donators: ["unrelated"] }));
  expect(onRender).not.toHaveBeenCalled();

  act(() => {
    useChatStore.setState({
      messages: { 7: [row("c", { chatroom_id: 7 }), row("d", { chatroom_id: 7 }), row("e", { chatroom_id: 7, isRead: true })] },
    });
  });
  expect(unread()).toBe("2 unread messages");
  expect(onRender).not.toHaveBeenCalled();

  // Still unread: the parent tab does not commit; the isolated count text settles on the timer.
  act(() => {
    useChatStore.setState({
      messages: { 7: [row("f", { chatroom_id: 7 }), row("g", { chatroom_id: 7 }), row("h", { chatroom_id: 7 })] },
    });
  });
  expect(onRender).not.toHaveBeenCalled();
  expect(unread()).toBe("2 unread messages");
  act(() => vi.advanceTimersByTime(1000));
  expect(unread()).toBe("3 unread messages");
  expect(onRender).toHaveBeenCalledTimes(1);
});

it("updates immediately on first unread and clear, and coalesces count changes to the exact total", () => {
  vi.useFakeTimers();
  useChatStore.setState({ messages: { 7: [] } });
  renderTab(singleRoom);
  expect(unread()).toBe("");
  expect(tab().getAttribute("aria-describedby")).not.toContain("chatroom-unread-7");

  const setUnread = (count) =>
    act(() =>
      useChatStore.setState({
        messages: { 7: Array.from({ length: count }, (_, i) => row(`m${count}-${i}`, { chatroom_id: 7 })) },
      }),
    );

  setUnread(1);
  expect(unread()).toBe("1 unread messages");
  expect(tab().classList.contains("hasUnread")).toBe(true);
  expect(tab().getAttribute("aria-describedby")).toContain("chatroom-unread-7");
  expect(screen.getByRole("tab").querySelector(".unreadCountIndicator").getAttribute("aria-hidden")).toBe("false");

  setUnread(2);
  setUnread(5);
  expect(unread()).toBe("1 unread messages");
  act(() => vi.advanceTimersByTime(999));
  expect(unread()).toBe("1 unread messages");
  act(() => vi.advanceTimersByTime(1));
  expect(unread()).toBe("5 unread messages");

  // Another burst settles on whatever the exact current count is, not an earlier pending one.
  setUnread(6);
  setUnread(9);
  act(() => vi.advanceTimersByTime(500));
  setUnread(12);
  act(() => vi.advanceTimersByTime(1000));
  expect(unread()).toBe("12 unread messages");

  setUnread(0);
  expect(unread()).toBe("");
  expect(tab().classList.contains("hasUnread")).toBe(false);
  expect(tab().getAttribute("aria-describedby")).not.toContain("chatroom-unread-7");
  expect(screen.getByRole("tab").querySelector(".unreadCountIndicator").getAttribute("aria-hidden")).toBe("true");
  expect(vi.getTimerCount()).toBe(0);
});

it("shares one timer between tabs and clears it when they unmount", () => {
  vi.useFakeTimers();
  useChatStore.setState({
    chatrooms: [kickRoom, twitchRoom, singleRoom, { ...kickRoom, id: 8, username: "other", displayName: "Other" }],
    messages: { 7: [row("a", { chatroom_id: 7 })], 8: [row("b", { chatroom_id: 8 })] },
  });
  const otherRoom = { ...kickRoom, id: 8, username: "other", displayName: "Other" };
  const view = render(
    <>
      <ChatroomTab {...tabProps(singleRoom)} />
      <ChatroomTab {...tabProps(otherRoom)} />
    </>,
  );
  expect(screen.getAllByRole("tab").map((node) => node.querySelector(".unreadCountIndicator").textContent)).toEqual([
    "1 unread messages",
    "1 unread messages",
  ]);

  act(() => {
    useChatStore.setState({
      messages: {
        7: [row("a", { chatroom_id: 7 }), row("b", { chatroom_id: 7 }), row("c", { chatroom_id: 7 })],
        8: [row("d", { chatroom_id: 8 }), row("e", { chatroom_id: 8 })],
      },
    });
  });
  expect(vi.getTimerCount()).toBe(1);
  expect(screen.getAllByRole("tab").map((node) => node.querySelector(".unreadCountIndicator").textContent)).toEqual([
    "1 unread messages",
    "1 unread messages",
  ]);
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getAllByRole("tab").map((node) => node.querySelector(".unreadCountIndicator").textContent)).toEqual([
    "3 unread messages",
    "2 unread messages",
  ]);

  act(() => {
    useChatStore.setState({
      messages: { 7: [row("a", { chatroom_id: 7 }), row("b", { chatroom_id: 7 })] },
    });
  });
  expect(vi.getTimerCount()).toBe(1);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(2000));
});

it("stops count text updates while the document is hidden and settles on return", () => {
  vi.useFakeTimers();
  const original = Object.getOwnPropertyDescriptor(document, "hidden");
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  try {
    useChatStore.setState({ messages: { 7: [row("a", { chatroom_id: 7 })] } });
    renderTab(singleRoom);
    expect(unread()).toBe("1 unread messages");

    hidden = true;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => {
      useChatStore.setState({
        messages: { 7: [row("a", { chatroom_id: 7 }), row("b", { chatroom_id: 7 }), row("c", { chatroom_id: 7 })] },
      });
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(unread()).toBe("1 unread messages");

    hidden = false;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(unread()).toBe("3 unread messages");
    expect(tab().classList.contains("hasUnread")).toBe(true);
  } finally {
    if (original) Object.defineProperty(document, "hidden", original);
    else delete document.hidden;
  }
});
