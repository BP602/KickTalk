// Which retained chat rows belong on a Twitch user card. Shared by the main window, which collects them, and the user
// window, which shows them; neither side trusts the other's filtering.

export const TWITCH_CARD_ROWS = 100;

// Ids of rows this app stages itself: a send that has not been confirmed yet, and a message AutoMod holds.
const LOCAL_ROW_ID = /^twitch-(?:pending|hold):/;

/**
 * A sent message of this sender in this room. Pending, failed and uncertain sends, held messages and notices are not
 * the sender's retained chat, and another sender's reply that quotes them is not theirs either. The namespaced IDs
 * keep a Kick user with the same number apart.
 */
export const isTwitchCardRow = (row, roomId, senderId) =>
  row?.platform === "twitch" &&
  row.chatroom_id === roomId &&
  row.sender?.id === senderId &&
  typeof row.id === "string" &&
  !LOCAL_ROW_ID.test(row.id) &&
  (row.type === "message" || row.type === "reply") &&
  (row.state === undefined || row.state === "sent");

/** Whether `messageRemovals` hides a removed row. Hard-removed rows are no longer in the store at all. */
export const hidesTwitchCardRow = (row, showRemovals) => Boolean(showRemovals && row.deleted);

/** The latest retained rows of the sender, oldest first. Returns the given row objects. */
export function twitchCardRows(messages, roomId, senderId, showRemovals) {
  const rows = [];
  if (!Array.isArray(messages) || !senderId) return rows;
  for (let i = messages.length - 1; i >= 0 && rows.length < TWITCH_CARD_ROWS; i--) {
    const row = messages[i];
    if (isTwitchCardRow(row, roomId, senderId) && !hidesTwitchCardRow(row, showRemovals)) rows.push(row);
  }
  return rows.reverse();
}
