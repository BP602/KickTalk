import { useState, useMemo } from "react";
import useChatStore from "../../providers/ChatProvider";
import { useShallow } from "zustand/shallow";
import { TrashIcon, ArrowUpRightIcon, XIcon } from "@phosphor-icons/react";
import { Button, Dropdown, IconButton, Tag } from "@carbon/react";
import "../../assets/styles/dialogs/mentions.scss";
import clsx from "clsx";
import { MessageParser } from "../../utils/MessageParser";
import NOWWHAT from "../../assets/images/NOWWHAT.avif?asset";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import { KickBadges } from "../Cosmetics/Badges";

dayjs.extend(relativeTime);

const Mentions = ({ setActiveChatroom, chatroomId, showCloseButton = false, onClose }) => {
  const [selectedChatroom, setSelectedChatroom] = useState("all");
  const {
    mentions,
    getAllMentions,
    getChatroomMentions,
    getUnreadMentionCount,
    getChatroomUnreadMentionCount,
    markAllMentionsAsRead,
    markChatroomMentionsAsRead,
    clearAllMentions,
    clearChatroomMentions,
    chatrooms,
  } = useChatStore(
    useShallow((state) => ({
      mentions: state.mentions,
      getAllMentions: state.getAllMentions,
      getChatroomMentions: state.getChatroomMentions,
      getUnreadMentionCount: state.getUnreadMentionCount,
      getChatroomUnreadMentionCount: state.getChatroomUnreadMentionCount,
      markMentionAsRead: state.markMentionAsRead,
      markAllMentionsAsRead: state.markAllMentionsAsRead,
      markChatroomMentionsAsRead: state.markChatroomMentionsAsRead,
      clearAllMentions: state.clearAllMentions,
      clearChatroomMentions: state.clearChatroomMentions,
      chatrooms: state.chatrooms,
    })),
  );

  const filteredMentions = useMemo(() => {
    const allMentions = selectedChatroom === "all" ? getAllMentions() : getChatroomMentions(selectedChatroom);
    return allMentions;
  }, [selectedChatroom, mentions, getChatroomMentions]);

  const unreadCount = useMemo(() => {
    return selectedChatroom === "all" ? getUnreadMentionCount() : getChatroomUnreadMentionCount(selectedChatroom);
  }, [selectedChatroom, getUnreadMentionCount, getChatroomUnreadMentionCount]);

  const handleMarkAllAsRead = () => {
    if (selectedChatroom === "all") {
      markAllMentionsAsRead();
    } else {
      markChatroomMentionsAsRead(selectedChatroom);
    }
  };

  const handleClearAll = () => {
    if (selectedChatroom === "all") {
      clearAllMentions();
    } else {
      clearChatroomMentions(selectedChatroom);
    }
  };

  const formatTimestamp = (timestamp) => {
    return dayjs(timestamp).format("HH:mm A");
  };

  const chatroomOptions = useMemo(
    () => [
      { value: "all", label: "All Chatrooms" },
      ...chatrooms.map((chatroom) => ({ value: chatroom.id, label: chatroom.displayName || chatroom.username })),
    ],
    [chatrooms],
  );
  const selectedOption = chatroomOptions.find((option) => option.value === selectedChatroom) ?? chatroomOptions[0];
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
              label="Close split pane"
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
            <p>{selectedChatroom === "all" ? "No Mentions..." : "No mentions in this chatroom..."}</p>
          </div>
        ) : (
          <div className="mentionsList">
            {filteredMentions.map((mention) => {
              return (
                <div key={mention.id} className={clsx("mentionItem", !mention.isRead && "unread")}>
                  <div className="mentionHeader">
                    <div className="mentionMeta">
                      <Tag size="sm" type="gray" className="mentionType">
                        {mention.type}
                      </Tag>
                      <span className="mentionChatroom">
                        #{mention.chatroomInfo?.displayName || mention.chatroomInfo?.streamerUsername}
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
                        onClick={() => setActiveChatroom(mention.chatroomId)}>
                        <ArrowUpRightIcon size={14} weight="bold" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>

                  <div className="mentionMessage">
                    {mention?.message?.sender?.identity?.badges?.length > 0 && (
                      <KickBadges badges={mention?.message?.sender?.identity?.badges} />
                    )}
                    <span className="mentionSender" style={{ color: mention?.message?.sender?.identity?.color }}>
                      {mention?.message?.sender?.username}:{" "}
                    </span>

                    <MessageParser
                      message={mention.message}
                      chatroomId={mention.chatroomId}
                      chatroomName={mention.chatroomInfo?.slug}
                      type="minified"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default Mentions;
