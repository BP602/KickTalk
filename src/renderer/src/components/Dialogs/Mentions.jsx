import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import useChatStore from "../../providers/ChatProvider";
import { useShallow } from "zustand/shallow";
import { TrashIcon, ArrowUpRightIcon, TargetIcon, XIcon } from "@phosphor-icons/react";
import { Button, Dropdown, IconButton, Tag } from "@carbon/react";
import "../../assets/styles/dialogs/mentions.scss";
import clsx from "clsx";
import { MessageParser } from "../../utils/MessageParser";
import NOWWHAT from "../../assets/images/NOWWHAT.avif?asset";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import { KickBadges } from "../Cosmetics/Badges";
import TwitchMessage from "../Messages/TwitchMessage";
import { isTwitchId } from "../../providers/twitchMessages";

dayjs.extend(relativeTime);

// Virtuoso's prepend anchor needs a positive starting index; leaving room for far more than a session's mentions
// keeps every prepended row unique without capping the list.
const INITIAL_FIRST_ITEM_INDEX = 1_000_000_000;
const AT_TOP_THRESHOLD = 1;
const EMPTY_MENTIONS = [];

const mentionKey = (mention) => `${mention.chatroomId}:${mention.id}`;
const formatTimestamp = (timestamp) => dayjs(timestamp).format("HH:mm A");

// A prepend keeps the previous list as an unchanged suffix; a filter change, removal or reorder does not.
const countPrepended = (previousKeys, nextKeys) => {
  const added = nextKeys.length - previousKeys.length;
  if (added <= 0 || previousKeys.length === 0) return 0;
  for (let i = 0; i < previousKeys.length; i += 1) {
    if (previousKeys[i] !== nextKeys[i + added]) return 0;
  }
  return added;
};

const MentionRow = memo(function MentionRow({
  mention,
  twitch,
  twitchRoom,
  twitchBadges,
  goToChannelId,
  settings,
  onGoToChannel,
  onJumpToMention,
}) {
  return (
    <div className={clsx("mentionItem", !mention.isRead && "unread")}>
      <div className="mentionHeader">
        <div className="mentionMeta">
          <Tag size="sm" type="gray" className="mentionType">
            {mention.type}
          </Tag>
          <span className="mentionChatroom">
            #{mention.chatroomInfo?.displayName || mention.chatroomInfo?.streamerUsername}
            {twitch && " (Twitch)"}
          </span>
          <span className="mentionTime">{formatTimestamp(mention.timestamp)}</span>
        </div>

        <div className="mentionActions">
          <IconButton
            kind="secondary"
            size="sm"
            label="Go to channel"
            align="left"
            className="mentionActionBtn"
            onClick={() => onGoToChannel(goToChannelId)}>
            <ArrowUpRightIcon size={14} weight="bold" aria-hidden="true" />
          </IconButton>
          <IconButton
            kind="secondary"
            size="sm"
            label="Jump to message"
            align="left"
            className="mentionActionBtn"
            onClick={() => onJumpToMention({
              chatroomId: mention.chatroomId,
              platform: twitch ? "twitch" : "kick",
              messageId: mention.messageId ?? mention.message?.id,
            })}>
            <TargetIcon size={14} weight="bold" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div className="mentionMessage">
        {twitch ? (
          <TwitchMessage
            message={mention.message}
            room={twitchRoom}
            badges={twitchBadges}
            settings={settings}
            type="dialog"
          />
        ) : (
          <>
            {mention?.message?.sender?.identity?.badges?.length > 0 && (
              <KickBadges badges={mention?.message?.sender?.identity?.badges} />
            )}
            <span className="mentionSender" style={{ color: mention?.message?.sender?.identity?.color }}>
              {mention?.message?.sender?.username}{" "}
            </span>
            <MessageParser
              message={mention.message}
              chatroomId={mention.chatroomId}
              chatroomName={mention.chatroomInfo?.slug}
              type="minified"
            />
          </>
        )}
      </div>
    </div>
  );
});
MentionRow.displayName = "MentionRow";

const Mentions = ({ setActiveChatroom, onJumpToMention, settings, showCloseButton = false, onClose }) => {
  const [selectedChatroom, setSelectedChatroom] = useState("all");
  const {
    mentions,
    clearAllMentions,
    clearChatroomMentions,
    chatrooms,
    pairs,
    twitchBadges,
  } = useChatStore(
    useShallow((state) => ({
      mentions: state.mentions,
      clearAllMentions: state.clearAllMentions,
      clearChatroomMentions: state.clearChatroomMentions,
      chatrooms: state.chatrooms,
      pairs: state.pairs,
      twitchBadges: state.twitchBadges,
    })),
  );
  const scrollTopRef = useRef(0);
  const callbacksRef = useRef({ setActiveChatroom, onJumpToMention });
  callbacksRef.current = { setActiveChatroom, onJumpToMention };

  const chatroomOptions = useMemo(
    () => [
      { value: "all", label: "All Chatrooms" },
      ...chatrooms.map((chatroom) => {
        const name = chatroom.displayName || chatroom.username;
        return { value: chatroom.id, label: isTwitchId(chatroom.id) ? `${name} (Twitch)` : name };
      }),
    ],
    [chatrooms],
  );
  const selectedOption = chatroomOptions.find((option) => option.value === selectedChatroom) ?? chatroomOptions[0];
  const filter = selectedOption.value;
  const filteredMentions = useMemo(
    () => (filter === "all" ? useChatStore.getState().getAllMentions() : mentions[filter] ?? EMPTY_MENTIONS),
    [filter, mentions],
  );

  // Keep the previous list's keys so a new mention prepended above older ones can shift Virtuoso's absolute index
  // instead of the content. At the top the list simply grows above the first row, as it does without virtualization;
  // only scrolled-down readers get the anchor. Filter changes and read/clear/delete updates never anchor.
  const [listState, setListState] = useState(() => ({
    filter,
    source: filteredMentions,
    keys: filteredMentions.map(mentionKey),
    firstItemIndex: INITIAL_FIRST_ITEM_INDEX,
  }));
  if (listState.filter !== filter || listState.source !== filteredMentions) {
    const keys = filteredMentions.map(mentionKey);
    const prepended = listState.filter === filter ? countPrepended(listState.keys, keys) : 0;
    const shift = scrollTopRef.current > AT_TOP_THRESHOLD ? prepended : 0;
    setListState({
      filter,
      source: filteredMentions,
      keys,
      firstItemIndex: listState.firstItemIndex - shift,
    });
  }

  // An empty list unmounts the scroller without a scroll event, and the next one starts at the top.
  useEffect(() => {
    if (!filteredMentions.length) scrollTopRef.current = 0;
  }, [filteredMentions]);

  const { twitchRooms, pairKickIds } = useMemo(() => {
    const rooms = new Map();
    for (const room of chatrooms) rooms.set(room.id, room);
    const kickIds = new Map();
    for (const pair of pairs ?? []) {
      if (pair?.combined && !kickIds.has(pair.twitchId)) kickIds.set(pair.twitchId, pair.kickId);
    }
    return { twitchRooms: rooms, pairKickIds: kickIds };
  }, [chatrooms, pairs]);

  const goToChannel = useCallback((chatroomId) => {
    callbacksRef.current.setActiveChatroom(chatroomId);
  }, []);
  const jumpToMention = useCallback((target) => {
    callbacksRef.current.onJumpToMention(target);
  }, []);
  const handleScroll = useCallback((event) => {
    scrollTopRef.current = event.currentTarget.scrollTop;
  }, []);
  const computeItemKey = useCallback((_index, mention) => mentionKey(mention), []);
  const itemContent = useCallback((_index, mention) => {
    const twitch = mention.platform === "twitch" || isTwitchId(mention.chatroomId);
    const pairKickId = twitch ? pairKickIds.get(mention.chatroomId) : undefined;
    return (
      <MentionRow
        mention={mention}
        twitch={twitch}
        twitchRoom={twitch ? twitchRooms.get(mention.chatroomId) : undefined}
        twitchBadges={twitch ? twitchBadges?.[mention.chatroomId] : undefined}
        goToChannelId={pairKickId ?? mention.chatroomId}
        settings={settings}
        onGoToChannel={goToChannel}
        onJumpToMention={jumpToMention}
      />
    );
  }, [pairKickIds, twitchRooms, twitchBadges, settings, goToChannel, jumpToMention]);

  const handleClearAll = () => {
    if (filter === "all") {
      clearAllMentions();
    } else {
      clearChatroomMentions(filter);
    }
  };

  return (
    <div className="mentionsDialog">
      <div className="mentionsHeader">
        <div className="mentionsTitle">
          <h2>All Mentions</h2>
        </div>

        <div className="mentionsActions">
          {showCloseButton && (
            <IconButton
              kind="ghost"
              size="sm"
              label="Close main pane"
              align="bottom-end"
              className="mentionsCloseBtn"
              onClick={onClose}>
              <XIcon size={16} weight="bold" aria-hidden="true" />
            </IconButton>
          )}

          {filteredMentions.length > 0 && (
            <Button kind="ghost" size="sm" className="mentionsGlobalActionBtn" onClick={handleClearAll} title="Clear all mentions">
              <span>Clear all</span>
              <TrashIcon className="cds--btn__icon" size={16} weight="fill" aria-label="Clear all" />
            </Button>
          )}
        </div>
      </div>

      <div className="mentionsFilters">
        <div className="mentionsFilter">
          <Dropdown
            id="mentions-chatroom-filter"
            className="mentionsCarbonFilter"
            titleText="Chatroom"
            label="Chatroom"
            hideLabel
            size="sm"
            autoAlign
            items={chatroomOptions}
            itemToString={(item) => item?.label ?? ""}
            selectedItem={selectedOption}
            onChange={({ selectedItem }) => selectedItem && setSelectedChatroom(selectedItem.value)}
          />
        </div>
      </div>

      <div className="mentionsContent">
        {filteredMentions.length === 0 ? (
          <div className="mentionsEmpty">
            <img src={NOWWHAT} alt="No mentions" />
            <p>{filter === "all" ? "No Mentions..." : "No mentions in this chatroom..."}</p>
          </div>
        ) : (
          <Virtuoso
            style={{ height: "100%" }}
            data={filteredMentions}
            firstItemIndex={listState.firstItemIndex}
            computeItemKey={computeItemKey}
            itemContent={itemContent}
            increaseViewportBy={300}
            onScroll={handleScroll}
            className="mentionsList"
          />
        )}
      </div>
    </div>
  );
};

export default Mentions;
