const WINDOW_SECONDS = 60;

// One counter per second regardless of volume. Reads never consume the window.
export function createMessageRate(since = performance.now()) {
  const seconds = new Float64Array(WINDOW_SECONDS);
  const counts = new Uint32Array(WINDOW_SECONDS);
  return {
    add(now) {
      const second = Math.floor((now - since) / 1000);
      const index = second % WINDOW_SECONDS;
      if (seconds[index] !== second) {
        seconds[index] = second;
        counts[index] = 0;
      }
      counts[index]++;
    },
    rate(now) {
      const elapsed = (now - since) / 1000;
      let total = 0;
      for (let i = 0; i < WINDOW_SECONDS; i++) {
        if (seconds[i] >= elapsed - WINDOW_SECONDS) total += counts[i];
      }
      return total / Math.min(WINDOW_SECONDS, Math.max(1, elapsed));
    },
    reset(now) {
      since = now;
      counts.fill(0);
    },
  };
}

export const roundRate = (rate) => Math.round(rate * 100) / 100;

export function readSilencedUserIds() {
  try {
    const stored = JSON.parse(localStorage.getItem("silencedUsers") || "{}");
    return new Set(stored?.data?.map((user) => user.id));
  } catch {
    return new Set();
  }
}

// The store inserts one row at a time. Kick may sort it behind an optimistic row.
export function newArrival(rows, latest) {
  const tail = rows.at(-1);
  return tail?.arrival > latest ? tail : rows.findLast((row) => row.arrival > latest);
}

export const isLiveChat = (row, silenced) => !row.is_old && !row.isOptimistic && !row.state &&
  (row.type === "message" || row.type === "reply") && row.sender?.id && !silenced.has(row.sender.id);

// Unlike the optional pane diagnostics, these counters follow open rooms across
// tab switches and scroll pauses. No per-message React notifications or timers.
export function createRoomRates(store) {
  const rooms = new Map();
  let silenced = readSilencedUserIds();
  const onStorage = ({ key }) => {
    if (key === "silencedUsers" || key === null) silenced = readSilencedUserIds();
  };
  window.addEventListener("storage", onStorage);

  function syncRooms(state, accountChanged) {
    for (const id of rooms.keys()) {
      if (!state.chatrooms.some((room) => room.id === id)) rooms.delete(id);
    }
    for (const { id, platform } of state.chatrooms) {
      if (rooms.has(id) && !(accountChanged && platform === "twitch")) continue;
      let latest = 0;
      for (const row of state.messages[id] ?? []) latest = Math.max(latest, row.arrival);
      rooms.set(id, { latest, counter: createMessageRate() });
    }
  }
  syncRooms(store.getState(), false);
  const off = store.subscribe((state, previous) => {
    const accountChanged = state.twitchStatus.account?.id !== previous.twitchStatus.account?.id;
    if (state.chatrooms !== previous.chatrooms || accountChanged) syncRooms(state, accountChanged);
    if (state.messages === previous.messages) return;
    for (const { id } of state.chatrooms) {
      const rows = state.messages[id];
      if (rows === previous.messages[id]) continue;
      const room = rooms.get(id);
      if (!rows) {
        room.counter.reset(performance.now());
        continue;
      }
      const row = newArrival(rows, room.latest);
      if (!row) continue;
      room.latest = row.arrival;
      if (isLiveChat(row, silenced)) room.counter.add(performance.now());
    }
  });

  return {
    read(kickId, twitchId) {
      const now = performance.now();
      const kick = rooms.get(kickId)?.counter.rate(now) ?? 0;
      const twitch = rooms.get(twitchId)?.counter.rate(now) ?? 0;
      return roundRate(kick + twitch);
    },
    stop() {
      off();
      window.removeEventListener("storage", onStorage);
      rooms.clear();
    },
  };
}
