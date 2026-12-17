import { memo, useMemo, useEffect, useLayoutEffect, useState, useRef, useCallback } from "react";
import { Button } from "@carbon/react";
import { Virtuoso } from "react-virtuoso";
import useChatStore from "../../providers/ChatProvider";
import clsx from "clsx";
import Message from "./Message";
import useMessageInteraction from "./useMessageInteraction";
import TwitchMessage, { isTwitchHighlighted, isTwitchRow } from "./TwitchMessage";
import { isTwitchId, twitchId as toTwitchId } from "../../providers/twitchMessages";
import { ArrowDownIcon } from "@phosphor-icons/react";
import { DEFAULT_SCROLL_SEEK_VELOCITY } from "@utils/constants";
import { isHighlightedMessage, isOwnMessage } from "../../utils/messageIdentity";
import { isChatEventVisible, moderationNoticeMode } from "../../utils/ChatUtils";
import { computeMarkerBuckets, markerTrackStyle } from "../../utils/messageMarkers";
import { readKickMutedIds, subscribeKickMutes } from "../../utils/kickMutes";
import { createKickTalkBadgeMap, getKickTalkBadgesForUsername } from "@utils/kickTalkBadges";

const DONATOR_BADGE = Object.freeze([
  {
    type: "Donator",
    title: "KickTalk Donator",
  },
]);

// Settings > Chat Events keys for Twitch notice types; other notices (announcements, bits badges...) always show.
const TWITCH_SUB_NOTICES = new Set([
  "sub",
  "resub",
  "sub_gift",
  "community_sub_gift",
  "gift_paid_upgrade",
  "prime_paid_upgrade",
  "pay_it_forward",
]);
const twitchVisibilityKey = (notice) => {
  const type = notice?.type;
  if (TWITCH_SUB_NOTICES.has(type)) return "subscriptions";
  switch (type) {
    case "raid":
    case "unraid": return "raids";
    case "stream_live":
    case "stream_end": return "streamStatus";
    case "reward": return "rewards";
    case "goal_progress": return "goalProgress";
    case "hype_train": return "hypeTrain";
    case "charity": return "charity";
    case "ad_break": return "ads";
    case "shoutout": return "shoutouts";
    default: return null;
  }
};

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

const followLatest = () => "auto";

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
    const virtuosoRef = useRef(null);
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

    const filteredMessages = useMemo(() => {
      if (!messages?.length) return [];

      const showRemovals = isChatEventVisible(eventVisibility, "messageRemovals");
      return messages.filter((message) => {
        // Twitch rows carry no Kick metadata or Kick silencing; the store already drops muted senders.
        if (isTwitchRow(message)) {
          if (twitchId == null || message?.chatroom_id !== twitchId) return false;
          if (message.deleted && showRemovals) return false;
          if (message.notice?.type === "moderation") return moderationNoticeMode(eventVisibility, message.notice.action) !== null;
          const key = twitchVisibilityKey(message.notice);
          return !key || isChatEventVisible(eventVisibility, key);
        }

        if (kickId == null || message?.chatroom_id != kickId) return false;
        if (showRemovals && message.deleted && (message.modAction === "banned" || message.modAction === "ban_temporary")) return false;

        let metadata = {};
        if (typeof message?.metadata === "string") {
          try {
            metadata = JSON.parse(message.metadata);
          } catch {
            metadata = {};
          }
        } else {
          metadata = message?.metadata || {};
        }

        const eventType = message?.type === "metadata" ? metadata?.type : message?.type;
        if (eventType === "moderation") return moderationNoticeMode(eventVisibility, metadata?.action) !== null;

        const visibilityKey = (() => {
          switch (eventType) {
            case "subscription":
              return "subscriptions";
            case "donation":
            case "reward":
              return "rewards";
            case "stream_live":
            case "stream_end":
              return "streamStatus";
            case "host":
              return "hosts";
            case "raid":
              return "raids";
            case "goal_progress":
              return "goalProgress";
            case "kick_gift":
              return "kickGifts";
            default:
              return null;
          }
        })();

        if (
          visibilityKey &&
          eventVisibility &&
          Object.prototype.hasOwnProperty.call(eventVisibility, visibilityKey) &&
          eventVisibility[visibilityKey] === false
        ) {
          return false;
        }

        if (message?.type === "system") {
          return true;
        }

        if (message?.type !== "reply" && message?.type !== "message") {
          return true;
        }

        return message.sender?.id && (!silencedUserIds.size || !silencedUserIds.has(String(message.sender.id)));
      });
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

    const lastScrollTop = useRef(0);
    const handleScroll = useCallback(
      (e) => {
        const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
        const movedUp = scrollTop < lastScrollTop.current;
        lastScrollTop.current = scrollTop;
        // A whole batch can land between a follow scroll and its scroll event.
        // Distance alone would mistake the growing list for a reader scrolling up.
        if (pauseReason === "mention" || (!isPaused && !movedUp)) return;
        const pause = scrollHeight - scrollTop - clientHeight >= 250;
        if (pause !== isPaused) setPauseReason(pause ? "scroll" : null);
      },
      [isPaused, pauseReason],
    );

    const scrollToLatest = useCallback(() => {
      if (filteredMessages.length) virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end" });
    }, [filteredMessages.length]);

    // Re-enabling followOutput only affects subsequent list changes. Catch up with messages
    // already received during a temporary hold, but leave a manually scrolled pane alone.
    const wasInteracting = useRef(false);
    useLayoutEffect(() => {
      if (wasInteracting.current && !paused) scrollToLatest();
      wasInteracting.current = interacting;
    }, [interacting, paused, scrollToLatest]);

    const resume = () => {
      placement.current = null;
      setPauseReason(null);
      scrollToLatest();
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
          ref={virtuosoRef}
          className="chatMessageScroller"
          data={filteredMessages}
          itemContent={itemContent}
          computeItemKey={computeItemKey}
          onScroll={handleScroll}
          followOutput={paused ? false : followLatest}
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
