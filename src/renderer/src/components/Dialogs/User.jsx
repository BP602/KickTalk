import "../../assets/styles/dialogs/UserDialog.scss";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createKickTalkBadgeMap, getKickTalkBadgesForUsername, userKickTalkBadges } from "@utils/kickTalkBadges";
import { Button, IconButton } from "@carbon/react";
import Message from "../Messages/Message";
import Emote from "../Cosmetics/Emote";
import { clearChatroomEmoteCache } from "../../utils/MessageParser";
import {
  PushPinIcon,
  ArrowUpRightIcon,
  CopyIcon,
  GavelIcon,
  UserPlusIcon,
  SpeakerSlashIcon,
  SpeakerHighIcon,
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
import TwitchUserCard from "./TwitchUserCard";

const kickTalkBadgeMap = createKickTalkBadgeMap(userKickTalkBadges);

const TIMEOUT_PRESETS = [
  { label: "1m", minutes: 1 },
  { label: "5m", minutes: 5 },
  { label: "30m", minutes: 30 },
  { label: "1h", minutes: 60 },
  { label: "1d", minutes: 1440 },
  { label: "1w", minutes: 10080 },
];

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

const User = () => {
  const [dialogData, setDialogData] = useState(null);
  const [userProfile, setUserProfile] = useState(null);
  const [userLogs, setUserLogs] = useState([]);
  const [subscriberBadges, setSubscriberBadges] = useState([]);
  const [sevenTVEmotes, setSevenTVEmotes] = useState([]);
  const [personalEmoteSets, setPersonalEmoteSets] = useState([]);
  const [isDialogPinned, setIsDialogPinned] = useState(false);
  const [dialogUserStyle, setDialogUserStyle] = useState(null);
  const [isUserSilenced, setIsUserSilenced] = useState(false);
  // A Twitch card replaces the whole Kick dialog: it has no profile, moderation or Kick logs.
  const [twitchCard, setTwitchCard] = useState(null);
  // Live: the dialog window gets setting changes while it is open.
  const { settings } = useSettings();
  const dialogLogsRef = useRef(null);
  // The user shown now, for log updates: reply-thread updates also carry the other people in the thread.
  const senderIdRef = useRef(null);
  // Counts openings, so a Kick load that was still in flight when a newer one arrived cannot overwrite it.
  const loadRef = useRef(0);
  const stopTwitchUpdatesRef = useRef(null);

  const stopTwitchUpdates = () => {
    stopTwitchUpdatesRef.current?.();
    stopTwitchUpdatesRef.current = null;
  };

  const showTwitchCard = (data) => {
    loadRef.current++;
    senderIdRef.current = null;
    stopTwitchUpdates();
    const { sessionId, chatroomId } = data;
    const senderId = data.sender.id;
    const rowsOf = (logs) => logs.filter((row) => isTwitchCardRow(row, chatroomId, senderId));
    // Registered while handling the data, so an update that follows it in the queue cannot be missed.
    stopTwitchUpdatesRef.current = window.app.userDialog.onUpdate((update) => {
      if (update?.sessionId !== sessionId || !Array.isArray(update.logs)) return;
      setTwitchCard((card) => (card?.sessionId === sessionId ? { ...card, logs: rowsOf(update.logs) } : card));
    });
    setTwitchCard({ ...data, logs: rowsOf(data.logs) });
  };

  const kickUsername = localStorage.getItem("kickUsername");

  const [silencedUsers, setSilencedUsers] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("silencedUsers")) || { data: [] };
    } catch (e) {
      console.error("Error parsing silenced users:", e);
      return { data: [] };
    }
  });

  const loadData = async (data) => {
    if (data?.platform === "twitch") {
      showTwitchCard(data);
      return;
    }
    stopTwitchUpdates();
    setTwitchCard(null);
    const loadToken = ++loadRef.current;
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
      setUserProfile(fetchedUser);
      setUserLogs([]);
      const chatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
      const currentChatroom = chatrooms.find((chatroom) => chatroom.id === chatroomId);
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
      // The parser caches emote lookups per room; the previous user's personal emotes must not match this user's words.
      clearChatroomEmoteCache(chatroomId);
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

      // Silenced UserIcon Data
      const silencedUsersData = JSON.parse(localStorage.getItem("silencedUsers")) || { data: [] };
      setSilencedUsers(silencedUsersData);

      const isSilenced = silencedUsersData.data?.some((user) => user.id === sender.id);
      setIsUserSilenced(isSilenced);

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
    const updateCleanup = window.app.logs.onUpdate(updateData);

    return () => {
      dataCleanup();
      updateCleanup();
      stopTwitchUpdates();
    };
  }, []);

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

  const silenceUser = useCallback(async () => {
    if (!dialogData?.sender?.id) return;

    console.log("Silencing user", dialogData?.sender?.username);
    const currentSilencedUsers = JSON.parse(localStorage.getItem("silencedUsers")) || { data: [] };
    const userIndex = currentSilencedUsers.data.findIndex((user) => user.id === dialogData?.sender?.id);

    if (userIndex === -1) {
      currentSilencedUsers.data.push({
        id: dialogData?.sender?.id,
        username: dialogData?.sender?.username,
      });

      window.app.kick.getSilenceUser(dialogData?.sender?.id);
      setIsUserSilenced(true);
    } else {
      currentSilencedUsers.data.splice(userIndex, 1);
      window.app.kick.getUnsilenceUser(dialogData?.sender?.id);
      setIsUserSilenced(false);
    }

    localStorage.setItem("silencedUsers", JSON.stringify(currentSilencedUsers));
    setSilencedUsers(currentSilencedUsers);
  }, [dialogData?.sender?.id]);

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
  const isSelf = kickUsername?.replaceAll("-", "_").toLowerCase() === sender?.username?.toLowerCase();
  const following = followingStat(userProfile);
  const subscribed = subscribedStat(userProfile);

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
          <Button
            kind="secondary"
            size="sm"
            renderIcon={isUserSilenced ? SpeakerHighIcon : SpeakerSlashIcon}
            aria-pressed={isUserSilenced}
            disabled={isSelf || !kickUsername}
            onClick={silenceUser}>
            {isUserSilenced ? "Unmute" : "Mute"}
          </Button>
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
