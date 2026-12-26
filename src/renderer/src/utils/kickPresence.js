// 7TV shows your paint, badge and personal emotes to people whose chat hears about you. Newcomers only need that while
// a message of yours is still in front of them, so rooms where one is get reported often and the rest rarely.
const ON_SCREEN_MS = 2 * 60_000;
const QUIET_MS = 15 * 60_000;
const ON_SCREEN_ROWS = 30;
const ON_SCREEN_MAX_AGE_MS = 60 * 60_000;
const MIN_ATTEMPT_MS = 60_000;
const SPACING_MS = 1_000;
// Total cap over all rooms: a burst of 60 to announce a full set of rooms, then 4 a minute.
const CAP_BURST = 60;
const CAP_REFILL_MS = 15_000;
// Part of the burst only a room you just chatted in may use, so a full cap never delays it.
const CAP_SEND_RESERVE = 10;
const TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const retryDelay = (header, now) => {
  const value = String(header ?? "").trim();
  const delay = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(SPACING_MS, delay) : MIN_ATTEMPT_MS;
};

// Whether a message of this user is probably still visible to people in the room: a busy chat scrolls it away in
// seconds, a quiet one keeps it up.
export function isMessageOnScreen(rows, userId, now = Date.now()) {
  let later = 0;
  for (let i = (rows?.length ?? 0) - 1; i >= 0 && later < ON_SCREEN_ROWS; i--) {
    const row = rows[i];
    if (row.type !== "message" && row.type !== "reply") continue;
    if (String(row.sender?.id) === String(userId) && !row.deleted && row.state !== "failed") {
      return now - Date.parse(row.created_at) < ON_SCREEN_MAX_AGE_MS;
    }
    later++;
  }
  return false;
}

// One wake-up timer, no polling. `isOnScreen(roomId, kickAccountId)` is asked only when a room comes due.
export function createKickPresenceScheduler({ requestPresence, getIdentity, isOnScreen }) {
  const channels = new Map();
  let identity = null;
  let reportedAs = null;
  let timer;
  let wakeAt = Infinity;
  let nextSlot = 0;
  let blockedUntil = 0;
  // When the cap is fully refilled; each report moves it one refill later.
  let capFullAt = 0;

  const capOpensAt = (reserve) => capFullAt + (reserve + 1 - CAP_BURST) * CAP_REFILL_MS;

  const readyAt = (room) =>
    Math.max(
      nextSlot,
      blockedUntil,
      capOpensAt(room.activityPending ? 0 : CAP_SEND_RESERVE),
      room.activityPending ? room.lastAttempt + MIN_ATTEMPT_MS : room.nextDue,
    );

  function arm() {
    const now = Date.now();
    let next = Infinity;
    for (const [id, room] of channels) {
      if (room.flight) continue;
      if (!room.open) {
        // Remembered this long so closing and reopening a room cannot report it twice within a minute.
        const expires = room.lastAttempt + MIN_ATTEMPT_MS;
        if (expires <= now) channels.delete(id);
        else next = Math.min(next, expires);
      } else if (identity) {
        next = Math.min(next, Math.max(now, readyAt(room)));
      }
    }
    if (next === wakeAt) return;
    clearTimeout(timer);
    wakeAt = next;
    if (next !== Infinity) timer = setTimeout(pump, Math.min(MAX_TIMER_MS, next - now));
  }

  // Rooms you just chatted in first, then the longest overdue; between equals, the one showing your message.
  function pickRoom(now) {
    let best = null;
    for (const [id, room] of channels) {
      if (!room.open || room.flight || readyAt(room) > now) continue;
      const onScreen = isOnScreen(room.roomId, identity.kickAccountId);
      if (!room.activityPending && !onScreen && room.reportedAt + QUIET_MS > now) {
        room.nextDue = room.reportedAt + QUIET_MS;
        continue;
      }
      const wins =
        !best ||
        (room.activityPending !== best.room.activityPending
          ? room.activityPending
          : room.nextDue !== best.room.nextDue
            ? room.nextDue < best.room.nextDue
            : onScreen && !best.onScreen);
      if (wins) best = { id, room, onScreen };
    }
    return best;
  }

  function pump() {
    wakeAt = Infinity;
    const now = Date.now();
    const picked = identity && pickRoom(now);
    if (picked) {
      const current = getIdentity();
      if (current?.stvId !== identity.stvId || current?.kickAccountId !== identity.kickAccountId) {
        setIdentity(current);
        return;
      }
      report(picked.id, picked.room, now);
    }
    arm();
  }

  function report(id, room, now) {
    const controller = new AbortController();
    room.flight = controller;
    room.activityPending = false;
    room.lastAttempt = now;
    nextSlot = now + SPACING_MS;
    capFullAt = Math.max(now, capFullAt) + CAP_REFILL_MS;
    const finish = (result) => {
      if (room.flight !== controller) return;
      clearTimeout(timeout);
      room.flight = null;
      const received = Date.now();
      if (result?.status === 429) {
        // The limit is per account, not per channel.
        blockedUntil = Math.max(blockedUntil, received + retryDelay(result.retryAfter, received));
        room.nextDue = Math.max(blockedUntil, room.lastAttempt + MIN_ATTEMPT_MS);
      } else if (result && result.status < 500) {
        // A refused channel waits its normal turn; retrying it sooner cannot help.
        room.reportedAt = received;
        room.nextDue = received + ON_SCREEN_MS;
      } else {
        // Offline or a 7TV outage affects every channel: probe with one room a minute, not all of them.
        blockedUntil = Math.max(blockedUntil, received + MIN_ATTEMPT_MS);
        room.nextDue = blockedUntil;
      }
      arm();
    };
    const timeout = setTimeout(() => {
      controller.abort();
      finish(null);
    }, TIMEOUT_MS);
    void requestPresence(identity.stvId, id, controller.signal).then(finish, () => finish(null));
  }

  function setIdentity(next) {
    if (next?.stvId === identity?.stvId && next?.kickAccountId === identity?.kickAccountId) return;
    identity = next;
    const switched = Boolean(next && reportedAs && next.stvId !== reportedAs);
    if (next) reportedAs = next.stvId;
    for (const room of channels.values()) {
      room.activityPending = false;
      if (!switched) continue;
      // The previous account's reports say nothing about this one.
      room.flight?.abort();
      room.flight = null;
      room.lastAttempt = -Infinity;
      room.reportedAt = -Infinity;
      room.nextDue = -Infinity;
    }
    arm();
  }

  return {
    setIdentity,
    // The open Kick rooms, as { channelUserId, roomId }.
    sync(rooms) {
      for (const room of channels.values()) room.open = false;
      for (const { channelUserId, roomId } of rooms) {
        if (channelUserId == null) continue;
        const id = String(channelUserId);
        const known = channels.get(id);
        if (known) {
          known.open = true;
          known.roomId = roomId;
        } else {
          channels.set(id, {
            roomId,
            open: true,
            flight: null,
            activityPending: false,
            lastAttempt: -Infinity,
            reportedAt: -Infinity,
            nextDue: -Infinity,
          });
        }
      }
      for (const room of channels.values()) if (!room.open) room.activityPending = false;
      arm();
    },
    noteActivity(channelUserId, accountId) {
      if (!identity || identity.kickAccountId !== accountId) return;
      const room = channels.get(String(channelUserId));
      if (!room?.open) return;
      room.activityPending = true;
      arm();
    },
    stop() {
      clearTimeout(timer);
      wakeAt = Infinity;
      identity = null;
      for (const room of channels.values()) room.flight?.abort();
      channels.clear();
    },
  };
}
