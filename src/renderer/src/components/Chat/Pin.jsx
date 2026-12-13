import { memo, useState } from "react";
import { clsx } from "clsx";
import { IconButton } from "@carbon/react";
import { MessageParser } from "../../utils/MessageParser";
import { CaretDownIcon, PushPinSlashIcon } from "@phosphor-icons/react";
import dayjs from "dayjs";
import { KickBadges } from "../Cosmetics/Badges";
import LinkPreviews from "../Messages/LinkPreviews";

const Pin = memo(
  ({ showChatters, subscriberBadges, showPinnedMessage, setShowPinnedMessage, pinDetails, chatroomName, canModerate, linkPreviewMode }) => {
    if (!pinDetails) return null;
    const [isPinnedMessageOpen, setIsPinnedMessageOpen] = useState(false);

    const pinnedBy = pinDetails?.pinned_by || pinDetails?.pinnedBy;
    const originalSender = pinDetails?.message?.sender;

    const getUnpinMessage = async () => {
      if (!canModerate) return;
      const response = await window.app.kick.getUnpinMessage(chatroomName);

      if (response?.code === 201) {
        setShowPinnedMessage(false);
      }
    };

    return (
      <div className={clsx("pinnedMessage", showPinnedMessage && !showChatters && "open", isPinnedMessageOpen && "expanded")}>
        <div className="pinnedMessageHeader">
          <div className="pinnedMessageContent">
            <MessageParser message={pinDetails?.message} type="minified" />
          </div>
          <div className="pinnedMessageActions">
            <IconButton
              kind="ghost"
              className="chatMinorIconBtn"
              size="sm"
              label="Expand Pinned Message"
              align="bottom-end"
              autoAlign
              aria-expanded={isPinnedMessageOpen}
              onClick={() => setIsPinnedMessageOpen(!isPinnedMessageOpen)}>
              <CaretDownIcon
                size={14}
                weight="bold"
                aria-hidden="true"
                style={{ transform: isPinnedMessageOpen ? "rotate(180deg)" : "none" }}
              />
            </IconButton>
            {canModerate && (
              <IconButton
                kind="ghost"
                className="chatMinorIconBtn"
                size="sm"
                label="Hide Pinned Message"
                align="bottom-end"
                autoAlign
                onClick={() => setShowPinnedMessage(false)}>
                <PushPinSlashIcon size={14} weight="fill" aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </div>
        {/* The collapsed pin is one line over the chat; previews appear with the rest of the details when expanded. */}
        {isPinnedMessageOpen && <LinkPreviews content={pinDetails?.message?.content} mode={linkPreviewMode} />}
        <div className={clsx("pinnedMessageFooter", isPinnedMessageOpen && "open")}>
          <div className="pinnedMessageFooterContent">
            <span>Sent by</span>
            {originalSender?.identity?.badges?.length > 0 && (
              <KickBadges badges={originalSender?.identity?.badges} subscriberBadges={subscriberBadges} />
            )}
            <span style={{ color: originalSender?.identity?.color }}>{originalSender?.username}</span>
            <span>at {dayjs(pinDetails?.message?.created_at).format("h:mm A")}</span>
          </div>
          <div className="pinnedMessageFooterContent">
            <span>Pinned by</span>
            {pinnedBy?.identity?.badges?.length > 0 && (
              <KickBadges badges={pinnedBy?.identity?.badges} subscriberBadges={subscriberBadges} />
            )}
            <span style={{ color: pinnedBy?.identity?.color }}>{pinnedBy?.message?.sender?.username || pinnedBy?.username}</span>
          </div>
          {pinDetails?.finishs_at && <span>{`Pin expires ${dayjs(pinDetails?.finish_at).fromNow()}`}</span>}
        </div>
      </div>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.pinDetails === nextProps.pinDetails &&
      prevProps.showPinnedMessage === nextProps.showPinnedMessage &&
      prevProps.chatroomName === nextProps.chatroomName &&
      prevProps.canModerate === nextProps.canModerate &&
      prevProps.linkPreviewMode === nextProps.linkPreviewMode
    );
  },
);

export default Pin;
