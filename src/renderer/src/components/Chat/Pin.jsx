import { memo, useState } from "react";
import { clsx } from "clsx";
import { IconButton } from "@carbon/react";
import { MessageParser } from "../../utils/MessageParser";
import { CaretDownIcon, PushPinSlashIcon } from "@phosphor-icons/react";
import dayjs from "dayjs";
import { KickBadges } from "../Cosmetics/Badges";
import LinkPreviews from "../Messages/LinkPreviews";

/**
 * The pinned-message bar of Kick and Twitch rooms: `content` on one line over the chat, expanding to `preview` and
 * `footer`. `actions` are buttons after Expand; `notice` sits before them.
 */
export const PinnedMessageFrame = ({ open, content, preview, footer, actions, notice }) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={clsx("pinnedMessage", open && "open", expanded && "expanded")}>
      <div className="pinnedMessageHeader">
        <div className="pinnedMessageContent">{content}</div>
        {notice}
        <div className="pinnedMessageActions">
          <IconButton
            kind="ghost"
            className="chatMinorIconBtn"
            size="sm"
            label="Expand Pinned Message"
            align="bottom-end"
            autoAlign
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <CaretDownIcon size={14} weight="bold" aria-hidden="true" style={{ transform: expanded ? "rotate(180deg)" : "none" }} />
          </IconButton>
          {actions}
        </div>
      </div>
      {/* The collapsed pin is one line over the chat; previews appear with the rest of the details when expanded. */}
      {expanded && preview}
      <div className={clsx("pinnedMessageFooter", expanded && "open")}>{footer}</div>
    </div>
  );
};

const Pin = memo(
  ({ showChatters, subscriberBadges, showPinnedMessage, setShowPinnedMessage, pinDetails, canModerate, linkPreviewMode }) => {
    if (!pinDetails) return null;

    const pinnedBy = pinDetails?.pinned_by || pinDetails?.pinnedBy;
    const originalSender = pinDetails?.message?.sender;

    return (
      <PinnedMessageFrame
        open={showPinnedMessage && !showChatters}
        content={<MessageParser message={pinDetails?.message} type="minified" />}
        actions={
          canModerate && (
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
          )
        }
        preview={<LinkPreviews content={pinDetails?.message?.content} mode={linkPreviewMode} />}
        footer={
          <>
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
          </>
        }
      />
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
