import { DEFAULT_CHAT_HISTORY_LENGTH } from "../../../../utils/constants.js";
import { mergeMessages, nextArrival } from "./roomViews.js";

const PREFIX = "twitch:";
export const twitchId = (id) => `${PREFIX}${id}`;
export const isTwitchId = (id) => typeof id === "string" && id.startsWith(PREFIX);

const mutedIds = new WeakMap();
const NO_MUTED_IDS = new Set();

// Prefixed Twitch user IDs of an immutable muted-user list, indexed once per list identity.
export function twitchMutedIds(users) {
  if (!Array.isArray(users) || !users.length) return NO_MUTED_IDS;
  let ids = mutedIds.get(users);
  if (!ids) {
    ids = new Set();
    for (const user of users) ids.add(twitchId(user?.id));
    mutedIds.set(users, ids);
  }
  return ids;
}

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

const rowListIndexes = new WeakMap();
const mentionListIndexes = new WeakMap();

const addPosition = (map, key, pos) => {
  const found = map.get(key);
  if (found === undefined) map.set(key, pos);
  else if (typeof found === "number") map.set(key, [found, pos]);
  else found.push(pos);
};

const addRoomPosition = (map, key, pos) => {
  let group = map.get(key);
  if (!group) map.set(key, (group = { positions: [], minAt: undefined }));
  group.positions.push(pos);
};

const forEachPosition = (positions, visit) => {
  if (typeof positions === "number") visit(positions);
  else for (let i = 0; i < positions.length; i++) visit(positions[i]);
};

// Rows arrive as immutable list replacements, so an index keyed by the list itself survives unrelated updates.
function listIndex(entries, isMention) {
  const cache = isMention ? mentionListIndexes : rowListIndexes;
  const cached = cache.get(entries);
  if (cached && cached.length === entries.length) return cached;
  const byLocal = new Map();
  const byOrigin = new Map();
  const bySender = new Map();
  const byChatroom = new Map();
  const byOriginRoom = new Map();
  const deleted = [];
  const replyPositions = [];
  for (let pos = 0; pos < entries.length; pos++) {
    const row = isMention ? entries[pos]?.message : entries[pos];
    if (!row) continue;
    const source = originRoom(row);
    const sender = row.sender?.id;
    const local = seenKey(row.chatroom_id, row.id);
    const origin = source === row.chatroom_id && !row.sourceMessageId
      ? local
      : seenKey(source, row.sourceMessageId || row.id);
    addPosition(byLocal, local, pos);
    addPosition(byOrigin, origin, pos);
    if (sender !== undefined) addPosition(bySender, sender, pos);
    addRoomPosition(byChatroom, row.chatroom_id, pos);
    addRoomPosition(byOriginRoom, source, pos);
    if (row.deleted) deleted.push(pos);
    if (row.reply?.parent_message_id && !row.reply.parent_message_deleted) replyPositions.push(pos);
  }
  const index = { length: entries.length, byLocal, byOrigin, bySender, byChatroom, byOriginRoom, deleted, replyPositions };
  cache.set(entries, index);
  return index;
}

const rowAt = (record, pos) => (record.isMention ? record.entries[pos]?.message : record.entries[pos]);

const roomGroupMinAt = (record, group) => {
  if (group.minAt !== undefined) return group.minAt;
  let min = Infinity;
  for (const pos of group.positions) {
    const at = time(rowAt(record, pos).created_at);
    if (at < min) min = at;
  }
  group.minAt = min;
  return min;
};

function buildListSnapshot(messages, mentions) {
  const records = [];
  const byRoom = new Map();
  const add = (id, entries, isMention) => {
    if (!isTwitchId(id) || !entries?.length) return;
    const record = { id, entries, isMention, index: listIndex(entries, isMention) };
    records.push(record);
    for (const room of record.index.byChatroom.keys()) {
      let found = byRoom.get(room);
      if (found) found.add(record);
      else byRoom.set(room, new Set([record]));
    }
    for (const room of record.index.byOriginRoom.keys()) {
      let found = byRoom.get(room);
      if (found) found.add(record);
      else byRoom.set(room, new Set([record]));
    }
  };
  for (const [id, entries] of Object.entries(messages)) add(id, entries, false);
  // Mentions can outlive the corresponding timeline row.
  for (const [id, entries] of Object.entries(mentions)) add(id, entries, true);
  return { records, byRoom };
}

const DIM = 1;
const REMOVE = 2;
const KNOWN_PARENT = { has: () => true };

// A reply only needs to know whether any live row still holds the parent key. Check the reply's own
// and shared source room backwards first (recent parents are at the end), then the rest of the state.
function hasLiveParent(state, row, parentId) {
  const room = String(row.chatroom_id);
  const origin = String(originRoom(row));
  const matches = (candidate) => {
    if (candidate.deleted) return false;
    if (candidate.id === parentId) {
      const candidateRoom = String(candidate.chatroom_id);
      if (candidateRoom === room || candidateRoom === origin) return true;
    }
    if ((candidate.sourceMessageId || candidate.id) !== parentId) return false;
    const candidateOrigin = originRoom(candidate);
    return (
      candidateOrigin === room ||
      candidateOrigin === origin ||
      String(candidateOrigin) === room ||
      String(candidateOrigin) === origin
    );
  };
  const scanRows = (rows) => {
    for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i])) return true;
    return false;
  };
  const scanMentions = (mentions) => {
    for (let i = mentions.length - 1; i >= 0; i--) {
      const message = mentions[i]?.message;
      if (message && matches(message)) return true;
    }
    return false;
  };
  const scanRoom = (id) => {
    if (!isTwitchId(id)) return false;
    const rows = state.messages[id];
    if (rows?.length && scanRows(rows)) return true;
    const mentions = state.mentions[id];
    return !!mentions?.length && scanMentions(mentions);
  };
  if (scanRoom(row.chatroom_id) || (origin !== room && scanRoom(originRoom(row)))) return true;
  for (const [id, rows] of Object.entries(state.messages)) {
    if (!isTwitchId(id) || id === row.chatroom_id || id === originRoom(row)) continue;
    if (rows?.length && scanRows(rows)) return true;
  }
  // Mentions can outlive the corresponding timeline row.
  for (const [id, mentions] of Object.entries(state.mentions)) {
    if (!isTwitchId(id) || id === row.chatroom_id || id === originRoom(row)) continue;
    if (mentions?.length && scanMentions(mentions)) return true;
  }
  return false;
}

// Keep moderation markers for late/replayed notifications and send ACKs. Only rows already in the
// timeline may be dimmed; this never admits new copies of cleared messages into scrollback.
// Direct receive-room and shared source IDs are distinct, even for the same shared message.
export function createTwitchModeration(savedMutes = []) {
  const deleted = new Map();
  const deletedRooms = new Map();
  const cleared = new Map();
  const clearedUsers = new Map();
  // Twitch user id -> the name shown for the mute in Settings.
  const muted = new Map();
  for (const { id, username } of savedMutes) muted.set(twitchId(id), username);

  const rememberDeleted = (key, value, room) => {
    if (deleted.get(key) >= value) return;
    deleted.delete(key);
    deleted.set(key, value);
    deletedRooms.delete(key);
    deletedRooms.set(key, room);
    if (deleted.size > MAX_MODERATION_ENTRIES) {
      const oldest = deleted.keys().next().value;
      deleted.delete(oldest);
      deletedRooms.delete(oldest);
    }
  };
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
    const source = originRoom(row);
    rememberDeleted(seenKey(row.chatroom_id, row.id), rank, row.chatroom_id);
    rememberDeleted(seenKey(source, row.sourceMessageId || row.id), rank, source);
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

  let lastMessages;
  let lastMentions;
  let lastSnapshot;
  const snapshotFor = (state) => {
    if (state.messages === lastMessages && state.mentions === lastMentions && lastSnapshot) return lastSnapshot;
    lastMessages = state.messages;
    lastMentions = state.mentions;
    lastSnapshot = buildListSnapshot(state.messages, state.mentions);
    return lastSnapshot;
  };

  const apply = (state, providedSnapshot) => {
    const { records, byRoom } = providedSnapshot || snapshotFor(state);
    const candidates = new Map();
    const addCandidate = (record, positions) => {
      let found = candidates.get(record);
      if (!found) candidates.set(record, (found = new Set()));
      if (typeof positions === "number") found.add(positions);
      else for (const pos of positions) found.add(pos);
    };
    const addCandidateAt = (record, pos) => {
      let found = candidates.get(record);
      if (!found) candidates.set(record, (found = new Set()));
      found.add(pos);
    };

    for (const userId of muted.keys()) {
      for (const record of records) {
        const positions = record.index.bySender.get(userId);
        if (positions !== undefined) addCandidate(record, positions);
      }
    }
    for (const [room, cutoffTime] of cleared) {
      const roomRecords = byRoom.get(room);
      if (!roomRecords) continue;
      for (const record of roomRecords) {
        for (const group of [record.index.byChatroom.get(room), record.index.byOriginRoom.get(room)]) {
          if (group && roomGroupMinAt(record, group) <= cutoffTime) addCandidate(record, group.positions);
        }
      }
    }
    for (const key of clearedUsers.keys()) {
      const slash = key.lastIndexOf("/");
      if (slash < 0) continue;
      const room = key.slice(0, slash);
      const userId = key.slice(slash + 1);
      const roomRecords = byRoom.get(room);
      if (!roomRecords) continue;
      for (const record of roomRecords) {
        const positions = record.index.bySender.get(userId);
        if (positions === undefined) continue;
        forEachPosition(positions, (pos) => {
          const row = rowAt(record, pos);
          if (row.chatroom_id === room || originRoom(row) === room) addCandidateAt(record, pos);
        });
      }
    }
    for (const key of deleted.keys()) {
      const room = deletedRooms.get(key);
      const roomRecords = room === undefined ? records : byRoom.get(room);
      if (!roomRecords) continue;
      for (const record of roomRecords) {
        const local = record.index.byLocal.get(key);
        if (local !== undefined) addCandidate(record, local);
        const origin = record.index.byOrigin.get(key);
        if (origin !== undefined) addCandidate(record, origin);
      }
    }
    for (const record of records) {
      if (record.index.deleted.length) addCandidate(record, record.index.deleted);
    }

    // Discover the strongest action on each shared origin before updating any copies.
    const affectedOrigins = new Map();
    const originsByRoom = new Map();
    for (const [record, positions] of candidates) {
      for (const pos of positions) {
        const row = rowAt(record, pos);
        const rank = disposition(row);
        if (!rank) continue;
        const room = originRoom(row);
        const key = seenKey(room, row.sourceMessageId || row.id);
        if (rank > (affectedOrigins.get(key) ?? 0)) affectedOrigins.set(key, rank);
        let origins = originsByRoom.get(room);
        if (!origins) originsByRoom.set(room, (origins = new Set()));
        origins.add(key);
      }
    }

    const affectedPositions = new Map();
    for (const [room, origins] of originsByRoom) {
      const roomRecords = byRoom.get(room);
      if (!roomRecords) continue;
      for (const record of roomRecords) {
        const group = record.index.byOriginRoom.get(room);
        if (!group) continue;
        let found = affectedPositions.get(record);
        if (origins.size <= group.positions.length) {
          for (const origin of origins) {
            const positions = record.index.byOrigin.get(origin);
            if (positions === undefined) continue;
            if (!found) affectedPositions.set(record, (found = new Set()));
            forEachPosition(positions, (pos) => found.add(pos));
          }
        } else {
          if (!found) affectedPositions.set(record, (found = new Set()));
          for (const pos of group.positions) {
            const row = rowAt(record, pos);
            if (origins.has(seenKey(room, row.sourceMessageId || row.id))) found.add(pos);
          }
        }
      }
    }

    const removedIds = new Set();
    for (const record of records) {
      const positions = affectedPositions.get(record);
      if (!positions) continue;
      for (const pos of [...positions].sort((a, b) => a - b)) {
        const row = rowAt(record, pos);
        const room = originRoom(row);
        const rank = affectedOrigins.get(seenKey(room, row.sourceMessageId || row.id));
        if (!rank) continue;
        removedIds.add(seenKey(row.chatroom_id, row.id));
        rememberMessage(row, rank);
      }
    }

    const knownCache = new Map();
    const knownParents = cleared.size || clearedUsers.size
      ? {
          has(key) {
            const cached = knownCache.get(key);
            if (cached !== undefined) return cached;
            let known = !affectedOrigins.has(key) && records.some((record) => record.index.byOrigin.has(key));
            if (!known) {
              for (const record of records) {
                const positions = record.index.byLocal.get(key);
                if (positions === undefined) continue;
                forEachPosition(positions, (pos) => {
                  if (known) return;
                  const row = rowAt(record, pos);
                  const source = originRoom(row);
                  if (!affectedOrigins.has(seenKey(source, row.sourceMessageId || row.id))) known = true;
                });
                if (known) break;
              }
            }
            knownCache.set(key, known);
            return known;
          },
        }
      : null;

    const changedLists = new Map();
    for (const record of records) {
      const affected = affectedPositions.get(record);
      const replies = record.index.replyPositions;
      if (!affected?.size && !replies.length) continue;
      const changes = new Map();
      if (record.isMention) {
        if (affected) for (const pos of affected) changes.set(pos, null);
        for (const pos of replies) {
          if (affected?.has(pos)) continue;
          const mention = record.entries[pos];
          const message = redact(mention.message, knownParents, removedIds);
          if (message !== mention.message) changes.set(pos, { ...mention, message });
        }
      } else {
        if (affected) {
          for (const pos of affected) {
            const row = record.entries[pos];
            const room = originRoom(row);
            const rank = affectedOrigins.get(seenKey(room, row.sourceMessageId || row.id));
            if (rank === REMOVE) {
              changes.set(pos, null);
              continue;
            }
            let message = redact(row, knownParents, removedIds);
            if (rank === DIM && !message.deleted) message = { ...message, deleted: true, isMention: false };
            if (message !== row) changes.set(pos, message);
          }
        }
        for (const pos of replies) {
          if (affected?.has(pos)) continue;
          const row = record.entries[pos];
          const message = redact(row, knownParents, removedIds);
          if (message !== row) changes.set(pos, message);
        }
      }
      if (changes.size) changedLists.set(record, changes);
    }
    if (!changedLists.size) return state;

    let messages = state.messages;
    let mentions = state.mentions;
    for (const [record, changes] of changedLists) {
      const next = [];
      for (let pos = 0; pos < record.entries.length; pos++) {
        if (changes.has(pos)) {
          const value = changes.get(pos);
          if (value) next.push(value);
        } else next.push(record.entries[pos]);
      }
      if (record.isMention) {
        if (mentions === state.mentions) mentions = { ...mentions };
        mentions[record.id] = next;
      } else {
        if (messages === state.messages) messages = { ...messages };
        messages[record.id] = next;
      }
    }
    return { messages, mentions };
  };

  return {
    event(state, roomId, { type, event, timestamp }) {
      if (type === "channel.chat.message_delete" && event?.message_id) {
        const key = seenKey(roomId, event.message_id);
        rememberDeleted(key, REMOVE, roomId);
        if (event.source_broadcaster_user_id && event.source_message_id) {
          const sourceRoom = twitchId(event.source_broadcaster_user_id);
          rememberDeleted(seenKey(sourceRoom, event.source_message_id), REMOVE, sourceRoom);
        }
        // If a destination's deletion uses its local ID, find the shared origin before scanning
        // other rooms. Without that association never delete unrelated rooms' messages.
        const snapshot = snapshotFor(state);
        for (const record of snapshot.records) {
          const positions = record.index.byLocal.get(key);
          if (positions === undefined) continue;
          forEachPosition(positions, (pos) => rememberMessage(rowAt(record, pos), REMOVE));
        }
        return apply(state, snapshot);
      }
      if (type === "channel.chat.clear") {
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
      return redact(row, hasLiveParent(state, row, parent.parent_message_id) ? KNOWN_PARENT : null);
    },
  };
}
