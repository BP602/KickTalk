import { mergeMessages } from "../../providers/roomViews";
import { isTwitchId } from "../../providers/twitchMessages";
import { isChatEventVisible } from "../../utils/ChatUtils";

// Search window data. A snapshot of the retained rows of one Kick room, one Twitch room, or a combined pair, built
// when the window opens. Nothing here fetches history or keeps a log.

const EMPTY = Object.freeze([]);

export const isTwitchSearchRow = (row) => row?.platform === "twitch" || isTwitchId(row?.chatroom_id);

export const searchRowPlatform = (row) => (isTwitchSearchRow(row) ? "twitch" : "kick");

// Native message ids can repeat across platforms and across rooms (a Twitch shared-chat message arrives in each
// participating room), so a row is identified by platform, room and id together.
export const searchRowKey = (row) => `${searchRowPlatform(row)}:${row?.chatroom_id}:${row?.id ?? row?.tempId ?? row?.arrival}`;

const sameRoom = (left, right) => left != null && right != null && String(left) === String(right);

/**
 * The text rows of the requested rooms that chat itself would still show. Rows of other rooms or platforms, system
 * and event rows, duplicates, and rows the Message removals setting hides are dropped, as in the chat list.
 */
export function filterSearchRows(rows, { kickId = null, twitchId = null }, eventVisibility) {
  if (!rows?.length) return EMPTY;
  const hideRemoved = isChatEventVisible(eventVisibility, "messageRemovals");
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (row?.type !== "message" && row?.type !== "reply") continue;
    if (isTwitchSearchRow(row)) {
      if (!sameRoom(row.chatroom_id, twitchId)) continue;
      if (hideRemoved && row.deleted) continue;
    } else {
      if (!sameRoom(row.chatroom_id, kickId)) continue;
      if (hideRemoved && row.deleted && (row.modAction === "banned" || row.modAction === "ban_temporary")) continue;
    }
    const key = searchRowKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

const text = (value) => (typeof value === "string" ? value.toLowerCase() : "");

/** Case-insensitive match on message text, or on the sender's username, display name or slug. A leading @ is optional. */
export function searchRowsByQuery(rows, query) {
  const needle = (query ?? "").trim().toLowerCase();
  if (!needle) return rows;
  const bare = needle.startsWith("@") ? needle.slice(1) : "";
  return rows.filter((row) => {
    if (text(row.content).includes(needle)) return true;
    const sender = row.sender;
    return [sender?.username, sender?.displayName, sender?.slug].some((name) => {
      const value = text(name);
      return value && (value.includes(needle) || (bare && value.includes(bare)));
    });
  });
}

/**
 * The payload for the search window, or null when the room(s) retain nothing. `kickRoom` and `twitchRoom` are chat
 * rooms from the store; both together are a combined pair, merged chronologically. `styleOf(senderId)` returns a
 * Twitch sender's 7TV cosmetics, resolved here because the window has no cosmetics store.
 */
export function buildSearchData(state, { kickRoom, twitchRoom, settings, allStvEmotes, subscriberBadges, styleOf }) {
  const kickRows = kickRoom ? (state.messages[kickRoom.id] ?? EMPTY) : EMPTY;
  const twitchRows = twitchRoom ? (state.messages[twitchRoom.id] ?? EMPTY) : EMPTY;
  if (!kickRows.length && !twitchRows.length) return null;

  const retained = kickRoom && twitchRoom ? mergeMessages(kickRows, twitchRows) : kickRoom ? kickRows : twitchRows;
  const messages = filterSearchRows(
    retained,
    { kickId: kickRoom?.id, twitchId: twitchRoom?.id },
    settings?.chatrooms?.eventVisibility,
  );

  const data = {
    scope: kickRoom && twitchRoom ? "combined" : twitchRoom ? "twitch" : "kick",
    messages,
    settings,
  };

  if (kickRoom) {
    data.chatroomId = kickRoom.id;
    data.sevenTVEmotes = allStvEmotes;
    data.subscriberBadges = subscriberBadges;
    data.userChatroomInfo = kickRoom.userChatroomInfo;
    data.chatroomSlug = kickRoom.slug;
    data.chatroomName = kickRoom.streamerData?.user?.username;
  }

  if (twitchRoom) {
    const channel = state.twitchStvEmotes?.[twitchRoom.id] ?? EMPTY;
    const personal = Array.isArray(state.personalEmoteSets) ? state.personalEmoteSets : EMPTY;
    const userStyles = {};
    for (const row of messages) {
      const id = row.sender?.id;
      if (!isTwitchSearchRow(row) || !id || id in userStyles) continue;
      const style = styleOf?.(id);
      if (style) userStyles[id] = style;
    }
    data.twitch = {
      room: {
        id: twitchRoom.id,
        username: twitchRoom.username,
        displayName: twitchRoom.displayName,
        slug: twitchRoom.slug,
      },
      badges: state.twitchBadges?.[twitchRoom.id],
      emoteSets: personal.length ? [...channel, ...personal] : channel,
      userStyles,
    };
  }

  return data;
}
