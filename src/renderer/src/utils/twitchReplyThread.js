import useChatStore from "../providers/ChatProvider";
import { isTwitchId } from "../providers/twitchMessages";
import { isChatEventVisible } from "./ChatUtils";
import {
  sameTwitchReplyThread,
  twitchReplyThread,
  twitchReplyThreadIdentity,
  twitchReplyThreadTargetRow,
} from "./twitchReplyThreadRows";

// The Twitch reply thread: the native reply thread window shows the retained rows of one Twitch thread and sends
// replies to it. The main window opens it, keeps it current while it shows the same rows, answers its sends through
// its own chat store, and ends it when its account or room goes away. Nothing is fetched, stored or sent anywhere
// but that window and Twitch's own send.

let active = null;

const stop = (session) => {
  if (active === session) active = null;
  session.off();
  session.offClosed();
  session.offSend();
};

/**
 * Opens (or replaces) the thread `message`, a received Twitch reply, belongs to. `badges` is the room's native
 * badge map; `settings` decides whether removed messages are shown. Only one thread exists at a time, as with the
 * Kick reply thread window. Returns false when the message has no thread to open.
 */
export function openTwitchReplyThread({ message, room, badges, settings }) {
  const state = useChatStore.getState();
  const accountId = state.twitchStatus?.account?.id;
  const identity = twitchReplyThreadIdentity(message);
  if (!accountId || !identity || !isTwitchId(identity.roomId) || !state.chatrooms.some((chatroom) => chatroom.id === identity.roomId)) {
    return false;
  }

  const { replyThreadDialog } = window.app;
  const { roomId } = identity;
  const showRemovals = isChatEventVisible(settings?.chatrooms?.eventVisibility, "messageRemovals");
  const thread = twitchReplyThread(state.messages[roomId], identity, showRemovals);
  const personal = Array.isArray(state.personalEmoteSets) ? state.personalEmoteSets : [];
  const previous = active;
  if (previous) stop(previous);

  const session = {
    id: crypto.randomUUID(),
    accountId: String(accountId),
    status: state.twitchStatus,
    chatrooms: state.chatrooms,
    messages: state.messages[roomId],
    thread,
  };
  active = session;

  const end = () => {
    stop(session);
    replyThreadDialog.twitchInvalidate(session.id);
  };
  // Subscribed before the window exists, so a row that arrives while it opens reaches it as an update.
  session.off = useChatStore.subscribe((next) => {
    if (active !== session) return;
    if (next.twitchStatus !== session.status || next.chatrooms !== session.chatrooms) {
      session.status = next.twitchStatus;
      session.chatrooms = next.chatrooms;
      if (String(next.twitchStatus?.account?.id ?? "") !== session.accountId ||
          !next.chatrooms.some((chatroom) => chatroom.id === roomId)) {
        end();
        return;
      }
    }
    const messages = next.messages[roomId];
    if (messages === session.messages) return;
    session.messages = messages;
    const latest = twitchReplyThread(messages, identity, showRemovals);
    if (sameTwitchReplyThread(latest, session.thread)) return;
    session.thread = latest;
    replyThreadDialog.twitchUpdate(session.id, latest);
  });
  session.offClosed = replyThreadDialog.onTwitchClosed((closedId) => {
    if (closedId === session.id) stop(session);
  });

  // A reply composed in the thread window arrives here by way of main. It goes out only when it still names the
  // thread's current target, and then through the chat store, which owns the account and room checks, the pending
  // row and the outcome, exactly as for a reply composed in the chat.
  session.offSend = replyThreadDialog.onTwitchSendRequest(async (request) => {
    if (active !== session || request?.sessionId !== session.id) return;
    const answer = (result) => replyThreadDialog.twitchSendResult(session.id, request.requestId, result);
    const live = useChatStore.getState();
    if (String(live.twitchStatus?.account?.id ?? "") !== session.accountId ||
        !live.chatrooms.some((chatroom) => chatroom.id === roomId)) {
      answer({ ok: false, reason: "account_changed" });
      return;
    }
    const parent = twitchReplyThreadTargetRow(twitchReplyThread(live.messages[roomId], identity, showRemovals));
    if (!parent || parent.id !== request.targetId) {
      answer({ ok: false, reason: "reply_unavailable" });
      return;
    }
    let result;
    try {
      result = await live.sendTwitch(roomId, request.text, parent);
    } catch {
      result = { ok: false, reason: "network", uncertain: true };
    }
    answer(result);
  });

  const failed = () => {
    if (active === session) stop(session);
    // The window still shows the previous thread when main refused this one.
    if (previous) replyThreadDialog.twitchInvalidate(previous.id);
  };
  Promise.resolve(
    replyThreadDialog.open({
      platform: "twitch",
      sessionId: session.id,
      chatroomId: roomId,
      accountId: session.accountId,
      threadId: identity.threadId,
      anchorId: identity.anchorId,
      room: { username: room?.username, displayName: room?.displayName },
      badgeMap: badges,
      emoteSets: [...(state.twitchStvEmotes?.[roomId] ?? []), ...personal],
      thread,
    }),
  ).then((opened) => {
    if (opened === false) failed();
  }, failed);
  return true;
}
