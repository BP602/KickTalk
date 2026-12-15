import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { userKickTalkBadges } from "@utils/kickTalkBadges";
import ChatInput from "./Input";
import useChatStore from "../../providers/ChatProvider";
import { useShallow } from "zustand/shallow";
import MessagesHandler from "../Messages/MessagesHandler";
import { useAllStvEmotes } from "./hooks/useAllStvEmotes";
import { ComposerIdentityContext } from "./composerIdentity";
import { chatRefreshInterval } from "@utils/chatRefresh";
import { createChatFeed } from "./chatFeed";
import { createChatMeter } from "./chatMeter";
import ChatPerformance from "./ChatPerformance";
import TwitchHeader, { PlatformStatuses } from "./TwitchHeader";
import PlatformComposer from "./PlatformComposer";
import StreamerInfo from "./StreamerInfo";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";

dayjs.extend(relativeTime);

const EMPTY_ROWS = [];

const markUnreadRows = (roomId) => {
  const { messages, markChatroomMessagesAsRead } = useChatStore.getState();
  if (messages[roomId]?.some((row) => !row.isRead)) markChatroomMessagesAsRead(roomId);
};

// Only the list consumes frame snapshots; incoming rows don't rerender the header or composer.
const LiveMessages = (props) => {
  const { chatroomId, twitchRoom, paired, settings } = props;
  const pairedId = paired ? twitchRoom.id : undefined;
  const interval = chatRefreshInterval(settings?.chatrooms);
  const feed = useMemo(
    () => createChatFeed(useChatStore, chatroomId, pairedId, interval),
    [chatroomId, pairedId, interval],
  );
  const messages = useSyncExternalStore(feed.subscribe, feed.getSnapshot);
  return <MessagesHandler {...props} messages={messages} />;
};

const ChatPane = ({
  chatroomId,
  kickRoom,
  twitchRoom,
  pair,
  allStvEmotes = EMPTY_ROWS,
  donators = EMPTY_ROWS,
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
  const containerRef = useRef(null);
  const composerRef = useRef(null);
  const hasTwitch = Boolean(twitchRoom);

  // The composer overlays the list so its scrollbar stays reachable beside it.
  // Size the list spacer to match; keep a list resting at the bottom there as it changes.
  useLayoutEffect(() => {
    const container = containerRef.current;
    const composer = composerRef.current;
    if (!container || !composer) return;

    const syncOverlayHeights = () => {
      const scroller = container.querySelector(".chatMessageScroller");
      const atBottom = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 1;
      const composerHeight = composer.getBoundingClientRect().height;
      container.style.setProperty("--chat-composer-height", `${composerHeight}px`);
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    };
    syncOverlayHeights();

    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncOverlayHeights);
    observer?.observe(composer);
    return () => observer?.disconnect();
  }, []);

  const pairedTwitchId = pair?.twitchId;
  const timeline = `${chatroomId}/${pairedTwitchId ?? ""}`;
  const showPerformance = settings?.chatrooms?.showChatPerformance;
  const meter = useMemo(() => (showPerformance ? createChatMeter() : null), [showPerformance, timeline]);
  // A combined room shows both connections beside the Kick name; StreamerInfo is memoized, so keep the element stable.
  const kickChannel = kickRoom?.streamerData?.slug ?? kickRoom?.slug;
  const twitchChannel = twitchRoom?.username;
  const platforms = useMemo(
    () =>
      pairedTwitchId ? (
        <PlatformStatuses
          kickRoomId={chatroomId}
          kickChannel={kickChannel}
          twitchRoomId={pairedTwitchId}
          twitchChannel={twitchChannel}
        />
      ) : undefined,
    [chatroomId, kickChannel, pairedTwitchId, twitchChannel],
  );

  const subscriberBadges = kickRoom?.streamerData?.subscriber_badges ?? EMPTY_ROWS;
  const openKickSearch = useMemo(() => {
    if (!kickRoom) return undefined;
    return () => {
      // The Kick search window only understands Kick messages and cosmetics.
      const currentMessages = useChatStore.getState().messages[chatroomId];
      if (!currentMessages?.length) return;
      window.app.searchDialog.open({
        messages: currentMessages,
        chatroomId,
        sevenTVEmotes: allStvEmotes,
        settings,
        subscriberBadges,
        userChatroomInfo: kickRoom.userChatroomInfo,
        chatroomSlug: kickRoom.slug,
        chatroomName: kickRoom.streamerData?.user?.username,
      });
    };
  }, [kickRoom, chatroomId, allStvEmotes, settings, subscriberBadges]);

  useEffect(() => {
    if (!openKickSearch || autoFocus === false) return;
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "f") openKickSearch();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [openKickSearch, autoFocus]);

  return (
    <div className="chatContainer" ref={containerRef}>
      {kickRoom ? (
        <StreamerInfo
          streamerData={kickRoom.streamerData}
          streamStatus={kickRoom.streamStatus}
          userChatroomInfo={kickRoom.userChatroomInfo}
          isStreamerLive={kickRoom.isStreamerLive}
          chatroomId={chatroomId}
          settings={settings}
          handleSearch={openKickSearch}
          updateSettings={updateSettings}
          showCloseButton={showCloseButton}
          closeLabel={closeLabel}
          onClose={onClose}
          platforms={platforms}
          twitchRoom={twitchRoom}
          allStvEmotes={allStvEmotes}
        />
      ) : (
        <TwitchHeader twitchRoom={twitchRoom} settings={settings} showCloseButton={showCloseButton} closeLabel={closeLabel} onClose={onClose} />
      )}

      <div className="chatBody">
        <ComposerIdentityContext.Provider value={composerId}>
          <LiveMessages
            key={timeline}
            meter={meter}
            chatroomId={chatroomId}
            twitchRoom={twitchRoom}
            paired={Boolean(pair)}
            slug={kickRoom?.slug}
            allStvEmotes={allStvEmotes}
            subscriberBadges={subscriberBadges}
            kickTalkBadges={kickRoom ? userKickTalkBadges : undefined}
            userChatroomInfo={kickRoom?.userChatroomInfo}
            username={kickRoom ? kickUsername : undefined}
            userId={kickRoom ? kickId : undefined}
            settings={settings}
            donators={donators}
          />
        </ComposerIdentityContext.Provider>
      </div>
      <div className="chatBoxContainer" ref={composerRef}>
        {meter && <ChatPerformance meter={meter} />}
        {hasTwitch ? (
          <PlatformComposer
            chatroomId={chatroomId}
            composerId={composerId}
            settings={settings}
            autoFocus={autoFocus}
            twitchRoom={twitchRoom}
            pair={pair}
          />
        ) : (
          <ChatInput chatroomId={chatroomId} composerId={composerId} settings={settings} autoFocus={autoFocus} />
        )}
      </div>
    </div>
  );
};

const KickChatPane = (props) => {
  const allStvEmotes = useAllStvEmotes(props.chatroomId);
  const donators = useChatStore(useShallow((state) => state.donators));
  return <ChatPane {...props} allStvEmotes={allStvEmotes} donators={donators} />;
};

const Chat = ({ chatroomId, ...props }) => {
  const chatroom = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId));
  const isTwitch = chatroom?.platform === "twitch";
  const combinedPair = useChatStore((state) =>
    isTwitch ? undefined : state.pairs.find((pair) => pair.kickId === chatroomId && pair.combined),
  );
  const pairedTwitchRoom = useChatStore((state) =>
    combinedPair ? state.chatrooms.find((room) => room.id === combinedPair.twitchId) : undefined,
  );
  const pairedTwitchId = pairedTwitchRoom?.id;

  useEffect(() => {
    // Multiple panes can show one native room. Read the current store, not a render's stale snapshot.
    markUnreadRows(chatroomId);
    if (pairedTwitchId != null) markUnreadRows(pairedTwitchId);
  }, [chatroomId, pairedTwitchId]);

  return isTwitch ? (
    <ChatPane {...props} chatroomId={chatroomId} twitchRoom={chatroom} />
  ) : (
    <KickChatPane
      {...props}
      chatroomId={chatroomId}
      kickRoom={chatroom}
      twitchRoom={pairedTwitchRoom}
      pair={pairedTwitchRoom ? combinedPair : undefined}
    />
  );
};

export default Chat;
