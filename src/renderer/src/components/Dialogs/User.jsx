import "../../assets/styles/dialogs/UserDialog.scss";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createKickTalkBadgeMap, getKickTalkBadgesForUsername, userKickTalkBadges } from "@utils/kickTalkBadges";
import { Button, IconButton } from "@carbon/react";
import Message from "../Messages/Message";
import Emote from "../Cosmetics/Emote";
import { readSavedChatroom } from "../../providers/chatroomStorage.js";
import {
  PushPinIcon,
  ArrowUpRightIcon,
  CopyIcon,
  GavelIcon,
  UserPlusIcon,
  EyeSlashIcon,
  EyeIcon,
  XIcon,
} from "@phosphor-icons/react";
import { KickBadges, KickTalkBadges, StvBadges } from "../Cosmetics/Badges";
import { TooltipProvider } from "../Shared/Tooltip";
import ImageWithFallback from "../Shared/ImageWithFallback";
import { kickChannelSlug } from "../../utils/chatroomProfile";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";
import { isTwitchCardRow } from "../../utils/twitchCardRows";
import { useSettings } from "../../providers/SettingsProvider";
import { useKickModeration } from "../../utils/useKickModeration";
import { TIMEOUT_PRESETS } from "../../utils/timeoutPresets";
import { isKickUserMuted, subscribeKickMutes } from "../../utils/kickMutes";
import { useKickMuteAction } from "../../utils/useKickMuteAction";
import TwitchUserCard from "./TwitchUserCard";

const kickTalkBadgeMap = createKickTalkBadgeMap(userKickTalkBadges);

const DEFAULT_PROFILE_PICTURE = "https://kick.com/img/default-profile-pictures/default2.jpeg";

// 7TV personal emote sets per Kick user id, fetched once per dialog window.
const personalEmoteRequests = new Map();
const fetchPersonalEmoteSets = (kickUserId) => {
  const getSets = window.app.stv?.getUserPersonalEmoteSets;
  if (!kickUserId || !getSets) return Promise.resolve([]);
  if (!personalEmoteRequests.has(kickUserId)) {
    personalEmoteRequests.set(
      kickUserId,
      getSets(kickUserId).catch(() => {
        personalEmoteRequests.delete(kickUserId);
        return [];
      }),
    );
  }
  return personalEmoteRequests.get(kickUserId);
};

// The emote shape the message parser and <Emote> render, one entry per emote id.
const flattenEmoteSets = (sets) => {
  const emotes = new Map();
  for (const emote of sets.flatMap((set) => set.emotes || [])) {
    if (!emote?.id || emotes.has(emote.id)) continue;
    emotes.set(emote.id, {
      id: emote.id,
      name: emote.name,
      alias: emote.alias,
      owner: emote.owner,
      file: emote.file,
      width: emote.file?.width || 28,
      height: emote.file?.height || 28,
      added_timestamp: emote.added_timestamp,
      platform: "7tv",
    });
  }
  return [...emotes.values()];
};

// Openers that look a user up by name pass no chat identity; Kick's channel profile lists the same badges.
const profileBadges = (profile) => profile?.badges?.filter((badge) => badge?.type && badge.active !== false) || [];

// "Following since" from Kick's profile; a blank placeholder until it has loaded.
const followingStat = (profile) => {
  if (!profile) return { value: "\u00a0" };
  if (!profile.following_since) return { value: "Not following", muted: true };
  const date = new Date(profile.following_since);
  return {
    value: date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }),
    title: date.toLocaleDateString(undefined, { dateStyle: "full" }),
  };
};

const subscribedStat = (profile) => {
  if (!profile) return { value: "\u00a0" };
  const months = Number(profile.subscribed_for) || 0;
  if (months < 1) return { value: "Not subscribed", muted: true };
  return { value: `${months} ${months === 1 ? "month" : "months"}` };
};

// Kick's default picture, then the user's initial if that cannot load either (offline, CDN blocked).
const DefaultAvatar = ({ username }) => {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="userDialogAvatarInitial" aria-hidden="true">
        {username?.[0]?.toUpperCase() || "?"}
      </span>
    );
  }
  return <img src={DEFAULT_PROFILE_PICTURE} alt="" onError={() => setFailed(true)} />;
};

const Stat = ({ label, value, title, muted = false }) => (
  <div className="userDialogStat">
    <dt>{label}</dt>
    <dd title={title} className={muted ? "userDialogStatMuted" : undefined}>
      {value}
    </dd>
  </div>
);

const getKickAccountId = () => window.app.auth?.getKickAccountId?.();

const KickCardMute = ({ sender }) => {
  const muted = useSyncExternalStore(subscribeKickMutes, () => isKickUserMuted(sender?.id));
  const { pending, error, run } = useKickMuteAction(sender);
  const [kickId, setKickId] = useState(getKickAccountId);
  useEffect(() => window.preload?.onReady?.(() => setKickId(getKickAccountId())), []);
  // The preload retries a failed validation, so the id can arrive after ready.
  useEffect(() => window.app.auth?.onKickAccountId?.(setKickId), []);
  const enabled = sender?.id != null && kickId != null && String(sender.id) !== String(kickId);

  return (
    <>
      <Button
        kind="secondary"
        size="sm"
        renderIcon={muted ? EyeIcon : EyeSlashIcon}
        title={muted ? "Unmute this user on your Kick account" : "Mute this user on your Kick account"}
        disabled={pending !== null || !enabled}
        onClick={() => void run(!muted)}>
        {pending === null ? (muted ? "Unmute" : "Mute") : pending ? "Muting…" : "Unmuting…"}
      </Button>
      {error && <span className="kickModerationFeedback" role="alert">{error}</span>}
    </>
  );
};

const User = () => {
  const [dialogData, setDialogData] = useState(null);
  const [userProfile, setUserProfile] = useState(null);
  const [userLogs, setUserLogs] = useState([]);
  const [subscriberBadges, setSubscriberBadges] = useState([]);
  const [sevenTVEmotes, setSevenTVEmotes] = useState([]);
  const [personalEmoteSets, setPersonalEmoteSets] = useState([]);
  const [isDialogPinned, setIsDialogPinned] = useState(false);
  const [dialogUserStyle, setDialogUserStyle] = useState(null);
  // A Twitch card replaces the whole Kick dialog: it has no profile, moderation or Kick logs.
  const [twitchCard, setTwitchCard] = useState(null);
  // Main only shows a hidden reused window after the data with this token has been committed and painted.
  const [renderRequest, setRenderRequest] = useState(null);
  // Live: the dialog window gets setting changes while it is open.
  const { settings } = useSettings();
  const dialogLogsRef = useRef(null);
  // The user shown now, for log updates: reply-thread updates also carry the other people in the thread.
  const senderIdRef = useRef(null);
  // Counts openings, so a Kick load that was still in flight when a newer one arrived cannot overwrite it.
  const loadRef = useRef(0);
  const stopTwitchUpdatesRef = useRef(null);
  const renderedTokenRef = useRef(null);

  const stopTwitchUpdates = () => {
    stopTwitchUpdatesRef.current?.();
    stopTwitchUpdatesRef.current = null;
  };

  // Everything a card owns is cleared before another user's data is rendered and when the window is hidden.
  // The personal-emote request cache is module-level, so it is dropped here
  // too: otherwise a warm window keeps serving a user's old emotes for as
  // long as it stays open.
  const clearDialogState = () => {
    loadRef.current++;
    senderIdRef.current = null;
    personalEmoteRequests.clear();
    stopTwitchUpdates();
    setDialogData(null);
    setUserProfile(null);
    setUserLogs([]);
    setSubscriberBadges([]);
    setSevenTVEmotes([]);
    setPersonalEmoteSets([]);
    setIsDialogPinned(false);
    setDialogUserStyle(null);
    setTwitchCard(null);
    setRenderRequest(null);
    if (dialogLogsRef.current) dialogLogsRef.current.scrollTop = 0;
  };

  const showTwitchCard = (data) => {
    const { sessionId, chatroomId } = data;
    const senderId = data.sender.id;
    const rowsOf = (logs) => logs.filter((row) => isTwitchCardRow(row, chatroomId, senderId));
    // Registered while handling the data, so an update that follows it in the queue cannot be missed.
    stopTwitchUpdatesRef.current = window.app.userDialog.onUpdate((update) => {
      if (update?.sessionId !== sessionId) return;
      const changes = {};
      if (Array.isArray(update.logs)) changes.logs = rowsOf(update.logs);
      if (typeof update.muted === "boolean") changes.muted = update.muted;
      setTwitchCard((card) => (card?.sessionId === sessionId ? { ...card, ...changes } : card));
    });
    setRenderRequest(data.renderToken == null ? null : { token: data.renderToken, wait: Boolean(data.waitForPaint) });
    setTwitchCard({ ...data, logs: rowsOf(data.logs) });
  };

  const loadData = async (data) => {
    clearDialogState();
    if (data?.platform === "twitch") {
      showTwitchCard(data);
      return;
    }
    const loadToken = loadRef.current;
    const {
      sender,
      chatroomId,
      pinned,
      userStyle,
      cords,
      subscriberBadges,
      userChatroomInfo,
      sevenTVEmotes,
      fetchedUser = null,
    } = data;
    try {
      senderIdRef.current = sender?.id;
      setRenderRequest(data.renderToken == null ? null : { token: data.renderToken, wait: Boolean(data.waitForPaint) });
      setUserProfile(fetchedUser);
      setUserLogs([]);
      const currentChatroom = readSavedChatroom(chatroomId);
      setDialogData({
        sender,
        chatroomId,
        pinned,
        userStyle,
        cords,
        fetchedUser,
        subscriberBadges,
        userChatroomInfo,
        chatroom: currentChatroom,
      });
      setDialogUserStyle(userStyle);
      setSevenTVEmotes(sevenTVEmotes || currentChatroom?.channel7TVEmotes || []);
      setPersonalEmoteSets([]);
      setSubscriberBadges(currentChatroom?.streamerData?.subscriber_badges || []);

      fetchPersonalEmoteSets(sender?.id).then((sets) => {
        if (senderIdRef.current === sender?.id && sets.length) setPersonalEmoteSets(sets);
      });

      const messages = await window.app.logs.get({ chatroomId: chatroomId, userId: sender.id });
      // A newer open may have switched user, or shown a Twitch card, while this read was in flight.
      if (loadRef.current !== loadToken) return;
      setUserLogs(messages);

      // Fetch UserIcon Profile in Channel
      if (!fetchedUser) {
        const { data: user } = await window.app.kick.getUserChatroomInfo(currentChatroom?.slug, sender?.username);
        if (loadRef.current !== loadToken) return;
        setUserProfile(user);
      } else {
        setUserProfile(fetchedUser);
      }

      // Pin starts unpinned
      await window.app.userDialog.pin(pinned || false);
      setIsDialogPinned(pinned || false);
    } catch (error) {
      console.error("[UserIcon Dialog]: Error loading user dialog data:", error);
    }
  };

  const updateData = (data) => {
    setUserLogs((prevLogs) => {
      if (!data?.logs?.length) return prevLogs;
      const existingIds = new Set(prevLogs.map((msg) => msg.id));
      const newLogs = data.logs.filter((msg) => msg?.sender?.id === senderIdRef.current && !existingIds.has(msg.id));

      if (!newLogs.length) return prevLogs;
      return [...prevLogs, ...newLogs];
    });
  };

  useEffect(() => {
    const dataCleanup = window.app.userDialog.onData(loadData);
    const resetCleanup = window.app.userDialog.onReset?.(() => clearDialogState());
    const updateCleanup = window.app.logs.onUpdate(updateData);

    return () => {
      dataCleanup();
      resetCleanup?.();
      updateCleanup();
      stopTwitchUpdates();
    };
  }, []);

  // Layout effects run after the new DOM is committed. A reused hidden window waits for an actual frame first, so
  // `show` maps the new user's card rather than the previous user's cached frame.
  useLayoutEffect(() => {
    if (!renderRequest || renderedTokenRef.current === renderRequest.token) return;
    if (!dialogData && !twitchCard) return;
    const { token, wait } = renderRequest;
    const acknowledge = () => {
      if (renderedTokenRef.current === token) return;
      renderedTokenRef.current = token;
      window.app.userDialog.rendered?.(token);
    };
    if (!wait || typeof requestAnimationFrame !== "function") {
      acknowledge();
      return;
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(acknowledge);
    });
    return () => cancelAnimationFrame(frame);
  }, [renderRequest, dialogData, twitchCard]);

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === "Escape" && !event.defaultPrevented) window.app.userDialog.close();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  useEffect(() => {
    if (dialogLogsRef.current) {
      dialogLogsRef.current.scrollTop = dialogLogsRef.current.scrollHeight;
    }
  }, [userLogs, dialogData]);

  const handlePinToggle = async () => {
    await window.app.userDialog.pin(!isDialogPinned);
    setIsDialogPinned(!isDialogPinned);
  };

  const canModerate =
    dialogData?.userChatroomInfo?.is_broadcaster ||
    dialogData?.userChatroomInfo?.is_moderator ||
    dialogData?.userChatroomInfo?.is_super_admin;

  const modRoom = dialogData?.chatroom?.username;
  const modUsername = dialogData?.sender?.username;
  const { feedback: modFeedback, run: runModeration } = useKickModeration(modRoom, modUsername);
  const modPending = modFeedback?.phase === "pending";
  const modDisabled = modPending || !modRoom || !modUsername;

  // Channel emotes win name conflicts, as in chat; the user's personal emotes fill in the rest.
  const messageStvEmotes = useMemo(
    () => (personalEmoteSets.length ? [...sevenTVEmotes, ...personalEmoteSets] : sevenTVEmotes),
    [sevenTVEmotes, personalEmoteSets],
  );
  const personalEmotes = useMemo(() => flattenEmoteSets(personalEmoteSets), [personalEmoteSets]);

  const sender = dialogData?.sender;
  const userBadges = sender?.identity?.badges ?? profileBadges(userProfile);
  const stvStyle = useMemo(
    () => applyStvCosmeticSettings(dialogData?.userStyle, settings?.sevenTV),
    [dialogData?.userStyle, settings?.sevenTV],
  );
  const stvBadge = stvStyle?.badge;
  const paint = stvStyle?.paint;
  const kickTalkBadges = getKickTalkBadgesForUsername(kickTalkBadgeMap, sender?.username);
  const hasBadges = userBadges.length > 0 || Boolean(stvBadge) || Boolean(kickTalkBadges?.length);
  const channelSlug = kickChannelSlug(sender);
  const following = followingStat(userProfile);
  const subscribed = subscribedStat(userProfile);

  // A hidden card between users renders no user or default content at all.
  if (!dialogData && !twitchCard) return null;
  if (twitchCard) return <TwitchUserCard key={twitchCard.sessionId} card={twitchCard} settings={settings} />;

  return (
    <TooltipProvider>
      <div className="userDialog">
        <header className="userDialogHead">
          <div className="userDialogAvatar">
            <ImageWithFallback
              key={sender?.id}
              src={userProfile?.profile_pic}
              alt=""
              assetRole="user_profile"
              chatroomId={dialogData?.chatroomId}
              fallback={<DefaultAvatar key={sender?.id} username={sender?.username} />}
            />
          </div>

          <div className="userDialogIdentity">
            <h1 className="userDialogName">
              {paint ? (
                <span
                  className="userDialogNamePaint"
                  style={{ backgroundImage: paint.backgroundImage, filter: paint.shadows || undefined }}>
                  {sender?.username}
                </span>
              ) : (
                <span style={{ color: sender?.identity?.color || undefined }}>{sender?.username || "\u00a0"}</span>
              )}
            </h1>
            {hasBadges && (
              <div className="userDialogBadges">
                {kickTalkBadges?.length > 0 && <KickTalkBadges badges={kickTalkBadges} tooltip={false} />}
                {stvBadge && <StvBadges badge={stvBadge} tooltip={false} />}
                <KickBadges badges={userBadges} subscriberBadges={dialogData?.subscriberBadges} tooltip={false} />
              </div>
            )}
          </div>

          <div className="userDialogHeadActions">
            <IconButton
              kind="ghost"
              size="sm"
              label={isDialogPinned ? "Unpin" : "Pin"}
              align="bottom-end"
              isSelected={isDialogPinned}
              onClick={handlePinToggle}>
              <PushPinIcon weight="fill" size={16} aria-hidden="true" />
            </IconButton>
            <IconButton
              kind="ghost"
              size="sm"
              label="Copy username"
              align="bottom-end"
              disabled={!sender?.username}
              onClick={() => navigator.clipboard.writeText(sender.username)}>
              <CopyIcon weight="fill" size={16} aria-hidden="true" />
            </IconButton>
            <IconButton
              kind="ghost"
              size="sm"
              label="Close"
              align="bottom-end"
              onClick={() => window.app.userDialog.close()}>
              <XIcon weight="bold" size={16} aria-hidden="true" />
            </IconButton>
          </div>
        </header>

        <dl className="userDialogStats">
          <Stat label="Following since" {...following} />
          <Stat label="Subscribed" {...subscribed} />
        </dl>

        <div className="userDialogActions">
          <Button
            kind="secondary"
            size="sm"
            renderIcon={ArrowUpRightIcon}
            disabled={!channelSlug}
            onClick={() => window.open(`https://kick.com/${encodeURIComponent(channelSlug)}`, "_blank", "noopener,noreferrer")}>
            Open channel
          </Button>
          <KickCardMute key={sender?.id} sender={sender} />
        </div>

        {canModerate && sender?.username !== dialogData?.chatroom?.username && (
          <div className="userDialogModeration" role="group" aria-label="Moderation">
            <span className="userDialogModerationLabel" id="userDialogTimeoutLabel">
              Timeout
            </span>
            <div className="userDialogTimeouts" role="group" aria-labelledby="userDialogTimeoutLabel">
              {TIMEOUT_PRESETS.map(({ label, minutes }) => (
                <Button key={label} kind="ghost" size="sm" disabled={modDisabled} onClick={() => void runModeration("timeout", minutes)}>
                  {modPending && modFeedback.action === "timeout" && modFeedback.minutes === minutes ? "…" : label}
                </Button>
              ))}
            </div>
            <div className="userDialogModerationBans">
              <Button
                kind="ghost"
                size="sm"
                renderIcon={UserPlusIcon}
                disabled={modDisabled}
                onClick={() => void runModeration("unban")}>
                {modPending && modFeedback.action === "unban" ? modFeedback.text : "Unban"}
              </Button>
              <Button
                kind="danger--ghost"
                size="sm"
                renderIcon={GavelIcon}
                disabled={modDisabled}
                onClick={() => void runModeration("ban")}>
                {modPending && modFeedback.action === "ban" ? modFeedback.text : "Ban"}
              </Button>
            </div>
            {modFeedback && (
              <span className="kickModerationFeedback" role={modFeedback.phase === "error" ? "alert" : "status"}>
                {modFeedback.text}
              </span>
            )}
          </div>
        )}

        {personalEmotes.length > 0 && (
          <section className="userDialogEmotes" aria-labelledby="userDialogEmotesTitle">
            <h2 className="userDialogEmotesLabel" id="userDialogEmotesTitle">
              7TV emotes <span className="userDialogMessagesCount">{personalEmotes.length}</span>
            </h2>
            <div className="userDialogEmotesList">
              {personalEmotes.map((emote) => (
                <Emote key={emote.id} emote={emote} type="stv" />
              ))}
            </div>
          </section>
        )}

        <section className="userDialogMessages" aria-labelledby="userDialogMessagesTitle">
          <h2 className="userDialogMessagesHead" id="userDialogMessagesTitle">
            Messages <span className="userDialogMessagesCount">{userLogs.length}</span>
          </h2>
          <div className="userDialogMessagesList" ref={dialogLogsRef}>
            {userLogs.length ? (
              userLogs.map((message, i) => (
                <Message
                  key={`${message.id}-${i}`}
                  message={message}
                  chatroomId={dialogData?.chatroomId}
                  chatroomName={dialogData?.chatroom?.slug}
                  userChatroomInfo={dialogData?.userChatroomInfo}
                  dialogUserStyle={dialogUserStyle}
                  subscriberBadges={subscriberBadges}
                  allStvEmotes={messageStvEmotes}
                  settings={settings}
                  kickTalkBadges={kickTalkBadges}
                  type={"dialog"}
                />
              ))
            ) : (
              <p className="userDialogMessagesEmpty">{sender ? `No messages from ${sender.username} seen yet.` : "\u00a0"}</p>
            )}
          </div>
        </section>
      </div>
    </TooltipProvider>
  );
};

export default User;
