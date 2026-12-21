import { memo, useState, useEffect, useRef } from "react";
import { IconButton, TextInput } from "@carbon/react";
import { draggable, dropTargetForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/combine";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../Shared/ContextMenu";
import clsx from "clsx";
import useChatStore from "../../providers/ChatProvider";
import { XIcon, CircleNotchIcon, WarningCircleIcon, PlugIcon, ArrowClockwiseIcon } from "@phosphor-icons/react";
import { isLiveNotificationEnabled, setLiveNotification } from "../../utils/liveNotifications";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "../Shared/Tooltip";
import TabAvatar from "./TabAvatar";
import PlatformLogo from "../Chat/PlatformLogo";
import { useStreamlink } from "../Chat/hooks/useStreamlink";

const CONNECTION_STATUSES = {
  connecting: { label: "Connecting", Icon: CircleNotchIcon },
  connected: { label: "Connected", Icon: null },
  reconnecting: { label: "Reconnecting", Icon: CircleNotchIcon },
  failed: { label: "Connection failed", Icon: WarningCircleIcon },
  disconnected: { label: "Disconnected", Icon: PlugIcon },
};

const retryLabelId = (platform, domId) =>
  platform === "Kick" ? `chatroom-retry-${domId}` : `chatroom-retry-${platform.toLowerCase()}-${domId}`;

const SIGNED_OUT_TWITCH = { state: "disconnected", reason: "Sign in to Twitch to connect" };

const countUnread = (messages) => {
  let count = 0;
  if (messages) {
    for (const message of messages) {
      if (!message.isRead && message.type !== "system") count++;
    }
  }
  return count;
};

// One platform's connection to show on the tab: its label, icon and what a screen reader hears.
const describeConnection = (platform, connection, retry) => {
  const state = connection?.state || "disconnected";
  const { label, Icon } = CONNECTION_STATUSES[state] || CONNECTION_STATUSES.disconnected;
  return {
    platform,
    state,
    retry,
    Icon: state === "connected" && connection?.reason ? WarningCircleIcon : Icon,
    description: [
      `${platform} chat: ${label}`,
      state === "reconnecting" && connection?.attempt > 0 ? `Attempt ${connection.attempt}` : null,
      connection?.reason,
    ].filter(Boolean).join(". "),
  };
};

const renderAvatar = (room, fallback = null) => {
  if (!room) return fallback;
  if (room.platform === "twitch") {
    return <TabAvatar src={room.avatar} alt={`${room.username}'s Twitch profile`} fallback={fallback} />;
  }
  return (
    <TabAvatar
      src={room.streamerData?.user?.profile_pic}
      alt={`${room.username}'s profile`}
      chatroomId={room.id}
      fallback={fallback}
    />
  );
};

// A tab stands for one room, or for a Kick room and the Twitch room combined with it (`twitchChild`).
const ChatroomTab = memo(
  ({
    chatroom,
    twitchChild,
    combineTargets,
    onCombine,
    onSeparate,
    index,
    currentChatroomId,
    onSelectChatroom,
    onRemoveChatroom,
    onRename,
    editingChatroomId,
    editingName,
    setEditingName,
    onRenameSubmit,
    setEditingChatroomId,
    renameInputRef,
    settings,
    onOpenInSplitPane,
    canOpenInSplitPane,
  }) => {
    const dragRef = useRef(null);
    const [isDragging, setIsDragging] = useState(false);

    const hasKick = chatroom.platform !== "twitch";
    const twitchRoom = hasKick ? twitchChild : chatroom;
    const name = chatroom.displayName || chatroom.username;
    const showAvatar = settings?.general?.showTabImages;
    const editing = editingChatroomId === chatroom.id;
    const preferTwitchAvatar = useChatStore((state) =>
      twitchChild != null &&
      state.pairs.find((pair) => pair.kickId === chatroom.id && pair.twitchId === twitchChild.id)?.avatarPlatform === "twitch",
    );
    const avatar = showAvatar && (preferTwitchAvatar
      ? renderAvatar(twitchChild, renderAvatar(chatroom))
      : renderAvatar(chatroom, renderAvatar(twitchChild)));
    // Room ids can hold ":", which an element id may not.
    const domId = String(chatroom.id).replace(/[^\w-]/g, "-");

    // A combined tab counts the unread messages of both rooms.
    const unreadCount = useChatStore(
      (state) => countUnread(state.messages[chatroom.id]) + (twitchChild ? countUnread(state.messages[twitchChild.id]) : 0),
    );
    const kickConnection = useChatStore(
      (state) => (hasKick ? state.kickConnectionStates?.[String(chatroom.id)] : undefined),
    );
    const twitchConnection = useChatStore((state) => (twitchRoom ? state.twitchStates?.[twitchRoom.id] : undefined));
    const twitchSignedIn = useChatStore((state) => Boolean(state.twitchStatus?.account));
    const retryKickConnection = useChatStore((state) => state.retryKickConnection);
    const retryTwitchConnection = useChatStore((state) => state.retryTwitchConnection);

    const connections = [];
    if (hasKick) connections.push(describeConnection("Kick", kickConnection, () => retryKickConnection(chatroom.id)));
    if (twitchRoom) {
      connections.push(
        describeConnection("Twitch", twitchSignedIn ? twitchConnection : SIGNED_OUT_TWITCH, () =>
          retryTwitchConnection?.(twitchRoom.id),
        ),
      );
    }
    const connectionDescription = connections.map((connection) => connection.description).join(". ");

    const streamlink = useStreamlink();
    const swiss = settings?.customTheme?.current === "swiss";
    const isConsole = settings?.customTheme?.current === "console";

    // A combined tab's switch covers both of its rooms.
    const liveNotificationIds = twitchChild ? [chatroom.id, twitchChild.id] : [chatroom.id];
    const liveNotificationEnabled = isLiveNotificationEnabled(settings?.liveNotifications, liveNotificationIds);

    // Setup drag and drop functionality
    useEffect(() => {
      const element = dragRef.current;
      if (!element) return;

      const getDraggableData = () => ({
        type: 'chatroom-tab',
        chatroomId: chatroom.id,
        index,
      });

      return combine(
        draggable({
          element,
          getInitialData: getDraggableData,
          onDragStart: () => setIsDragging(true),
          onDrop: () => setIsDragging(false),
          onDragEnd: () => setIsDragging(false),
        }),
        dropTargetForElements({
          element,
          canDrop: ({ source }) => {
            return source.data.type === 'chatroom-tab' && source.data.chatroomId !== chatroom.id;
          },
          getData: () => ({
            type: 'chatroom-list',
            index,
          }),
        })
      );
    }, [chatroom.id, index]);

    const inSplitPane = useChatStore((state) => state.splitPaneChatrooms.includes(chatroom.id));
    const consolePlatform = hasKick && !twitchRoom ? "kick" : !hasKick && twitchRoom ? "twitch" : "paired";
    const platformLabel = twitchRoom ? (hasKick ? " (Kick and Twitch)" : " (Twitch)") : "";
    const isLive = hasKick ? chatroom?.isStreamerLive || twitchChild?.live : chatroom.live;
    const kickOnlyMenu = hasKick && !twitchRoom;
    const openTwitchStream = () =>
      window.open(`https://www.twitch.tv/${encodeURIComponent(twitchRoom.username)}`, "_blank");

    return (
      <div
        ref={dragRef}
        style={{
          opacity: isDragging ? 0.8 : 1,
        }}
      >
        <ContextMenu>
              <ContextMenuTrigger>
                <div
                  role="tab"
                  tabIndex={0}
                  title={isConsole ? name : undefined}
                  data-platform={isConsole ? consolePlatform : undefined}
                  aria-selected={chatroom.id === currentChatroomId}
                  aria-label={`Chatroom ${name}${platformLabel}`}
                  aria-describedby={[
                    `chatroom-connection-${domId}`,
                    unreadCount > 0 ? `chatroom-unread-${domId}` : null,
                  ].filter(Boolean).join(" ")}
                  onDoubleClick={() =>
                    onRename({ chatroomId: chatroom.id, currentDisplayName: name })
                  }
                  onClick={() => onSelectChatroom(chatroom.id)}
                  onMouseDown={async (e) => {
                    if (e.button === 1) {
                      await onRemoveChatroom(chatroom.id);
                    }
                  }}
                  className={clsx(
                    "chatroomStreamer",
                    chatroom.id === currentChatroomId && "chatroomStreamerActive",
                    isConsole && inSplitPane && "chatroomStreamerSplit",
                    isLive && "chatroomStreamerLive",
                    isDragging && "dragging",
                    unreadCount > 0 && chatroom.id !== currentChatroomId && "hasUnread",
                  )}>
                  <div className="streamerInfo">
                    <div className="tabIdentity">
                      {avatar}
                      {!editing && (
                        <span className="tabPlatformLogos" aria-hidden="true">
                          {hasKick && <PlatformLogo platform="kick" size={8} />}
                          {twitchRoom && <PlatformLogo platform="twitch" size={8} />}
                        </span>
                      )}
                    </div>
                    {editing ? (
                      <TextInput
                        className="chatroomRenameInput"
                        id={`chatroom-rename-${domId}`}
                        labelText="Rename Tab"
                        hideLabel
                        size="sm"
                        value={editingName}
                        onChange={(e) => setEditingName(e.target.value)}
                        onBlur={() => onRenameSubmit(chatroom.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            onRenameSubmit(chatroom.id);
                          } else if (e.key === "Escape") {
                            setEditingChatroomId(null);
                            setEditingName("");
                          }
                        }}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        ref={renameInputRef}
                      />
                    ) : (
                      <>
                        <span className="tabName">{name}</span>
                        <span
                          id={`chatroom-unread-${domId}`}
                          className={clsx("unreadCountIndicator", unreadCount > 0 && "hasUnread")}
                          role="status"
                          aria-live="polite"
                          aria-hidden={unreadCount === 0}
                        >
                          {unreadCount > 0 ? `${unreadCount} unread messages` : ""}
                        </span>
                      </>
                    )}
                  </div>
                  <span
                    id={`chatroom-connection-${domId}`}
                    className="kickConnectionText"
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                  >
                    {connectionDescription}
                  </span>
                  {connections.map(
                    ({ platform, state, retry, Icon: ConnectionIcon, description }) =>
                      ConnectionIcon && (
                        <TooltipProvider key={platform}>
                          <div
                            className="kickConnectionControls"
                            data-connection-state={state}
                            data-platform={platform.toLowerCase()}
                          >
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="kickConnectionIndicator" tabIndex={0} aria-label={description}>
                                  <ConnectionIcon size={14} aria-hidden="true" />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>{description}</TooltipContent>
                            </Tooltip>
                            {state === "failed" && (
                              <IconButton
                                kind="secondary"
                                size="sm"
                                align="bottom-start"
                                autoAlign
                                className={clsx("retryKickConnection", platform === "Twitch" && "retryTwitchConnection")}
                                label={`Retry ${platform} connection`}
                                aria-labelledby={retryLabelId(platform, domId)}
                                onMouseDown={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  retry();
                                }}
                              >
                                <span className="cds--visually-hidden" id={retryLabelId(platform, domId)}>
                                  Retry {platform} connection for {name}
                                </span>
                                <ArrowClockwiseIcon size={16} aria-hidden="true" />
                              </IconButton>
                            )}
                          </div>
                        </TooltipProvider>
                      ),
                  )}
                  {swiss && (
                    <span className="swissPlatformMark" aria-hidden="true">
                      {hasKick && <PlatformLogo platform="kick" size={28} />}
                      {twitchRoom && <PlatformLogo platform="twitch" size={30} outlined />}
                    </span>
                  )}
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Remove chatroom"
                    align="bottom-end"
                    autoAlign
                    wrapperClasses="closeChatroomTooltip"
                    className="closeChatroom"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveChatroom(chatroom.id);
                    }}
                  >
                    <XIcon size={16} aria-hidden="true" />
                  </IconButton>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                {hasKick && chatroom.isStreamerLive && (
                  <>
                    <ContextMenuItem onSelect={() => window.open(`https://kick.com/${chatroom.username}`, "_blank")}>
                      {kickOnlyMenu ? "Open Stream in Browser" : "Open Kick Stream in Browser"}
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => window.open(`https://player.kick.com/${chatroom.username}`, "_blank")}>
                      {kickOnlyMenu ? "Open Player in Browser" : "Open Kick Player in Browser"}
                    </ContextMenuItem>
                  </>
                )}
                {twitchRoom?.live && (
                  <ContextMenuItem onSelect={openTwitchStream}>
                    {hasKick ? "Open Twitch Stream in Browser" : "Open Stream in Browser"}
                  </ContextMenuItem>
                )}
                {hasKick && chatroom.isStreamerLive && streamlink.enabled && (
                  <ContextMenuItem onSelect={() => streamlink.launch("kick", chatroom.username)}>
                    {kickOnlyMenu ? "Open Stream in Streamlink" : "Open Kick Stream in Streamlink"}
                  </ContextMenuItem>
                )}
                {twitchRoom?.live && streamlink.enabled && (
                  <ContextMenuItem onSelect={() => streamlink.launch("twitch", twitchRoom.slug || twitchRoom.username)}>
                    {hasKick ? "Open Twitch Stream in Streamlink" : "Open Stream in Streamlink"}
                  </ContextMenuItem>
                )}
                <ContextMenuItem
                  onSelect={() => onOpenInSplitPane(chatroom.id)}
                  disabled={!canOpenInSplitPane}
                >
                  Open in Split Pane
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() =>
                    setLiveNotification(liveNotificationIds, !liveNotificationEnabled).catch((error) =>
                      console.error("Failed to update live notification setting:", error),
                    )
                  }>
                  {liveNotificationEnabled ? "Stop Notifying When Live" : "Notify When Live"}
                </ContextMenuItem>
                {twitchChild && (
                  <>
                    <ContextMenuSeparator />
                    {showAvatar && (
                      <ContextMenuItem onSelect={() =>
                        useChatStore.getState().setPairAvatar(chatroom.id, twitchChild.id, preferTwitchAvatar ? "kick" : "twitch")
                      }>
                        {preferTwitchAvatar ? "Use Kick Profile Icon" : "Use Twitch Profile Icon"}
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem onSelect={() => onSeparate({ kickId: chatroom.id, twitchId: twitchChild.id })}>
                      Separate Kick and Twitch
                    </ContextMenuItem>
                  </>
                )}
                {!twitchChild && combineTargets?.length === 1 && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => onCombine(combineTargets[0])}>
                      Combine with {combineTargets[0].label}
                    </ContextMenuItem>
                  </>
                )}
                {!twitchChild && combineTargets?.length > 1 && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuSub>
                      <ContextMenuSubTrigger>Combine with</ContextMenuSubTrigger>
                      <ContextMenuSubContent>
                        {combineTargets.map((target) => (
                          <ContextMenuItem key={`${target.kickId}-${target.twitchId}`} onSelect={() => onCombine(target)}>
                            {target.label}
                          </ContextMenuItem>
                        ))}
                      </ContextMenuSubContent>
                    </ContextMenuSub>
                  </>
                )}
                <ContextMenuSeparator />
                <ContextMenuItem
                  onSelect={() =>
                    onRename({ chatroomId: chatroom.id, currentDisplayName: name })
                  }>
                  Rename Tab
                </ContextMenuItem>
                {twitchChild ? (
                  <>
                    <ContextMenuItem onSelect={() => onRemoveChatroom(chatroom.id)}>Remove Both Chatrooms</ContextMenuItem>
                    <ContextMenuItem onSelect={() => onRemoveChatroom(twitchChild.id, { only: true })}>
                      Remove Twitch Chatroom
                    </ContextMenuItem>
                  </>
                ) : (
                  <ContextMenuItem onSelect={() => onRemoveChatroom(chatroom.id)}>Remove Chatroom</ContextMenuItem>
                )}
              </ContextMenuContent>
            </ContextMenu>
      </div>
    );
  },
);

ChatroomTab.displayName = "ChatroomTab";

export default ChatroomTab;
