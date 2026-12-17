// Validation for the Twitch user card the main window opens in the native user window. The card shows rows that
// the opener already holds in memory; main never fetches or stores them. Everything is copied field by field, so a
// row can neither carry extra data into the dialog nor name another platform, room or sender than its session.

import { twitchGifUrl } from "../../../utils/twitchChatGif.js";

const record = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const text = (value, max, min = 0) => typeof value === "string" && value.length >= min && value.length <= max;
const count = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const finite = (value) => typeof value === "number" && Number.isFinite(value);

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ROOM_ID = /^twitch:\d{1,32}$/;
const NUMERIC_ID = /^\d{1,32}$/;
const LOGIN = /^[A-Za-z0-9_]{1,25}$/;
const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const EMOTE_ID = /^[\w-]{1,64}$/;
const BADGE_KEY = /^[^/]{1,64}\/[^/]{1,64}$/;

export const TWITCH_USER_CARD_MAX_ROWS = 100;
const MAX_FRAGMENTS = 500;
const MAX_BADGES = 50;
const MAX_BADGE_MAP = 2_000;
const MAX_EMOTE_SETS = 16;
const MAX_EMOTES = 30_000;
const MAX_TEXT = 2_000;

const httpsUrl = (value, max = 500) => {
  if (!text(value, max, 1)) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
};

const login = (value) => (typeof value === "string" && LOGIN.test(value) ? value : "");
const color = (value) => (typeof value === "string" && COLOR.test(value) ? value : "");

function fragment(value) {
  if (!record(value) || !text(value.type, 32, 1)) return null;
  const copy = { type: value.type, text: text(value.text, MAX_TEXT) ? value.text : "" };
  if (record(value.emote) && typeof value.emote.id === "string" && EMOTE_ID.test(value.emote.id)) {
    copy.emote = { id: value.emote.id };
  }
  if (value.type === "gif") {
    const url = twitchGifUrl(value.gif?.url);
    if (url) copy.gif = { url };
  }
  return copy;
}

function badge(value) {
  return record(value) && text(value.set_id, 64, 1) && text(value.id, 64, 1)
    ? { set_id: value.set_id, id: value.id }
    : null;
}

function list(value, max, convert) {
  if (!Array.isArray(value)) return [];
  const copies = [];
  for (const item of value.slice(0, max)) {
    const copy = convert(item);
    if (copy) copies.push(copy);
  }
  return copies;
}

function reply(value) {
  if (!record(value)) return null;
  const deleted = value.parent_message_deleted === true;
  const copy = {
    parent_message_body: !deleted && text(value.parent_message_body, MAX_TEXT) ? value.parent_message_body : "",
    parent_user_name: text(value.parent_user_name, 128) ? value.parent_user_name : "",
    parent_user_login: login(value.parent_user_login),
  };
  if (text(value.parent_message_id, 128, 1)) copy.parent_message_id = value.parent_message_id;
  if (typeof value.parent_user_id === "string" && NUMERIC_ID.test(value.parent_user_id)) {
    copy.parent_user_id = value.parent_user_id;
  }
  if (deleted) copy.parent_message_deleted = true;
  return copy;
}

// A sent chat row of the card's sender in the card's room, or null. Pending, failed and uncertain sends, held
// messages and notices never belong to the card, and neither does anything another platform or room produced.
function row(value, session) {
  if (!record(value) || value.platform !== "twitch" || value.chatroom_id !== session.chatroomId) return null;
  if (value.type !== "message" && value.type !== "reply") return null;
  if (value.state !== undefined && value.state !== "sent") return null;
  if (!record(value.sender) || value.sender.id !== session.senderId) return null;
  if (!text(value.id, 128, 1) || value.id.startsWith("twitch-pending:") || value.id.startsWith("twitch-hold:")) return null;
  if (!text(value.content, MAX_TEXT) || !text(value.created_at, 64, 1)) return null;

  const copy = {
    platform: "twitch",
    chatroom_id: session.chatroomId,
    id: value.id,
    created_at: value.created_at,
    type: value.type,
    content: value.content,
    sender: {
      id: session.senderId,
      username: login(value.sender.username),
      displayName: text(value.sender.displayName, 128) ? value.sender.displayName : "",
      identity: { color: color(value.sender.identity?.color) },
    },
    fragments: list(value.fragments, MAX_FRAGMENTS, fragment),
    badges: list(value.badges, MAX_BADGES, badge),
    reply: value.type === "reply" ? reply(value.reply) : null,
  };
  if (value.deleted === true) copy.deleted = true;
  if (count(value.cheerBits, 1_000_000_000)) copy.cheerBits = value.cheerBits;
  if (text(value.rewardId, 128, 1)) copy.rewardId = value.rewardId;
  if (text(value.rewardTitle, 256, 1)) copy.rewardTitle = value.rewardTitle;
  if (text(value.messageType, 64, 1)) copy.messageType = value.messageType;
  if (login(value.sourceLogin)) copy.sourceLogin = value.sourceLogin;
  if (typeof value.sourceBroadcasterId === "string" && NUMERIC_ID.test(value.sourceBroadcasterId)) {
    copy.sourceBroadcasterId = value.sourceBroadcasterId;
  }
  return copy;
}

// The most recent rows for the session, in order. Null when `value` is not a list of at most the retained amount.
export function twitchUserCardLogs(value, session) {
  if (!Array.isArray(value) || value.length > TWITCH_USER_CARD_MAX_ROWS) return null;
  const rows = [];
  const seen = new Set();
  for (const item of value) {
    const copy = row(item, session);
    if (!copy || seen.has(copy.id)) continue;
    seen.add(copy.id);
    rows.push(copy);
  }
  return rows;
}

function badgeMap(value) {
  const map = {};
  if (!record(value)) return map;
  let kept = 0;
  for (const key of Object.keys(value)) {
    if (kept >= MAX_BADGE_MAP) break;
    const url = BADGE_KEY.test(key) ? httpsUrl(value[key]) : null;
    if (!url) continue;
    map[key] = url;
    kept++;
  }
  return map;
}

function emote(value) {
  if (!record(value) || !text(value.id, 64, 1) || !text(value.name, 100, 1)) return null;
  const copy = { id: value.id, name: value.name, flags: Number.isSafeInteger(value.flags) ? value.flags : 0 };
  if (record(value.file)) {
    const { name, static_name, width, height } = value.file;
    copy.file = {
      ...(text(name, 64, 1) && { name }),
      ...(text(static_name, 64, 1) && { static_name }),
      ...(finite(width) && width > 0 && width <= 4096 && { width }),
      ...(finite(height) && height > 0 && height <= 4096 && { height }),
    };
  }
  if (text(value.alias, 100, 1)) copy.alias = value.alias;
  if (record(value.owner) && text(value.owner.username, 64, 1)) copy.owner = { username: value.owner.username };
  if (finite(value.added_timestamp) || text(value.added_timestamp, 64, 1)) copy.added_timestamp = value.added_timestamp;
  return copy;
}

function emoteSets(value) {
  if (!Array.isArray(value)) return [];
  const sets = [];
  let remaining = MAX_EMOTES;
  for (const set of value.slice(0, MAX_EMOTE_SETS)) {
    if (!record(set) || !Array.isArray(set.emotes) || remaining <= 0) continue;
    const emotes = list(set.emotes, remaining, emote);
    remaining -= emotes.length;
    if (emotes.length) sets.push({ emotes });
  }
  return sets;
}

function userStyle(value) {
  if (!record(value)) return null;
  const style = {};
  const { badge: stvBadge, paint } = value;
  if (record(stvBadge) && text(stvBadge.id, 128, 1) && httpsUrl(stvBadge.url)) {
    style.badge = { id: stvBadge.id, title: text(stvBadge.title, 256) ? stvBadge.title : "", url: stvBadge.url };
  }
  if (record(paint) && text(paint.id, 128, 1) && text(paint.backgroundImage, 4_000, 1)) {
    style.paint = {
      id: paint.id,
      backgroundImage: paint.backgroundImage,
      shadows: text(paint.shadows, 1_000, 1) ? paint.shadows : null,
    };
  }
  return style.badge || style.paint ? style : null;
}

// The reply thread window validates the same fragments, badges, badge map and emote sets, and the same reply quote.
export {
  MAX_BADGES,
  MAX_FRAGMENTS,
  MAX_TEXT,
  NUMERIC_ID,
  ROOM_ID,
  SESSION_ID,
  badge,
  badgeMap,
  color,
  count,
  emoteSets,
  fragment,
  list,
  login,
  record,
  reply as replyQuote,
  text,
};

// The session main keeps for an open card and the data its window renders, or null for anything malformed. The
// account ID stays in main: it only scopes the opener's own subscription.
export function twitchUserCardOpenPayload(value) {
  if (!record(value) || value.platform !== "twitch") return null;
  const { sessionId, chatroomId, accountId, room, sender, cords } = value;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) ||
      typeof chatroomId !== "string" || !ROOM_ID.test(chatroomId) ||
      typeof accountId !== "string" || !NUMERIC_ID.test(accountId)) return null;
  if (!record(room) || !login(room.username) || !record(sender) || typeof sender.id !== "string" ||
      !ROOM_ID.test(sender.id) || !login(sender.username)) return null;
  if (!Array.isArray(cords) || cords.length !== 2 || !finite(cords[0]) || !finite(cords[1])) return null;

  const session = { id: sessionId, accountId, chatroomId, senderId: sender.id };
  const logs = twitchUserCardLogs(value.logs, session);
  if (!logs) return null;
  return {
    session,
    data: {
      platform: "twitch",
      sessionId,
      chatroomId,
      room: {
        username: room.username,
        displayName: text(room.displayName, 128, 1) ? room.displayName : room.username,
      },
      sender: {
        id: sender.id,
        username: sender.username,
        displayName: text(sender.displayName, 128, 1) ? sender.displayName : sender.username,
        identity: { color: color(sender.identity?.color) },
      },
      badges: list(value.badges, MAX_BADGES, badge),
      badgeMap: badgeMap(value.badgeMap),
      userStyle: userStyle(value.userStyle),
      emoteSets: emoteSets(value.emoteSets),
      logs,
      canMute: sender.id !== `twitch:${accountId}`,
      canModerate: value.canModerate === true && sender.id !== `twitch:${accountId}`,
      muted: value.muted === true,
      cords,
    },
  };
}
