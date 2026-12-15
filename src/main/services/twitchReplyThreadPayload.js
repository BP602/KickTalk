// Validation for the Twitch reply thread the main window opens in the native reply thread window. The thread shows
// rows that the opener already holds in memory and sends replies through the opener's own chat store; main never
// fetches, stores or sends them itself. Everything is copied field by field, so a row can neither carry extra data
// into the dialog nor name another platform or room than its session.

import {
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
  replyQuote,
  text,
} from "./twitchUserCardPayload.js";

export const TWITCH_REPLY_THREAD_MAX_ROWS = 100;
export const TWITCH_REPLY_MAX_LENGTH = 500;

const MAX_ID = 128;
const MAX_NAME = 128;
const MAX_REASON = 200;
const STATES = new Set(["pending", "sent", "failed", "uncertain"]);
const TARGET_KINDS = new Set(["root", "anchor"]);
// Rows this app stages itself: a send that has not been confirmed yet, and a message AutoMod holds.
const STAGED = /^twitch-(?:pending|hold):/;

// A chat row of the thread's room, or null. Sends of the signed-in account may still be pending, failed or
// uncertain, so the thread shows what happened to them; held messages and notices never belong to a thread.
function row(value, chatroomId) {
  if (!record(value) || value.platform !== "twitch" || value.chatroom_id !== chatroomId) return null;
  if (value.type !== "message" && value.type !== "reply") return null;
  if (value.state !== undefined && !STATES.has(value.state)) return null;
  if (!record(value.sender) || typeof value.sender.id !== "string" || !ROOM_ID.test(value.sender.id)) return null;
  if (!text(value.id, MAX_ID, 1) || value.id.startsWith("twitch-hold:")) return null;
  if (!text(value.content, MAX_TEXT) || !text(value.created_at, 64, 1)) return null;

  const copy = {
    platform: "twitch",
    chatroom_id: chatroomId,
    id: value.id,
    created_at: value.created_at,
    type: value.type,
    content: value.content,
    sender: {
      id: value.sender.id,
      username: login(value.sender.username),
      displayName: text(value.sender.displayName, MAX_NAME) ? value.sender.displayName : "",
      identity: { color: color(value.sender.identity?.color) },
    },
    fragments: list(value.fragments, MAX_FRAGMENTS, fragment),
    badges: list(value.badges, MAX_BADGES, badge),
    reply: value.type === "reply" ? replyQuote(value.reply) : null,
  };
  if (value.state !== undefined) copy.state = value.state;
  if (value.deleted === true) copy.deleted = true;
  if (count(value.cheerBits, 1_000_000_000)) copy.cheerBits = value.cheerBits;
  if (text(value.rewardId, MAX_ID, 1)) copy.rewardId = value.rewardId;
  if (text(value.rewardTitle, 256, 1)) copy.rewardTitle = value.rewardTitle;
  if (text(value.messageType, 64, 1)) copy.messageType = value.messageType;
  if (login(value.sourceLogin)) copy.sourceLogin = value.sourceLogin;
  if (typeof value.sourceBroadcasterId === "string" && NUMERIC_ID.test(value.sourceBroadcasterId)) {
    copy.sourceBroadcasterId = value.sourceBroadcasterId;
  }
  return copy;
}

// What remains of an original message the chat no longer retains: who wrote it and, unless it was deleted, the
// quote a reply carried. A deleted original never keeps its body.
function snapshot(value) {
  const deleted = value.deleted === true;
  return {
    name: text(value.name, MAX_NAME) ? value.name : "",
    login: login(value.login),
    body: !deleted && text(value.body, MAX_TEXT) ? value.body : "",
    deleted,
  };
}

// `{ row }`, `{ snapshot }` or null for a thread whose original message is unknown; false when malformed.
function root(value, chatroomId) {
  if (value === null) return null;
  if (!record(value)) return false;
  if (record(value.row) && value.snapshot === undefined) {
    const copy = row(value.row, chatroomId);
    return copy ? { row: copy } : false;
  }
  if (record(value.snapshot) && value.row === undefined) return { snapshot: snapshot(value.snapshot) };
  return false;
}

/** Whether a reply may be addressed to this row: sent, not deleted, and not a local placeholder. */
const repliable = (copy) => !copy.deleted && (copy.state === undefined || copy.state === "sent") && !STAGED.test(copy.id);

// The message a reply composed in the thread is addressed to: the original message, or the reply the thread was
// opened from when the original is gone. It must be one of the thread's own repliable rows. False when malformed.
function target(value, rootCopy, rows) {
  if (value === null) return null;
  if (!record(value) || !TARGET_KINDS.has(value.kind) || !text(value.id, MAX_ID, 1)) return false;
  const rootRow = rootCopy?.row;
  const copy = rootRow?.id === value.id ? rootRow : rows.find((candidate) => candidate.id === value.id);
  if (!copy || !repliable(copy) || (value.kind === "root") !== (rootRow?.id === value.id)) return false;
  return { id: value.id, kind: value.kind, name: text(value.name, MAX_NAME) ? value.name : "" };
}

// The thread a window renders: its original message, its replies in order, and the reply target. Null when
// `value` is not a thread of at most the retained amount. Every update replaces the whole thread.
function thread(value, chatroomId) {
  if (!record(value) || !Array.isArray(value.rows) || value.rows.length > TWITCH_REPLY_THREAD_MAX_ROWS) return null;
  const rootCopy = root(value.root, chatroomId);
  if (rootCopy === false) return null;

  const rows = [];
  const seen = new Set(rootCopy?.row ? [rootCopy.row.id] : []);
  for (const item of value.rows) {
    const copy = row(item, chatroomId);
    if (!copy || seen.has(copy.id)) continue;
    seen.add(copy.id);
    rows.push(copy);
  }
  const targetCopy = target(value.target, rootCopy, rows);
  if (targetCopy === false) return null;
  return { root: rootCopy, rows, target: targetCopy };
}

// The session main keeps for an open thread and the data its window renders, or null for anything malformed. The
// account ID stays in main: it only scopes the opener's own subscription. `target` is the one message a send may
// address right now.
export function twitchReplyThreadOpenPayload(value) {
  if (!record(value) || value.platform !== "twitch") return null;
  const { sessionId, chatroomId, accountId, threadId, anchorId, room } = value;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) ||
      typeof chatroomId !== "string" || !ROOM_ID.test(chatroomId) ||
      typeof accountId !== "string" || !NUMERIC_ID.test(accountId) ||
      !text(threadId, MAX_ID, 1) || !text(anchorId, MAX_ID, 1) || STAGED.test(anchorId)) return null;
  if (!record(room) || !login(room.username)) return null;

  const copy = thread(value.thread, chatroomId);
  if (!copy) return null;
  return {
    session: { id: sessionId, accountId, chatroomId, threadId, anchorId, target: copy.target?.id ?? null },
    data: {
      platform: "twitch",
      sessionId,
      chatroomId,
      threadId,
      room: {
        username: room.username,
        displayName: text(room.displayName, MAX_NAME, 1) ? room.displayName : room.username,
      },
      badgeMap: badgeMap(value.badgeMap),
      emoteSets: emoteSets(value.emoteSets),
      thread: copy,
    },
  };
}

/** The thread for an update from the opener of `session`, or null when malformed. */
export function twitchReplyThreadUpdate(value, session) {
  return thread(value, session.chatroomId);
}

function withinMessageLimit(value) {
  let length = 0;
  for (let offset = 0; offset < value.length; offset++) {
    if (++length > TWITCH_REPLY_MAX_LENGTH) return false;
    if (value.codePointAt(offset) > 0xffff) offset++;
  }
  return true;
}

/**
 * A reply composed in the thread window: `{ ok: true, text, targetId }`, or `{ ok: false, reason }` naming why main
 * will not relay it. Only the thread's current target may be addressed.
 */
export function twitchReplyThreadSendRequest(value, session) {
  if (!record(value) || value.sessionId !== session.id || typeof value.text !== "string" || !text(value.targetId, MAX_ID, 1)) {
    return { ok: false, reason: "invalid" };
  }
  // 500 characters are at most 1000 UTF-16 units; anything longer is rejected before it is trimmed or counted.
  if (value.text.length > TWITCH_REPLY_MAX_LENGTH * 2) return { ok: false, reason: "too_long" };
  if (!value.text.trim()) return { ok: false, reason: "empty" };
  if (!withinMessageLimit(value.text)) return { ok: false, reason: "too_long" };
  if (value.targetId !== session.target) return { ok: false, reason: "reply_unavailable" };
  return { ok: true, text: value.text, targetId: value.targetId };
}

const UNCERTAIN = Object.freeze({ ok: false, reason: "network", uncertain: true });

/** What the dialog is told about a send: the opener's answer reduced to its outcome, or an uncertain failure. */
export function twitchReplyThreadSendResult(value) {
  if (!record(value) || typeof value.ok !== "boolean") return UNCERTAIN;
  if (value.ok) return { ok: true, ...(text(value.messageId, MAX_ID, 1) && { messageId: value.messageId }) };
  return {
    ok: false,
    reason: text(value.reason, MAX_REASON, 1) ? value.reason : "",
    ...(value.uncertain === true && { uncertain: true }),
  };
}
