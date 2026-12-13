import "@assets/styles/components/Navbar.scss";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useChatStore, { MAX_SPLIT_PANE_COUNT } from "../providers/ChatProvider";
import { useSettings } from "../providers/SettingsProvider";
import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { autoScrollForElements } from "@atlaskit/pragmatic-drag-and-drop-auto-scroll/element";
import ChatroomTab from "./Navbar/ChatroomTab";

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
  const chatrooms = useChatStore((state) => state.chatrooms);
  const orderedChatrooms = useMemo(() => {
    return [...chatrooms].sort((a, b) => (a.order || 0) - (b.order || 0));
  }, [chatrooms]);
  const addToSplitPane = useChatStore((state) => state.addToSplitPane);
  const splitPaneChatrooms = useChatStore((state) => state.splitPaneChatrooms);
  const canAcceptMoreSplitPanes = splitPaneChatrooms.length < MAX_SPLIT_PANE_COUNT;
  const wrapChatroomsList = settings?.general?.wrapChatroomsList;

  const [editingChatroomId, setEditingChatroomId] = useState(null);
  const [editingName, setEditingName] = useState("");

  const renameInputRef = useRef(null);
  const navbarContainerRef = useRef(null);

  const handleRemoveChatroom = async (chatroomId) => {

    const currentIndex = orderedChatrooms.findIndex((chatroom) => chatroom.id === chatroomId);
    await removeChatroom(chatroomId);

    // Removing a background tab keeps the room in the main panel.
    if (chatroomId !== currentChatroomId) return;

    // Get the remaining chatrooms after removal
    const remainingChatrooms = orderedChatrooms.filter((chatroom) => chatroom.id !== chatroomId);

    // If there are chatrooms available select next in list else select one behind
    if (remainingChatrooms.length) {
      const nextChatroom = remainingChatrooms[currentIndex] || remainingChatrooms[currentIndex - 1];
      if (nextChatroom) {
        onSelectChatroom(nextChatroom.id);
      }
    } else {
      onSelectChatroom(null);
    }
  };

  // Setup drag and drop monitoring
  useEffect(() => {
    return monitorForElements({
      onDrop: ({ source, location }) => {
        if (source.data.type !== 'chatroom-tab') return;

        const destination = location.current.dropTargets[0];
        if (!destination) return;

        // Handle chatroom reordering
        if (destination.data.type === 'chatroom-list') {
          const sourceId = source.data.chatroomId;
          const destinationIndex = destination.data.index;
          if (destinationIndex == null) return;

          const current = Array.from(orderedChatrooms);
          const fromIndex = current.findIndex((chatroom) => chatroom.id === sourceId);
          const boundedDestinationIndex = Math.max(0, Math.min(destinationIndex, current.length - 1));

          if (fromIndex !== -1 && boundedDestinationIndex !== -1 && fromIndex !== boundedDestinationIndex) {
            const [removed] = current.splice(fromIndex, 1);
            current.splice(boundedDestinationIndex, 0, removed);
            reorderChatrooms(current);
          }
        }
      },
    });
  }, [orderedChatrooms, reorderChatrooms]);

  // Select a chatroom when none is selected, preferring one that is not already in a split pane
  useEffect(() => {
    if (orderedChatrooms.length > 0 && !currentChatroomId) {
      const room = orderedChatrooms.find((chatroom) => !splitPaneChatrooms.includes(chatroom.id)) ?? orderedChatrooms[0];
      onSelectChatroom(room.id);
    }
  }, [orderedChatrooms, currentChatroomId, onSelectChatroom, splitPaneChatrooms]);

  // Setup horizontal mouse wheel scrolling
  useEffect(() => {
    const navbarContainer = navbarContainerRef.current;
    if (!navbarContainer || wrapChatroomsList) {
      return undefined;
    }

    let scrollRAF = null;
    const handleWheel = (e) => {
      // Only handle vertical wheel events (convert to horizontal scroll)
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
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
  const handleRename = ({ chatroomId, currentDisplayName }) => {
    setEditingChatroomId(chatroomId);
    setEditingName(currentDisplayName);
    setTimeout(() => {
      renameInputRef.current?.focus();
    }, 250);
  };

  const handleRenameSubmit = (chatroomId) => {
    if (editingName.trim()) {
      renameChatroom(chatroomId, editingName.trim());
    }
    setEditingChatroomId(null);
    setEditingName("");
  };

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
    if (!canAcceptMoreSplitPanes) return;
    addToSplitPane(chatroomId);
  }, [addToSplitPane, canAcceptMoreSplitPanes]);

  return (
    <div
      className={clsx(
        "navbarContainer",
        wrapChatroomsList && "wrapChatroomList",
        settings?.general?.compactChatroomsList && "compactChatroomList",
      )}
      ref={navbarContainerRef}
    >
      <div className="chatroomsList">
        <div className={clsx("chatroomsContainer", wrapChatroomsList && "chatroomsContainerWrapMode")}>
          {orderedChatrooms.map((chatroom, index) => (
            <ChatroomTab
              key={chatroom.id}
              chatroom={chatroom}
              index={index}
              currentChatroomId={selectedChatroomId}
              onSelectChatroom={onTabSelect}
              onRemoveChatroom={handleRemoveChatroom}
              onRename={handleRename}
              editingChatroomId={editingChatroomId}
              editingName={editingName}
              setEditingName={setEditingName}
              onRenameSubmit={handleRenameSubmit}
              setEditingChatroomId={setEditingChatroomId}
              renameInputRef={renameInputRef}
              settings={settings}
              onOpenInSplitPane={handleOpenInSplitPane}
              canOpenInSplitPane={
                canAcceptMoreSplitPanes &&
                chatroom.id !== currentChatroomId &&
                !splitPaneChatrooms.includes(chatroom.id)
              }
            />
          ))}
        </div>
      </div>
    </div>
  );
};

export default Navbar;
