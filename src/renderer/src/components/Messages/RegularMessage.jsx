import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { MessageParser } from "../../utils/MessageParser";
import { KickBadges, KickTalkBadges, StvBadges } from "../Cosmetics/Badges";
import { formatTimeAgo, getTimestampFormat } from "../../utils/ChatUtils";
import { CopyIcon, ArrowBendUpLeft, PushPinIcon, ArrowClockwiseIcon, EyeSlashIcon } from "@phosphor-icons/react";
import clsx from "clsx";
import ModActions from "./ModActions";
import useChatStore from "../../providers/ChatProvider";
import { ComposerIdentityContext } from "../Chat/composerIdentity";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../Shared/Tooltip";
import LinkPreviews from "./LinkPreviews";
import SenderAvatar from "./SenderAvatar";
import { useKickMuteAction } from "../../utils/useKickMuteAction";

// Mounted only while the tooltip is open, so nothing ticks for the rest of the list.
// Uses the chat timestamp setting; when timestamps are hidden it falls back to "h:mm a".
export const SentTime = ({ createdAt, timestampFormat }) => {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const format = !timestampFormat || timestampFormat === "disabled" ? "h:mm a" : timestampFormat;
  return (
    <p>
      {getTimestampFormat(createdAt, format)} · {formatTimeAgo(createdAt, now)}
    </p>
  );
};

// Mounted only for failed optimistic rows. A timed-out send may already be visible in chat, so resending it first
// needs an explicit confirmation; the parent keys this by tempId + failureCode so any row change drops a pending one.
const FailedMessageActions = ({ message, chatroomId, onCopy }) => {
  const [confirming, setConfirming] = useState(false);
  const sent = useRef(false);
  const retryRef = useRef(null);
  const cancelRef = useRef(null);
  const refocusRetry = useRef(false);
  const warningId = useId();
  const uncertain = message.failureCode === "SEND_TIMEOUT";

  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (refocusRetry.current) {
      refocusRetry.current = false;
      retryRef.current?.focus();
    }
  }, [confirming]);

  const resend = useCallback(
    (event) => {
      // The second click of a double click can land on the button that replaced Retry; it is not a confirmation.
      if (event?.detail > 1) return;
      // A repeated click, or one after the row stopped being a failed one, must not send again.
      if (sent.current || !message.isOptimistic || message.state !== "failed" || !message.tempId) return;
      sent.current = true;
      useChatStore.getState().retryFailedMessage(chatroomId, message.tempId);
    },
    [message.isOptimistic, message.state, message.tempId, chatroomId],
  );

  const cancel = useCallback(() => {
    refocusRetry.current = true;
    setConfirming(false);
  }, []);

  return (
    <>
      {confirming && (
        <span className="chatMessageRetryConfirm" role="alert" id={warningId}>
          This message may already be visible. Send again?
        </span>
      )}
      <div className="chatMessageActions">
        {confirming ? (
          <>
            <button onClick={resend} className="chatMessageActionButton" type="button" aria-describedby={warningId}>
              <span>Send again</span>
            </button>
            <button ref={cancelRef} onClick={cancel} className="chatMessageActionButton" type="button">
              <span>Cancel</span>
            </button>
          </>
        ) : (
          <button
            ref={retryRef}
            onClick={uncertain ? () => setConfirming(true) : resend}
            className="chatMessageActionButton"
            aria-label="Retry sending message">
            <ArrowClockwiseIcon weight="fill" size={16} aria-hidden="true" />
            <span>Retry</span>
          </button>
        )}
        <button onClick={onCopy} className="chatMessageActionButton" aria-label="Copy message">
          <CopyIcon weight="fill" size={16} aria-hidden="true" />
        </button>
      </div>
    </>
  );
};

const KickMessageMute = ({ sender }) => {
  const { pending, error, run } = useKickMuteAction(sender);
  return (
    <>
      <button
        type="button"
        className="chatMessageActionButton"
        aria-label={pending !== null ? `Muting ${sender.username}…` : `Mute ${sender.username}`}
        aria-disabled={pending !== null || undefined}
        title="Mute this user on your Kick account"
        onClick={() => void run(true)}>
        <EyeSlashIcon weight="fill" size={16} aria-hidden="true" />
      </button>
      {error && <span className="kickModerationFeedback" role="alert">{error}</span>}
    </>
  );
};

const RegularMessage = memo(
  ({
    message,
    kickTalkBadges,
    donatorBadges,
    subscriberBadges,
    userStyle,
    sevenTVEmotes,
    handleOpenUserDialog,
    type,
    chatroomName,
    username,
    chatroomId,
    userChatroomInfo,
    isSearch = false,
    settings,
    menuFeedback,
  }) => {
    const getPinMessage = useChatStore((state) => state.getPinMessage);
    const composerId = useContext(ComposerIdentityContext);
    const cachedKickId = useChatStore((state) => state.currentUser?.id);
    const liveChat = composerId != null && !type && !isSearch &&
      (message.type === "message" || message.type === "reply") && !message.deleted &&
      !message.isOptimistic && !message.state && message.sender?.id != null;
    const kickId = liveChat ? (cachedKickId ?? window.app.auth?.getKickAccountId?.()) : null;
    const canMute = kickId != null && String(kickId) !== String(message.sender.id);

    const canModerate = useMemo(
      () => userChatroomInfo?.is_broadcaster || userChatroomInfo?.is_moderator || userChatroomInfo?.is_super_admin,
      [userChatroomInfo],
    );

    // The user dialog lists one person's messages: each row shows when it was sent instead of repeating their name
    // and badges, so it keeps a time even with chat timestamps off.
    const isDialog = type === "dialog";
    const isLiquidGlass = !isDialog && settings?.customTheme?.current === "liquid-glass";
    const timestampFormat = settings?.general?.timestampFormat;
    const shownTimestampFormat = isDialog && (!timestampFormat || timestampFormat === "disabled") ? "h:mm a" : timestampFormat;
    const timestamp = useMemo(
      () => getTimestampFormat(message?.created_at, shownTimestampFormat),
      [message?.created_at, shownTimestampFormat],
    );

    const handleReply = useCallback(() => {
      window.app.reply.open({ chatroomId, composerId, message });
    }, [chatroomId, composerId, message]);

    const handleCopyMessage = useCallback(() => {
      navigator.clipboard.writeText(message?.content);
    }, [message?.content]);

    const handlePinMessage = useCallback(() => {
      const data = {
        chatroom_id: chatroomId,
        content: message.content,
        id: message.id,
        sender: message.sender,
        chatroomName,
        type,
      };

      getPinMessage(chatroomId, data);
    }, [message?.id, message?.chatroom_id, message?.content, message?.sender, chatroomName, getPinMessage, chatroomId]);

    const usernameStyle = useMemo(() => {
      if (userStyle?.paint) {
        return {
          backgroundImage: userStyle.paint.backgroundImage,
          filter: userStyle.paint.shadows,
        };
      }
      return { 
        color: message.sender.identity?.color || 'var(--text-primary)'
      };
    }, [userStyle?.paint, message.sender.identity?.color]);

    const messageContent = useMemo(
      () => (
        <MessageParser
          type={type}
          message={message}
          chatroomId={chatroomId}
          chatroomName={chatroomName}
          sevenTVEmotes={sevenTVEmotes}
          sevenTVSettings={settings?.sevenTV}
          subscriberBadges={subscriberBadges}
          userChatroomInfo={userChatroomInfo}
        />
      ),
      [type, message, chatroomId, chatroomName, sevenTVEmotes, settings, subscriberBadges, userChatroomInfo],
    );

    const shouldShowModActions = useMemo(() => {
      if (!username || !chatroomName) return false;

      return (
        canModerate &&
        settings?.moderation?.quickModTools &&
        message?.sender?.username.toLowerCase() !== chatroomName.toLowerCase() &&
        message?.sender?.username.toLowerCase() !== username.replace("-", "_").toLowerCase()
      );
    }, [canModerate, settings?.moderation?.quickModTools, message?.deleted, message?.sender?.username, chatroomName, username]);

    const usernameButton = (
      <button
        onClick={(e) => {
          e.preventDefault();
          if (isSearch) {
            return handleOpenUserDialog(e, message.sender.username);
          } else {
            return handleOpenUserDialog(e);
          }
        }}
        className={clsx("chatMessageUsername", userStyle?.paint && "chatMessageUsernamePaint")}
        style={usernameStyle}>
        <span>{message.sender.username}</span>
      </button>
    );

    return (
      <span className={clsx("chatMessageContainer", {
        deleted: message.deleted
      })}>
        {isLiquidGlass && (
          <SenderAvatar
            src={message?.sender?.profile_pic}
            username={message?.sender?.username}
            color={message?.sender?.identity?.color}
          />
        )}
        <div className="chatMessageUser">
          {shownTimestampFormat !== "disabled" && timestamp && (
            <span className="chatMessageTimestamp" title={isDialog ? new Date(message.created_at).toLocaleString() : undefined}>
              {timestamp}
            </span>
          )}
          {shouldShowModActions && <ModActions chatroomName={chatroomName} message={message} />}
          {menuFeedback?.map(({ phase, text }, index) => (
            <span key={index} className="kickModerationFeedback" role={phase === "error" ? "alert" : "status"}>
              {text}
            </span>
          ))}

          {!isDialog && (
            <div className="chatMessageBadges">
              {kickTalkBadges && <KickTalkBadges badges={kickTalkBadges} />}
              {donatorBadges && <KickTalkBadges badges={donatorBadges} />}
              {userStyle?.badge && <StvBadges badge={userStyle?.badge} />}
              <KickBadges badges={message?.sender?.identity?.badges} subscriberBadges={subscriberBadges} />
            </div>
          )}

          {isDialog ? null : message?.created_at ? (
            <TooltipProvider delayDuration={300} disableHoverableContent>
              <Tooltip>
                <TooltipTrigger asChild>{usernameButton}</TooltipTrigger>
                <TooltipContent side="top" sideOffset={5}>
                  <SentTime createdAt={message.created_at} timestampFormat={settings?.general?.timestampFormat} />
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            usernameButton
          )}
        </div>{" "}

        <div className="chatMessageContent">{messageContent}</div>

        <LinkPreviews content={message.content} mode={settings?.chatrooms?.linkPreviews} />

        {message.isOptimistic && message.state === "failed" ? (
          <div className="chatMessageFailure">
            <span className="chatMessageFailureReason" role="status">
              {typeof message.failureReason === "string" && message.failureReason.trim()
                ? message.failureReason
                : "Message could not be sent. You can retry or copy your message."}
            </span>
            <FailedMessageActions
              key={`${message.tempId}:${message.failureCode ?? ""}`}
              message={message}
              chatroomId={chatroomId}
              onCopy={handleCopyMessage}
            />
          </div>
        ) : (
          <div className="chatMessageActions">
              {canModerate && !message?.deleted && (
                <button onClick={handlePinMessage} className="chatMessageActionButton">
                  <PushPinIcon weight="fill" size={16} aria-label="Pin Message" />
                </button>
              )}

              {!message?.deleted && (
                <button onClick={handleReply} className="chatMessageActionButton chatMessageReplyButton">
                  <ArrowBendUpLeft weight="fill" size={16} aria-label={`Reply to ${message?.sender?.username}`} />
                </button>
              )}

              <button onClick={handleCopyMessage} className="chatMessageActionButton">
                <CopyIcon weight="fill" size={16} aria-label="Copy Message" />
              </button>

              {canMute && <KickMessageMute sender={message.sender} />}
          </div>
        )}
      </span>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.message === nextProps.message &&
      prevProps.sevenTVEmotes === nextProps.sevenTVEmotes &&
      prevProps.userChatroomInfo === nextProps.userChatroomInfo &&
      prevProps.userStyle === nextProps.userStyle &&
      prevProps.kickTalkBadges === nextProps.kickTalkBadges &&
      prevProps.donatorBadges === nextProps.donatorBadges &&
      prevProps.subscriberBadges === nextProps.subscriberBadges &&
      prevProps.type === nextProps.type &&
      prevProps.isSearch === nextProps.isSearch &&
      prevProps.settings === nextProps.settings &&
      prevProps.menuFeedback === nextProps.menuFeedback
    );
  },
);

export default RegularMessage;
