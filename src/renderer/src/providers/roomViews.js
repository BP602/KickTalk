import { ROOM_LIMITS, roomLimit } from "../../../../utils/constants.js";

const PAIRS_STORAGE_KEY = "chatroomPairs";
// The composer platform last chosen for a Kick and Twitch channel pair. It outlives the pair, so closing a tab
// and adding the same channels again sends where the user last did. Kick is the default; only Twitch is stored.
const TARGETS_STORAGE_KEY = "composerTargets";
const MAX_REMEMBERED_TARGETS = 500;
const targetKey = (kickId, twitchId) => `kick:${kickId}|${twitchId}`;

function readTargets() {
  try {
    const saved = JSON.parse(localStorage.getItem(TARGETS_STORAGE_KEY));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

const rememberedTarget = (kickId, twitchId) => (readTargets()[targetKey(kickId, twitchId)] === "twitch" ? "twitch" : "kick");

function rememberTarget(kickId, twitchId, target) {
  const targets = readTargets();
  const key = targetKey(kickId, twitchId);
  // Re-inserting keeps the newest choice last, so the oldest are dropped first.
  delete targets[key];
  if (target === "twitch") targets[key] = "twitch";
  const keys = Object.keys(targets);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_TARGETS))) delete targets[stale];
  localStorage.setItem(TARGETS_STORAGE_KEY, JSON.stringify(targets));
}

// Which platforms of a pair are live: "kick", "twitch", "both" or "none".
export const liveKey = (kickLive, twitchLive) =>
  kickLive ? (twitchLive ? "both" : "kick") : twitchLive ? "twitch" : "none";

/**
 * Where a pair's composer sends. A stream live on only one platform sends there; live on both or neither, the pair's
 * remembered choice applies. A switch the user made under the current live state (`manualLive`) wins until it changes.
 */
export function pairTarget(pair, live) {
  if ((live === "kick" || live === "twitch") && pair.manualLive !== live) return live;
  return pair.target === "twitch" ? "twitch" : "kick";
}

let arrival = 0;
export const nextArrival = () => ++arrival;

// Kick can prepend history or order rows by server time. Do not assume its
// native list is already in arrival order, and never reorder the source lists.
const inArrivalOrder = (rows) => rows.every((row, i) => i === 0 || rows[i - 1].arrival <= row.arrival);

export function mergeMessages(kickRows, twitchRows) {
  if (!twitchRows.length && inArrivalOrder(kickRows)) return kickRows;
  if (!kickRows.length && inArrivalOrder(twitchRows)) return twitchRows;
  return kickRows.concat(twitchRows).sort((a, b) => a.arrival - b.arrival);
}

export function roomWithKey(room) {
  const platform = room.platform === "twitch" ? "twitch" : "kick";
  const nativeId = platform === "twitch" ? room.broadcasterId : Number(room.id);
  const key = `${platform}:${nativeId}`;
  const id = platform === "twitch" ? key : nativeId;
  return room.platform === platform && room.key === key && room.id === id ? room : { ...room, platform, key, id };
}

function readSavedPairs(chatrooms) {
  let entries;
  try {
    entries = JSON.parse(localStorage.getItem(PAIRS_STORAGE_KEY));
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];

  const pairs = [];
  for (const saved of entries) {
    const kick = chatrooms.find((room) => room.platform === "kick" && room.key === saved?.kickKey);
    const twitch = chatrooms.find((room) => room.platform === "twitch" && room.key === saved?.twitchKey);
    if (!kick || !twitch || pairs.some((pair) => pair.kickId === kick.id || pair.twitchId === twitch.id)) continue;
    pairs.push({
      kickId: kick.id,
      twitchId: twitch.id,
      combined: saved.combined === true,
      target: saved.target === "twitch" ? "twitch" : "kick",
      ...(saved.avatarPlatform === "twitch" && { avatarPlatform: "twitch" }),
    });
  }
  return pairs;
}

export function saveRoomPairs({ pairs }) {
  localStorage.setItem(
    PAIRS_STORAGE_KEY,
    JSON.stringify(
      pairs.map((pair) => ({
        kickKey: `kick:${pair.kickId}`,
        twitchKey: pair.twitchId,
        combined: pair.combined,
        target: pair.target,
        avatarPlatform: pair.avatarPlatform,
      })),
    ),
  );
}

export const visibleRoomId = (id, pairs) => pairs.find((pair) => pair.combined && pair.twitchId === id)?.kickId ?? id;

function pairChanges(state, kickId, twitchId, combined) {
  const previous = state.pairs.find((pair) => pair.kickId === kickId && pair.twitchId === twitchId);
  if (previous?.combined === combined) return null;

  const pair = previous
    ? { ...previous, combined }
    : { kickId, twitchId, combined, target: rememberedTarget(kickId, twitchId) };
  // Each room has at most one partner. Send target and avatar preference belong to the exact pair.
  const pairs = previous
    ? state.pairs.map((entry) => (entry === previous ? pair : entry))
    : [...state.pairs.filter((entry) => entry.kickId !== kickId && entry.twitchId !== twitchId), pair];
  const changes = { pairs };
  if (!combined) return changes;

  const splits = state.splitPaneChatrooms;
  const childIsSplit = splits.includes(twitchId);
  if (state.currentChatroomId === twitchId) {
    changes.currentChatroomId = kickId;
    if (childIsSplit || splits.includes(kickId)) {
      changes.splitPaneChatrooms = splits.filter((id) => id !== kickId && id !== twitchId);
    }
  } else if (childIsSplit) {
    changes.splitPaneChatrooms =
      state.currentChatroomId === kickId || splits.includes(kickId)
        ? splits.filter((id) => id !== twitchId)
        : splits.map((id) => (id === twitchId ? kickId : id));
  }
  return changes;
}

// Limits count rooms per platform, so a combined pair uses one Kick and one Twitch slot. Lowering a
// limit never closes open rooms; it only blocks adding more on that platform.
export function roomLimitError({ chatrooms, roomLimits }, platform) {
  const limit = roomLimits[platform];
  const open = chatrooms.filter((room) => (room.platform === "twitch") === (platform === "twitch")).length;
  if (open < limit) return null;
  const name = platform === "twitch" ? "Twitch" : "Kick";
  return { error: "LIMIT_REACHED", message: `${name} chatroom limit reached (${limit}). Change it in Settings → Performance.` };
}

export function createRoomViews(set, get, initialRooms = []) {
  return {
    pairs: readSavedPairs(initialRooms),
    roomLimits: { kick: ROOM_LIMITS.kick.fallback, twitch: ROOM_LIMITS.twitch.fallback },

    setRoomLimits(chatroomSettings) {
      const kick = roomLimit(chatroomSettings, "kick");
      const twitch = roomLimit(chatroomSettings, "twitch");
      const current = get().roomLimits;
      if (current.kick !== kick || current.twitch !== twitch) set({ roomLimits: { kick, twitch } });
    },

    setPair(kickId, twitchId, combined = true) {
      const state = get();
      if (
        !state.chatrooms.some((room) => room.platform === "kick" && room.id === kickId) ||
        !state.chatrooms.some((room) => room.platform === "twitch" && room.id === twitchId)
      )
        return;
      const changes = pairChanges(state, kickId, twitchId, combined);
      if (!changes) return;
      set(changes);
      saveRoomPairs(get());
    },

    // `live` is the live state (see liveKey) the user switched under. Only a one-platform state needs remembering, as
    // it alone overrides the choice; it is kept in memory, not saved.
    setPairTarget(kickId, target, live) {
      if (target !== "kick" && target !== "twitch") return;
      const manualLive = live === "kick" || live === "twitch" ? live : undefined;
      const { pairs } = get();
      const previous = pairs.find((pair) => pair.kickId === kickId);
      if (!previous || (previous.target === target && previous.manualLive === manualLive)) return;
      const { manualLive: _manualLive, ...pair } = previous;
      if (manualLive) pair.manualLive = manualLive;
      pair.target = target;
      set({ pairs: pairs.map((entry) => (entry === previous ? pair : entry)) });
      if (previous.target === target) return;
      saveRoomPairs(get());
      rememberTarget(previous.kickId, previous.twitchId, target);
    },

    setPairAvatar(kickId, twitchId, platform) {
      if (platform !== "kick" && platform !== "twitch") return;
      const { pairs } = get();
      const previous = pairs.find((pair) => pair.kickId === kickId && pair.twitchId === twitchId && pair.combined);
      if (!previous || (previous.avatarPlatform ?? "kick") === platform) return;
      // Kick is the default; store only the override.
      const { avatarPlatform: _avatarPlatform, ...pair } = previous;
      if (platform === "twitch") pair.avatarPlatform = "twitch";
      set({ pairs: pairs.map((entry) => (entry === previous ? pair : entry)) });
      saveRoomPairs(get());
    },

    addRooms({ kick, twitch, combined = true }) {
      const kickId = kick == null ? null : Number(kick.chatroom?.id);
      const twitchId = twitch == null ? null : `twitch:${twitch.id}`;
      if (
        (kickId == null && twitchId == null) ||
        (kick != null && (!Number.isSafeInteger(kickId) || kickId <= 0 || !kick.user?.username)) ||
        (twitch != null && (!twitch.id || !twitch.login))
      ) {
        return { error: true, message: "Select a valid chatroom" };
      }

      const state = get();
      const freshKick = kickId != null && !state.chatrooms.some((room) => room.id === kickId);
      const freshTwitch = twitchId != null && !state.chatrooms.some((room) => room.id === twitchId);
      const additions = Number(freshKick) + Number(freshTwitch);
      const full = (freshKick && roomLimitError(state, "kick")) || (freshTwitch && roomLimitError(state, "twitch"));
      if (full) return full;

      const changes = kickId != null && twitchId != null ? pairChanges(state, kickId, twitchId, combined) : null;
      let addedKick;
      if (additions) {
        const chatrooms = [...state.chatrooms];
        let order = chatrooms.reduce((last, room) => Math.max(last, room.order ?? 0), -1) + 1;
        if (freshKick) {
          addedKick = roomWithKey({
            id: kickId,
            username: kick.user.username,
            displayName: kick.user.username,
            slug: kick.slug,
            streamerData: kick,
            channel7TVEmotes: [],
            order: order++,
          });
          chatrooms.push(addedKick);
        }
        if (freshTwitch) {
          chatrooms.push(
            roomWithKey({
              platform: "twitch",
              broadcasterId: String(twitch.id),
              username: twitch.login,
              displayName: twitch.displayName || twitch.login,
              customDisplayName: false,
              slug: twitch.login,
              avatar: twitch.avatar,
              title: twitch.title,
              viewers: twitch.viewers,
              live: twitch.live,
              order,
            }),
          );
        }
        set({ chatrooms, ...changes });
      } else if (changes) {
        set(changes);
      }
      if (changes) saveRoomPairs(get());
      if (addedKick) get().registerKickRoom(addedKick);

      return { id: kickId ?? visibleRoomId(twitchId, get().pairs) };
    },
  };
}
