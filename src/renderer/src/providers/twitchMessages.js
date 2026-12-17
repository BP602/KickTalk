import { DEFAULT_CHAT_HISTORY_LENGTH } from "../../../../utils/constants.js";
import { mergeMessages, nextArrival } from "./roomViews.js";

const PREFIX = "twitch:";
export const twitchId = (id) => `${PREFIX}${id}`;
export const isTwitchId = (id) => typeof id === "string" && id.startsWith(PREFIX);

const messageType = "channel.chat.message";
const noticeType = "channel.chat.notification";
const MAX_MODERATION_ENTRIES = 4096;
// Longest muted-user name main accepts when the list is relayed to Settings (see src/main/services/twitch/ipc.js).
const MAX_MUTED_NAME = 64;

function isVisible(state, roomId) {
  const anchor = state.pairs.find((pair) => pair.twitchId === roomId && pair.combined)?.kickId;
  const visible = (id) => id === roomId || (anchor !== undefined && id === anchor);
  return visible(state.currentChatroomId) || state.splitPaneChatrooms.some(visible);
}

// Classifies a live row for the signed-in account: "reply" > "mention" (the account-specific kinds) >
// "highlight" (a configured phrase, case-insensitive substring like Kick). Pass `phrases` only when alerts apply.
export function twitchMentionType(row, account, phrases = null) {
  if (row.type === "system" || row.sender.id === twitchId(account.id)) return null;
  if (row.reply?.parent_user_id === account.id) return "reply";
  if (row.fragments.some((fragment) => fragment?.type === "mention" && fragment.mention?.user_id === account.id)) {
    return "mention";
  }
  // Twitch logins consist only of letters, digits and underscores. Use explicit @mentions;
  // neither a matching bare word nor a prefix of a longer login is a mention.
  const login = account.login.toLowerCase();
  const mentions = row.content.matchAll(/(?:^|[^a-z0-9_])@([a-z0-9_]+)/gi);
  for (const [, name] of mentions) if (name.toLowerCase() === login) return "mention";
  if (!Array.isArray(phrases) || !phrases.length || !row.content) return null;
  const content = row.content.toLowerCase();
  return phrases.some((phrase) => typeof phrase === "string" && phrase && content.includes(phrase.toLowerCase()))
    ? "highlight"
    : null;
}

// The name a sender went by in any open Twitch room, for listing a mute; the bare id when no row is left to ask.
export function twitchSenderName(state, userId) {
  for (const [id, rows] of Object.entries(state.messages)) {
    if (!isTwitchId(id)) continue;
    for (const { sender } of rows) {
      const name = sender.id === userId ? sender.displayName || sender.username : "";
      if (name) return name.slice(0, MAX_MUTED_NAME);
    }
  }
  return userId.slice(PREFIX.length);
}

const SHARED_NOTICE = "shared_chat_";

// Typed details of a chat notification (sub, raid, announcement...), rendered as an event row. Shared Chat copies
// carry the same type with a prefix; `shared` keeps that fact without splitting every type in two.
function noticeDetails(event) {
  const noticeType = typeof event.notice_type === "string" ? event.notice_type : "";
  const shared = noticeType.startsWith(SHARED_NOTICE);
  const type = shared ? noticeType.slice(SHARED_NOTICE.length) : noticeType;
  if (!type) return null;
  const typed = event[noticeType] ?? event[type];
  return {
    type,
    shared,
    system: typeof event.system_message === "string" ? event.system_message : "",
    text: typeof event.message?.text === "string" ? event.message.text : "",
    ...(type === "announcement" && typeof typed?.color === "string" && { color: typed.color }),
    ...(type === "community_sub_gift" && typed?.id && { giftId: String(typed.id), recipients: [] }),
    ...(type === "sub_gift" &&
      typed?.community_gift_id && {
        communityGiftId: String(typed.community_gift_id),
        recipient: typed.recipient_user_name || typed.recipient_user_login || "",
      }),
  };
}

export function normalizeTwitchNotification({ type, event, timestamp }, roomId, state) {
  if (type !== messageType && type !== noticeType) return null;
  const system = type === noticeType;
  if (!event?.message_id || (!system && !event.chatter_user_id)) return null;
  const content = system ? event.system_message || event.message?.text : event.message?.text;
  if (typeof content !== "string" || (system && !content)) return null;
  const reply = !system && event.reply ? event.reply : null;
  const notice = system ? noticeDetails(event) : null;
  return {
    platform: "twitch",
    chatroom_id: roomId,
    id: event.message_id,
    created_at: timestamp || new Date().toISOString(),
    arrival: nextArrival(),
    type: system ? "system" : reply ? "reply" : "message",
    content,
    sender: {
      id: event.chatter_user_id ? twitchId(event.chatter_user_id) : null,
      username: event.chatter_user_login || "",
      displayName: event.chatter_user_name || event.chatter_user_login || "",
      identity: { color: event.color || "" },
    },
    fragments: Array.isArray(event.message?.fragments) ? event.message.fragments : [],
    badges: Array.isArray(event.badges) ? event.badges : [],
    reply,
    ...(notice && { notice }),
    ...(event.cheer && { cheerBits: event.cheer.bits }),
    ...(event.channel_points_custom_reward_id && { rewardId: event.channel_points_custom_reward_id }),
    ...(event.message_type && event.message_type !== "text" && { messageType: event.message_type }),
    ...(event.source_broadcaster_user_login && { sourceLogin: event.source_broadcaster_user_login }),
    ...(event.source_broadcaster_user_id && { sourceBroadcasterId: event.source_broadcaster_user_id }),
    ...(event.source_message_id && { sourceMessageId: event.source_message_id }),
    isRead: system || isVisible(state, roomId),
  };
}

export function stageTwitchMessage(roomId, account, text, parent) {
  return {
    platform: "twitch",
    chatroom_id: roomId,
    id: `twitch-pending:${crypto.randomUUID()}`,
    created_at: new Date().toISOString(),
    arrival: nextArrival(),
    type: parent ? "reply" : "message",
    content: text,
    sender: {
      id: twitchId(account.id),
      username: account.login,
      displayName: account.login,
      identity: { color: "" },
    },
    fragments: [],
    badges: [],
    reply: parent
      ? {
          parent_message_id: parent.id,
          // Survives the parent's eviction, so a later deletion by its shared source ID still redacts this quote.
          parent_origin: originKey(parent),
          parent_message_body: parent.content,
          parent_user_id: parent.sender.id.slice(PREFIX.length),
          parent_user_login: parent.sender.username,
          parent_user_name: parent.sender.displayName,
        }
      : null,
    isRead: true,
    state: "pending",
  };
}

export function twitchNotice(roomId, content) {
  return {
    platform: "twitch",
    chatroom_id: roomId,
    id: `twitch-notice:${crypto.randomUUID()}`,
    type: "system",
    content,
    sender: { id: null, username: "", displayName: "", identity: { color: "" } },
    fragments: [],
    badges: [],
    reply: null,
    isRead: true,
    created_at: new Date().toISOString(),
    arrival: nextArrival(),
  };
}

const combinedKickId = (state, id) => state.pairs.find((pair) => pair.twitchId === id && pair.combined)?.kickId;
const historyLimit = (state) => state.chatHistorySettings?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH;

// A paused room keeps more rows so the reader's position survives; trimming drops the oldest.
function trimRows(state, id, rows) {
  const limit = historyLimit(state);
  const anchor = combinedKickId(state, id);
  const paused = state.isChatroomPaused?.[id] || (anchor !== undefined && state.isChatroomPaused?.[anchor]);
  return rows.length > limit * (paused ? 2 : 1) ? rows.slice(-Math.floor(limit * (paused ? 1.5 : 1))) : rows;
}

const sentAt = (row) => Date.parse(row.created_at);

/**
 * Inserts history rows (already accepted by moderation) into a room in time order, skipping IDs the room
 * already shows. Each row takes an arrival number between its neighbours in the room's visible timeline,
 * including a combined Kick room, so merged views stay in time order without renumbering live rows.
 * Returns the store patch (null when nothing is new) and how many rows were added.
 */
export function mergeTwitchHistory(state, room, history) {
  const id = room.id;
  const own = state.messages[id] || [];
  const known = new Set(own.map((row) => row.id));
  const fresh = [];
  for (const row of history) {
    if (known.has(row.id) || Number.isNaN(sentAt(row))) continue;
    known.add(row.id);
    fresh.push(row);
  }
  if (!fresh.length) return { patch: null, added: 0 };
  fresh.sort((a, b) => sentAt(a) - sentAt(b));

  const anchor = combinedKickId(state, id);
  const timeline = anchor === undefined ? own : mergeMessages(state.messages[anchor] || [], own);
  // Rows without a usable time (local notices) inherit the time of the row before them.
  let index = 0;
  let carried = -Infinity;
  const slots = fresh.map((row) => {
    const at = sentAt(row);
    while (index < timeline.length) {
      const time = sentAt(timeline[index]);
      const effective = Number.isNaN(time) ? carried : time;
      if (effective > at) break;
      carried = effective;
      index++;
    }
    return index;
  });

  for (let start = 0; start < fresh.length; ) {
    let end = start;
    while (end + 1 < fresh.length && slots[end + 1] === slots[start]) end++;
    const slot = slots[start];
    if (slot === timeline.length) {
      for (let i = start; i <= end; i++) fresh[i].arrival = nextArrival();
    } else {
      const high = timeline[slot].arrival;
      const low = slot > 0 ? timeline[slot - 1].arrival : high - 1;
      const step = (high - low) / (end - start + 2);
      for (let i = start; i <= end; i++) fresh[i].arrival = low + step * (i - start + 1);
    }
    start = end + 1;
  }

  const rows = [];
  let a = 0;
  let b = 0;
  while (a < own.length || b < fresh.length) {
    if (b === fresh.length || (a < own.length && own[a].arrival <= fresh[b].arrival)) rows.push(own[a++]);
    else rows.push(fresh[b++]);
  }
  return { patch: { messages: { ...state.messages, [id]: trimRows(state, id, rows) } }, added: fresh.length };
}

export function appendTwitchMessage(state, room, row, mentionType = null) {
  const id = room.id;
  const limit = historyLimit(state);
  const rows = trimRows(state, id, [...(state.messages[id] || []), row]);
  const patch = { messages: { ...state.messages, [id]: rows } };
  if (mentionType) {
    const mention = {
      platform: "twitch",
      id: `${id}:${row.id}`,
      chatroomId: id,
      chatroomInfo: { slug: room.slug, displayName: room.displayName, streamerUsername: room.username },
      type: mentionType,
      timestamp: row.created_at,
      message: row,
      isRead: row.isRead,
    };
    const mentions = state.mentions[id] || [];
    patch.mentions = {
      ...state.mentions,
      [id]: [...mentions.slice(Math.max(0, mentions.length - limit + 1)), mention],
    };
  }
  return patch;
}

const seenKey = (roomId, messageId) => `${roomId}/${messageId}`;
const originRoom = (row) => (row.sourceBroadcasterId ? twitchId(row.sourceBroadcasterId) : row.chatroom_id);
const originKey = (row) => seenKey(originRoom(row), row.sourceMessageId || row.id);
const time = (timestamp) => Date.parse(timestamp) || 0;

function remember(map, key, value) {
  if (map.get(key) >= value) return;
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_MODERATION_ENTRIES) map.delete(map.keys().next().value);
}

function forTwitchRows(state, visit) {
  for (const [id, rows] of Object.entries(state.messages)) {
    if (isTwitchId(id)) rows.forEach(visit);
  }
  // Mentions can outlive the corresponding timeline row.
  for (const [id, mentions] of Object.entries(state.mentions)) {
    if (isTwitchId(id)) mentions.forEach(({ message }) => visit(message));
  }
}

function editLists(lists, update) {
  let next = lists;
  for (const [id, rows] of Object.entries(lists)) {
    if (!isTwitchId(id)) continue;
    let edited;
    rows.forEach((row, index) => {
      const value = update(row);
      if (value !== row && !edited) edited = rows.slice(0, index);
      if (edited && value) edited.push(value);
    });
    if (edited) {
      if (next === lists) next = { ...lists };
      next[id] = edited;
    }
  }
  return next;
}

const DIM = 1;
const REMOVE = 2;

// Keep moderation markers for late/replayed notifications and send ACKs. Only rows already in the
// timeline may be dimmed; this never admits new copies of cleared messages into scrollback.
// Direct receive-room and shared source IDs are distinct, even for the same shared message.
export function createTwitchModeration(savedMutes = []) {
  const deleted = new Map();
  const cleared = new Map();
  const clearedUsers = new Map();
  // Twitch user id -> the name shown for the mute in Settings.
  const muted = new Map();
  for (const { id, username } of savedMutes) muted.set(twitchId(id), username);

  const userCutoff = (roomId, userId) => clearedUsers.get(seenKey(roomId, userId)) ?? -1;
  const cutoff = (roomId, userId) => Math.max(cleared.get(roomId) ?? -1, userCutoff(roomId, userId));
  const disposition = (row) => {
    const at = time(row.created_at);
    const source = originRoom(row);
    if (muted.has(row.sender.id) || at <= Math.max(cleared.get(row.chatroom_id) ?? -1, cleared.get(source) ?? -1)) {
      return REMOVE;
    }
    const userCleared = row.deleted || at <= Math.max(userCutoff(row.chatroom_id, row.sender.id), userCutoff(source, row.sender.id));
    return Math.max(deleted.get(seenKey(row.chatroom_id, row.id)) ?? 0, deleted.get(originKey(row)) ?? 0, userCleared ? DIM : 0);
  };
  const rememberMessage = (row, rank) => {
    remember(deleted, seenKey(row.chatroom_id, row.id), rank);
    remember(deleted, originKey(row), rank);
  };
  const redact = (row, knownParents, removedIds) => {
    const parent = row.reply;
    if (!parent?.parent_message_id || parent.parent_message_deleted) return row;
    const userId = twitchId(parent.parent_user_id);
    const local = seenKey(row.chatroom_id, parent.parent_message_id);
    const origin = seenKey(originRoom(row), parent.parent_message_id);
    const clearedParent =
      (cutoff(row.chatroom_id, userId) >= 0 || cutoff(originRoom(row), userId) >= 0) &&
      !knownParents?.has(local) &&
      !knownParents?.has(origin);
    if (
      muted.has(userId) ||
      deleted.has(local) ||
      deleted.has(origin) ||
      deleted.has(parent.parent_origin) ||
      removedIds?.has(local) ||
      removedIds?.has(origin) ||
      clearedParent
    ) {
      return { ...row, reply: { ...parent, parent_message_body: "", parent_message_deleted: true } };
    }
    return row;
  };

  const apply = (state) => {
    const affectedOrigins = new Map();
    const removedIds = new Set();
    const knownParents = cleared.size || clearedUsers.size ? new Set() : null;
    // Discover the strongest action on each shared origin before updating any copies.
    forTwitchRows(state, (row) => {
      const rank = disposition(row);
      if (!rank) return;
      const key = originKey(row);
      if (rank > (affectedOrigins.get(key) ?? 0)) affectedOrigins.set(key, rank);
    });
    forTwitchRows(state, (row) => {
      const local = seenKey(row.chatroom_id, row.id);
      const origin = originKey(row);
      const rank = affectedOrigins.get(origin);
      if (rank) {
        removedIds.add(local);
        rememberMessage(row, rank);
      } else if (knownParents) {
        knownParents.add(local);
        knownParents.add(origin);
      }
    });
    const messages = editLists(state.messages, (row) => {
      const rank = affectedOrigins.get(originKey(row));
      if (rank === REMOVE) return null;
      const message = redact(row, knownParents, removedIds);
      return rank === DIM && !message.deleted ? { ...message, deleted: true, isMention: false } : message;
    });
    const mentions = editLists(state.mentions, (mention) => {
      if (affectedOrigins.has(originKey(mention.message))) return null;
      const message = redact(mention.message, knownParents, removedIds);
      return message === mention.message ? mention : { ...mention, message };
    });
    return messages === state.messages && mentions === state.mentions ? state : { messages, mentions };
  };

  return {
    event(state, roomId, { type, event, timestamp }) {
      if (type === "channel.chat.message_delete" && event?.message_id) {
        const key = seenKey(roomId, event.message_id);
        remember(deleted, key, REMOVE);
        if (event.source_broadcaster_user_id && event.source_message_id) {
          remember(deleted, seenKey(twitchId(event.source_broadcaster_user_id), event.source_message_id), REMOVE);
        }
        // If a destination's deletion uses its local ID, find the shared origin before scanning
        // other rooms. Without that association never delete unrelated rooms' messages.
        forTwitchRows(state, (row) => {
          if (seenKey(row.chatroom_id, row.id) === key) rememberMessage(row, REMOVE);
        });
      } else if (type === "channel.chat.clear") {
        remember(cleared, roomId, time(timestamp) || Date.now());
      } else if (type === "channel.chat.clear_user_messages" && event?.target_user_id) {
        remember(clearedUsers, seenKey(roomId, twitchId(event.target_user_id)), time(timestamp) || Date.now());
      } else {
        return state;
      }
      return apply(state);
    },
    isMuted: (userId) => muted.has(userId),
    mute(state, userId, username) {
      if (muted.has(userId)) return state;
      muted.set(userId, username);
      return apply(state);
    },
    // Rows hidden while the user was muted stay hidden: `apply` and `accept` remember them as removed, so a later
    // history replay cannot bring them back. Only messages arriving after the unmute are shown.
    unmute: (userId) => muted.delete(userId),
    mutedUsers: () => Array.from(muted, ([id, username]) => ({ id: id.slice(PREFIX.length), username })),
    accept(state, row) {
      if (disposition(row)) {
        if (muted.has(row.sender.id)) rememberMessage(row, REMOVE);
        return null;
      }
      if (!row.reply) return row;
      const parent = row.reply;
      const userId = twitchId(parent.parent_user_id);
      if (cutoff(row.chatroom_id, userId) < 0 && cutoff(originRoom(row), userId) < 0) return redact(row);
      const parents = new Set();
      forTwitchRows(state, (candidate) => {
        if (candidate.deleted) return;
        if (candidate.id === parent.parent_message_id) parents.add(seenKey(candidate.chatroom_id, candidate.id));
        if ((candidate.sourceMessageId || candidate.id) === parent.parent_message_id) parents.add(originKey(candidate));
      });
      return redact(row, parents);
    },
  };
}
