import { useState, useMemo } from "react";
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
    () => (filter === "all" ? useChatStore.getState().getAllMentions() : mentions[filter] ?? []),
    [filter, mentions],
  );

  const handleClearAll = () => {
    if (filter === "all") {
      clearAllMentions();
    } else {
      clearChatroomMentions(filter);
    }
  };

  const formatTimestamp = (timestamp) => dayjs(timestamp).format("HH:mm A");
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
          <div className="mentionsList">
            {filteredMentions.map((mention) => {
              const twitch = mention.platform === "twitch" || isTwitchId(mention.chatroomId);
              const twitchRoom = twitch ? chatrooms.find((room) => room.id === mention.chatroomId) : undefined;
              const pair = twitch ? pairs?.find((pair) => pair.combined && pair.twitchId === mention.chatroomId) : undefined;
              return (
                <div key={`${mention.chatroomId}:${mention.id}`} className={clsx("mentionItem", !mention.isRead && "unread")}>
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
                        onClick={() => setActiveChatroom(pair?.kickId ?? mention.chatroomId)}>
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
                        badges={twitchBadges?.[mention.chatroomId]}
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
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default Mentions;
