import "@assets/styles/components/Navbar.scss";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useChatStore from "../providers/ChatProvider";
import { useSettings } from "../providers/SettingsProvider";
import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { autoScrollForElements } from "@atlaskit/pragmatic-drag-and-drop-auto-scroll/element";
import ChatroomTab from "./Navbar/ChatroomTab";

const NO_PAIRS = [];
const NO_CHILDREN = new Map();
const roomName = (room) => room.displayName || room.username;

const sameTargets = (previous, next) =>
  previous.length === next.length &&
  previous.every((target, index) => {
    const other = next[index];
    return (
      target.kickId === other.kickId &&
      target.twitchId === other.twitchId &&
      target.label === other.label
    );
  });

// `currentChatroomId` is the main pane's room. With split panes, the highlighted tab and tab clicks
// belong to the pane whose composer was last focused: `selectedChatroomId` and `onTabSelect`.
const Navbar = ({
  currentChatroomId,
  onSelectChatroom,
  selectedChatroomId = currentChatroomId,
  onTabSelect = onSelectChatroom,
}) => {
  const { settings } = useSettings();
  const removeChatroom = useChatStore((state) => state.removeChatroom);
  const renameChatroom = useChatStore((state) => state.renameChatroom);
  const reorderChatrooms = useChatStore((state) => state.reorderChatrooms);
  const setPair = useChatStore((state) => state.setPair);
  const chatrooms = useChatStore((state) => state.chatrooms);
  const pairs = useChatStore((state) => state.pairs ?? NO_PAIRS);

  // A Twitch room combined with a Kick room has no tab: the Kick room's tab stands for both. Rooms that are
  // paired but shown separately, or not paired, each keep their own tab and can be combined from it.
  const combineTargetsCache = useRef(new Map());
  const layoutCache = useRef(null);
  const { visibleChatrooms, childByAnchor, combineTargets } = useMemo(() => {
    const sorted = [...chatrooms].sort((a, b) => (a.order || 0) - (b.order || 0));
    const cached = layoutCache.current;
    const sameLayout =
      cached &&
      cached.rooms.length === sorted.length &&
      cached.pairs.length === pairs.length &&
      sorted.every((room, index) => {
        const previous = cached.rooms[index];
        return previous.id === room.id && previous.platform === room.platform && previous.name === roomName(room);
      }) &&
      pairs.every((pair, index) => {
        const previous = cached.pairs[index];
        return (
          previous.kickId === pair.kickId &&
          previous.twitchId === pair.twitchId &&
          previous.combined === pair.combined
        );
      });
    if (sameLayout) {
      const { hidden, childIdByAnchor, combineTargets } = cached;
      let childByAnchor = NO_CHILDREN;
      if (childIdByAnchor.size) {
        const byId = new Map(sorted.map((room) => [room.id, room]));
        childByAnchor = new Map(Array.from(childIdByAnchor, ([anchorId, childId]) => [anchorId, byId.get(childId)]));
      }
      return {
        visibleChatrooms: sorted.filter((room) => !hidden.has(room.id)),
        childByAnchor,
        combineTargets,
      };
    }

    const byId = new Map(sorted.map((room) => [room.id, room]));
    const pairOfKick = new Map();
    const pairOfTwitch = new Map();
    const children = new Map();
    const hidden = new Set();
    for (const pair of pairs) {
      if (!byId.has(pair.kickId) || !byId.has(pair.twitchId)) continue;
      pairOfKick.set(pair.kickId, pair);
      pairOfTwitch.set(pair.twitchId, pair);
      if (pair.combined) {
        children.set(pair.kickId, byId.get(pair.twitchId));
        hidden.add(pair.twitchId);
      }
    }

    const targets = new Map();
    const cache = combineTargetsCache.current;
    const visibleTargetIds = new Set();
    for (const room of sorted) {
      if (hidden.has(room.id) || children.has(room.id)) continue;
      const isTwitch = room.platform === "twitch";
      const pair = isTwitch ? pairOfTwitch.get(room.id) : pairOfKick.get(room.id);
      const nextTargets = [];
      if (pair) {
        const other = byId.get(isTwitch ? pair.kickId : pair.twitchId);
        nextTargets.push({ kickId: pair.kickId, twitchId: pair.twitchId, label: roomName(other) });
      } else {
        for (const other of sorted) {
          if ((other.platform === "twitch") === isTwitch) continue;
          if ((other.platform === "twitch" ? pairOfTwitch : pairOfKick).has(other.id)) continue;
          nextTargets.push({
            kickId: isTwitch ? other.id : room.id,
            twitchId: isTwitch ? room.id : other.id,
            label: roomName(other),
          });
        }
      }
      // Reuse the previous array when its contents are unchanged so unchanged tabs stay memoized.
      const previous = cache.get(room.id);
      const stableTargets = previous && sameTargets(previous, nextTargets) ? previous : nextTargets;
      if (stableTargets !== previous) cache.set(room.id, stableTargets);
      targets.set(room.id, stableTargets);
      visibleTargetIds.add(room.id);
    }
    for (const id of cache.keys()) {
      if (!visibleTargetIds.has(id)) cache.delete(id);
    }

    layoutCache.current = {
      rooms: sorted.map((room) => ({ id: room.id, platform: room.platform, name: roomName(room) })),
      pairs: pairs.map((pair) => ({ kickId: pair.kickId, twitchId: pair.twitchId, combined: pair.combined })),
      hidden,
      childIdByAnchor: new Map(Array.from(children, ([anchorId, child]) => [anchorId, child.id])),
      combineTargets: targets,
    };

    return {
      visibleChatrooms: sorted.filter((room) => !hidden.has(room.id)),
      childByAnchor: children,
      combineTargets: targets,
    };
  }, [chatrooms, pairs]);
  const addToSplitPane = useChatStore((state) => state.addToSplitPane);
  const splitPaneChatrooms = useChatStore((state) => state.splitPaneChatrooms);
  const wrapChatroomsList = settings?.general?.wrapChatroomsList;

  const [editingChatroomId, setEditingChatroomId] = useState(null);
  const [editingName, setEditingName] = useState("");

  const renameInputRef = useRef(null);
  const navbarContainerRef = useRef(null);
  const editingNameRef = useRef("");

  // Actions and effects stay subscribed once and read the newest props and state through this ref.
  const latestRef = useRef(null);
  latestRef.current = {
    visibleChatrooms,
    childByAnchor,
    currentChatroomId,
    onSelectChatroom,
    removeChatroom,
    renameChatroom,
    reorderChatrooms,
    setPair,
    addToSplitPane,
  };

  const handleEditingNameChange = useCallback((name) => {
    editingNameRef.current = name;
    setEditingName(name);
  }, []);

  // Removing a combined tab removes both of its rooms, unless `only` names just the one room.
  const handleRemoveChatroom = useCallback(async (chatroomId, { only = false } = {}) => {
    const { visibleChatrooms, childByAnchor, currentChatroomId, onSelectChatroom, removeChatroom } = latestRef.current;
    const child = only ? undefined : childByAnchor.get(chatroomId);
    const removed = child ? [child.id, chatroomId] : [chatroomId];

    const currentIndex = visibleChatrooms.findIndex((chatroom) => chatroom.id === chatroomId);
    for (const id of removed) await removeChatroom(id);

    // Removing a background tab keeps the room in the main panel.
    if (chatroomId !== currentChatroomId) return;

    // Get the remaining chatrooms after removal
    const remainingChatrooms = visibleChatrooms.filter((chatroom) => !removed.includes(chatroom.id));

    // If there are chatrooms available select next in list else select one behind
    if (remainingChatrooms.length) {
      const nextChatroom = remainingChatrooms[currentIndex] || remainingChatrooms[currentIndex - 1];
      if (nextChatroom) {
        onSelectChatroom(nextChatroom.id);
      }
    } else {
      onSelectChatroom(null);
    }
  }, []);

  // Setup drag and drop monitoring
  useEffect(() => {
    return monitorForElements({
      onDrop: ({ source, location }) => {
        if (source.data.type !== 'chatroom-tab') return;

        const destination = location.current.dropTargets[0];
        if (!destination) return;

        // Handle chatroom reordering
        if (destination.data.type === 'chatroom-list') {
          const { visibleChatrooms, childByAnchor, reorderChatrooms } = latestRef.current;
          const sourceId = source.data.chatroomId;
          const destinationIndex = destination.data.index;
          if (destinationIndex == null) return;

          // Tabs are the visible rooms; a combined tab's hidden Twitch room travels right behind its anchor.
          const current = Array.from(visibleChatrooms);
          const fromIndex = current.findIndex((chatroom) => chatroom.id === sourceId);
          const boundedDestinationIndex = Math.max(0, Math.min(destinationIndex, current.length - 1));

          if (fromIndex !== -1 && boundedDestinationIndex !== -1 && fromIndex !== boundedDestinationIndex) {
            const [removed] = current.splice(fromIndex, 1);
            current.splice(boundedDestinationIndex, 0, removed);
            reorderChatrooms(current.flatMap((room) => (childByAnchor.has(room.id) ? [room, childByAnchor.get(room.id)] : [room])));
          }
        }
      },
    });
  }, []);

  // Select a chatroom when none is selected, preferring one that is not already in a split pane
  useEffect(() => {
    if (visibleChatrooms.length > 0 && !currentChatroomId) {
      const room = visibleChatrooms.find((chatroom) => !splitPaneChatrooms.includes(chatroom.id)) ?? visibleChatrooms[0];
      onSelectChatroom(room.id);
    }
  }, [visibleChatrooms, currentChatroomId, onSelectChatroom, splitPaneChatrooms]);

  // Setup horizontal mouse wheel scrolling
  useEffect(() => {
    const navbarContainer = navbarContainerRef.current;
    if (!navbarContainer || wrapChatroomsList) {
      return undefined;
    }

    let scrollRAF = null;
    const handleWheel = (e) => {
      // Only handle vertical wheel events (convert to horizontal scroll). A list with no sideways overflow
      // (e.g. a vertical rail) keeps the native vertical wheel.
      if (navbarContainer.scrollWidth > navbarContainer.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();

        if (scrollRAF) {
          cancelAnimationFrame(scrollRAF);
        }

        scrollRAF = requestAnimationFrame(() => {
          // Scroll horizontally based on vertical wheel movement
          // Increase scroll amount for more responsive scrolling
          const scrollAmount = e.deltaY > 0 ? 60 : -60;
          navbarContainer.scrollLeft += scrollAmount;
          scrollRAF = null;
        });
      }
    };

    navbarContainer.addEventListener("wheel", handleWheel, { passive: false });

    return () => {
      if (scrollRAF) {
        cancelAnimationFrame(scrollRAF);
        scrollRAF = null;
      }
      navbarContainer.removeEventListener("wheel", handleWheel);
    };
  }, [wrapChatroomsList]);

  // Rename Chatroom
  const handleRename = useCallback(({ chatroomId, currentDisplayName }) => {
    editingNameRef.current = currentDisplayName;
    setEditingChatroomId(chatroomId);
    setEditingName(currentDisplayName);
    setTimeout(() => {
      renameInputRef.current?.focus();
    }, 250);
  }, []);

  const handleRenameSubmit = useCallback((chatroomId) => {
    const name = editingNameRef.current.trim();
    if (name) {
      latestRef.current.renameChatroom(chatroomId, name);
    }
    editingNameRef.current = "";
    setEditingChatroomId(null);
    setEditingName("");
  }, []);

  // Setup auto-scroll for navbar container (the actual scrollable element)
  useEffect(() => {
    const element = navbarContainerRef.current;
    if (!element) return;

    return autoScrollForElements({
      element,
      // Configure scroll zones - this makes it trigger sooner from the edge
      scrollSpeed: {
        // How fast to scroll (default is based on distance from edge)
        up: { maximum: 600 },
        down: { maximum: 600 },
        left: { maximum: 600 },
        right: { maximum: 600 }
      },
      // Make the scroll trigger zones larger (default is 50px from edge)
      threshold: ({ element: targetElement }) => {
        const width = targetElement.clientWidth;
        const height = targetElement.clientHeight;
        const edgeX = Math.max(40, Math.round(width * 0.08));
        const edgeY = Math.max(40, Math.round(height * 0.08));
        return {
          top: edgeY,
          bottom: edgeY,
          left: edgeX,
          right: edgeX,
        };
      }
    });
  }, []);

  const handleOpenInSplitPane = useCallback((chatroomId) => {
    latestRef.current.addToSplitPane(chatroomId);
  }, []);

  const handleCombine = useCallback(({ kickId, twitchId }) => latestRef.current.setPair?.(kickId, twitchId, true), []);
  const handleSeparate = useCallback(({ kickId, twitchId }) => latestRef.current.setPair?.(kickId, twitchId, false), []);

  return (
    <>
      {settings?.customTheme?.current === "swiss" && (
        <div className="swissChannels">
          <span>Channels</span>
          <span>{visibleChatrooms.length}</span>
        </div>
      )}
      <div
        className={clsx(
          "navbarContainer",
          wrapChatroomsList && "wrapChatroomList",
          settings?.general?.compactChatroomsList && "compactChatroomList",
        )}
        ref={navbarContainerRef}
        data-room-count={visibleChatrooms.length}
      >
        <div className="chatroomsList">
          <div className={clsx("chatroomsContainer", wrapChatroomsList && "chatroomsContainerWrapMode")}>
            {visibleChatrooms.map((chatroom, index) => (
              <ChatroomTab
                key={chatroom.id}
                chatroom={chatroom}
                twitchChild={childByAnchor.get(chatroom.id)}
                combineTargets={combineTargets.get(chatroom.id)}
                onCombine={handleCombine}
                onSeparate={handleSeparate}
                index={index}
                currentChatroomId={selectedChatroomId}
                onSelectChatroom={onTabSelect}
                onRemoveChatroom={handleRemoveChatroom}
                onRename={handleRename}
                editingChatroomId={editingChatroomId}
                editingName={editingChatroomId === chatroom.id ? editingName : ""}
                setEditingName={handleEditingNameChange}
                onRenameSubmit={handleRenameSubmit}
                setEditingChatroomId={setEditingChatroomId}
                renameInputRef={renameInputRef}
                settings={settings}
                onOpenInSplitPane={handleOpenInSplitPane}
                canOpenInSplitPane={chatroom.id !== currentChatroomId && !splitPaneChatrooms.includes(chatroom.id)}
              />
            ))}
          </div>
        </div>
      </div>
    </>
  );
};

export default Navbar;
