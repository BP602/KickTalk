import { memo, useMemo, useEffect, useLayoutEffect, useState, useRef, useCallback } from "react";
import { Button } from "@carbon/react";
import { Virtuoso } from "react-virtuoso";
import useChatStore from "../../providers/ChatProvider";
import clsx from "clsx";
import Message from "./Message";
import useMessageInteraction from "./useMessageInteraction";
import useFollowLatest from "./useFollowLatest";
import { reportFollowStopped } from "../../telemetry/followStopped";
import TwitchMessage, { isTwitchHighlighted, isTwitchRow } from "./TwitchMessage";
import { isTwitchId, twitchId as toTwitchId } from "../../providers/twitchMessages";
import { ArrowDownIcon } from "@phosphor-icons/react";
import { DEFAULT_SCROLL_SEEK_VELOCITY } from "@utils/constants";
import { isHighlightedMessage, isOwnMessage } from "../../utils/messageIdentity";
import { computeMarkerBuckets, markerTrackStyle } from "../../utils/messageMarkers";
import { createChatFilterCache, filterChatMessages } from "./chatFilter";
import { readKickMutedIds, subscribeKickMutes } from "../../utils/kickMutes";
import { createKickTalkBadgeMap, getKickTalkBadgesForUsername } from "@utils/kickTalkBadges";

const DONATOR_BADGE = Object.freeze([
  {
    type: "Donator",
    title: "KickTalk Donator",
  },
]);

// Carbon passes the icon class and aria-hidden; the button's text names it.
const ScrollToBottomIcon = (props) => <ArrowDownIcon size={16} weight="bold" {...props} />;

// The streamer header overlays the list; this keeps the first message reachable below it.
const ChatHeaderSpacer = () => <div className="chatHeaderSpacer" aria-hidden="true" />;

// The composer overlays the bottom of the list; this keeps the newest message reachable above it.
const ChatComposerSpacer = () => <div className="chatComposerSpacer" aria-hidden="true" />;

// Combined view: a platform-colored left edge marks every row; screen readers get the platform name.
// Outside the combined view rows render unwrapped.
const SourceRow = ({ source, children }) => (
  <div className={clsx("pairedRow", source === "twitch" ? "pairedRowTwitch" : "pairedRowKick")} data-source={source}>
    <span className="cds--visually-hidden">{source === "twitch" ? "Twitch: " : "Kick: "}</span>
    {children}
  </div>
);

const ScrollSeekPlaceholder = ({ height = 48 }) => (
  <div
    className="chatMessagePlaceholder"
    style={{
      height,
      padding: "8px 16px",
      display: "flex",
      alignItems: "center",
      gap: 12,
      opacity: 0.7,
    }}>
    <div
      style={{
        width: 28,
        height: 28,
        background: "var(--cds-layer)",
      }}
    />
    <div style={{ flex: 1 }}>
      <div
        style={{
          width: "45%",
          height: 10,
          background: "var(--cds-layer)",
          marginBottom: 6,
        }}
      />
      <div
        style={{
          width: "70%",
          height: 10,
          background: "var(--cds-layer)",
        }}
      />
    </div>
  </div>
);

// Count only committed virtual rows, not items handed to Virtuoso or placeholder renders.
const MeasuredRow = ({ meter, arrival, children }) => {
  useLayoutEffect(() => meter.mount(arrival), [meter, arrival]);
  return children;
};

// Vertical middle, from the list's top edge, of the part of the list not covered by the pane's header and composer.
const freeBandCenter = (container) => {
  const pane = container.parentElement?.closest(".chatContainer");
  const list = container.getBoundingClientRect();
  const top = Math.max(list.top, pane?.querySelector(".chatStreamerInfo")?.getBoundingClientRect().bottom ?? list.top);
  const bottom = Math.min(list.bottom, pane?.querySelector(".chatBoxContainer")?.getBoundingClientRect().top ?? list.bottom);
  return (top + bottom) / 2 - list.top;
};

const matchesMention = (message, target) =>
  message.id === target.messageId &&
  message.chatroom_id == target.chatroomId &&
  (isTwitchRow(message) ? "twitch" : "kick") === target.platform;

const MentionJumpItem = ({ item, context, ...props }) => (
  <div {...props} className={context && matchesMention(item, context) ? "mentionJumpTarget" : undefined} />
);

const MessagesHandler = memo(
  ({
    messages,
    feed,
    meter,
    chatroomId,
    slug,
    allStvEmotes,
    subscriberBadges,
    kickTalkBadges,
    settings,
    userChatroomInfo,
    username,
    userId,
    donators,
    twitchRoom,
    paired = false,
    mentionJump,
    onMentionJumpConsumed,
  }) => {
    const chatContainerRef = useRef(null);
    const [silencedUserIds, setSilencedUserIds] = useState(readKickMutedIds);
    const { interacting, ...interactionHandlers } = useMessageInteraction(chatContainerRef);
    const [railHeight, setRailHeight] = useState(0);
    const currentUser = useChatStore((state) => state.currentUser);

    // Kick ids are numbers, Twitch ids are 'twitch:<broadcasterId>' strings. A list shows the Kick room named by
    // chatroomId and/or one Twitch room (a paired one, or a Twitch-only list whose chatroomId is the Twitch id);
    // the two id spaces never compare against each other.
    const twitchOnly = isTwitchId(chatroomId);
    const twitchId = twitchOnly ? chatroomId : twitchRoom?.id;
    const kickId = twitchOnly ? null : chatroomId;
    const twitchBadges = useChatStore((state) => (twitchId ? state.twitchBadges?.[twitchId] : undefined));
    const twitchAccountId = useChatStore((state) => state.twitchStatus?.account?.id ?? null);
    const twitchOwnId = twitchAccountId ? toTwitchId(twitchAccountId) : null;

    const eventVisibility = settings?.chatrooms?.eventVisibility;
    const chatFilterCacheRef = useRef(null);

    const filteredMessages = useMemo(() => {
      const cache = chatFilterCacheRef.current ?? (chatFilterCacheRef.current = createChatFilterCache());
      return filterChatMessages(messages, { kickId, twitchId, silencedUserIds, eventVisibility }, cache);
    }, [messages, kickId, twitchId, silencedUserIds, eventVisibility]);

    // Opening from Mentions mounts a fresh timeline. Virtuoso places and measures the target itself, rather
    // than the list scrolling to latest first or looking for an unmounted row.
    const [jumpIndex] = useState(() =>
      mentionJump?.messageId == null ? -1 : filteredMessages.findIndex((message) => matchesMention(message, mentionJump)),
    );
    const jumping = jumpIndex >= 0;
    const initialLocation = useMemo(
      () => (jumping ? { index: jumpIndex, align: "center" } : { index: "LAST", align: "end" }),
      [jumping, jumpIndex],
    );
    // Virtuoso centers the target in the whole viewport, but the header and composer overlay the list. Each time the
    // initial placement's scrolling settles, compare the mounted target with the middle of the free band and nudge
    // by the difference. Bounded to two nudges; it ends once the row is in place, on resume, or when the highlight
    // clears, so it never pulls a reader back or reacts to arriving messages.
    const placement = useRef(jumping ? { scrolled: false, corrections: 0 } : null);
    const placeJump = useCallback((scrolling) => {
      const state = placement.current;
      if (!state) return;
      if (scrolling) {
        state.scrolled = true;
        return;
      }
      if (!state.scrolled) return;
      const container = chatContainerRef.current;
      const target = container?.querySelector(".mentionJumpTarget");
      // Not rendered yet: Virtuoso is still travelling to it, so wait for the next settle.
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const delta = rect.top + rect.height / 2 - (container.getBoundingClientRect().top + freeBandCenter(container));
      if (Math.abs(delta) <= 1 || state.corrections === 2) {
        placement.current = null;
        return;
      }
      state.corrections += 1;
      state.scrolled = false;
      container.querySelector(".chatMessageScroller").scrollTop += delta;
    }, []);
    const [pauseReason, setPauseReason] = useState(jumping ? "mention" : null);
    const [highlightedMention, setHighlightedMention] = useState(jumping ? mentionJump : null);
    const isPaused = pauseReason !== null;
    const paused = isPaused || interacting;
    // Only the scrolled-up pause slows the list beat; text selection/hover keeps its frame cadence.
    useLayoutEffect(() => {
      feed?.setPaused(isPaused);
    }, [feed, isPaused]);

    useEffect(() => {
      if (mentionJump) onMentionJumpConsumed(mentionJump);
    }, [mentionJump, onMentionJumpConsumed]);

    useEffect(() => {
      if (!highlightedMention) return;
      const timeout = setTimeout(() => {
        placement.current = null;
        setHighlightedMention(null);
      }, 2000);
      return () => clearTimeout(timeout);
    }, [highlightedMention]);

    useLayoutEffect(() => {
      if (!meter) return;
      const sync = () => meter.setPaused(paused || document.hidden);
      sync();
      document.addEventListener("visibilitychange", sync);
      return () => document.removeEventListener("visibilitychange", sync);
    }, [meter, paused]);

    useLayoutEffect(() => meter?.watch(useChatStore, chatroomId, paired ? twitchId : null, silencedUserIds),
      [meter, chatroomId, paired, twitchId, silencedUserIds]);

    useLayoutEffect(() => {
      const state = useChatStore.getState();
      if (Boolean(state.isChatroomPaused?.[chatroomId]) !== paused) state.handleChatroomPause(chatroomId, paused);
    }, [chatroomId, paused]);

    // A room moving from a split must release its old pause before the new pane sets one.
    useLayoutEffect(() => () => {
      if (useChatStore.getState().isChatroomPaused?.[chatroomId]) {
        useChatStore.getState().handleChatroomPause(chatroomId, false);
      }
    }, [chatroomId]);

    const kickTalkBadgeMap = useMemo(() => createKickTalkBadgeMap(kickTalkBadges), [kickTalkBadges]);

    const donatorBadgeMap = useMemo(() => {
      if (!Array.isArray(donators)) return new Map();

      const map = new Map();
      donators.forEach((entry) => {
        const label = entry?.message;
        if (!label) return;
        map.set(label.toLowerCase(), DONATOR_BADGE);
      });

      return map;
    }, [donators]);

    const scrollSeekVelocityThreshold = settings?.chatrooms?.scrollSeekVelocityThreshold;

    const resolvedScrollSeekVelocity = useMemo(() => {
      if (typeof scrollSeekVelocityThreshold === "number") {
        return Math.max(0, Math.min(scrollSeekVelocityThreshold, 2000));
      }
      return DEFAULT_SCROLL_SEEK_VELOCITY;
    }, [scrollSeekVelocityThreshold]);

    const scrollSeekConfiguration = useMemo(() => {
      if (!resolvedScrollSeekVelocity) {
        return null;
      }

      const exitThreshold = Math.max(Math.floor(resolvedScrollSeekVelocity * 0.6), 60);

      return {
        // Programmatic jumps need actual row heights, not scroll-seek placeholders.
        enter: (velocity) => isPaused && !highlightedMention && Math.abs(velocity) > resolvedScrollSeekVelocity,
        exit: (velocity) => !isPaused || Boolean(highlightedMention) || Math.abs(velocity) < exitThreshold,
      };
    }, [resolvedScrollSeekVelocity, isPaused, highlightedMention]);

    const virtuosoComponents = useMemo(
      () => ({
        Header: ChatHeaderSpacer,
        Footer: ChatComposerSpacer,
        ScrollSeekPlaceholder,
        ...(jumping && { Item: MentionJumpItem }),
      }),
      [jumping],
    );

    // Scrollbar markers share Message.jsx's highlight rule (mention ticks)
    // and the store identity (own ticks), recomputed only when the visible
    // list or identity inputs change — no scroll subscriptions. Positions
    // are index-based; see utils/messageMarkers for the approximation note.
    // Rows are immutable. Recheck phrases and identities only for new/edited rows
    // or when the highlighting rules change, not for the whole history on each frame.
    const markersFor = useMemo(() => {
      const cache = new WeakMap();
      const identity = { username, userId, notifications: settings?.notifications };
      return (message) => {
        let flags = cache.get(message);
        if (flags === undefined) {
          const twitch = isTwitchRow(message);
          const mention = twitch
            ? isTwitchHighlighted(message, identity.notifications, twitchOwnId)
            : isHighlightedMessage(message, identity);
          const own = twitch
            ? twitchOwnId && message.type !== "system" && message.sender?.id === twitchOwnId
            : isOwnMessage(message, currentUser);
          flags = (mention ? 1 : 0) | (own ? 2 : 0);
          cache.set(message, flags);
        }
        return flags;
      };
    }, [username, userId, settings?.notifications, currentUser, twitchOwnId]);

    const markerBuckets = useMemo(() => {
      if (!filteredMessages.length) return [];
      const entries = [];
      filteredMessages.forEach((message, index) => {
        const flags = markersFor(message);
        if (flags & 1) entries.push({ index, kind: "mention" });
        if (flags & 2) entries.push({ index, kind: "own" });
      });
      return computeMarkerBuckets(entries, filteredMessages.length, railHeight);
    }, [filteredMessages, markersFor, railHeight]);

    const mentionColor = settings?.notifications?.backgroundRgba;
    const scrollbarMarkerStyle = useMemo(
      () => markerTrackStyle(markerBuckets, { mentionColor }),
      [markerBuckets, mentionColor],
    );

    useEffect(() => {
      const el = chatContainerRef.current;
      if (!el) return;

      const updateRailHeight = () => setRailHeight(el.clientHeight);
      updateRailHeight();

      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(updateRailHeight);
      observer.observe(el);
      return () => observer.disconnect();
    }, []);

    const { catchUp, jumpToLatest, readerMoved, recheckEnd, setFollowing, settling } =
      useFollowLatest(chatContainerRef, filteredMessages, paused);

    const list = paired ? "combined" : twitchOnly ? "twitch" : "kick";
    const lastScrollTop = useRef(0);
    const handleScroll = useCallback(
      (e) => {
        const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
        const movedUp = scrollTop < lastScrollTop.current;
        lastScrollTop.current = scrollTop;
        // Distance alone would mistake a growing or settling list for a reader scrolling up.
        if (pauseReason === "mention" || (!isPaused && (!movedUp || settling()))) return;
        const distance = scrollHeight - scrollTop - clientHeight;
        const pause = distance >= 250;
        if (!isPaused && !readerMoved()) {
          if (pause) reportFollowStopped("paused", distance, list);
          else recheckEnd(distance, (left) => reportFollowStopped("short_of_end", left, list));
        }
        if (pause === isPaused) return;
        setFollowing(!pause && !interacting);
        setPauseReason(pause ? "scroll" : null);
      },
      [interacting, isPaused, list, pauseReason, readerMoved, recheckEnd, setFollowing, settling],
    );

    // Catch up with messages already received during a temporary hold, but leave a manually scrolled pane alone.
    const wasInteracting = useRef(false);
    useLayoutEffect(() => {
      if (wasInteracting.current && !paused) catchUp();
      wasInteracting.current = interacting;
    }, [catchUp, interacting, paused]);

    const resume = () => {
      placement.current = null;
      setPauseReason(null);
      jumpToLatest();
    };

    const wrapRow = useCallback((row, source, arrival) => {
      const content = paired ? <SourceRow source={source}>{row}</SourceRow> : row;
      return meter ? <MeasuredRow meter={meter} arrival={arrival}>{content}</MeasuredRow> : content;
    }, [meter, paired]);

    const itemContent = useCallback(
      (index, message) => {
        if (isTwitchRow(message)) {
          const twitchRow = (
            <TwitchMessage
              key={message?.id}
              message={message}
              room={twitchRoom}
              badges={twitchBadges}
              settings={settings}
            />
          );
          return wrapRow(twitchRow, "twitch", message.arrival);
        }

        const usernameKey = message?.sender?.username?.toLowerCase();
        const messageKickTalkBadges = getKickTalkBadgesForUsername(kickTalkBadgeMap, message?.sender?.username);
        const messageDonatorBadges = usernameKey ? donatorBadgeMap.get(usernameKey) : undefined;

        const kickRow = (
          <Message
            key={message?.id}
            data-message-id={message.id}
            message={message}
            chatroomId={chatroomId}
            chatroomName={slug}
            subscriberBadges={subscriberBadges}
            allStvEmotes={allStvEmotes}
            kickTalkBadges={messageKickTalkBadges}
            donatorBadges={messageDonatorBadges}
            settings={settings}
            userChatroomInfo={userChatroomInfo}
            username={username}
            userId={userId}
          />
        );
        return wrapRow(kickRow, "kick", message.arrival);
      },
      [
        wrapRow,
        twitchRoom,
        twitchBadges,
        chatroomId,
        slug,
        subscriberBadges,
        allStvEmotes,
        settings,
        userChatroomInfo,
        username,
        userId,
        kickTalkBadgeMap,
        donatorBadgeMap,
      ],
    );

    useEffect(() => subscribeKickMutes(() => setSilencedUserIds(readKickMutedIds())), []);

    const computeItemKey = useCallback(
      (index, message) => {
        // Platform-scoped, so a Kick id and a Twitch id can never share a key.
        if (isTwitchRow(message)) return `twitch-${message?.chatroom_id}-${message?.id ?? index}`;
        return `${message?.id || index}-${chatroomId}`;
      },
      [chatroomId],
    );

    return (
      <div
        className="chatContainer"
        style={{ height: "100%", flex: 1 }}
        ref={chatContainerRef}
        data-chatroom-id={chatroomId}
        data-twitch-room-id={twitchId && twitchId !== chatroomId ? twitchId : undefined}
        {...interactionHandlers}>
        <Virtuoso
          className="chatMessageScroller"
          data={filteredMessages}
          itemContent={itemContent}
          computeItemKey={computeItemKey}
          onScroll={handleScroll}
          initialTopMostItemIndex={initialLocation}
          isScrolling={placement.current ? placeJump : undefined}
          context={highlightedMention}
          overscan={8}
          increaseViewportBy={{ top: 0, bottom: 120 }}
          scrollSeekConfiguration={scrollSeekConfiguration || undefined}
          components={virtuosoComponents}
          defaultItemHeight={45}
          style={{
            height: "100%",
            width: "100%",
            flex: 1,
            ...scrollbarMarkerStyle,
          }}
        />

        {isPaused && (
          <Button
            className="scrollToBottomBtn"
            kind="secondary"
            size="sm"
            renderIcon={ScrollToBottomIcon}
            onClick={resume}>
            Scroll to bottom
          </Button>
        )}
      </div>
    );
  },
);

// Add displayName for debugging
MessagesHandler.displayName = "MessagesHandler";

export default MessagesHandler;
