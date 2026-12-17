const record = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const positiveId = (id) => Number.isSafeInteger(id) && id > 0;
const viewerCount = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
const numericId = (id) => positiveId(id) || (typeof id === "string" && /^\d{1,32}$/.test(id));
const login = (value) => typeof value === "string" && /^[a-z0-9_]{1,64}$/i.test(value);

// The dialog searches by these names, so each entry must carry them as strings.
const kickChatter = (entry) => record(entry) && typeof entry.username === "string";
const stvUser = (entry) => kickChatter(entry) && typeof entry.displayName === "string";
const kickLists = (value) => record(value) && Array.isArray(value.chatters) && Array.isArray(value.stvUsers) &&
  value.chatters.every(kickChatter) && value.stvUsers.every(stvUser)
  ? { chatters: value.chatters, stvUsers: value.stvUsers }
  : null;

// The settings allow 2,000 retained rows, doubled while paused. Never forward message bodies or other row fields.
const twitchList = (value) => {
  if (!record(value) || !Array.isArray(value.chatters) || value.chatters.length > 4_000) return null;
  const { status, live, viewers } = value;
  if (status === "signed-out" || status === "room-closed") {
    return value.chatters.length === 0 && live === null && viewers === null
      ? { status, live, viewers, chatters: [] }
      : null;
  }
  if (status !== "ready" || (live !== null && typeof live !== "boolean") ||
      !viewerCount(viewers) || (live === false && viewers !== null)) return null;
  const chatters = [];
  for (const chatter of value.chatters) {
    if (!record(chatter)) return null;
    const { id, username, displayName } = chatter;
    if (typeof id !== "string" || !/^twitch:\d{1,32}$/.test(id) || !login(username) ||
        typeof displayName !== "string" || displayName.length === 0 || displayName.length > 128) return null;
    chatters.push({ id, username, displayName });
  }
  return { status, live, viewers, chatters };
};

// Combined incoming rate over the sender's rolling window: a finite number of at least zero, kept to two decimals.
// Returns undefined for anything else, so zero stays distinguishable from invalid.
const messageRate = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const rounded = Math.round(value * 100) / 100;
  return Number.isFinite(rounded) ? rounded + 0 : undefined;
};

export function chattersOpenPayload(value) {
  if (!record(value) || typeof value.sessionId !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.sessionId)) return null;
  const messagesPerSecond = messageRate(value.messagesPerSecond);
  if (messagesPerSecond === undefined) return null;
  const data = { sessionId: value.sessionId, messagesPerSecond };
  if (value.kick !== undefined) {
    const lists = kickLists(value.kick);
    if (!lists) return null;
    const { chatroomId, name, livestreamId, viewers, subscriberBadges, channel7TVEmotes, userChatroomInfo } = value.kick;
    if (!positiveId(chatroomId) || typeof name !== "string" || (livestreamId != null && !numericId(livestreamId)) ||
        !viewerCount(viewers) || !Array.isArray(channel7TVEmotes)) return null;
    data.kick = { chatroomId, name, livestreamId, viewers, subscriberBadges, channel7TVEmotes, userChatroomInfo, ...lists };
  }
  if (value.twitch !== undefined) {
    const list = twitchList(value.twitch);
    if (!list || !login(value.twitch.name)) return null;
    data.twitch = { name: value.twitch.name, ...list };
  }
  return data.kick || data.twitch ? data : null;
}

export function chattersUpdatePayload(value, platforms) {
  if (!record(value)) return null;
  const update = {};
  if (value.messagesPerSecond !== undefined) {
    update.messagesPerSecond = messageRate(value.messagesPerSecond);
    if (update.messagesPerSecond === undefined) return null;
  }
  if (value.kick !== undefined) {
    if (!platforms.kick) return null;
    update.kick = kickLists(value.kick);
    if (!update.kick) return null;
  }
  if (value.twitch !== undefined) {
    if (!platforms.twitch) return null;
    update.twitch = twitchList(value.twitch);
    if (!update.twitch) return null;
  }
  return update.kick || update.twitch || update.messagesPerSecond !== undefined ? update : null;
}

// Folds a validated update into open data that the dialog has not received yet.
export function applyChattersUpdate(data, update) {
  if (update.kick) Object.assign(data.kick, update.kick);
  if (update.twitch) Object.assign(data.twitch, update.twitch);
  if (update.messagesPerSecond !== undefined) data.messagesPerSecond = update.messagesPerSecond;
  return data;
}

// A Twitch entry clicked in the Chatters window, relayed to the window that opened it. Only the session and the
// sender's ID cross; the room is the opener's own, never the dialog's. `fromDialog` is main's check that the sender
// is the trusted Chatters window.
export function relayChattersTwitchUser({ fromDialog, session, opener, payload }, send) {
  if (!fromDialog || !session?.twitch || !opener || !record(payload) || payload.sessionId !== session.id) return false;
  const { userId } = payload;
  if (typeof userId !== "string" || !/^twitch:\d{1,32}$/.test(userId)) return false;
  send(opener, { sessionId: session.id, userId });
  return true;
}
