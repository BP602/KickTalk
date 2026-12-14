import { createMessageRate, isLiveChat, newArrival, roundRate } from "../../utils/chatRates";

// Local to one visible timeline. Track the store's cross-platform arrival numbers,
// never IDs, content or server clocks. Virtualized rows may never mount at all.
export function createChatMeter() {
  const pending = new Map();
  const delays = [];
  const received = createMessageRate();
  const mounted = createMessageRate();
  let skipped = 0;
  let latestMount = 0;
  let paused = false;
  let retainedArrivals;

  function reset() {
    const now = performance.now();
    received.reset(now);
    mounted.reset(now);
    skipped = 0;
    delays.length = 0;
  }

  return {
    watch(store, roomId, pairedId, silenced) {
      const ids = pairedId ? [roomId, pairedId] : [roomId];
      let latest = 0;
      for (const id of ids) {
        for (const row of store.getState().messages[id] ?? []) latest = Math.max(latest, row.arrival);
      }
      retainedArrivals = () => {
        const retained = new Set();
        for (const id of ids) {
          for (const row of store.getState().messages[id] ?? []) retained.add(row.arrival);
        }
        return retained;
      };
      const unsubscribe = store.subscribe(({ messages }, previous) => {
        if (messages === previous.messages) return;
        for (const id of ids) {
          const rows = messages[id];
          if (!rows?.length || rows === previous.messages[id]) continue;
          const row = newArrival(rows, latest);
          if (!row) continue;
          latest = row.arrival;
          if (paused || !isLiveChat(row, silenced)) continue;
          const now = performance.now();
          received.add(now);
          // Bound bookkeeping even if frames stop but the renderer keeps receiving.
          if (pending.size >= 8192) {
            pending.delete(pending.keys().next().value);
            skipped++;
          }
          pending.set(row.arrival, now);
        }
      });
      return () => {
        unsubscribe();
        retainedArrivals = undefined;
        pending.clear();
        reset();
      };
    },
    setPaused(value) {
      paused = value;
      pending.clear();
      reset();
    },
    mount(arrival) {
      const time = pending.get(arrival);
      if (time === undefined) return;
      pending.delete(arrival);
      latestMount = Math.max(latestMount, arrival);
      const now = performance.now();
      mounted.add(now);
      delays.push(now - time);
    },
    sample() {
      if (paused) return null;
      // Settle after sibling layout effects, regardless of the order Virtuoso mounted them.
      let retained;
      for (const arrival of pending.keys()) {
        // A deletion or history trim can remove even the newest pending row.
        if (arrival > latestMount && (retained ??= retainedArrivals()).has(arrival)) continue;
        pending.delete(arrival);
        skipped++;
      }
      const now = performance.now();
      delays.sort((a, b) => a - b);
      const result = {
        received: roundRate(received.rate(now)),
        mounted: roundRate(mounted.rate(now)),
        skipped,
        pending: pending.size,
        p95: delays.length ? Math.round(delays[Math.ceil(delays.length * 0.95) - 1]) : null,
      };
      skipped = 0;
      delays.length = 0;
      return result;
    },
  };
}
