import useChatStore from "../providers/ChatProvider";
import useCosmeticsStore from "../providers/CosmeticsProvider";
import { isTwitchId, twitchId } from "../providers/twitchMessages";
import { isChatEventVisible } from "./ChatUtils";
import { twitchCardRows } from "./twitchCardRows";

// The Twitch user card: a native user window that lists what this app already holds in memory for one Twitch
// sender in one room. The main window opens it, keeps it current while it shows the same rows, and ends it when its
// account or room goes away. A mute from the card changes only the opener's in-memory Twitch chat filter.

const sameRows = (a, b) => a.length === b.length && a.every((row, index) => row === b[index]);
const isMuted = (users, id) => users.some((user) => twitchId(user.id) === id);

let active = null;

const stop = (session) => {
  if (active === session) active = null;
  session.off();
  session.offClosed();
  session.offMute();
  session.offModerate();
};

/**
 * Opens (or replaces) the card for the sender of `message`. `badges` is the room's native badge map; `settings`
 * decides whether removed messages are shown. Only one card exists at a time, as with the Kick user window.
 */
export function openTwitchUserCard({ message, room, badges, settings, point }) {
  const state = useChatStore.getState();
  const accountId = state.twitchStatus?.account?.id;
  const roomId = message?.chatroom_id;
  const sender = message?.sender;
  if (!accountId || !isTwitchId(roomId) || !isTwitchId(sender?.id) || !state.chatrooms.some((chatroom) => chatroom.id === roomId)) {
    return false;
  }

  const { userDialog } = window.app;
  const showRemovals = isChatEventVisible(settings?.chatrooms?.eventVisibility, "messageRemovals");
  const rows = twitchCardRows(state.messages[roomId], roomId, sender.id, showRemovals);
  const personal = Array.isArray(state.personalEmoteSets) ? state.personalEmoteSets : [];
  const previous = active;
  if (previous) stop(previous);

  const session = {
    id: crypto.randomUUID(),
    accountId: String(accountId),
    roomId,
    status: state.twitchStatus,
    chatrooms: state.chatrooms,
    messages: state.messages[roomId],
    users: state.twitchMutedUsers,
    muted: isMuted(state.twitchMutedUsers, sender.id),
    rows,
  };
  active = session;

  const end = () => {
    stop(session);
    userDialog.invalidate(session.id);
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
    let logs;
    const messages = next.messages[roomId];
    if (messages !== session.messages) {
      session.messages = messages;
      const latest = twitchCardRows(messages, roomId, sender.id, showRemovals);
      if (!sameRows(latest, session.rows)) session.rows = logs = latest;
    }
    if (next.twitchMutedUsers !== session.users) {
      session.users = next.twitchMutedUsers;
      const muted = isMuted(session.users, sender.id);
      if (muted !== session.muted) {
        session.muted = muted;
        userDialog.update(session.id, logs, muted);
        return;
      }
    }
    if (logs) userDialog.update(session.id, logs);
  });
  session.offClosed = userDialog.onClosed((closedId) => {
    if (closedId === session.id) stop(session);
  });
  session.offMute = userDialog.onTwitchMuteRequest(({ sessionId, requestId, muted }) => {
    if (active !== session || sessionId !== session.id) return;
    const current = useChatStore.getState();
    const matches = String(current.twitchStatus?.account?.id ?? "") === session.accountId &&
      sender.id !== twitchId(session.accountId);
    const ok = matches && (muted
      ? current.muteTwitchUser(sender.id, sender.username)
      : current.unmuteTwitchUser(sender.id));
    userDialog.twitchMuteResult(sessionId, requestId, ok);
  });

  session.offModerate = userDialog.onTwitchModerateRequest(async ({ sessionId, requestId, action, duration, reason }) => {
    if (active !== session || sessionId !== session.id) return;
    const current = useChatStore.getState();
    const matches = String(current.twitchStatus?.account?.id ?? "") === session.accountId &&
      sender.id !== twitchId(session.accountId);
    const result = matches
      ? await current.twitchModerate({ roomId, action, userId: sender.id, duration, reason })
      : { ok: false, reason: "account_changed" };
    userDialog.twitchModerateResult(sessionId, requestId, result);
  });

  const failed = () => {
    if (active === session) stop(session);
    // The window still shows the previous card when main refused this one.
    if (previous) userDialog.invalidate(previous.id);
  };
  Promise.resolve(
    userDialog.open({
      platform: "twitch",
      sessionId: session.id,
      chatroomId: roomId,
      accountId: session.accountId,
      room: { username: room?.username, displayName: room?.displayName },
      sender: {
        id: sender.id,
        username: sender.username,
        displayName: sender.displayName,
        identity: { color: sender.identity?.color },
      },
      badges: message.badges,
      badgeMap: badges,
      userStyle: useCosmeticsStore.getState().getPlatformUserStyle(sender.id),
      emoteSets: [...(state.twitchStvEmotes?.[roomId] ?? []), ...personal],
      logs: rows,
      muted: session.muted,
      canModerate: state.canModerateTwitch(roomId),
      cords: point,
    }),
  ).then((opened) => {
    if (opened === false) failed();
  }, failed);
  return true;
}

// Where the Chatters window's cards open, as for its Kick entries.
const CHATTERS_CARD_POINT = [0, 300];

/**
 * Opens the card for a sender listed in the Chatters window, from the latest row that sender has in the room's
 * retained messages. Returns false when the room, the account or any such row is gone.
 */
export function openTwitchChatterCard({ roomId, senderId, settings }) {
  const state = useChatStore.getState();
  const room = state.chatrooms.find((chatroom) => chatroom.id === roomId);
  const rows = state.messages[roomId];
  if (!room || !Array.isArray(rows)) return false;
  for (let index = rows.length - 1; index >= 0; index--) {
    const message = rows[index];
    if (message?.platform !== "twitch" || (message.type !== "message" && message.type !== "reply") ||
        (message.state && message.state !== "sent") || message.sender?.id !== senderId) continue;
    return openTwitchUserCard({
      message,
      room,
      badges: state.twitchBadges?.[roomId],
      settings,
      point: CHATTERS_CARD_POINT,
    });
  }
  return false;
}
