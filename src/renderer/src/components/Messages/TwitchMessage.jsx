import "@assets/styles/components/Chat/TwitchMessage.scss";
import { Fragment, memo, useCallback, useContext, useMemo } from "react";
import clsx from "clsx";
import { useShallow } from "zustand/shallow";
import { ArrowBendUpLeftIcon, ArrowBendUpRightIcon, CopyIcon, EyeSlashIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";
import useCosmeticsStore from "../../providers/CosmeticsProvider";
import { isTwitchId, twitchId } from "../../providers/twitchMessages";
import { ComposerIdentityContext } from "../Chat/composerIdentity";
import { getTimestampFormat } from "../../utils/ChatUtils";
import { stvEmoteIndex, useTwitchStvEmotes } from "../../utils/twitchStvEmotes";
import { openTwitchReplyThread } from "../../utils/twitchReplyThread";
import { openTwitchUserCard } from "../../utils/twitchUserCard";
import Emote from "../Cosmetics/Emote";
import { StvBadges } from "../Cosmetics/Badges";
import TwitchEventMessage from "./TwitchEventMessage";
import SystemMessage from "./SystemMessage";
import LinkPreviews from "./LinkPreviews";

// Twitch rows use native fragments, badges, colors and reply quotes, plus separately resolved 7TV assets.

const LOGIN_PATTERN = /^[A-Za-z0-9_]{1,25}$/;
const COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const EMOTE_ID_PATTERN = /^[\w-]{1,64}$/;
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:)\]]+$/;
const WHITESPACE_SPLIT = /(\s+)/;
const NO_STV_SETS = [];
const MESSAGE_LABELS = {
  channel_points_highlighted: "Highlighted with channel points",
  channel_points_sub_only: "Sub-only message (channel points)",
  power_ups_message_effect: "Power-up: message effect",
  power_ups_gigantified_emote: "Power-up: gigantified emote",
};

export const isTwitchRow = (message) => message?.platform === "twitch" || isTwitchId(message?.chatroom_id);

export const twitchProfileUrl = (login) =>
  typeof login === "string" && LOGIN_PATTERN.test(login) ? `https://www.twitch.tv/${login.toLowerCase()}` : null;

const safeHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
};

const safeColor = (color) => (typeof color === "string" && COLOR_PATTERN.test(color) ? color : undefined);

const emoteUrl = (id, scale) =>
  `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/${scale}`;

const rgbaObjectToString = (rgba) => {
  if (!rgba) return "transparent";
  if (typeof rgba === "string") return rgba;
  if (typeof rgba === "object" && rgba.r !== undefined) {
    return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${rgba.a})`;
  }
  return "transparent";
};

/**
 * The highlight rule for a Twitch row. Twitch mentions are decided by the Twitch transport (`isMention`, matched
 * against the signed-in Twitch login); the Kick username and Kick id never apply here. Custom phrases are the
 * user's own and apply to both platforms. Own messages never highlight.
 */
export const isTwitchHighlighted = (message, notifications, ownSenderId) => {
  if (!notifications?.background || message?.deleted || message?.type === "system") return false;
  if (ownSenderId && message?.sender?.id === ownSenderId) return false;
  if (message?.isMention === true) return true;

  const content = typeof message?.content === "string" ? message.content.toLowerCase() : "";
  if (!content || !Array.isArray(notifications?.phrases)) return false;
  return notifications.phrases.some(
    (phrase) => typeof phrase === "string" && phrase && content.includes(phrase.toLowerCase()),
  );
};

const TextWithLinks = ({ text }) => {
  const parts = [];
  let last = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const trimmed = raw.replace(TRAILING_PUNCTUATION, "");
    const href = safeHttpUrl(trimmed);
    if (!href) continue;

    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(
      <a key={match.index} href={href} target="_blank" rel="noopener noreferrer">
        {trimmed}
      </a>,
    );
    last = match.index + trimmed.length;
  }

  if (!parts.length) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts.map((part, index) => (typeof part === "string" ? <Fragment key={`t${index}`}>{part}</Fragment> : part));
};

/**
 * The message body from the raw Twitch fragments; plain content when the event carried none. `stvEmotes` (name to
 * emote, see utils/twitchStvEmotes) turns 7TV emote names in text fragments into emotes. A zero-width 7TV emote
 * overlays the 7TV emote before it, as in Kick rows: whitespace between them keeps the pairing, other content ends it.
 */
export const TwitchFragments = memo(({ message, stvEmotes = null }) => {
  const fragments =
    Array.isArray(message?.fragments) && message.fragments.length
      ? message.fragments
      : typeof message?.content === "string" && message.content
        ? [{ type: "text", text: message.content }]
        : null;
  if (!fragments) return null;

  const parts = [];
  let lastStv = null;
  const pushText = (text) => {
    const previous = parts[parts.length - 1];
    if (previous?.kind === "text") previous.text += text;
    else parts.push({ kind: "text", text });
  };
  const pushNode = (node) => {
    parts.push({ kind: "node", node });
    lastStv = null;
  };

  fragments.forEach((fragment, index) => {
    const text = typeof fragment?.text === "string" ? fragment.text : "";

    const id = fragment?.emote?.id;
    if (fragment?.type === "emote" && typeof id === "string" && EMOTE_ID_PATTERN.test(id)) {
      pushNode(
        <span key={`n${index}`} className="twitchEmoteWrapper">
          <img
            className="twitchEmote"
            src={emoteUrl(id, "1.0")}
            srcSet={`${emoteUrl(id, "1.0")} 1x, ${emoteUrl(id, "2.0")} 2x, ${emoteUrl(id, "3.0")} 3x`}
            alt={text}
            title={text}
            loading="lazy"
            draggable={false}
          />
        </span>,
      );
      return;
    }

    if (fragment?.type === "cheermote") {
      pushNode(
        <span key={`n${index}`} className="twitchCheermote">
          {text}
        </span>,
      );
      return;
    }

    if (fragment?.type === "mention") {
      pushNode(
        <span key={`n${index}`} className="twitchMention">
          {text}
        </span>,
      );
      return;
    }

    if (!stvEmotes) {
      pushText(text);
      return;
    }
    for (const piece of text.split(WHITESPACE_SPLIT)) {
      if (!piece) continue;
      const emote = stvEmotes.get(piece);
      if (!emote) {
        pushText(piece);
        if (/\S/.test(piece)) lastStv = null;
      } else if (emote.isZeroWidth && lastStv) {
        if (!lastStv.overlays.some((overlay) => overlay.id === emote.id)) lastStv.overlays.push(emote);
      } else {
        lastStv = { kind: "stv", emote, overlays: [] };
        parts.push(lastStv);
      }
    }
  });

  return parts.map((part, index) => {
    if (part.kind === "node") return part.node;
    if (part.kind === "stv")
      return <Emote key={`s${index}`} emote={part.emote} overlaidEmotes={part.overlays} type="stv" />;
    return <TextWithLinks key={`t${index}`} text={part.text} />;
  });
});
TwitchFragments.displayName = "TwitchFragments";

export const TwitchBadges = memo(({ badges, badgeMap }) => {
  if (!Array.isArray(badges) || !badges.length || !badgeMap) return null;

  return badges.map((badge, index) => {
    const url = badgeMap[`${badge?.set_id}/${badge?.id}`];
    if (typeof url !== "string" || !url.startsWith("https://")) return null;
    const title = String(badge.set_id).replace(/[_-]+/g, " ");
    return (
      <div className="chatroomBadge" key={`${badge.set_id}/${badge.id}/${index}`}>
        <img className="chatroomBadgeIcon" src={url} alt={title} title={title} />
      </div>
    );
  });
});
TwitchBadges.displayName = "TwitchBadges";

// `onOpen` makes the quote open the reply's thread; rows outside the chat show it as plain text.
const TwitchReplyQuote = ({ reply, onOpen }) => {
  if (!reply || typeof reply !== "object") return null;

  const name = reply.parent_user_name || reply.parent_user_login;
  const deleted = reply.parent_message_deleted === true;
  const body = !deleted && typeof reply.parent_message_body === "string" ? reply.parent_message_body : "";
  if (!name && !body && !deleted) return null;

  const opener = onOpen && {
    role: "button",
    tabIndex: 0,
    "aria-label": "Open reply thread",
    onClick: onOpen,
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onOpen();
    },
  };

  return (
    <span className={clsx("chatMessageReplyText twitchReplyText", onOpen && "twitchReplyThreadLink")} {...opener}>
      <ArrowBendUpRightIcon className="chatMessageReplySymbol" size={16} aria-hidden="true" />
      {name && (
        <span className="chatMessageReplyTextSender">
          <span className="chatMessageReplyTextSenderUsername twitchReplyUser">@{name}</span>
        </span>
      )}
      <span className="chatMessageReplyTextContent" title={body || undefined}>
        {deleted ? <em>Original message deleted</em> : body}
      </span>
    </span>
  );
};

/**
 * One Twitch chat row. `detached` (`{ emoteSets, userStyle }`) is for rows shown outside the chat, in a window with
 * no live room: it supplies the 7TV emote sets and the sender's 7TV style, and the row then reads nothing from the
 * chat or cosmetics stores, highlights nothing and opens nothing. Pair it with `type="dialog"`.
 */
const TwitchMessage = memo(({ message, room, badges, settings, type, detached }) => {
  const composerId = useContext(ComposerIdentityContext);
  const accountId = useChatStore((state) => state.twitchStatus?.account?.id);
  const muteTwitchUser = useChatStore((state) => state.muteTwitchUser);
  const roomStvSets = useTwitchStvEmotes(detached ? undefined : message?.chatroom_id);
  const stvSets = detached ? (Array.isArray(detached.emoteSets) ? detached.emoteSets : NO_STV_SETS) : roomStvSets;
  const stvEmotes = settings?.sevenTV?.emotes === false ? null : stvEmoteIndex(stvSets);

  const sender = message?.sender;
  const name = sender?.displayName || sender?.username || "";
  const ownSenderId = accountId && !detached ? twitchId(accountId) : null;
  const isOwn = !!ownSenderId && sender?.id === ownSenderId;
  const profileUrl = twitchProfileUrl(sender?.username);
  const color = safeColor(sender?.identity?.color);
  const storeStyle = useCosmeticsStore(useShallow((state) => (detached ? null : state.getPlatformUserStyle(sender?.id))));
  const stvStyle = detached ? detached.userStyle : storeStyle;
  const paint = settings?.sevenTV?.paints === false ? null : stvStyle?.paint;
  const badge = settings?.sevenTV?.badges === false ? null : stvStyle?.badge;
  const state = message?.state;
  const isDialog = type === "dialog";

  const highlighted = useMemo(
    () => !detached && isTwitchHighlighted(message, settings?.notifications, ownSenderId),
    [detached, message, settings?.notifications, ownSenderId],
  );

  const timestampFormat = settings?.general?.timestampFormat;
  const timestamp = useMemo(
    () => getTimestampFormat(message?.created_at, timestampFormat),
    [message?.created_at, timestampFormat],
  );

  const sourceLogin = message?.sourceLogin;
  const showSource =
    typeof sourceLogin === "string" &&
    LOGIN_PATTERN.test(sourceLogin) &&
    (message.sourceBroadcasterId
      ? twitchId(message.sourceBroadcasterId) !== message.chatroom_id
      : sourceLogin.toLowerCase() !== room?.username?.toLowerCase());

  const canReply = accountId && message?.id && !message.deleted && (!state || state === "sent");

  const handleReply = useCallback(() => {
    window.dispatchEvent(new CustomEvent("twitch:reply", { detail: { message, composerId } }));
  }, [message, composerId]);

  const handleCopy = useCallback(() => {
    if (message?.content) navigator.clipboard?.writeText(message.content);
  }, [message?.content]);

  const handleMute = useCallback(() => {
    if (sender?.id) muteTwitchUser?.(sender.id);
  }, [muteTwitchUser, sender?.id]);

  // The sender's card opens on a plain primary click in the chat itself. A modified or middle click keeps the link's
  // own meaning, and so does every row outside the chat (Mentions, search, the card's own rows).
  const opensCard = !isDialog && !detached && !!accountId && !!sender?.id;
  const handleUsernameClick = useCallback(
    (event) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openTwitchUserCard({ message, room, badges, settings, point: [event.clientX, event.clientY] });
    },
    [message, room, badges, settings],
  );

  // A reply's quote opens its thread from the chat itself, for a reply that Twitch has accepted. Every row outside
  // the chat (Mentions, search, the card's and the thread's own rows) shows it as plain text.
  const opensThread = !isDialog && !detached && !!accountId && message?.type === "reply" && (!state || state === "sent");
  const handleOpenThread = useCallback(
    () => openTwitchReplyThread({ message, room, badges, settings }),
    [message, room, badges, settings],
  );

  if (message?.type === "system") {
    return (
      <div
        className={clsx("chatMessageItem twitchMessageItem", message.notice && "supportEvent", message.deleted && "deleted")}
        data-message-id={message.id}
        data-platform="twitch">
        {message.notice ? (
          <TwitchEventMessage message={message} room={room} stvEmotes={stvEmotes} eventVisibility={settings?.chatrooms?.eventVisibility} />
        ) : (
          <SystemMessage pending={message.gapPending ?? message.emoteRefreshPending}>{message.content}</SystemMessage>
        )}
      </div>
    );
  }

  const usernameClass = clsx("chatMessageUsername twitchUsername", paint && "chatMessageUsernamePaint");
  const usernameStyle = paint ? { backgroundImage: paint.backgroundImage, filter: paint.shadows } : color ? { color } : undefined;
  const usernameNode = profileUrl ? (
    <a
      className={usernameClass}
      href={profileUrl}
      target="_blank"
      rel="noopener noreferrer"
      style={usernameStyle}
      {...(opensCard && {
        onClick: handleUsernameClick,
        "aria-haspopup": "dialog",
        title: `Recent messages from ${name}`,
      })}>
      <span>{name}</span>
    </a>
  ) : (
    <span className={usernameClass} style={usernameStyle}><span>{name}</span></span>
  );

  const visibility = settings?.chatrooms?.eventVisibility;
  const showRewards = visibility?.rewards !== false;
  const rewardLabel = showRewards && message?.rewardId &&
    (message.rewardTitle ? `Redeemed ${message.rewardTitle}` : "Redeemed a channel-points reward");
  const messageLabel = showRewards && Object.hasOwn(MESSAGE_LABELS, message?.messageType) && MESSAGE_LABELS[message.messageType];
  const pointsHighlighted = showRewards && !message?.deleted && message?.messageType === "channel_points_highlighted";
  const cheerBits = visibility?.cheers !== false && message?.cheerBits;

  const failure = state === "failed" || state === "uncertain";
  const failureText =
    state === "uncertain"
      ? "Twitch did not confirm this message. It may have been sent."
      : "Twitch could not send this message. You can copy it.";

  return (
    <div
      className={clsx(
        "chatMessageItem",
        "twitchMessageItem",
        message?.deleted && "deleted",
        highlighted && "highlighted",
        pointsHighlighted && "twitchPointsHighlighted",
        state === "pending" && "optimistic",
        state === "failed" && "failed",
        state === "uncertain" && "uncertain",
        isDialog && "dialogChatMessageItem",
      )}
      style={{
        backgroundColor: highlighted ? rgbaObjectToString(settings?.notifications?.backgroundRgba) : "transparent",
      }}
      data-message-id={message?.id}
      data-platform="twitch"
      data-state={state}
    >
      <div className={clsx(message?.type === "reply" && message?.reply && "chatMessageReply")}>
        {message?.type === "reply" && (
          <TwitchReplyQuote reply={message.reply} onOpen={opensThread ? handleOpenThread : undefined} />
        )}

        <span className="chatMessageContainer">
          <div className="chatMessageUser">
            {timestampFormat !== "disabled" && timestamp && <span className="chatMessageTimestamp">{timestamp}</span>}

            <div className="chatMessageBadges">
              <TwitchBadges badges={message?.badges} badgeMap={badges} />
              {badge?.url && <StvBadges badge={badge} />}
            </div>

            {usernameNode}
          </div>{" "}
          {showSource && (
            <span className="twitchSharedSource" title={`Sent in shared chat from ${sourceLogin}`}>
              via {sourceLogin}
            </span>
          )}
          {rewardLabel && <span className="twitchMessageTag">{rewardLabel}</span>}
          {messageLabel && <span className="twitchMessageTag">{messageLabel}</span>}
          {cheerBits > 0 && <span className="twitchMessageTag">{`${cheerBits.toLocaleString()} ${cheerBits === 1 ? "Bit" : "Bits"}`}</span>}
          <div className="chatMessageContent">
            <TwitchFragments message={message} stvEmotes={stvEmotes} />
          </div>
          {!message?.deleted && (!state || state === "sent") && (
            <LinkPreviews content={message?.content} mode={settings?.chatrooms?.linkPreviews} />
          )}
          {state === "pending" && (
            <span className="twitchPending" role="status">
              Sending…
            </span>
          )}
          {failure ? (
            <div className="chatMessageFailure">
              <span className="chatMessageFailureReason" role="status">
                {failureText}
              </span>
              <div className="chatMessageActions">
                <button onClick={handleCopy} className="chatMessageActionButton" aria-label="Copy message">
                  <CopyIcon weight="fill" size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            !isDialog && (
              <div className="chatMessageActions">
                {canReply && (
                  <button onClick={handleReply} className="chatMessageActionButton" aria-label={`Reply to ${name}`}>
                    <ArrowBendUpLeftIcon weight="fill" size={16} aria-hidden="true" />
                  </button>
                )}
                <button onClick={handleCopy} className="chatMessageActionButton" aria-label="Copy Message">
                  <CopyIcon weight="fill" size={16} aria-hidden="true" />
                </button>
                {accountId && !isOwn && sender?.id && (
                  <button
                    onClick={handleMute}
                    className="chatMessageActionButton"
                    aria-label={`Mute ${name} locally`}
                    title="Hide this user's Twitch messages in KickTalk. Does not moderate Twitch."
                  >
                    <EyeSlashIcon weight="fill" size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            )
          )}
        </span>
      </div>
    </div>
  );
});
TwitchMessage.displayName = "TwitchMessage";

export default TwitchMessage;
