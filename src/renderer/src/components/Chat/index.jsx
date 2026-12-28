import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { userKickTalkBadges } from "@utils/kickTalkBadges";
import ChatInput from "./Input";
import useChatStore from "../../providers/ChatProvider";
import useCosmeticsStore from "../../providers/CosmeticsProvider";
import { twitchId as toTwitchId } from "../../providers/twitchMessages";
import { isTwitchHighlighted, isTwitchRow } from "../Messages/TwitchMessage";
import { isHighlightedMessage } from "../../utils/messageIdentity";
import { buildSearchData } from "../Dialogs/chatSearch";
import { useShallow } from "zustand/shallow";
import MessagesHandler from "../Messages/MessagesHandler";
import { useAllStvEmotes } from "./hooks/useAllStvEmotes";
import { ComposerIdentityContext } from "./composerIdentity";
import { chatRefreshInterval } from "@utils/chatRefresh";
import { createChatFeed } from "./chatFeed";
import { createChatMeter } from "./chatMeter";
import { ChatActivityContext, createChatActivity } from "../../utils/chatActivity";
import { documentVisibility } from "../../utils/documentVisibility";
import { chatTimestampFormat, chatPerformanceEnabled } from "../../utils/chatDisplay";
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
  const { chatroomId, twitchRoom, paired, settings, username, userId } = props;
  const activity = useContext(ChatActivityContext);
  const pairedId = paired ? twitchRoom.id : undefined;
  const interval = chatRefreshInterval(settings?.chatrooms);
  const identityRef = useRef(null);
  identityRef.current = { username, userId, notifications: settings?.notifications };
  const feed = useMemo(
    () =>
      createChatFeed(useChatStore, chatroomId, pairedId, interval, {
        isHighlight: (message) => {
          const identity = identityRef.current;
          if (isTwitchRow(message)) {
            const account = useChatStore.getState().twitchStatus?.account;
            return isTwitchHighlighted(
              message,
              identity.notifications,
              account ? toTwitchId(account.id) : null,
            );
          }
          return isHighlightedMessage(message, identity);
        },
      }),
    [chatroomId, pairedId, interval],
  );
  // A new message wakes a quiet chat before it renders, so its emotes don't start out as stills.
  const subscribe = useCallback(
    (listener) => {
      let newest = feed.getSnapshot().at(-1)?.id;
      return feed.subscribe(() => {
        const id = feed.getSnapshot().at(-1)?.id;
        if (id !== newest) activity.touch();
        newest = id;
        listener();
      });
    },
    [activity, feed],
  );
  const messages = useSyncExternalStore(subscribe, feed.getSnapshot);
  const notifications = settings?.notifications;
  useEffect(() => {
    feed.flush();
  }, [feed, username, userId, notifications]);
  return <MessagesHandler {...props} messages={messages} feed={feed} />;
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
  mentionJump,
  onMentionJumpConsumed,
}) => {
  const containerRef = useRef(null);
  const composerRef = useRef(null);
  const [activity] = useState(createChatActivity);
  const hasTwitch = Boolean(twitchRoom);
  const kickRoomId = kickRoom?.id;
  const twitchRoomId = twitchRoom?.id;
  const canRefreshEmotes = useChatStore((state) =>
    kickRoomId != null || (twitchRoomId != null && Boolean(state.twitchStatus?.account)),
  );
  const refreshEmotes = useCallback(() => {
    const state = useChatStore.getState();
    if (kickRoomId != null) void state.refreshRoomEmotes(kickRoomId);
    if (twitchRoomId != null && state.twitchStatus?.account) void state.refreshRoomEmotes(twitchRoomId);
  }, [kickRoomId, twitchRoomId]);
  const onRefreshEmotes = canRefreshEmotes ? refreshEmotes : undefined;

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

  useEffect(() => {
    const container = containerRef.current;
    const events = ["pointermove", "pointerdown", "wheel", "keydown"];
    const options = { capture: true, passive: true };
    for (const type of events) container.addEventListener(type, activity.touch, options);
    const unsubscribe = documentVisibility.subscribe(() => {
      if (documentVisibility.isVisible()) activity.touch();
    });
    return () => {
      for (const type of events) container.removeEventListener(type, activity.touch, options);
      unsubscribe();
    };
  }, [activity]);

  const pairedTwitchId = pair?.twitchId;
  const timeline = `${chatroomId}/${pairedTwitchId ?? ""}`;
  const themeId = settings?.customTheme?.current;
  const swiss = themeId === "swiss";
  const isConsole = themeId === "console";
  const timestampTheme = swiss || isConsole || themeId === "liquid-glass";
  const messageSettings = useMemo(() => timestampTheme
    ? { ...settings, general: { ...settings.general, timestampFormat: chatTimestampFormat(settings) } }
    : settings, [settings, timestampTheme]);
  const showPerformance = chatPerformanceEnabled(settings);
  const meter = useMemo(() => (showPerformance ? createChatMeter() : null), [showPerformance, timeline]);
  // A combined room shows both connections beside the Kick name; StreamerInfo is memoized, so keep the element stable.
  const kickChannel = kickRoom?.streamerData?.slug ?? kickRoom?.slug;
  const twitchChannel = twitchRoom?.username;
  const platforms = useMemo(
    () =>
      pairedTwitchId || ((swiss || isConsole) && kickRoomId != null) ? (
        <PlatformStatuses
          kickRoomId={chatroomId}
          outlined={swiss}
          kickChannel={kickChannel}
          twitchRoomId={pairedTwitchId}
          twitchChannel={twitchChannel}
        />
      ) : undefined,
    [chatroomId, isConsole, kickChannel, kickRoomId, pairedTwitchId, swiss, twitchChannel],
  );

  const subscriberBadges = kickRoom?.streamerData?.subscriber_badges ?? EMPTY_ROWS;
  // The search window gets a fresh snapshot of this pane's rooms: one Kick room, one Twitch room, or a combined pair.
  const openSearch = useMemo(() => {
    return () => {
      const data = buildSearchData(useChatStore.getState(), {
        kickRoom,
        twitchRoom,
        settings,
        allStvEmotes,
        subscriberBadges,
        styleOf: useCosmeticsStore.getState().getPlatformUserStyle,
      });
      if (data) window.app.searchDialog.open(data);
    };
  }, [kickRoom, twitchRoom, allStvEmotes, settings, subscriberBadges]);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.defaultPrevented) return;
      const search = (event.ctrlKey || event.metaKey) && event.key === "f";
      const refresh = event.key === "F5" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      if (!search && !refresh) return;
      const focusedPane = document.activeElement?.closest(".chatContainer");
      if (focusedPane ? focusedPane !== containerRef.current : autoFocus === false) return;
      event.preventDefault();
      if (search) openSearch();
      else if (!event.repeat) onRefreshEmotes?.();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [openSearch, onRefreshEmotes, autoFocus]);

  return (
    <ChatActivityContext.Provider value={activity}>
      <div className="chatContainer" ref={containerRef}>
        {settings?.customTheme?.current === "cobalt" && (
          <div className="cobaltSources">
            {kickRoom && <span>Kick{kickRoom.isStreamerLive && <strong>Live</strong>}</span>}
            {twitchRoom && <span>Twitch{twitchRoom.live && <strong>Live</strong>}</span>}
          </div>
        )}
        {kickRoom ? (
          <StreamerInfo
            streamerData={kickRoom.streamerData}
            streamStatus={kickRoom.streamStatus}
            userChatroomInfo={kickRoom.userChatroomInfo}
            isStreamerLive={kickRoom.isStreamerLive}
            chatroomId={chatroomId}
            settings={settings}
            handleSearch={openSearch}
            onRefreshEmotes={onRefreshEmotes}
            updateSettings={updateSettings}
            showCloseButton={showCloseButton}
            closeLabel={closeLabel}
            onClose={onClose}
            platforms={platforms}
            twitchRoom={twitchRoom}
            allStvEmotes={allStvEmotes}
          />
        ) : (
          <TwitchHeader
            twitchRoom={twitchRoom}
            settings={settings}
            updateSettings={updateSettings}
            onSearch={openSearch}
            onRefreshEmotes={onRefreshEmotes}
            showCloseButton={showCloseButton}
            closeLabel={closeLabel}
            onClose={onClose}
          />
        )}

        <div className="chatBody">
          <ComposerIdentityContext.Provider value={composerId}>
            <LiveMessages
              key={timeline}
              mentionJump={mentionJump}
              onMentionJumpConsumed={onMentionJumpConsumed}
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
              settings={messageSettings}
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
    </ChatActivityContext.Provider>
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
