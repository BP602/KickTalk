import useChatStore from "../providers/ChatProvider";
import useCosmeticsStore from "../providers/CosmeticsProvider";
import { isTwitchId } from "../providers/twitchMessages";
import { isChatEventVisible } from "./ChatUtils";
import { twitchCardRows } from "./twitchCardRows";

// The Twitch user card: a native user window that lists what this app already holds in memory for one Twitch
// sender in one room. The main window opens it, keeps it current while it shows the same rows, and ends it when its
// account or room goes away. Nothing is fetched, stored or sent anywhere but that window.

const sameRows = (a, b) => a.length === b.length && a.every((row, index) => row === b[index]);

let active = null;

const stop = (session) => {
  if (active === session) active = null;
  session.off();
  session.offClosed();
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
    const messages = next.messages[roomId];
    if (messages === session.messages) return;
    session.messages = messages;
    const latest = twitchCardRows(messages, roomId, sender.id, showRemovals);
    if (sameRows(latest, session.rows)) return;
    session.rows = latest;
    userDialog.update(session.id, latest);
  });
  session.offClosed = userDialog.onClosed((closedId) => {
    if (closedId === session.id) stop(session);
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
      cords: point,
    }),
  ).then((opened) => {
    if (opened === false) failed();
  }, failed);
  return true;
}
