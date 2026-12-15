import { twitchId } from "../providers/twitchMessages";
import { hidesTwitchCardRow } from "./twitchCardRows";

// Which retained chat rows make up one Twitch reply thread, and what a reply composed in it is addressed to. Pure
// functions of the room's rows: the main window recomputes the thread on every change and the thread window only
// renders the result, so nothing here is stored and a removed message can never come back from an older copy.

export const TWITCH_REPLY_THREAD_ROWS = 100;

// Ids of rows this app stages itself: a send that has not been confirmed yet, and a message AutoMod holds.
const LOCAL_ROW_ID = /^twitch-(?:pending|hold):/;

// A row's id in the room it was sent in. Shared Chat delivers it into other rooms under a receiving ID, and replies
// then name the original ID, so rows are compared by their origin room and original ID. Mirrors providers/twitchMessages.
const originRoom = (row) => (row.sourceBroadcasterId ? twitchId(row.sourceBroadcasterId) : row.chatroom_id);
const originId = (row) => row.sourceMessageId || row.id;

// Whether `id`, as named by `row` (the receiving ID it was staged with or the origin ID an event carries), is `candidate`.
const refersTo = (row, id, candidate) =>
  (candidate.chatroom_id === row.chatroom_id && candidate.id === id) ||
  (originRoom(candidate) === originRoom(row) && originId(candidate) === id);

function refersToMember(row, parentId, members) {
  for (const member of members) {
    if (refersTo(row, parentId, member)) return true;
  }
  return false;
}

const nameOf = (row) => row.sender?.displayName || row.sender?.username || "";

/** Whether a reply may be addressed to this row. Matches what the chat store accepts as a reply parent. */
export const isTwitchReplyTarget = (row) =>
  !row.deleted && row.type !== "system" && (!row.state || row.state === "sent") && !LOCAL_ROW_ID.test(row.id);

/**
 * The thread `anchor` (a received Twitch reply) belongs to: the room, the reply it was opened from, the original
 * message it replies under, and the origin room that message and its replies were sent in. Null for anything else.
 */
export function twitchReplyThreadIdentity(anchor) {
  const reply = anchor?.type === "reply" ? anchor.reply : null;
  const threadId = reply?.thread_message_id || reply?.parent_message_id;
  if (typeof threadId !== "string" || !threadId || typeof anchor.id !== "string" || LOCAL_ROW_ID.test(anchor.id)) return null;
  return { roomId: anchor.chatroom_id, anchorId: anchor.id, threadId, origin: originRoom(anchor) };
}

// A deleted original keeps no body, and a reply's quote of it is already emptied by the chat store.
function snapshotOf(members, { threadId, origin }) {
  let name = "";
  let login = "";
  let body = "";
  let deleted = false;
  for (const row of members) {
    const { reply } = row;
    if (originRoom(row) !== origin) continue;
    if (reply.parent_message_id === threadId) {
      if (reply.parent_message_deleted === true) deleted = true;
      else if (typeof reply.parent_message_body === "string" && reply.parent_message_body) body = reply.parent_message_body;
      name ||= reply.parent_user_name || "";
      login ||= reply.parent_user_login || "";
    }
    if (reply.thread_message_id === threadId) {
      name ||= reply.thread_user_name || "";
      login ||= reply.thread_user_login || "";
    }
  }
  if (deleted) body = "";
  return name || login || body || deleted ? { name: name || login, login, body, deleted } : null;
}

/**
 * The thread of `identity` in the room's rows. `root` is `{ row }` for the retained original message, `{ snapshot }`
 * for one that is gone or hidden as removed (built only from what replies quote of it), or null. `rows` are the
 * thread's other retained rows, oldest first and never including the original. `target` is the message a reply is
 * addressed to: the original when it is retained and repliable, otherwise the reply the thread was opened from.
 * `showRemovals` is the `messageRemovals` visibility: removed rows are hidden instead of dimmed.
 */
export function twitchReplyThread(messages, identity, showRemovals) {
  const { roomId, anchorId, threadId, origin } = identity;
  let original = null;
  let ambiguous = false;
  const replies = [];
  const unresolved = [];
  const members = new Set();

  if (Array.isArray(messages)) {
    for (const row of messages) {
      if (row?.chatroom_id !== roomId || typeof row.id !== "string" || row.id.startsWith("twitch-hold:")) continue;
      if (row.type === "system") continue;
      if (
        !LOCAL_ROW_ID.test(row.id) &&
        ((row.id === threadId) || (originRoom(row) === origin && originId(row) === threadId))
      ) {
        if (!original) original = row;
        else if (original.id !== row.id) ambiguous = true;
      }
      const { reply } = row;
      if (row.type !== "reply" || !reply || typeof reply !== "object") continue;
      replies.push(row);
      if (typeof reply.thread_message_id === "string" && reply.thread_message_id) {
        // A reply with a thread names its thread outright; its parent never pulls it into another one.
        if (originRoom(row) === origin && reply.thread_message_id === threadId) members.add(row);
      } else if (typeof reply.parent_message_id === "string" && reply.parent_message_id) {
        unresolved.push(row);
      }
    }
  }
  const root = original && !ambiguous ? original : null;

  // A reply that has no thread yet (a send of this app) belongs to the thread when it answers the original message
  // or any reply already in it.
  for (let changed = true; changed && unresolved.length; ) {
    changed = false;
    for (let index = unresolved.length - 1; index >= 0; index--) {
      const row = unresolved[index];
      const parentId = row.reply.parent_message_id;
      const joins =
        (root && refersTo(row, parentId, root)) ||
        (originRoom(row) === origin && parentId === threadId) ||
        refersToMember(row, parentId, members);
      if (!joins) continue;
      members.add(row);
      unresolved.splice(index, 1);
      changed = true;
    }
  }

  const rows = replies
    .filter((row) => members.has(row) && row !== root && !hidesTwitchCardRow(row, showRemovals))
    .slice(-TWITCH_REPLY_THREAD_ROWS);

  let rootNode = null;
  if (root) {
    rootNode = hidesTwitchCardRow(root, showRemovals)
      ? { snapshot: { name: nameOf(root), login: root.sender?.username || "", body: "", deleted: true } }
      : { row: root };
  } else {
    const snapshot = snapshotOf(replies.filter((row) => members.has(row)), identity);
    if (snapshot) rootNode = { snapshot };
  }

  let target = null;
  if (rootNode?.row && isTwitchReplyTarget(rootNode.row)) {
    target = { id: rootNode.row.id, kind: "root", name: nameOf(rootNode.row) };
  } else {
    const anchor = rows.find((row) => row.id === anchorId);
    if (anchor && isTwitchReplyTarget(anchor)) target = { id: anchor.id, kind: "anchor", name: nameOf(anchor) };
  }
  return { root: rootNode, rows, target };
}

/** The retained row `thread.target` names, as the chat store expects it for a reply. */
export function twitchReplyThreadTargetRow(thread) {
  const id = thread.target?.id;
  if (!id) return null;
  return thread.root?.row?.id === id ? thread.root.row : (thread.rows.find((row) => row.id === id) ?? null);
}

const sameSnapshot = (a, b) =>
  a === b || (!!a && !!b && a.name === b.name && a.login === b.login && a.body === b.body && a.deleted === b.deleted);

/** Whether two threads would render the same. Rows are compared by identity: the store replaces a row to change it. */
export const sameTwitchReplyThread = (a, b) =>
  a.root?.row === b.root?.row &&
  sameSnapshot(a.root?.snapshot, b.root?.snapshot) &&
  a.target?.id === b.target?.id &&
  a.target?.kind === b.target?.kind &&
  a.target?.name === b.target?.name &&
  a.rows.length === b.rows.length &&
  a.rows.every((row, index) => row === b.rows[index]);
