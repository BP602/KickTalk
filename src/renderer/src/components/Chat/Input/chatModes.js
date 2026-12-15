import { convertSecondsToHumanReadable, isModeEnabled, chatModeMatches } from "../../../utils/ChatUtils";

const withDuration = (label, seconds) => (seconds > 0 ? `${label} [${convertSecondsToHumanReadable(seconds)}]` : label);

// Room restrictions from the live chatroom info, falling back to the channel snapshot loaded with the room.
export const getChatModes = (chatroomInfo, initialChatroomInfo) => {
  const initialChatroom = initialChatroomInfo?.chatroom ?? {};
  const chatMode = chatroomInfo?.chat_mode ?? initialChatroom.chat_mode ?? initialChatroomInfo?.chat_mode;
  const enabled = (key, modeName) =>
    isModeEnabled(chatroomInfo?.[key]) || isModeEnabled(initialChatroom[key]) || chatModeMatches(chatMode, modeName);

  return {
    emotes: enabled("emotes_mode", "emote"),
    followers: enabled("followers_mode", "follower"),
    subscribers: enabled("subscribers_mode", "subscriber"),
    accountAge: enabled("account_age", "account"),
    slow: enabled("slow_mode", "slow"),
    followersMinutes:
      chatroomInfo?.followers_mode?.min_duration ??
      initialChatroom.followers_mode?.min_duration ??
      initialChatroom.following_min_duration ??
      0,
    accountAgeMinutes: chatroomInfo?.account_age?.min_duration ?? initialChatroom.account_age?.min_duration ?? 0,
    slowSeconds:
      chatroomInfo?.slow_mode?.message_interval ??
      initialChatroom.slow_mode?.message_interval ??
      initialChatroom.message_interval ??
      0,
  };
};

export const getTwitchChatModes = (settings) => ({
  emotes: settings.emote_mode,
  followers: settings.follower_mode,
  followersMinutes: settings.follower_mode_duration_minutes,
  subscribers: settings.subscriber_mode,
  slow: settings.slow_mode,
  slowSeconds: settings.slow_mode_wait_time_seconds,
  unique: settings.unique_chat_mode,
});

export const followersModeLabel = (modes) => withDuration("Followers Only Mode", modes.followersMinutes * 60);
export const slowModeLabel = (modes) => withDuration("Slow Mode", modes.slowSeconds);

// Active restrictions in display priority order.
export const getActiveChatModes = (modes) =>
  [
    modes.emotes && { key: "emotes", label: "Emote Only Mode" },
    modes.followers && { key: "followers", label: followersModeLabel(modes) },
    modes.subscribers && { key: "subscribers", label: "Subscribers Only Mode" },
    modes.accountAge && { key: "accountAge", label: withDuration("Account Age Mode", modes.accountAgeMinutes * 60) },
    modes.slow && { key: "slow", label: slowModeLabel(modes) },
    modes.unique && { key: "unique", label: "Unique Chat Mode" },
  ].filter(Boolean);

// Kick lets the broadcaster and moderators chat in followers-only mode; everyone else must have followed for min_duration.
export const canChatInFollowersMode = (userChatroomInfo, minDurationMinutes) => {
  if (!userChatroomInfo) return false;
  if (userChatroomInfo.is_broadcaster || userChatroomInfo.is_moderator || userChatroomInfo.is_super_admin) return true;

  const following = userChatroomInfo.is_following ?? Boolean(userChatroomInfo.following_since);
  if (!following) return false;
  if (!(minDurationMinutes > 0)) return true;

  const followedAt = Date.parse(userChatroomInfo.following_since);
  return Number.isFinite(followedAt) && Date.now() - followedAt >= minDurationMinutes * 60_000;
};
