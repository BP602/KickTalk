import {
  MAX_TWITCH_CHATTERS,
  advanceSummary,
  sameAnchor,
  summarizeList,
  validAnchor,
} from "../../../utils/chattersSync.js";

const record = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const positiveId = (id) => Number.isSafeInteger(id) && id > 0;
const viewerCount = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
const numericId = (id) => positiveId(id) || (typeof id === "string" && /^\d{1,32}$/.test(id));
const login = (value) => typeof value === "string" && /^[a-z0-9_]{1,64}$/i.test(value);

// The dialog searches by these names, so each entry must carry them as strings.
const kickChatter = (entry) => record(entry) && typeof entry.username === "string";
const stvUser = (entry) => kickChatter(entry) && typeof entry.displayName === "string";
const twitchChatter = (entry) => {
  if (!record(entry)) return false;
  const { id, username, displayName } = entry;
  return typeof id === "string" && /^twitch:\d{1,32}$/.test(id) && login(username) &&
    typeof displayName === "string" && displayName.length > 0 && displayName.length <= 128;
};
const kickLists = (value) => record(value) && Array.isArray(value.chatters) && Array.isArray(value.stvUsers) &&
  value.chatters.every(kickChatter) && value.stvUsers.every(stvUser)
  ? { chatters: value.chatters, stvUsers: value.stvUsers }
  : null;

const twitchMeta = (value) => {
  if (!record(value)) return null;
  const { status, live, viewers } = value;
  if (status === "signed-out" || status === "room-closed") {
    return live === null && viewers === null ? { status, live, viewers } : null;
  }
  if (status !== "ready" || (live !== null && typeof live !== "boolean") ||
      !viewerCount(viewers) || (live === false && viewers !== null)) return null;
  return { status, live, viewers };
};

// The settings allow 2,000 retained rows, doubled while paused. Never forward message bodies or other row fields.
const twitchList = (value) => {
  if (!record(value) || !Array.isArray(value.chatters) || value.chatters.length > MAX_TWITCH_CHATTERS) return null;
  const meta = twitchMeta(value);
  if (!meta) return null;
  if (meta.status !== "ready") {
    return value.chatters.length === 0 ? { ...meta, chatters: [] } : null;
  }
  const chatters = [];
  for (const chatter of value.chatters) {
    if (!twitchChatter(chatter)) return null;
    chatters.push({ id: chatter.id, username: chatter.username, displayName: chatter.displayName });
  }
  return { ...meta, chatters };
};

// Combined incoming rate over the sender's rolling window: a finite number of at least zero, kept to two decimals.
// Returns undefined for anything else, so zero stays distinguishable from invalid.
const messageRate = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const rounded = Math.round(value * 100) / 100;
  return Number.isFinite(rounded) ? rounded + 0 : undefined;
};

const validateListUpdate = (value, kind, summary, validateEntry, maxTotal) => {
  if (Array.isArray(value)) {
    if (maxTotal !== null && value.length > maxTotal) return null;
    if (!value.every(validateEntry)) return null;
    return { update: value, summary: summarizeList(value, kind) };
  }
  if (!record(value) || !summary) return null;
  const { base, first, last, hash, append } = value;
  if (!Number.isSafeInteger(base) || base !== summary.length) return null;
  if (!Number.isSafeInteger(hash) || hash < 0 || (hash >>> 0) !== summary.hash) return null;
  if (summary.length === 0) {
    if (first !== null || last !== null) return null;
  } else {
    if (!validAnchor(kind, first) || !sameAnchor(kind, first, summary.first)) return null;
    if (!validAnchor(kind, last) || !sameAnchor(kind, last, summary.last)) return null;
  }
  if (!Array.isArray(append) || append.length === 0) return null;
  if (maxTotal !== null && base + append.length > maxTotal) return null;
  if (!append.every(validateEntry)) return null;
  const update = {
    base,
    first: summary.length ? summary.first : null,
    last: summary.length ? summary.last : null,
    hash,
    append,
  };
  return { update, summary: advanceSummary(summary, update, kind) };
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

// Main keeps only list summaries (length, endpoints, rolling hash) for the live session, never a second copy of the lists.
export function createChattersSession(data) {
  const session = {
    id: data.sessionId,
    kick: Boolean(data.kick),
    twitch: Boolean(data.twitch),
    chatroomId: data.kick?.chatroomId ?? null,
    sequence: 0,
    lists: {},
  };
  if (data.kick) {
    session.lists.kick = {
      chatters: summarizeList(data.kick.chatters, "kick"),
      stvUsers: summarizeList(data.kick.stvUsers, "stv"),
    };
  }
  if (data.twitch) {
    session.lists.twitch = { chatters: summarizeList(data.twitch.chatters, "twitch") };
  }
  return session;
}

export function chattersUpdatePayload(value, session) {
  if (!record(value) || !record(session) || value.sessionId !== session.id) return null;
  if (!Number.isSafeInteger(value.sequence) || value.sequence < 1) return null;
  if (!Number.isSafeInteger(session.sequence) || value.sequence <= session.sequence) return null;
  const update = {};
  if (value.messagesPerSecond !== undefined) {
    update.messagesPerSecond = messageRate(value.messagesPerSecond);
    if (update.messagesPerSecond === undefined) return null;
  }
  if (value.kick !== undefined) {
    if (!session.kick || !record(value.kick)) return null;
    if (value.kick.chatroomId !== session.chatroomId) return null;
    const hasChatters = value.kick.chatters !== undefined;
    const hasStvUsers = value.kick.stvUsers !== undefined;
    if (!hasChatters && !hasStvUsers) return null;
    const kick = { chatroomId: session.chatroomId };
    if (hasChatters) {
      const validated = validateListUpdate(
        value.kick.chatters, "kick", session.lists?.kick?.chatters ?? null, kickChatter, null);
      if (!validated) return null;
      kick.chatters = validated.update;
    }
    if (hasStvUsers) {
      const validated = validateListUpdate(
        value.kick.stvUsers, "stv", session.lists?.kick?.stvUsers ?? null, stvUser, null);
      if (!validated) return null;
      kick.stvUsers = validated.update;
    }
    update.kick = kick;
  }
  if (value.twitch !== undefined) {
    if (!session.twitch || !record(value.twitch)) return null;
    const meta = twitchMeta(value.twitch);
    if (!meta) return null;
    const twitch = { ...meta };
    if (meta.status !== "ready") {
      if (!Array.isArray(value.twitch.chatters) || value.twitch.chatters.length !== 0) return null;
      twitch.chatters = value.twitch.chatters;
    } else if (value.twitch.chatters !== undefined) {
      const validated = validateListUpdate(
        value.twitch.chatters, "twitch", session.lists?.twitch?.chatters ?? null, twitchChatter, MAX_TWITCH_CHATTERS);
      if (!validated) return null;
      twitch.chatters = validated.update;
    }
    update.twitch = twitch;
  }
  if (!update.kick && !update.twitch && update.messagesPerSecond === undefined) return null;
  // A gap can only be bridged by a full snapshot of every list in this session.
  if (value.sequence > session.sequence + 1) {
    const fullKick = !session.kick || (Array.isArray(update.kick?.chatters) && Array.isArray(update.kick?.stvUsers));
    const fullTwitch = !session.twitch || (update.twitch !== undefined && Array.isArray(update.twitch.chatters));
    if (!fullKick || !fullTwitch) return null;
  }
  update.sequence = value.sequence;
  return update;
}

export function commitChattersUpdate(session, update) {
  if (!record(session) || !record(update)) return null;
  if (Number.isSafeInteger(update.sequence)) session.sequence = update.sequence;
  if (update.kick && session.lists?.kick) {
    if (update.kick.chatters !== undefined) {
      session.lists.kick.chatters = advanceSummary(session.lists.kick.chatters, update.kick.chatters, "kick");
    }
    if (update.kick.stvUsers !== undefined) {
      session.lists.kick.stvUsers = advanceSummary(session.lists.kick.stvUsers, update.kick.stvUsers, "stv");
    }
  }
  if (update.twitch && session.lists?.twitch && update.twitch.chatters !== undefined) {
    session.lists.twitch.chatters = advanceSummary(session.lists.twitch.chatters, update.twitch.chatters, "twitch");
  }
  return session;
}

// Folds a validated update into open data that the dialog has not received yet.
export function applyChattersUpdate(data, update) {
  const mergeList = (current, next) => {
    if (Array.isArray(next)) return next;
    if (Array.isArray(current) && Array.isArray(next?.append)) return current.concat(next.append);
    return current;
  };
  if (update.kick && data.kick) {
    if (update.kick.chatters !== undefined) {
      data.kick.chatters = mergeList(data.kick.chatters, update.kick.chatters);
    }
    if (update.kick.stvUsers !== undefined) {
      data.kick.stvUsers = mergeList(data.kick.stvUsers, update.kick.stvUsers);
    }
  }
  if (update.twitch && data.twitch) {
    const { status, live, viewers } = update.twitch;
    if (status !== undefined) data.twitch.status = status;
    if (live !== undefined) data.twitch.live = live;
    if (viewers !== undefined) data.twitch.viewers = viewers;
    if (update.twitch.chatters !== undefined) {
      data.twitch.chatters = mergeList(data.twitch.chatters, update.twitch.chatters);
    }
  }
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
