import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./support/memoryLocalStorage";
import "./support/storeIsolation";
import "./support/messageStubs";

const tabs = vi.hoisted(() => ({ renders: new Map(), props: new Map() }));
const drag = vi.hoisted(() => ({ callbacks: [] }));
const settingsRef = vi.hoisted(() => ({
  value: { general: { showTabImages: false }, customTheme: { current: "default" } },
}));

vi.mock("@atlaskit/pragmatic-drag-and-drop/element/adapter", () => ({
  monitorForElements: vi.fn((options) => {
    drag.callbacks.push(options.onDrop);
    return () => {};
  }),
}));
vi.mock("@atlaskit/pragmatic-drag-and-drop-auto-scroll/element", () => ({
  autoScrollForElements: vi.fn(() => () => {}),
}));
vi.mock("../src/renderer/src/providers/SettingsProvider", () => ({
  useSettings: () => ({ settings: settingsRef.value, updateSettings: () => {} }),
}));
vi.mock("../src/renderer/src/components/Navbar/ChatroomTab", async () => {
  const { memo, useEffect } = await import("react");
  const Tab = memo(function ChatroomTabMock(props) {
    const id = props.chatroom.id;
    tabs.renders.set(id, (tabs.renders.get(id) ?? 0) + 1);
    tabs.props.set(id, props);
    useEffect(() => () => { tabs.props.delete(id); }, [id]);
    return <div data-testid={`tab-${id}`} />;
  });
  Tab.displayName = "ChatroomTab";
  return { default: Tab };
});

import Navbar from "../src/renderer/src/components/Navbar";
import useChatStore from "../src/renderer/src/providers/ChatProvider";

const kick = (id, order, name = `Kick ${id}`) => ({
  id,
  key: `kick:${id}`,
  platform: "kick",
  username: `kick_${id}`,
  displayName: name,
  streamerData: { id, user: { username: `kick_${id}` } },
  order,
});
const twitch = (id, order, name = `Twitch ${id}`) => ({
  id: `twitch:${id}`,
  key: `twitch:${id}`,
  platform: "twitch",
  broadcasterId: String(id),
  username: `twitch_${id}`,
  displayName: name,
  order,
});

const setState = (state) =>
  useChatStore.setState({
    chatrooms: [],
    pairs: [],
    messages: {},
    splitPaneChatrooms: [],
    currentChatroomId: null,
    kickConnectionStates: {},
    twitchStates: {},
    twitchStatus: {},
    ...state,
  });

const renderCounts = () => Object.fromEntries(tabs.renders);

beforeEach(() => {
  tabs.renders.clear();
  tabs.props.clear();
  drag.callbacks.length = 0;
  window.app = {
    store: { get: vi.fn(async () => ({})), onUpdate: vi.fn(() => () => {}) },
    logs: { add: vi.fn(), updateDeleted: vi.fn() },
    replyLogs: { add: vi.fn(), updateDeleted: vi.fn() },
    telemetry: { recordError: vi.fn() },
  };
});

afterEach(() => {
  cleanup();
  delete window.app;
});

it("only rerenders the tab whose room metadata changed", () => {
  const rooms = [
    ...Array.from({ length: 40 }, (_, i) => kick(i + 1, i)),
    ...Array.from({ length: 10 }, (_, i) => twitch(i + 1, 40 + i)),
  ];
  setState({ chatrooms: rooms });
  render(<Navbar currentChatroomId={1} onSelectChatroom={vi.fn()} />);
  expect(tabs.renders.size).toBe(50);
  const before = new Map(tabs.props);
  tabs.renders.clear();

  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        room.id === 7 ? { ...room, streamerData: { ...room.streamerData, title: "new title" } } : room,
      ),
    }));
  });

  expect(renderCounts()).toEqual({ 7: 1 });
  for (const [id, props] of tabs.props) {
    if (id === 7) continue;
    expect(props.chatroom).toBe(before.get(id).chatroom);
    expect(props.combineTargets).toBe(before.get(id).combineTargets);
    expect(props.onRemoveChatroom).toBe(before.get(id).onRemoveChatroom);
    expect(props.onRename).toBe(before.get(id).onRename);
    expect(props.onRenameSubmit).toBe(before.get(id).onRenameSubmit);
    expect(props.onCombine).toBe(before.get(id).onCombine);
    expect(props.onSeparate).toBe(before.get(id).onSeparate);
  }
  expect(tabs.props.get(7).chatroom.streamerData.title).toBe("new title");
  expect(tabs.props.get(7).combineTargets).toBe(before.get(7).combineTargets);
});

it("keeps combined targets and names current across rename, reorder, pair and platform changes", () => {
  const rooms = [
    kick(1, 0, "Alpha"),
    kick(2, 1, "Beta"),
    kick(3, 2, "Kick Three"),
    twitch(10, 3, "Twitch One"),
    twitch(11, 4, "Twitch Two"),
  ];
  setState({
    chatrooms: rooms,
    pairs: [{ kickId: 1, twitchId: "twitch:10", combined: false, target: "kick" }],
  });
  render(<Navbar currentChatroomId={1} onSelectChatroom={vi.fn()} />);

  const targets = (id) => tabs.props.get(id).combineTargets?.map(({ kickId, twitchId, label }) => ({ kickId, twitchId, label }));
  expect(tabs.props.get(1).combineTargets).toEqual([
    { kickId: 1, twitchId: "twitch:10", label: "Twitch One" },
  ]);
  expect(tabs.props.get(2).combineTargets).toEqual([
    { kickId: 2, twitchId: "twitch:11", label: "Twitch Two" },
  ]);
  expect(tabs.props.get(3).combineTargets).toEqual([
    { kickId: 3, twitchId: "twitch:11", label: "Twitch Two" },
  ]);
  expect(tabs.props.get("twitch:10").combineTargets).toEqual([
    { kickId: 1, twitchId: "twitch:10", label: "Alpha" },
  ]);
  expect(targets("twitch:11")).toEqual([
    { kickId: 2, twitchId: "twitch:11", label: "Beta" },
    { kickId: 3, twitchId: "twitch:11", label: "Kick Three" },
  ]);

  const pairedTarget = tabs.props.get(1).combineTargets;
  const unpairedTarget = tabs.props.get("twitch:11").combineTargets;
  const soloTarget = tabs.props.get(3).combineTargets;
  tabs.renders.clear();

  // Metadata that does not touch anything shown on tabs keeps every target array as is.
  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        room.id === 3 ? { ...room, streamerData: { ...room.streamerData, title: "changed" } } : room,
      ),
    }));
  });
  expect(tabs.props.get(1).combineTargets).toBe(pairedTarget);
  expect(tabs.props.get("twitch:11").combineTargets).toBe(unpairedTarget);

  // Renaming a room refreshes only the tab labels/targets that show its name.
  tabs.renders.clear();
  act(() => useChatStore.getState().renameChatroom(2, "Beta Renamed"));
  expect(renderCounts()).toEqual({ 2: 1, "twitch:11": 1 });
  expect(tabs.props.get(2).chatroom.displayName).toBe("Beta Renamed");
  expect(tabs.props.get("twitch:11").combineTargets.map((target) => target.label)).toEqual([
    "Beta Renamed",
    "Kick Three",
  ]);
  expect(tabs.props.get(1).combineTargets).toBe(pairedTarget);
  expect(tabs.props.get(3).combineTargets).toBe(soloTarget);

  // Reordering swaps both visible order/index and combine-target order.
  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (room.id === 1) return { ...room, order: 1 };
        if (room.id === 2) return { ...room, order: 2 };
        if (room.id === 3) return { ...room, order: 0 };
        return room;
      }),
    }));
  });
  expect([...tabs.props.keys()].map((id) => tabs.props.get(id).index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
  expect(tabs.props.get(3).index).toBe(0);
  expect(tabs.props.get("twitch:11").combineTargets.map((target) => target.label)).toEqual([
    "Kick Three",
    "Beta Renamed",
  ]);

  // Combining hides the Twitch room and turns its Kick partner into a combined tab with a child.
  act(() => useChatStore.getState().setPair(1, "twitch:10", true));
  expect(tabs.props.has("twitch:10")).toBe(false);
  expect(tabs.props.get(1).twitchChild.id).toBe("twitch:10");
  expect(tabs.props.get(1).combineTargets).toBeUndefined();
  expect(tabs.props.get(2).combineTargets.map((target) => target.label)).toEqual(["Twitch Two"]);

  // A hidden Twitch child's newest data reaches its combined Kick tab without rerendering the others.
  tabs.renders.clear();
  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        room.id === "twitch:10" ? { ...room, live: true, title: "Live Now" } : room,
      ),
    }));
  });
  expect(renderCounts()).toEqual({ 1: 1 });
  expect(tabs.props.get(1).twitchChild.live).toBe(true);
  expect(tabs.props.get(1).twitchChild.title).toBe("Live Now");

  // Separating restores the tab and its current pair target.
  act(() => useChatStore.getState().setPair(1, "twitch:10", false));
  expect(tabs.props.has("twitch:10")).toBe(true);
  expect(tabs.props.get("twitch:10").combineTargets).toEqual([
    { kickId: 1, twitchId: "twitch:10", label: "Alpha" },
  ]);

  // A platform change moves the room into the other platform's target lists.
  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        room.id === 3 ? { ...room, platform: "twitch" } : room,
      ),
    }));
  });
  expect(tabs.props.get(3).chatroom.platform).toBe("twitch");
  expect(tabs.props.get(3).combineTargets).toEqual([
    { kickId: 2, twitchId: 3, label: "Beta Renamed" },
  ]);
  expect(tabs.props.get(2).combineTargets.map((target) => target.label)).toEqual(["Kick Three", "Twitch Two"]);
  expect(tabs.props.get("twitch:11").combineTargets).toEqual([
    { kickId: 2, twitchId: "twitch:11", label: "Beta Renamed" },
  ]);
});

it("removes with the latest selection, pair and current room", async () => {
  setState({
    chatrooms: [kick(1, 0), twitch(10, 1), kick(2, 2), kick(3, 3)],
    pairs: [{ kickId: 1, twitchId: "twitch:10", combined: true, target: "kick" }],
  });
  const firstSelect = vi.fn();
  const secondSelect = vi.fn();
  const { rerender } = render(<Navbar currentChatroomId={1} onSelectChatroom={firstSelect} />);
  const remove = tabs.props.get(1).onRemoveChatroom;
  expect(tabs.props.get(1).twitchChild.id).toBe("twitch:10");

  rerender(<Navbar currentChatroomId={1} onSelectChatroom={secondSelect} />);
  expect(tabs.props.get(1).onRemoveChatroom).toBe(remove);
  await act(async () => {
    await remove(1);
  });

  expect(useChatStore.getState().chatrooms.map((room) => room.id)).toEqual([2, 3]);
  expect(secondSelect).toHaveBeenCalledWith(2);
  expect(firstSelect).not.toHaveBeenCalled();
});

it("removes the room that is newest in the main pane", async () => {
  setState({ chatrooms: [kick(1, 0), kick(2, 1), kick(3, 2)] });
  const firstSelect = vi.fn();
  const secondSelect = vi.fn();
  const { rerender } = render(<Navbar currentChatroomId={1} onSelectChatroom={firstSelect} />);
  const remove = tabs.props.get(2).onRemoveChatroom;
  rerender(<Navbar currentChatroomId={2} onSelectChatroom={secondSelect} />);

  await act(async () => {
    await remove(2);
  });
  expect(useChatStore.getState().chatrooms.map((room) => room.id)).toEqual([1, 3]);
  expect(secondSelect).toHaveBeenCalledWith(3);
  expect(firstSelect).not.toHaveBeenCalled();
});

it("submits the newest rename text without rerendering other tabs while typing", () => {
  setState({ chatrooms: [kick(1, 0), kick(2, 1), kick(3, 2)] });
  render(<Navbar currentChatroomId={1} onSelectChatroom={vi.fn()} />);
  const { onRename, onRenameSubmit, setEditingName } = tabs.props.get(2);

  act(() => onRename({ chatroomId: 2, currentDisplayName: "Kick 2" }));
  expect(tabs.props.get(2).editingChatroomId).toBe(2);
  expect(tabs.props.get(1).editingChatroomId).toBe(2);
  tabs.renders.clear();

  act(() => setEditingName("Kick Two"));
  expect(renderCounts()).toEqual({ 2: 1 });
  expect(tabs.props.get(2).editingName).toBe("Kick Two");
  expect(tabs.props.get(1).editingName).toBe("");
  expect(tabs.props.get(2).onRenameSubmit).toBe(onRenameSubmit);

  act(() => onRenameSubmit(2));
  expect(useChatStore.getState().chatrooms.find((room) => room.id === 2).displayName).toBe("Kick Two");
  expect(tabs.props.get(2).editingChatroomId).toBeNull();
  expect(tabs.props.get(2).editingName).toBe("");
});

it("drops a dragged tab into the latest order and keeps its hidden child behind it", () => {
  setState({
    chatrooms: [kick(1, 0), twitch(10, 1), kick(2, 2), kick(3, 3)],
    pairs: [{ kickId: 1, twitchId: "twitch:10", combined: true, target: "kick" }],
  });
  render(<Navbar currentChatroomId={1} onSelectChatroom={vi.fn()} />);
  expect(drag.callbacks).toHaveLength(1);
  const firstOnDrop = drag.callbacks[0];

  act(() => {
    useChatStore.setState((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (room.id === 3) return { ...room, order: 0, streamerData: { ...room.streamerData, title: "moved" } };
        if (room.id === 1) return { ...room, order: 1 };
        if (room.id === "twitch:10") return { ...room, order: 2 };
        if (room.id === 2) return { ...room, order: 3 };
        return room;
      }),
    }));
  });
  expect(drag.callbacks).toHaveLength(1);

  act(() => {
    firstOnDrop({
      source: { data: { type: "chatroom-tab", chatroomId: 2 } },
      location: { current: { dropTargets: [{ data: { type: "chatroom-list", index: 0 } }] } },
    });
  });
  expect(useChatStore.getState().chatrooms.map((room) => room.id)).toEqual([2, 3, 1, "twitch:10"]);
});

it("opens a room in a split pane and reflects current split membership", () => {
  setState({
    chatrooms: [kick(1, 0), kick(2, 1), kick(3, 2)],
    currentChatroomId: 1,
    splitPaneChatrooms: [2],
  });
  render(<Navbar currentChatroomId={1} onSelectChatroom={vi.fn()} selectedChatroomId={2} onTabSelect={vi.fn()} />);
  expect(tabs.props.get(1).canOpenInSplitPane).toBe(false);
  expect(tabs.props.get(2).canOpenInSplitPane).toBe(false);
  expect(tabs.props.get(3).canOpenInSplitPane).toBe(true);
  expect(tabs.props.get(2).currentChatroomId).toBe(2);
  const openInSplit = tabs.props.get(3).onOpenInSplitPane;
  tabs.renders.clear();

  act(() => openInSplit(3));
  expect(useChatStore.getState().splitPaneChatrooms).toEqual([2, 3]);
  expect(tabs.props.get(3).onOpenInSplitPane).toBe(openInSplit);
  expect(tabs.props.get(3).canOpenInSplitPane).toBe(false);
  expect(renderCounts()).toEqual({ 3: 1 });
});
