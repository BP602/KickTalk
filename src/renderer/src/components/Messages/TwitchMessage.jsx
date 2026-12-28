import "@assets/styles/components/Chat/TwitchMessage.scss";
import { Fragment, memo, useCallback, useContext, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useShallow } from "zustand/shallow";
import { ArrowBendUpLeftIcon, ArrowBendUpRightIcon, ArrowClockwiseIcon, CopyIcon, EyeSlashIcon, PencilSimpleIcon, PushPinIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";
import useCosmeticsStore from "../../providers/CosmeticsProvider";
import { isTwitchId, twitchId, twitchMutedIds } from "../../providers/twitchMessages";
import { ComposerIdentityContext } from "../Chat/composerIdentity";
import { getTimestampFormat } from "../../utils/ChatUtils";
import { highlightRowStyle } from "../../utils/messageIdentity";
import { stvEmoteIndex, useTwitchStvEmotes } from "../../utils/twitchStvEmotes";
import { openTwitchReplyThread } from "../../utils/twitchReplyThread";
import { openTwitchUserCard } from "../../utils/twitchUserCard";
import { useTwitchModeration } from "../../utils/useTwitchModeration";
import { TIMEOUT_PRESETS } from "../../utils/timeoutPresets";
import Emote from "../Cosmetics/Emote";
import EmoteTooltip from "../Cosmetics/EmoteTooltip";
import BadgeTooltip from "../Cosmetics/BadgeTooltip";
import { StvBadges } from "../Cosmetics/Badges";
import { usePaintStyle } from "../Cosmetics/usePaintStyle";
import { reportCosmeticFailure } from "../../telemetry/assetFailure";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../Shared/ContextMenu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../Shared/Tooltip";
import { SentTime } from "./RegularMessage";
import ModActionsView from "./ModActionsView";
import TwitchEventMessage from "./TwitchEventMessage";
import SystemMessage from "./SystemMessage";
import LinkPreviews from "./LinkPreviews";
import SenderAvatar from "./SenderAvatar";
import TwitchChatGif from "./TwitchChatGif";
import { twitchGifUrl } from "../../../../../utils/twitchChatGif.js";
import { needsTwitchMessageEdit, twitchFailureReasonText } from "../../utils/twitchSendFailures";

// Twitch rows use native fragments, badges, colors and reply quotes, plus separately resolved 7TV assets.

const LOGIN_PATTERN = /^[A-Za-z0-9_]{1,25}$/;
const COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const EMOTE_ID_PATTERN = /^[\w-]{1,64}$/;
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:)\]]+$/;
const WHITESPACE_SPLIT = /(\s+)/;
const NO_STV_SETS = [];
const NO_ITEMS = [];
const STV_RESOLUTIONS = ["1x", "2x", "4x"];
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

const openUrl = (url) => window.open(url, "_blank");
const copyText = (text) => navigator.clipboard?.writeText(text);

/**
 * The right-click menu of a Twitch chat row, as sections of entries (a separator sits between sections). An entry is
 * `{ id, label, onSelect }`, or `{ id, label, sections }` for a submenu. `actions` holds only the actions that apply to
 * this row: `copy`, `reply`, `openCard`, `openProfile` and `toggleMute`; an absent one is not offered. `emote` is the
 * emote under the pointer (`{ type: "stv" | "twitch", id }`) or null.
 *
 * Extension point for moderation (pin, delete message, timeout, ban): pass `canModerate` and `moderationItems` (a list of
 * entries). Its items form their own section between the emote links and the user section, as in the Kick menu, and
 * appear only when `canModerate` is true.
 */
export const twitchMenuSections = ({ actions, emote, muted = false, canModerate = false, moderationItems = NO_ITEMS }) => {
  const stvLinks = (act) => [
    [{ id: "page", label: "7TV Link", onSelect: () => act(`https://7tv.app/emotes/${emote.id}`) }],
    STV_RESOLUTIONS.map((resolution) => ({
      id: resolution,
      label: `${resolution} Link`,
      onSelect: () => act(`https://cdn.7tv.app/emote/${emote.id}/${resolution}.webp`),
    })),
  ];
  const emoteEntries = !emote
    ? NO_ITEMS
    : emote.type === "stv"
      ? [
          { id: "stv-open", label: "Open Emote Links", sections: stvLinks(openUrl) },
          { id: "stv-copy", label: "Copy Emote Links", sections: stvLinks(copyText) },
        ]
      : [{ id: "twitch-emote", label: "Open Twitch Emote", onSelect: () => openUrl(emoteUrl(emote.id, "3.0")) }];

  return [
    [
      actions.copy && { id: "copy", label: "Copy Message", onSelect: actions.copy },
      actions.reply && { id: "reply", label: "Reply to Message", onSelect: actions.reply },
    ],
    emoteEntries,
    canModerate ? moderationItems : NO_ITEMS,
    [
      actions.openCard && { id: "card", label: "Open User Card", onSelect: actions.openCard },
      actions.openProfile && { id: "profile", label: "View Profile on Twitch", onSelect: actions.openProfile },
      actions.toggleMute && {
        id: "mute",
        label: muted ? "Unmute User" : "Mute User",
        onSelect: actions.toggleMute,
      },
    ],
  ]
    .map((entries) => entries.filter(Boolean))
    .filter((entries) => entries.length);
};

const MenuSections = ({ sections }) =>
  sections.map((entries, index) => (
    <Fragment key={index}>
      {index > 0 && <ContextMenuSeparator />}
      {entries.map((entry) =>
        entry.sections ? (
          <ContextMenuSub key={entry.id}>
            <ContextMenuSubTrigger>{entry.label}</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <MenuSections sections={entry.sections} />
            </ContextMenuSubContent>
          </ContextMenuSub>
        ) : (
          <ContextMenuItem key={entry.id} onSelect={entry.onSelect}>
            {entry.label}
          </ContextMenuItem>
        ),
      )}
    </Fragment>
  ));

// Mounted only while the menu is open, so closed rows build no entries.
const TwitchRowMenu = ({ menu }) => <MenuSections sections={twitchMenuSections(menu)} />;

// The emote under a right-click: 7TV emotes and native Twitch emotes carry their kind and ID on the image.
const emoteAt = (target) => {
  const image =
    target instanceof Element
      ? (target.closest("img[data-emote-id]") ??
        target.closest(".chatroomEmote, .chatroomEmoteWrapper, .twitchEmoteWrapper")?.querySelector("img[data-emote-id]"))
      : null;
  const { emoteType: type, emoteId: id } = image?.dataset ?? {};
  return (type === "stv" || type === "twitch") && typeof id === "string" && EMOTE_ID_PATTERN.test(id) ? { type, id } : null;
};

// Pointer state of a hover card; the card is placed at the pointer.
const useHoverCard = () => {
  const [open, setOpen] = useState(false);
  const [point, setPoint] = useState({ x: null, y: null });
  const handlers = useMemo(
    () => ({
      onMouseEnter: (event) => {
        setPoint({ x: event.clientX, y: event.clientY });
        setOpen(true);
      },
      onMouseMove: (event) => setPoint({ x: event.clientX, y: event.clientY }),
      onMouseLeave: () => setOpen(false),
    }),
    [],
  );
  return { open, point, handlers };
};

// `tooltip` shows the shared hover card; windows without the chat styles keep a native title.
const TwitchEmote = memo(({ id, name, tooltip }) => {
  const hover = useHoverCard();
  const info = useMemo(() => ({ id, name, platform: "twitch", src: emoteUrl(id, "3.0") }), [id, name]);
  return (
    <>
      {tooltip && <EmoteTooltip type="twitch" showEmoteInfo={hover.open} mousePos={hover.point} emoteInfo={info} />}
      <span className="twitchEmoteWrapper" {...(tooltip ? hover.handlers : undefined)}>
        <img
          className="twitchEmote"
          src={emoteUrl(id, "1.0")}
          srcSet={`${emoteUrl(id, "1.0")} 1x, ${emoteUrl(id, "2.0")} 2x, ${emoteUrl(id, "3.0")} 3x`}
          alt={name}
          title={tooltip ? undefined : name}
          data-emote-type="twitch"
          data-emote-id={id}
          loading="lazy"
          draggable={false}
          onError={() => reportCosmeticFailure("emote", "original", emoteUrl(id, "1.0"))}
        />
      </span>
    </>
  );
});
TwitchEmote.displayName = "TwitchEmote";

const TwitchBadge = memo(({ url, title, tooltip }) => {
  const hover = useHoverCard();
  const info = useMemo(() => ({ src: url, title, platform: "Twitch" }), [url, title]);
  return (
    <div className="chatroomBadge" {...(tooltip ? hover.handlers : undefined)}>
      {tooltip && <BadgeTooltip showBadgeInfo={hover.open} mousePos={hover.point} badgeInfo={info} />}
      <img className="chatroomBadgeIcon" src={url} alt={title} title={tooltip ? undefined : title}
        onError={() => reportCosmeticFailure("badge", "original", url)} />
    </div>
  );
});
TwitchBadge.displayName = "TwitchBadge";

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
export const TwitchFragments = memo(({ message, stvEmotes = null, showGifs = true, tooltip = true }) => {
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
      pushNode(<TwitchEmote key={`n${index}`} id={id} name={text} tooltip={tooltip} />);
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

    if (fragment?.type === "gif") {
      const caption = text.trim() || "GIF";
      const url = showGifs ? twitchGifUrl(fragment.gif?.url) : null;
      pushNode(url
        ? <TwitchChatGif key={`${index}:${url}`} url={url} caption={caption} />
        : <span key={`n${index}`}>{caption}</span>);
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

// The hover card is opt-in: windows that do not load the chat message styles (the user card) show a native title.
export const TwitchBadges = memo(({ badges, badgeMap, tooltip = false }) => {
  if (!Array.isArray(badges) || !badges.length || !badgeMap) return null;

  return badges.map((badge, index) => {
    const url = badgeMap[`${badge?.set_id}/${badge?.id}`];
    if (typeof url !== "string" || !url.startsWith("https://")) return null;
    const title = String(badge.set_id).replace(/[_-]+/g, " ");
    return <TwitchBadge key={`${badge.set_id}/${badge.id}/${index}`} url={url} title={title} tooltip={tooltip} />;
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
  const unmuteTwitchUser = useChatStore((state) => state.unmuteTwitchUser);
  const retryTwitchMessage = useChatStore((state) => state.retryTwitchMessage);
  const [rightClickedEmote, setRightClickedEmote] = useState(null);
  const menuPoint = useRef([0, 0]);
  const roomStvSets = useTwitchStvEmotes(detached ? undefined : message?.chatroom_id);
  const stvSets = detached ? (Array.isArray(detached.emoteSets) ? detached.emoteSets : NO_STV_SETS) : roomStvSets;
  const stvEmotes = settings?.sevenTV?.emotes === false ? null : stvEmoteIndex(stvSets);

  const sender = message?.sender;
  const muted = useChatStore(
    (state) => !detached && !!sender?.id && twitchMutedIds(state.twitchMutedUsers).has(sender.id),
  );
  const mayModerate = useChatStore((state) => !detached && type !== "dialog" && state.canModerateTwitch?.(message?.chatroom_id) === true);
  const moderation = useTwitchModeration(message?.chatroom_id, sender?.id, message?.id);
  const name = sender?.displayName || sender?.username || "";
  const ownSenderId = accountId && !detached ? twitchId(accountId) : null;
  const isOwn = !!ownSenderId && sender?.id === ownSenderId;
  const profileUrl = twitchProfileUrl(sender?.username);
  const color = safeColor(sender?.identity?.color);
  const storeStyle = useCosmeticsStore(useShallow((state) => (detached ? null : state.getPlatformUserStyle(sender?.id))));
  const stvStyle = detached ? detached.userStyle : storeStyle;
  const paint = settings?.sevenTV?.paints === false ? null : stvStyle?.paint;
  const { ref: paintRef, style: paintStyle } = usePaintStyle(paint);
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

  const handleUnmute = useCallback(() => {
    if (sender?.id) unmuteTwitchUser?.(sender.id);
  }, [unmuteTwitchUser, sender?.id]);

  // An uncertain send may already have landed. Only the originating chat pane can open an editor.
  const failed = state === "failed" && !detached && !!message?.id;
  const needsEdit = failed && needsTwitchMessageEdit(message.failureReason);
  const canRetry = failed && !needsEdit;
  const handleEdit = () => {
    window.dispatchEvent(new CustomEvent("twitch:edit", { detail: { message, composerId } }));
  };
  const handleRetry = useCallback(() => {
    void retryTwitchMessage?.(message.chatroom_id, message.id);
  }, [retryTwitchMessage, message?.chatroom_id, message?.id]);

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

  // The right-click menu belongs to the chat itself; removed rows have none, as in Kick. A row that is still
  // sending or did not send offers no reply, card or mute, only what still makes sense.
  const hasMenu = !isDialog && !detached && !message?.deleted;
  const sent = !state || state === "sent";
  const handleOpenCard = useCallback(
    () => openTwitchUserCard({ message, room, badges, settings, point: menuPoint.current }),
    [message, room, badges, settings],
  );
  const handleOpenProfile = useCallback(() => window.open(profileUrl, "_blank"), [profileUrl]);
  const handleContextMenu = useCallback((event) => {
    menuPoint.current = [event.clientX, event.clientY];
    setRightClickedEmote(emoteAt(event.target));
  }, []);
  const canMute = !!accountId && !isOwn && !!sender?.id && sent;

  // Moderating needs the account's right in this room and a sent message from someone else, never the broadcaster.
  // A message shared in from another channel cannot be deleted from here.
  const modTarget = mayModerate && sent && !isOwn && !!sender?.id && sender.id !== message?.chatroom_id;
  const quickModTools = mayModerate && !isOwn && !!sender?.id && sender.id !== message?.chatroom_id && !!settings?.moderation?.quickModTools;
  const canDelete = modTarget && !!message?.id && !showSource;
  // As on Kick, a moderator may pin any sent message of this room, their own and the broadcaster's included.
  const canPin = mayModerate && sent && !!message?.id && !message.deleted && !showSource;
  const runModeration = moderation.run;
  const handlePin = useCallback(() => void runModeration("pin"), [runModeration]);
  const moderationItems = useMemo(
    () =>
      [
        canPin && { id: "pin", label: "Pin Message", onSelect: handlePin },
        canDelete && { id: "delete", label: "Delete Message", onSelect: () => void runModeration("delete") },
        modTarget && {
          id: "timeout",
          label: "Timeout User",
          sections: [
            TIMEOUT_PRESETS.map(({ label, minutes }) => ({
              id: label,
              label,
              onSelect: () => void runModeration("timeout", minutes),
            })),
          ],
        },
        modTarget && { id: "ban", label: "Ban User", onSelect: () => void runModeration("ban") },
      ].filter(Boolean),
    [canPin, handlePin, modTarget, canDelete, runModeration],
  );
  const menu = useMemo(
    () => ({
      actions: {
        copy: message?.content ? handleCopy : undefined,
        reply: canReply ? handleReply : undefined,
        openCard: opensCard && sent ? handleOpenCard : undefined,
        openProfile: profileUrl ? handleOpenProfile : undefined,
        toggleMute: canMute ? (muted ? handleUnmute : handleMute) : undefined,
      },
      emote: rightClickedEmote,
      muted,
      canModerate: moderationItems.length > 0,
      moderationItems,
    }),
    [
      message?.content, handleCopy, canReply, handleReply, opensCard, sent, handleOpenCard, profileUrl,
      handleOpenProfile, canMute, muted, handleUnmute, handleMute, rightClickedEmote, moderationItems,
    ],
  );

  const showGifs = settings?.general?.animateEmotes !== false && !message?.deleted;
  if (message?.type === "system") {
    return (
      <div
        className={clsx("chatMessageItem twitchMessageItem", message.notice && "supportEvent", message.deleted && "deleted")}
        data-message-id={message.id}
        data-platform="twitch">
        {message.notice ? (
          <TwitchEventMessage message={message} room={room} stvEmotes={stvEmotes} showGifs={showGifs} eventVisibility={settings?.chatrooms?.eventVisibility} />
        ) : (
          <SystemMessage pending={message.gapPending ?? message.emoteRefreshPending}>{message.content}</SystemMessage>
        )}
      </div>
    );
  }

  const usernameClass = clsx("chatMessageUsername twitchUsername", paint && "chatMessageUsernamePaint");
  const usernameStyle = paintStyle ?? (color ? { color } : undefined);
  const rawUsernameNode = profileUrl ? (
    <a
      ref={paintRef}
      className={usernameClass}
      href={profileUrl}
      target="_blank"
      rel="noopener noreferrer"
      style={usernameStyle}
      {...(opensCard && {
        onClick: handleUsernameClick,
        "aria-haspopup": "dialog",
      })}>
      <span>{name}</span>
    </a>
  ) : (
    <span ref={paintRef} className={usernameClass} style={usernameStyle}><span>{name}</span></span>
  );
  // The exact sent time and its age, as on Kick rows. Rows outside the chat show a timestamp instead.
  const usernameNode =
    !isDialog && message?.created_at ? (
      <TooltipProvider delayDuration={300} disableHoverableContent>
        <Tooltip>
          <TooltipTrigger asChild>{rawUsernameNode}</TooltipTrigger>
          <TooltipContent side="top" sideOffset={5}>
            <SentTime createdAt={message.created_at} timestampFormat={timestampFormat} />
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    ) : (
      rawUsernameNode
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
      : twitchFailureReasonText(message?.failureReason) ??
        `Twitch could not send this message. You can ${canRetry ? "retry or copy" : "copy"} it.`;

  const row = (
    <div
      className={clsx(
        "chatMessageItem",
        "twitchMessageItem",
        message?.is_old && "old",
        message?.deleted && "deleted",
        highlighted && "highlighted",
        pointsHighlighted && "twitchPointsHighlighted",
        state === "pending" && "optimistic",
        state === "failed" && "failed",
        state === "uncertain" && "uncertain",
        isDialog && "dialogChatMessageItem",
      )}
      style={highlightRowStyle(highlighted, settings?.notifications?.backgroundRgba)}
      data-message-id={message?.id}
      data-platform="twitch"
      data-state={state}
    >
      <div className={clsx(message?.type === "reply" && message?.reply && "chatMessageReply")}>
        {message?.type === "reply" && (
          <TwitchReplyQuote reply={message.reply} onOpen={opensThread ? handleOpenThread : undefined} />
        )}

        <span className="chatMessageContainer">
          {!isDialog && settings?.customTheme?.current === "liquid-glass" && (
            <SenderAvatar src={sender?.avatar} username={name} color={color} />
          )}
          <div className="chatMessageUser">
            {timestampFormat !== "disabled" && timestamp && <span className="chatMessageTimestamp">{timestamp}</span>}
            {quickModTools && (
              <ModActionsView username={name} feedback={moderation.feedback} run={moderation.run} showFeedback={false} />
            )}
            {moderation.feedback && (
              <span className="kickModerationFeedback" role={moderation.feedback.phase === "error" ? "alert" : "status"}>
                {moderation.feedback.text}
              </span>
            )}

            <div className="chatMessageBadges">
              <TwitchBadges badges={message?.badges} badgeMap={badges} tooltip={!isDialog} />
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
            <TwitchFragments message={message} stvEmotes={stvEmotes} showGifs={showGifs} tooltip={!isDialog} />
          </div>
          {(!state || state === "sent") && (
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
                {needsEdit && !isDialog && isOwn && (
                  <button onClick={handleEdit} className="chatMessageActionButton">
                    <PencilSimpleIcon weight="fill" size={16} aria-hidden="true" />
                    <span>Edit message</span>
                  </button>
                )}
                {canRetry && (
                  <button onClick={handleRetry} className="chatMessageActionButton" aria-label="Retry sending message">
                    <ArrowClockwiseIcon weight="fill" size={16} aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                )}
                <button onClick={handleCopy} className="chatMessageActionButton" aria-label="Copy message">
                  <CopyIcon weight="fill" size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            !isDialog && (
              <div className="chatMessageActions">
                {canPin && (
                  <button onClick={handlePin} className="chatMessageActionButton" aria-label="Pin Message">
                    <PushPinIcon weight="fill" size={16} aria-hidden="true" />
                  </button>
                )}
                {canReply && (
                  <button onClick={handleReply} className="chatMessageActionButton chatMessageReplyButton" aria-label={`Reply to ${name}`}>
                    <ArrowBendUpLeftIcon weight="fill" size={16} aria-hidden="true" />
                  </button>
                )}
                <button onClick={handleCopy} className="chatMessageActionButton" aria-label="Copy Message">
                  <CopyIcon weight="fill" size={16} aria-hidden="true" />
                </button>
                {accountId && !isOwn && sender?.id && !message.deleted && (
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

  if (!hasMenu) return row;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild onContextMenu={handleContextMenu}>
        {row}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <TwitchRowMenu menu={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
});
TwitchMessage.displayName = "TwitchMessage";

export default TwitchMessage;
