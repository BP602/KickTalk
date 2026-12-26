import { mergeMessages } from "../../providers/roomViews";

const EMPTY = [];

// While the reader is scrolled up, publish on at most this beat (or the user's
// slower interval) so the scrollbar still moves without redrawing every frame.
export const PAUSED_REFRESH_INTERVAL = 250;

const accountKey = (state) =>
  `${state.currentUser?.id ?? ""}\u0000${state.twitchStatus?.account?.id ?? ""}`;

// Classify a room's next row list against its previous one. A pure append
// (possibly with a trimmed prefix) can wait for the beat; every other shape
// (clear, delete, edit, reorder, prepended history, replacement) must publish
// at once. `added` holds only rows absent from the previous list.
function analyzeChange(previous, next) {
  if (!next.length) return { immediate: previous.length > 0, added: EMPTY };
  if (!previous.length) return { immediate: false, added: next };

  // The old suffix must survive as an unchanged prefix of next. Rows are
  // immutable objects, so reference equality detects edits and deletions.
  for (let start = 0; start < previous.length; start++) {
    if (previous[start] !== next[0]) continue;
    const kept = previous.length - start;
    if (kept > next.length) continue;
    let same = true;
    for (let index = 1; index < kept; index++) {
      if (previous[start + index] !== next[index]) {
        same = false;
        break;
      }
    }
    if (same) {
      const added = next.slice(kept);
      return { immediate: start > 0 && !added.length, added };
    }
  }
  return { immediate: true, added: EMPTY };
}

// One dirty flag (the scheduled callback), never a backlog of snapshots. Read BOTH
// rooms at publication time so a delayed frame always catches up in one merge.
export function createChatFeed(store, roomId, pairedId, interval, options = {}) {
  const pausedInterval = options.pausedInterval ?? PAUSED_REFRESH_INTERVAL;
  const isHighlight = options.isHighlight;
  const identityKey = options.identityKey ?? accountKey;
  const rooms = pairedId != null && pairedId !== roomId ? [roomId, pairedId] : [roomId];
  const userInterval = interval ?? 0;
  let paused = options.paused === true;
  let primary, secondary, snapshot;
  const listeners = new Set();
  let unsubscribeStore = null;
  let timer = null;
  let frame = null;
  let due = 0;

  const read = () => {
    const { messages } = store.getState();
    const a = messages[roomId] ?? EMPTY;
    const b = pairedId ? messages[pairedId] ?? EMPTY : EMPTY;
    if (primary === a && secondary === b) return false;
    primary = a;
    secondary = b;
    snapshot = pairedId ? mergeMessages(a, b) : a;
    return true;
  };
  read();

  const effectiveInterval = () => (paused ? Math.max(userInterval, pausedInterval) : userInterval);

  const publish = () => {
    if (!read()) return false;
    for (const notify of [...listeners]) notify();
    return true;
  };

  const cancel = () => {
    clearTimeout(timer);
    if (frame !== null) cancelAnimationFrame(frame);
    timer = frame = null;
  };

  const refresh = (now) => {
    // Accumulate deadlines, not rounded frame counts (e.g. 60 updates/s on 144 Hz).
    if (now + 0.5 < due) {
      frame = requestAnimationFrame(refresh);
      return;
    }
    frame = null;
    const ms = effectiveInterval();
    due = (now - due >= ms ? now : due) + ms;
    publish();
  };

  const schedule = () => {
    const ms = effectiveInterval();
    if (ms >= 100) {
      timer = setTimeout(() => {
        timer = null;
        frame = requestAnimationFrame(refresh);
      }, ms);
    } else {
      frame = requestAnimationFrame(refresh);
    }
  };

  const onStoreChange = (state, previous) => {
    const accountChanged = identityKey(state) !== identityKey(previous);
    const a = state.messages;
    const b = previous.messages;
    if (!accountChanged && a === b) return;

    let relevant = accountChanged;
    let immediate = accountChanged;
    if (!immediate && a !== b) {
      for (const id of rooms) {
        const next = a[id] ?? EMPTY;
        const old = b[id] ?? EMPTY;
        if (next === old) continue;
        relevant = true;
        const change = analyzeChange(old, next);
        if (change.immediate) {
          immediate = true;
          break;
        }
        if (isHighlight && change.added.some((message) => isHighlight(message))) {
          immediate = true;
          break;
        }
      }
    }
    if (!relevant) return;
    if (immediate) {
      cancel();
      due = 0;
      publish();
      return;
    }
    if (frame !== null || timer !== null) return;
    schedule();
  };

  const attach = () => {
    unsubscribeStore = store.subscribe(onStoreChange);
  };

  const feed = {
    getSnapshot: () => snapshot,
    subscribe(notify) {
      listeners.add(notify);
      if (!unsubscribeStore) attach();
      // Cover store changes between render and subscription.
      publish();
      return () => {
        listeners.delete(notify);
        if (listeners.size) return;
        cancel();
        unsubscribeStore?.();
        unsubscribeStore = null;
      };
    },
    setPaused(next) {
      const value = Boolean(next);
      if (paused === value) return;
      paused = value;
      due = 0;
      if (!unsubscribeStore) return;
      const pending = timer !== null || frame !== null;
      if (!value) {
        // Returning to the bottom or resume must not wait for the slow beat.
        if (pending) {
          cancel();
          publish();
        }
        return;
      }
      if (pending) {
        cancel();
        schedule();
      }
    },
    flush() {
      if (timer !== null || frame !== null) {
        cancel();
        due = 0;
      }
      publish();
    },
  };
  return feed;
}
