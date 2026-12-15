import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useChatStore from "../../providers/ChatProvider";
import ChatInput from "./Input";
import TwitchInput from "./TwitchInput";
import { MAIN_COMPOSER_ID } from "./composerIdentity";
import PlatformLogo, { PLATFORM_NAMES } from "./PlatformLogo";
import { liveKey, pairTarget } from "../../providers/roomViews";

const MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const SHORTCUT = MAC ? "Cmd+Shift+S" : "Ctrl+Shift+S";

const isSwitchShortcut = (event) =>
  event.shiftKey &&
  !event.altKey &&
  (MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
  event.key?.toLowerCase() === "s";

function TwitchEnabledComposer({ chatroomId, composerId, settings, autoFocus, twitchRoom, pair }) {
  const account = useChatStore((state) => state.twitchStatus?.account);
  const currentUser = useChatStore((state) => state.currentUser);
  const kickRoom = useChatStore((state) => pair && state.chatrooms.find((room) => room.id === chatroomId));
  const setPairTarget = useChatStore((state) => state.setPairTarget);
  const [reply, setReply] = useState(null);
  const twitchId = twitchRoom.id;
  const twitchReply = useChatStore((state) => {
    if (reply?.platform !== "twitch" || reply.accountId !== state.twitchStatus?.account?.id) return null;
    return state.messages[twitchId]?.find((message) => message.id === reply.messageId) ?? null;
  });
  const twitchLive = useChatStore((state) => Boolean(pair && state.chatrooms.find((room) => room.id === twitchId)?.live));
  const live = liveKey(Boolean(kickRoom?.isStreamerLive), twitchLive);
  const replyPlatform = twitchReply ? "twitch" : reply?.platform === "kick" ? "kick" : null;
  const target = replyPlatform ?? (pair ? pairTarget(pair, live) : "twitch");
  const initialTarget = useRef(target);
  const root = useRef(null);
  const focusTarget = useRef(null);

  const onKickReplyChange = useCallback((message) => {
    setReply((current) => (message ? { platform: "kick", message } : current?.platform === "kick" ? null : current));
  }, []);

  const clearTwitchReply = useCallback(() => {
    setReply((current) => (current === reply ? null : current));
  }, [reply]);

  useEffect(() => {
    if (reply?.platform === "twitch" && !twitchReply) clearTwitchReply();
  }, [reply, twitchReply, clearTwitchReply]);

  useEffect(() => {
    const onReply = (event) => {
      const { message, composerId: origin } = event.detail ?? {};
      if ((origin ?? MAIN_COMPOSER_ID) !== composerId || message?.chatroom_id !== twitchId || !message.id) return;
      const { twitchStatus, messages } = useChatStore.getState();
      if (!twitchStatus?.account || !messages[twitchId]?.some((row) => row.id === message.id)) return;
      setReply({ platform: "twitch", messageId: message.id, accountId: twitchStatus.account.id });
    };
    window.addEventListener("twitch:reply", onReply);
    return () => window.removeEventListener("twitch:reply", onReply);
  }, [composerId, twitchId]);

  // Focus the editor that the switch just revealed, once it is no longer `hidden`.
  useEffect(() => {
    if (focusTarget.current === target) {
      const editor = root.current?.querySelector(target === "twitch" ? "textarea" : "[contenteditable]");
      editor?.focus();
    }
    focusTarget.current = null;
  }, [target]);

  // A switch holds only for the live state it was made under; once that changes, the live default applies again.
  const manualLive = pair?.manualLive;
  const savedTarget = pair?.target;
  useEffect(() => {
    if (manualLive && manualLive !== live) setPairTarget(chatroomId, savedTarget);
  }, [manualLive, live, chatroomId, savedTarget, setPairTarget]);

  const switchTarget = useCallback(() => {
    const next = target === "kick" ? "twitch" : "kick";
    focusTarget.current = next;
    setPairTarget(chatroomId, next, live);
  }, [chatroomId, setPairTarget, target, live]);

  // Only this composer's own focus counts, so split panes with their own composers do not switch together.
  const onKeyDown = (event) => {
    if (!pair || replyPlatform || !isSwitchShortcut(event)) return;
    event.preventDefault();
    switchTarget();
  };

  const login = target === "kick" ? currentUser?.username : account?.login;
  const placeholderFor = (platform, channel) =>
    pair && channel ? `Message #${channel} on ${PLATFORM_NAMES[platform]}` : "Send a message...";

  const toggle = useMemo(() => {
    if (!pair) return null;
    const name = PLATFORM_NAMES[target];
    const locked = Boolean(replyPlatform);
    const label = locked
      ? `Replying on ${name}`
      : `Sending to ${name}. Switch to ${PLATFORM_NAMES[target === "kick" ? "twitch" : "kick"]} (${SHORTCUT})`;
    return (
      <button
        type="button"
        className="platformComposerToggle"
        aria-label={label}
        title={locked ? label : `${label} — ${login ? `as @${login}` : "Not signed in"}`}
        disabled={locked}
        onClick={switchTarget}
      >
        <PlatformLogo platform={target} size={16} />
      </button>
    );
  }, [pair, target, replyPlatform, login, switchTarget]);

  return (
    // `display: contents` keeps the wrapper out of the layout; it only scopes the keyboard shortcut.
    <div ref={root} className="platformComposer" onKeyDown={onKeyDown}>
      {pair && (
        // Keep the native Kick editor mounted so changing destination does not discard its undo history.
        <div hidden={target !== "kick"}>
          <ChatInput
            chatroomId={chatroomId}
            composerId={composerId}
            settings={settings}
            autoFocus={autoFocus && initialTarget.current === "kick"}
            managedReply={reply?.platform === "kick" ? reply.message : null}
            onReplyChange={onKickReplyChange}
            leading={toggle}
            placeholder={placeholderFor("kick", kickRoom?.username)}
          />
        </div>
      )}
      <div hidden={target !== "twitch"}>
        <TwitchInput
          key={account?.id ?? "signed-out"}
          room={twitchRoom}
          showInfoBar={settings?.chatrooms?.showInfoBar}
          autoFocus={autoFocus && initialTarget.current === "twitch" && target === "twitch"}
          reply={twitchReply}
          onClearReply={clearTwitchReply}
          leading={toggle}
          placeholder={placeholderFor("twitch", twitchRoom.username)}
        />
      </div>
    </div>
  );
}

export default function PlatformComposer({
  chatroomId,
  composerId = MAIN_COMPOSER_ID,
  settings,
  autoFocus = true,
  twitchRoom,
  pair,
}) {
  if (!twitchRoom) {
    return <ChatInput chatroomId={chatroomId} composerId={composerId} settings={settings} autoFocus={autoFocus} />;
  }

  const combinedPair = pair?.combined && pair.kickId === chatroomId ? pair : null;

  return (
    <TwitchEnabledComposer
      key={`${composerId}:${chatroomId}:${twitchRoom.id}`}
      chatroomId={chatroomId}
      composerId={composerId}
      settings={settings}
      autoFocus={autoFocus}
      twitchRoom={twitchRoom}
      pair={combinedPair}
    />
  );
}
