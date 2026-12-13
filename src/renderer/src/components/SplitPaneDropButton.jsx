import clsx from "clsx";
import { IconButton } from "@carbon/react";
import { useEffect, useRef, useState } from "react";
import { SquareSplitHorizontalIcon } from "@phosphor-icons/react";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/combine";
import { dropTargetForElements, monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import useChatStore, { MAX_SPLIT_PANE_COUNT } from "../providers/ChatProvider";

// Title-bar drop target: dropping a dragged chatroom tab here opens that room in a split pane.
const SplitPaneDropButton = () => {
  const addToSplitPane = useChatStore((state) => state.addToSplitPane);
  const canAcceptMore = useChatStore((state) => state.splitPaneChatrooms.length < MAX_SPLIT_PANE_COUNT);
  const [isOver, setIsOver] = useState(false);
  const ref = useRef(null);
  const canAcceptMoreRef = useRef(canAcceptMore);
  canAcceptMoreRef.current = canAcceptMore;

  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;

    return combine(
      dropTargetForElements({
        element,
        getData: () => ({ type: "split-zone" }),
        canDrop: ({ source }) => {
          if (source.data.type !== "chatroom-tab" || !canAcceptMoreRef.current) return false;
          // The main room and rooms already split are on screen.
          const { currentChatroomId, splitPaneChatrooms } = useChatStore.getState();
          const chatroomId = source.data.chatroomId;
          return chatroomId !== currentChatroomId && !splitPaneChatrooms.includes(chatroomId);
        },
        onDragEnter: () => setIsOver(true),
        onDragLeave: () => setIsOver(false),
        onDrop: ({ source }) => addToSplitPane(source.data.chatroomId),
      }),
      // Cancelled drags never reach the target's onDrop; clear the highlight on every drag end.
      monitorForElements({ onDrop: () => setIsOver(false) }),
    );
  }, [addToSplitPane]);

  return (
    <IconButton
      ref={ref}
      className={clsx("titleBarSplitBtn", isOver && canAcceptMore && "active")}
      wrapperClasses="titleBarIconSlot"
      kind="ghost"
      size="sm"
      label={canAcceptMore ? "Split pane: drag a stream icon here" : `Split pane limit reached (${MAX_SPLIT_PANE_COUNT})`}
      align="bottom-end"
      autoAlign
      aria-disabled={!canAcceptMore}>
      <SquareSplitHorizontalIcon weight="bold" size={14} aria-hidden="true" />
    </IconButton>
  );
};

export default SplitPaneDropButton;
