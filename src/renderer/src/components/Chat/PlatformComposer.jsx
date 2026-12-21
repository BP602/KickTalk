import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";
import ChatInput from "./Input";
import TwitchInput from "./TwitchInput";
import { MAIN_COMPOSER_ID } from "./composerIdentity";
import PlatformLogo, { PLATFORM_NAMES } from "./PlatformLogo";
import { liveKey, pairTarget } from "../../providers/roomViews";
import { twitchId as twitchUserId } from "../../providers/twitchMessages";
import { needsTwitchMessageEdit } from "../../utils/twitchSendFailures";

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
  const [edit, setEdit] = useState(null);
  const editing = edit && account && edit.sender.id === twitchUserId(account.id) ? edit : null;
  const parentId = editing?.reply?.parent_message_id;
  const editParent = useChatStore((state) =>
    parentId ? state.messages[twitchId]?.find((row) => row.id === parentId && !row.deleted) : null,
  );
  const twitchReply = useChatStore((state) => {
    if (reply?.platform !== "twitch" || reply.accountId !== state.twitchStatus?.account?.id) return null;
    return state.messages[twitchId]?.find((message) => message.id === reply.messageId) ?? null;
  });
  const twitchLive = useChatStore((state) => Boolean(pair && state.chatrooms.find((room) => room.id === twitchId)?.live));
  const live = liveKey(Boolean(kickRoom?.isStreamerLive), twitchLive);
  const replyPlatform = twitchReply ? "twitch" : reply?.platform === "kick" ? "kick" : null;
  // Each editor reports only whether its draft is empty, so typing never updates this component. A draft being
  // written holds its platform even if the live default moves; it is released once that draft is cleared or sent.
  const [filled, setFilled] = useState({ kick: false, twitch: false });
  const [lock, setLock] = useState(null);
  const reportDraft = useCallback(
    (platform) => (value) =>
      setFilled((current) => (current[platform] === value ? current : { ...current, [platform]: value })),
    [],
  );
  const onKickDraftChange = useMemo(() => reportDraft("kick"), [reportDraft]);
  const onTwitchDraftChange = useMemo(() => reportDraft("twitch"), [reportDraft]);
  const held = pair && lock && filled[lock] ? lock : null;
  const target = editing ? "twitch" : replyPlatform ?? held ?? (pair ? pairTarget(pair, live) : "twitch");
  // Adjusted while rendering so a draft change and the destination it holds never show a frame apart.
  if (lock && !held) setLock(null);
  else if (pair && !editing && !lock && filled[target]) setLock(target);
  if (edit && !editing) setEdit(null);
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
    const onEdit = (event) => {
      const { message, composerId: origin } = event.detail;
      if ((origin ?? MAIN_COMPOSER_ID) !== composerId || message.chatroom_id !== twitchId) return;
      const { twitchStatus, messages } = useChatStore.getState();
      const failed = messages[twitchId]?.find((row) => row.id === message.id);
      if (!twitchStatus?.account || failed?.state !== "failed" || !needsTwitchMessageEdit(failed.failureReason)) return;
      if (failed.sender.id !== twitchUserId(twitchStatus.account.id)) return;
      // A second click must not discard a correction in progress.
      setEdit((current) => current ?? failed);
    };
    window.addEventListener("twitch:edit", onEdit);
    return () => window.removeEventListener("twitch:edit", onEdit);
  }, [composerId, twitchId]);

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
    // Leaving the held platform releases it; the platform switched to holds again at once if it has a draft.
    setLock(null);
    setPairTarget(chatroomId, next, live);
  }, [chatroomId, setPairTarget, target, live]);

  // Only this composer's own focus counts, so split panes with their own composers do not switch together.
  const onKeyDown = (event) => {
    if (!pair || editing || replyPlatform || !isSwitchShortcut(event)) return;
    event.preventDefault();
    switchTarget();
  };

  const swiss = settings?.customTheme?.current === "swiss";
  const isConsole = settings?.customTheme?.current === "console";
  const isLiquidGlass = settings?.customTheme?.current === "liquid-glass";
  const login = target === "kick" ? currentUser?.username : account?.login;
  // The real channel, never the tab nickname (`displayName`): the destination must stay unambiguous after a rename.
  const kickChannelName = kickRoom?.username || "";
  const twitchChannelName = twitchRoom?.username || "";
  const activeChannelName = target === "kick" ? kickChannelName : twitchChannelName;
  const placeholderFor = (platform, channel) => {
    if (isConsole && channel) return `Type a message to ${channel}...`;
    if (isLiquidGlass && channel) return pair ? `Message #${channel} on ${PLATFORM_NAMES[platform]}` : `Message #${channel}`;
    return pair && channel ? `Message #${channel} on ${PLATFORM_NAMES[platform]}` : "Send a message...";
  };

  const toggle = useMemo(() => {
    if (!pair) {
      // A lone Twitch room has nothing to switch to; the themed composer still names its destination.
      if (swiss) {
        return (
          <span className="swissPlatformIndicator" role="img" aria-label="Sending to Twitch">
            <PlatformLogo platform="twitch" size={16} outlined />
          </span>
        );
      }
      return isConsole ? (
        <span className="consoleChannelBadge" role="img" aria-label={`Sending to ${twitchChannelName} on Twitch`}>
          <span className="consoleChannelGlyph consoleChannelGlyph-twitch" aria-hidden="true">
            <PlatformLogo platform="twitch" size={14} />
          </span>
          <span className="consoleChannelName">{twitchChannelName}</span>
          <CaretDownIcon className="consoleChannelCaret" size={11} weight="fill" aria-hidden="true" />
        </span>
      ) : null;
    }
    const name = PLATFORM_NAMES[target];
    const locked = Boolean(editing || replyPlatform);
    const label = editing
      ? "Editing on Twitch"
      : replyPlatform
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
        {isConsole ? (
          <>
            <span className={`consoleChannelGlyph consoleChannelGlyph-${target}`} aria-hidden="true">
              <PlatformLogo platform={target} size={14} />
            </span>
            <span className="consoleChannelName">{activeChannelName}</span>
            <CaretDownIcon className="consoleChannelCaret" size={11} weight="fill" aria-hidden="true" />
          </>
        ) : (
          <>
            <PlatformLogo platform={target} size={16} outlined={swiss} />
            {swiss && <CaretDownIcon className="swissToggleCaret" size={16} weight="bold" aria-hidden="true" />}
          </>
        )}
      </button>
    );
  }, [pair, swiss, isConsole, target, editing, replyPlatform, login, switchTarget, twitchChannelName, activeChannelName]);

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
            onDraftChange={onKickDraftChange}
            leading={toggle}
            placeholder={placeholderFor("kick", kickChannelName)}
          />
        </div>
      )}
      <div hidden={target !== "twitch"}>
        <TwitchInput
          key={editing?.id ?? account?.id ?? "signed-out"}
          room={twitchRoom}
          showInfoBar={settings?.chatrooms?.showInfoBar}
          autoFocus={Boolean(editing) || (autoFocus && initialTarget.current === "twitch" && target === "twitch")}
          edit={editing}
          onFinishEdit={() => setEdit(null)}
          reply={editing ? editParent : twitchReply}
          onClearReply={clearTwitchReply}
          onDraftChange={editing ? undefined : onTwitchDraftChange}
          sameReply={!editing || parentId === twitchReply?.id}
          leading={toggle}
          showSend={swiss ? "swiss" : isConsole ? "console" : isLiquidGlass ? "liquid-glass" : false}
          placeholder={placeholderFor("twitch", twitchChannelName)}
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
