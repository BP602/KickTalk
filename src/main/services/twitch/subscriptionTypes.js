// EventSub subscription types KickTalk uses. `access` names whose token may create the subscription and so
// which condition it carries:
// - "viewer": any signed-in account; condition { broadcaster_user_id, user_id: account }.
// - "broadcaster": only the account's own channel; condition { broadcaster_user_id: account }.
// - "moderator": the account's own channel or one it moderates; condition { broadcaster_user_id, moderator_user_id: account }.
// Requirements verified against dev.twitch.tv/docs/eventsub/reference (2026-12-15).

const spec = (type, access, version = "1") => Object.freeze({ type, version, access });

// Every Twitch room subscribes to these with the base sign-in scopes.
export const VIEWER_TYPES = Object.freeze([
  spec("channel.chat.message", "viewer"),
  spec("channel.chat.message_delete", "viewer"),
  spec("channel.chat.clear_user_messages", "viewer"),
  spec("channel.chat.clear", "viewer"),
  // Subs, resubs, gifts, raids and announcements.
  spec("channel.chat.notification", "viewer"),
  spec("channel.chat_settings.update", "viewer"),
  // The account's own messages held by AutoMod, and their approval or denial.
  spec("channel.chat.user_message_hold", "viewer"),
  spec("channel.chat.user_message_update", "viewer"),
]);

// Opt-in "streamer & moderator events": subscribed only when the user enabled them and granted ELEVATED_SCOPES.
export const BROADCASTER_TYPES = Object.freeze([
  spec("channel.poll.begin", "broadcaster"),
  spec("channel.poll.progress", "broadcaster"),
  spec("channel.poll.end", "broadcaster"),
  spec("channel.prediction.begin", "broadcaster"),
  spec("channel.prediction.progress", "broadcaster"),
  spec("channel.prediction.lock", "broadcaster"),
  spec("channel.prediction.end", "broadcaster"),
  spec("channel.hype_train.begin", "broadcaster", "2"),
  spec("channel.hype_train.progress", "broadcaster", "2"),
  spec("channel.hype_train.end", "broadcaster", "2"),
  spec("channel.goal.begin", "broadcaster"),
  spec("channel.goal.progress", "broadcaster"),
  spec("channel.goal.end", "broadcaster"),
  spec("channel.charity_campaign.start", "broadcaster"),
  spec("channel.charity_campaign.progress", "broadcaster"),
  spec("channel.charity_campaign.donate", "broadcaster"),
  spec("channel.charity_campaign.stop", "broadcaster"),
  spec("channel.ad_break.begin", "broadcaster"),
  spec("channel.channel_points_custom_reward_redemption.add", "broadcaster"),
]);

export const MODERATOR_TYPES = Object.freeze([
  spec("channel.moderate", "moderator", "2"),
  spec("channel.shoutout.create", "moderator"),
  spec("channel.shoutout.receive", "moderator"),
]);

export const ALL_TYPES = Object.freeze([...VIEWER_TYPES, ...BROADCASTER_TYPES, ...MODERATOR_TYPES]);
const BY_TYPE = new Map(ALL_TYPES.map((entry) => [entry.type, entry]));
export const typeSpec = (type) => BY_TYPE.get(type);

// Requested only by the opt-in upgrade, never by the normal sign-in.
export const ELEVATED_SCOPES = Object.freeze([
  "channel:read:polls",
  "channel:read:predictions",
  "channel:read:hype_train",
  "channel:read:goals",
  "channel:read:charity",
  "channel:read:ads",
  "channel:read:redemptions",
  "moderator:read:shoutouts",
  // channel.moderate v2 requires every one of these.
  "moderator:read:blocked_terms",
  "moderator:read:chat_settings",
  "moderator:read:unban_requests",
  "moderator:read:banned_users",
  "moderator:read:chat_messages",
  "moderator:read:warnings",
  "moderator:read:moderators",
  "moderator:read:vips",
  // Helix Get Moderated Channels, to know where MODERATOR_TYPES apply.
  "user:read:moderated_channels",
]);

// Per-user WebSocket limits.
export const MAX_SOCKETS = 3;
export const SOCKET_SUBSCRIPTIONS = 300;
