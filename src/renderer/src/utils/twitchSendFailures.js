// User-facing text for the fixed reasons a Twitch send can fail with. Unknown reasons get the generic text.
const SEND_FAILED = "Twitch could not send your message.";
const UNCERTAIN = "Twitch delivery is uncertain. Check chat before sending again.";
const FOLLOWERS_ONLY = "This channel is in followers-only mode.";

// Sending the same text again won't address these rejections.
export const needsTwitchMessageEdit = (reason) =>
  reason === "msg_bad_characters" ||
  reason === "msg_duplicate" ||
  reason === "msg_emoteonly" ||
  reason === "msg_r9k" ||
  reason === "msg_rejected_mandatory" ||
  reason === "too_long";

const FAILURES = {
  msg_requires_verified_phone_number: "This channel requires a verified phone number. Add one in Twitch security settings.",
  msg_verified_email: "This channel requires a verified email address. Verify it in Twitch security settings.",
  msg_followersonly: FOLLOWERS_ONLY,
  msg_followersonly_zero: FOLLOWERS_ONLY,
  msg_followersonly_followed: "You haven’t followed long enough to chat here.",
  msg_subsonly: "This channel is in subscribers-only mode.",
  msg_emoteonly: "This channel is in emote-only mode.",
  msg_slowmode: "Slow mode is on. Wait before sending again.",
  msg_r9k: "Unique chat is on. Your message must differ from recent messages.",
  msg_duplicate: "You sent the same message less than 30 seconds ago.",
  msg_ratelimit: "You are sending messages too quickly.",
  rate_limited: "You are sending messages too quickly.",
  msg_banned: "You are banned from this channel.",
  msg_timedout: "You are timed out in this channel.",
  msg_channel_blocked: "Your account is not in good standing in this channel.",
  msg_rejected_mandatory: "This message conflicts with the channel’s moderation settings.",
  msg_bad_characters: "This message contains characters Twitch can’t process.",
  msg_channel_suspended: "This channel is unavailable.",
  msg_suspended: "You don’t have permission to chat here.",
  dropped: "Twitch did not post your message.",
  reply_unavailable: "That message can no longer be replied to.",
  account_changed: "Your Twitch account changed. Send again to use the new account.",
  unauthenticated: "Sign in to Twitch in Settings to chat.",
  too_long: "Twitch limits messages to 500 characters.",
};

/** `overrides` lets a surface word a reason for its own context. */
export const twitchSendFailureText = (result, overrides) => {
  if (result?.uncertain) return UNCERTAIN;
  const reason = result?.reason;
  if (overrides && Object.hasOwn(overrides, reason)) return overrides[reason];
  return Object.hasOwn(FAILURES, reason) ? FAILURES[reason] : SEND_FAILED;
};

/** The specific reason for a failed row, or null when only the generic row text applies. */
export const twitchFailureReasonText = (reason) =>
  reason !== "dropped" && Object.hasOwn(FAILURES, reason) ? FAILURES[reason] : null;
