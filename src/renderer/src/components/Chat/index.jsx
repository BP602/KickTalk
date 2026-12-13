import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { userKickTalkBadges } from "@utils/kickTalkBadges";
import ChatInput from "./Input";
import useChatStore from "../../providers/ChatProvider";
import { useShallow } from "zustand/shallow";
import MessagesHandler from "../Messages/MessagesHandler";
import { useAllStvEmotes } from "./hooks/useAllStvEmotes";
import { ComposerIdentityContext } from "./composerIdentity";

import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import StreamerInfo from "./StreamerInfo";
dayjs.extend(relativeTime);

const Chat = ({
  chatroomId,
  composerId,
  kickUsername,
  kickId,
  settings,
  updateSettings,
  showCloseButton,
  closeLabel,
  onClose,
  autoFocus,
}) => {
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const containerRef = useRef(null);
  const composerRef = useRef(null);

  // The composer overlays the bottom of the message list so the list's scrollbar runs to the window's bottom edge.
  // --chat-composer-height sizes the list's footer spacer; a list resting at the bottom stays there as it changes.
  useLayoutEffect(() => {
    const container = containerRef.current;
    const composer = composerRef.current;
    if (!container || !composer) return;

    const syncComposerHeight = () => {
      const scroller = container.querySelector(".chatMessageScroller");
      const atBottom = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 1;
      container.style.setProperty("--chat-composer-height", `${composer.getBoundingClientRect().height}px`);
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    };
    syncComposerHeight();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncComposerHeight);
    observer.observe(composer);
    return () => observer.disconnect();
  }, []);

  const chatroom = useChatStore((state) => state.chatrooms.filter((chatroom) => chatroom.id === chatroomId)[0]);
  const messages = useChatStore(useShallow((state) => state.messages[chatroomId] || []));

  const markChatroomMessagesAsRead = useChatStore((state) => state.markChatroomMessagesAsRead);
  const donators = useChatStore(useShallow((state) => state.donators));

  // Mark all messages as read when this chatroom becomes active
  useEffect(() => {
    if (chatroomId) {
      markChatroomMessagesAsRead(chatroomId);
    }
  }, [chatroomId, markChatroomMessagesAsRead]);

  const subscriberBadges = chatroom?.streamerData?.subscriber_badges || [];
  const allStvEmotes = useAllStvEmotes(chatroomId);

  // Ctrl + F to open search dialog
  const handleSearch = useCallback(() => {
    setIsSearchOpen(true);

    if (messages?.length > 0) {
      window.app.searchDialog.open({
        messages: messages || [],
        chatroomId,
        sevenTVEmotes: allStvEmotes,
        settings,
        subscriberBadges,
        userChatroomInfo: chatroom?.userChatroomInfo,
        chatroomSlug: chatroom?.slug,
        chatroomName: chatroom?.streamerData?.user?.username,
      });
    }
  }, [messages, isSearchOpen]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "f") {
        handleSearch();
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleSearch]);

  return (
    <div className="chatContainer" ref={containerRef}>
      <StreamerInfo
        streamerData={chatroom?.streamerData}
        streamStatus={chatroom?.streamStatus}
        userChatroomInfo={chatroom?.userChatroomInfo}
        isStreamerLive={chatroom?.isStreamerLive}
        chatroomId={chatroomId}
        settings={settings}
        handleSearch={handleSearch}
        updateSettings={updateSettings}
        showCloseButton={showCloseButton}
        closeLabel={closeLabel}
        onClose={onClose}
      />

      <div className="chatBody">
        <ComposerIdentityContext.Provider value={composerId}>
          <MessagesHandler
            messages={messages}
            chatroomId={chatroomId}
            slug={chatroom?.slug}
            allStvEmotes={allStvEmotes}
            subscriberBadges={subscriberBadges}
            kickTalkBadges={userKickTalkBadges}
            userChatroomInfo={chatroom?.userChatroomInfo}
            username={kickUsername}
            userId={kickId}
            settings={settings}
            donators={donators}
          />
        </ComposerIdentityContext.Provider>
      </div>
      <div className="chatBoxContainer" ref={composerRef}>
        <ChatInput chatroomId={chatroomId} composerId={composerId} settings={settings} autoFocus={autoFocus} />
      </div>
    </div>
  );
};

export default Chat;
