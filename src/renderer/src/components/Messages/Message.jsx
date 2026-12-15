import "@assets/styles/components/Chat/Message.scss";
import { memo, useCallback, useContext, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useShallow } from "zustand/shallow";
import { isHighlightedMessage } from "../../utils/messageIdentity";

import useChatStore from "../../providers/ChatProvider";
import { ComposerIdentityContext } from "../Chat/composerIdentity";
import useCosmeticsStore from "../../providers/CosmeticsProvider";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";

import ModActionMessage from "./ModActionMessage";
import RegularMessage from "./RegularMessage";
import EmoteUpdateMessage from "./EmoteUpdateMessage";
import ReplyMessage from "./ReplyMessage";
import SupportEventMessage from "./SupportEventMessage";
import SystemMessage from "./SystemMessage";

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

const MessageComponent = ({
  message,
  userChatroomInfo,
  chatroomId,
  subscriberBadges,
  allStvEmotes,
  kickTalkBadges,
  donatorBadges,
  settings,
  dialogUserStyle,
  type,
  username,
  userId,
  chatroomName,
  "data-message-id": dataMessageId,
}) => {
  const messageRef = useRef(null);
  const getDeleteMessage = useChatStore(useShallow((state) => state.getDeleteMessage));
  const getUserStyle = useCosmeticsStore(useShallow((state) => state.getUserStyle));
  const [rightClickedEmote, setRightClickedEmote] = useState(null);
  const composerId = useContext(ComposerIdentityContext);

  // The sender's full 7TV style; the user dialog gets this one, so it can honour a settings change on its own.
  const liveSenderStyle = useCosmeticsStore(useShallow((state) =>
    message?.sender && type !== "replyThread" && type !== "dialog"
      ? state.getUserStyle(message.sender.username, message.sender.id)
      : undefined,
  ));
  const senderStyle = type === "dialog" && message?.sender ? dialogUserStyle : liveSenderStyle;

  const sevenTVSettings = settings?.sevenTV;
  const userStyle = useMemo(() => applyStvCosmeticSettings(senderStyle, sevenTVSettings), [senderStyle, sevenTVSettings]);

  const canModerate = useMemo(
    () => userChatroomInfo?.is_broadcaster || userChatroomInfo?.is_moderator || userChatroomInfo?.is_super_admin,
    [userChatroomInfo],
  );

  const handleOpenUserDialog = useCallback(
    async (e, lookupUsername) => {
      e.preventDefault();

      if (lookupUsername) {
        const user = await window.app.kick.getUserChatroomInfo(chatroomName, lookupUsername);

        if (!user?.data?.id) return;

        const sender = {
          id: user.data.id,
          username: user.data.username,
          slug: user.data.slug,
        };

        window.app.userDialog.open({
          sender,
          fetchedUser: user?.data,
          chatroomId,
          subscriberBadges,
          sevenTVEmotes: allStvEmotes,
          cords: [e.clientX, e.clientY],
          userStyle: getUserStyle?.(user.data.username),
          username,
        });
      } else {
        window.app.userDialog.open({
          sender: message.sender,
          userChatroomInfo,
          chatroomId,
          subscriberBadges,
          sevenTVEmotes: allStvEmotes,
          cords: [e.clientX, e.clientY],
          userStyle: senderStyle,
          username,
        });
      }
    },
    [allStvEmotes, chatroomId, chatroomName, getUserStyle, message?.sender, senderStyle, subscriberBadges, userChatroomInfo, username],
  );

  const rgbaObjectToString = (rgba) => {
    if (!rgba) return "transparent";
    if (typeof rgba === "string") return rgba;
    if (typeof rgba === "object" && rgba.r !== undefined) {
      return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${rgba.a})`;
    }
    return "transparent";
  };

  const parsedMetadata = useMemo(() => {
    if (typeof message?.metadata === "string") {
      try {
        return JSON.parse(message.metadata);
      } catch {
        return {};
      }
    }
    return message?.metadata || {};
  }, [message?.metadata]);

  const eventType = message?.type === "metadata" ? parsedMetadata?.type : message?.type;
  const isSupportEvent = useMemo(
    () =>
      [
        "subscription",
        "donation",
        "reward",
        "stream_live",
        "stream_end",
        "moderation",
        "host",
        "raid",
        "goal_progress",
        "kick_gift",
      ].includes(eventType),
    [eventType],
  );

  const handleCopyMessage = useCallback(() => {
    if (message?.content) {
      navigator.clipboard.writeText(message.content);
    }
  }, [message?.content]);

  const handleReply = useCallback(() => {
    window.app.reply.open({ chatroomId, composerId, message });
  }, [chatroomId, composerId, message]);

  const handlePinMessage = useCallback(() => {
    const data = {
      chatroom_id: message.chatroom_id,
      content: message.content,
      id: message.id,
      sender: message.sender,
      chatroomName,
    };
    window.app.kick.getPinMessage(data);
  }, [chatroomName, message]);

  const handleDeleteMessage = useCallback(() => {
    getDeleteMessage(chatroomId, message.id);
  }, [chatroomId, getDeleteMessage, message.id]);

  const handleViewProfile = useCallback(() => {
    if (message?.sender?.username) {
      const profileSlug = message.sender.slug || message.sender.username;
      window.open(`https://kick.com/${profileSlug}`, "_blank");
    }
  }, [message?.sender]);

  const handleOpenEmoteLink = useCallback(() => {
    if (rightClickedEmote) {
      const emoteUrl =
        rightClickedEmote.type === "stv"
          ? `https://7tv.app/emotes/${rightClickedEmote.id}`
          : `https://files.kick.com/emotes/${rightClickedEmote.id}/fullsize`;

      window.open(emoteUrl, "_blank");
    }
  }, [rightClickedEmote]);

  const handleOpen7TVEmoteLink = useCallback(
    (resolution) => {
      if (rightClickedEmote && rightClickedEmote.type === "stv") {
        const emoteUrl =
          resolution === "page"
            ? `https://7tv.app/emotes/${rightClickedEmote.id}`
            : `https://cdn.7tv.app/emote/${rightClickedEmote.id}/${resolution}.webp`;

        window.open(emoteUrl, "_blank");
      }
    },
    [rightClickedEmote],
  );

  const handleMessageContextMenu = useCallback((e) => {
    setRightClickedEmote(null);
    let emoteImg = null;

    if (e.target.tagName === "IMG" && e.target.className.includes("emote")) {
      emoteImg = e.target;
    } else if (e.target.className.includes("chatroomEmote")) {
      emoteImg = e.target.querySelector("img.emote");
    }

    if (emoteImg) {
      const alt = emoteImg.getAttribute("alt");
      const type = emoteImg.dataset.emoteType;
      const id = emoteImg.dataset.emoteId;
      if (id && (type === "stv" || type === "kick")) {
        setRightClickedEmote({ id, name: alt, type });
      }
    }
  }, []);

  const showContextMenu =
    !message?.deleted &&
    message?.type !== "system" &&
    message?.type !== "stvEmoteSetUpdate" &&
    message?.type !== "mod_action";

  const handleOpenReplyThread = useCallback(
    async (chatStoreMessageThread) => {
      if (!message?.metadata?.original_message?.id) return;

      const messageThread = await window.app.replyLogs.get({
        originalMessageId: message?.metadata?.original_message?.id,
        chatroomId,
      });

      const sortedMessages = [...new Set([...chatStoreMessageThread, ...messageThread].map((m) => m.id))]
        .map((id) => [...chatStoreMessageThread, ...messageThread].find((m) => m.id === id))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

      await window.app.replyThreadDialog.open({
        chatroomId,
        messages: sortedMessages,
        originalMessageId: message?.metadata?.original_message?.id,
        allStvEmotes,
        subscriberBadges,
        userChatroomInfo,
        chatroomName,
        username,
        settings,
      });
    },
    [allStvEmotes, chatroomId, chatroomName, message, settings, subscriberBadges, userChatroomInfo, username],
  );

  const shouldHighlightMessage = useMemo(
    () =>
      isHighlightedMessage(message, {
        username,
        userId,
        notifications: settings?.notifications,
        type,
      }),
    [
      message,
      message?.content,
      message?.metadata?.original_sender?.id,
      message?.sender?.id,
      message?.sender?.slug,
      settings?.notifications,
      settings?.notifications?.background,
      settings?.notifications?.phrases,
      type,
      userId,
      username,
    ],
  );

  const messageContent = (
    <div
      data-message-id={dataMessageId}
      className={clsx(
        "chatMessageItem",
        message.is_old && type !== "replyThread" && "old",
        message.deleted && "deleted",
        message.type === "stvEmoteSetUpdate" && "emoteSetUpdate",
        type === "dialog" && "dialogChatMessageItem",
        shouldHighlightMessage && "highlighted",
        message.isOptimistic && message.state === "optimistic" && "optimistic",
        message.isOptimistic && message.state === "failed" && "failed",
        isSupportEvent && "supportEvent",
      )}
      style={{
        backgroundColor: shouldHighlightMessage ? rgbaObjectToString(settings?.notifications?.backgroundRgba) : "transparent",
      }}
      ref={messageRef}>
      {(message.type === "message" || type === "replyThread") && (
        <RegularMessage
          type={type}
          message={message}
          kickTalkBadges={kickTalkBadges}
          donatorBadges={donatorBadges}
          subscriberBadges={subscriberBadges}
          sevenTVEmotes={allStvEmotes}
          userStyle={userStyle}
          handleOpenUserDialog={handleOpenUserDialog}
          userChatroomInfo={userChatroomInfo}
          chatroomName={chatroomName}
          chatroomId={chatroomId}
          settings={settings}
          username={username}
        />
      )}

      {message.type === "reply" && type !== "replyThread" && (
        <ReplyMessage
          type={type}
          message={message}
          kickTalkBadges={kickTalkBadges}
          donatorBadges={donatorBadges}
          subscriberBadges={subscriberBadges}
          sevenTVEmotes={allStvEmotes}
          sevenTVSettings={settings?.sevenTV}
          userStyle={userStyle}
          handleOpenUserDialog={handleOpenUserDialog}
          userChatroomInfo={userChatroomInfo}
          chatroomName={chatroomName}
          chatroomId={chatroomId}
          handleOpenReplyThread={handleOpenReplyThread}
          settings={settings}
          username={username}
        />
      )}

      {message.type === "system" && (
        <SystemMessage refreshing={message.emoteRefreshPending}>
          {message.content === "connection-pending"
            ? "Connecting to Channel..."
            : message.content === "connection-success"
              ? "Connected to Channel"
              : message.content}
        </SystemMessage>
      )}

      {message.type === "stvEmoteSetUpdate" && <EmoteUpdateMessage message={message} />}

      {message.type === "mod_action" && (
        <ModActionMessage
          message={message}
          chatroomId={chatroomId}
          chatroomName={chatroomName}
          subscriberBadges={subscriberBadges}
          allStvEmotes={allStvEmotes}
          userChatroomInfo={userChatroomInfo}
        />
      )}

      {isSupportEvent && (
        <SupportEventMessage
          message={{ ...message, metadata: parsedMetadata }}
          handleOpenUserDialog={handleOpenUserDialog}
          eventVisibility={settings?.chatrooms?.eventVisibility}
        />
      )}
    </div>
  );

  if (showContextMenu) {
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild onContextMenu={handleMessageContextMenu}>
          {messageContent}
        </ContextMenuTrigger>
        <ContextMenuContent>
          {message?.content && <ContextMenuItem onSelect={handleCopyMessage}>Copy Message</ContextMenuItem>}

          {message?.content && <ContextMenuItem onSelect={handleReply}>Reply to Message</ContextMenuItem>}

          {rightClickedEmote && rightClickedEmote.type === "stv" && (
            <>
              <ContextMenuSeparator />
              <ContextMenuSub>
                <ContextMenuSubTrigger>Open Emote Links</ContextMenuSubTrigger>
                <ContextMenuSubContent>
                  <ContextMenuItem onSelect={() => handleOpen7TVEmoteLink("page")}>7TV Link</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => handleOpen7TVEmoteLink("1x")}>1x Link</ContextMenuItem>
                  <ContextMenuItem onSelect={() => handleOpen7TVEmoteLink("2x")}>2x Link</ContextMenuItem>
                  <ContextMenuItem onSelect={() => handleOpen7TVEmoteLink("4x")}>4x Link</ContextMenuItem>
                </ContextMenuSubContent>
              </ContextMenuSub>
              <ContextMenuSub>
                <ContextMenuSubTrigger>Copy Emote Links</ContextMenuSubTrigger>
                <ContextMenuSubContent>
                  <ContextMenuItem
                    onSelect={() => navigator.clipboard.writeText(`https://7tv.app/emotes/${rightClickedEmote.id}`)}>
                    7TV Link
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    onSelect={() => navigator.clipboard.writeText(`https://cdn.7tv.app/emote/${rightClickedEmote.id}/1x.webp`)}>
                    1x Link
                  </ContextMenuItem>
                  <ContextMenuItem
                    onSelect={() => navigator.clipboard.writeText(`https://cdn.7tv.app/emote/${rightClickedEmote.id}/2x.webp`)}>
                    2x Link
                  </ContextMenuItem>
                  <ContextMenuItem
                    onSelect={() => navigator.clipboard.writeText(`https://cdn.7tv.app/emote/${rightClickedEmote.id}/4x.webp`)}>
                    4x Link
                  </ContextMenuItem>
                </ContextMenuSubContent>
              </ContextMenuSub>
            </>
          )}

          {rightClickedEmote && rightClickedEmote.type === "kick" && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={handleOpenEmoteLink}>Open Kick Emote</ContextMenuItem>
            </>
          )}

          {canModerate && message?.content && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={handlePinMessage}>Pin Message</ContextMenuItem>
              <ContextMenuItem onSelect={handleDeleteMessage}>Delete Message</ContextMenuItem>
            </>
          )}
          {message?.sender && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={handleOpenUserDialog}>Open User Card</ContextMenuItem>
              <ContextMenuItem onSelect={handleViewProfile}>View Profile on Kick</ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return messageContent;
};

const areEqual = (prevProps, nextProps) => {
  if (prevProps.message !== nextProps.message) return false;
  if (prevProps.chatroomId !== nextProps.chatroomId) return false;
  if (prevProps.chatroomName !== nextProps.chatroomName) return false;
  if (prevProps.subscriberBadges !== nextProps.subscriberBadges) return false;
  if (prevProps.allStvEmotes !== nextProps.allStvEmotes) return false;
  if (prevProps.kickTalkBadges !== nextProps.kickTalkBadges) return false;
  if (prevProps.donatorBadges !== nextProps.donatorBadges) return false;
  if (prevProps.settings !== nextProps.settings) return false;
  if (prevProps.userChatroomInfo !== nextProps.userChatroomInfo) return false;
  if (prevProps.username !== nextProps.username) return false;
  if (prevProps.userId !== nextProps.userId) return false;
  if (prevProps.type !== nextProps.type) return false;
  if (prevProps.dialogUserStyle !== nextProps.dialogUserStyle) return false;

  return true;
};

export default memo(MessageComponent, areEqual);
