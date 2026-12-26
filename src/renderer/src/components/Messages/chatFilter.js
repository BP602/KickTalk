import { isChatEventVisible, moderationNoticeMode } from "../../utils/ChatUtils";
import { isTwitchRow } from "./TwitchMessage";

// Settings > Chat Events keys for Twitch notice types; other notices (announcements, bits badges...) always show.
const TWITCH_SUB_NOTICES = new Set([
  "sub",
  "resub",
  "sub_gift",
  "community_sub_gift",
  "gift_paid_upgrade",
  "prime_paid_upgrade",
  "pay_it_forward",
]);

const twitchVisibilityKey = (notice) => {
  const type = notice?.type;
  if (TWITCH_SUB_NOTICES.has(type)) return "subscriptions";
  switch (type) {
    case "raid":
    case "unraid":
      return "raids";
    case "stream_live":
    case "stream_end":
      return "streamStatus";
    case "reward":
      return "rewards";
    case "goal_progress":
      return "goalProgress";
    case "hype_train":
      return "hypeTrain";
    case "charity":
      return "charity";
    case "ad_break":
      return "ads";
    case "shoutout":
      return "shoutouts";
    default:
      return null;
  }
};

const kickVisibilityKey = (eventType) => {
  switch (eventType) {
    case "subscription":
      return "subscriptions";
    case "donation":
    case "reward":
      return "rewards";
    case "stream_live":
    case "stream_end":
      return "streamStatus";
    case "host":
      return "hosts";
    case "raid":
      return "raids";
    case "goal_progress":
      return "goalProgress";
    case "kick_gift":
      return "kickGifts";
    default:
      return null;
  }
};

const createMessagePredicate = ({ kickId, twitchId, silencedUserIds, eventVisibility }) => {
  const showRemovals = isChatEventVisible(eventVisibility, "messageRemovals");

  return (message) => {
    // Twitch rows carry no Kick metadata or Kick silencing; the store already drops muted senders.
    if (isTwitchRow(message)) {
      if (twitchId == null || message?.chatroom_id !== twitchId) return false;
      if (message.deleted && showRemovals) return false;
      if (message.notice?.type === "moderation") return moderationNoticeMode(eventVisibility, message.notice.action) !== null;
      const key = twitchVisibilityKey(message.notice);
      return !key || isChatEventVisible(eventVisibility, key);
    }

    if (kickId == null || message?.chatroom_id != kickId) return false;
    if (showRemovals && message.deleted && (message.modAction === "banned" || message.modAction === "ban_temporary")) return false;

    let metadata = {};
    if (typeof message?.metadata === "string") {
      try {
        metadata = JSON.parse(message.metadata);
      } catch {
        metadata = {};
      }
    } else {
      metadata = message?.metadata || {};
    }

    const eventType = message?.type === "metadata" ? metadata?.type : message?.type;
    if (eventType === "moderation") return moderationNoticeMode(eventVisibility, metadata?.action) !== null;

    const visibilityKey = kickVisibilityKey(eventType);
    if (
      visibilityKey &&
      eventVisibility &&
      Object.prototype.hasOwnProperty.call(eventVisibility, visibilityKey) &&
      eventVisibility[visibilityKey] === false
    ) {
      return false;
    }

    if (message?.type === "system") {
      return true;
    }

    if (message?.type !== "reply" && message?.type !== "message") {
      return true;
    }

    return message.sender?.id && (!silencedUserIds.size || !silencedUserIds.has(String(message.sender.id)));
  };
};

export const createChatFilterCache = () => ({
  initialized: false,
  kickId: null,
  twitchId: null,
  silencedUserIds: null,
  eventVisibility: null,
  predicate: null,
  verdicts: null,
  visible: null,
});

// Rows are immutable: moderation, deletion and metadata changes replace the row object. Keep each row's
// visibility and parse its metadata only until its inputs or the settings/mute/room criteria change.
// Returning the previous visible array when an append changed only hidden rows keeps downstream marker
// and virtualized-list work idle.
export function filterChatMessages(messages, criteria, cache = createChatFilterCache()) {
  if (!messages?.length) {
    cache.visible = null;
    return [];
  }

  const { kickId, twitchId, silencedUserIds, eventVisibility } = criteria;
  const sameCriteria =
    cache.initialized &&
    cache.kickId === kickId &&
    cache.twitchId === twitchId &&
    cache.silencedUserIds === silencedUserIds &&
    cache.eventVisibility === eventVisibility;

  if (!sameCriteria) {
    cache.initialized = true;
    cache.kickId = kickId;
    cache.twitchId = twitchId;
    cache.silencedUserIds = silencedUserIds;
    cache.eventVisibility = eventVisibility;
    cache.predicate = createMessagePredicate(criteria);
    cache.verdicts = new WeakMap();
    cache.visible = null;
  }

  const { predicate, verdicts } = cache;
  const previousVisible = cache.visible;
  let reusesVisible = previousVisible != null;
  const visible = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    let keep = verdicts.get(message);
    if (keep === undefined) {
      keep = Boolean(predicate(message));
      verdicts.set(message, keep);
    }
    if (!keep) continue;
    if (reusesVisible && previousVisible[visible.length] !== message) reusesVisible = false;
    visible.push(message);
  }

  if (reusesVisible && visible.length === previousVisible.length) {
    cache.visible = previousVisible;
    return previousVisible;
  }

  cache.visible = visible;
  return visible;
}
