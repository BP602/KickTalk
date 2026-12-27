const INLINE_MESSAGES = 8;
const QUIET_MS = 8;
// A slice runs synchronously so the store updates it makes batch into one
// render instead of one render per message. The time budget (checked only
// after enough work to amortise the task and render) keeps a slice from
// monopolising input; the count cap bounds the same work on a fast room.
const SLICE_MESSAGES = 32;
const SLICE_MS = 10;
const MIN_SLICE_MESSAGES = 8;
// Bounded, but large enough to hold a realistic multi-room flood (1200 events
// across 4 rooms) queued instead of forcing it through inline dispatches.
const MAX_PENDING = 2048;

// A real renderer task lets input and painting run between slices, even when the window is hidden.
// Background priority keeps a flood from competing with user input and WebSocket ingress, while
// postTask still guarantees progress (unlike idle callbacks) so a visible drain cannot stall.
const postTask = (run) => {
  if (globalThis.scheduler?.postTask) void globalThis.scheduler.postTask(run, { priority: "background" });
  else setTimeout(run, 0);
};

export function createKickBurst({ onSliceStart, onSliceEnd } = {}) {
  // Insertion order is the runnable order. Rotating lanes keeps a busy room from starving others.
  const lanes = new Map();
  let pending = 0;
  let scheduled = null;
  let running = false;
  let lastMessageAt = -Infinity;
  let inlineRemaining = INLINE_MESSAGES;

  const runNext = () => {
    const lane = lanes.values().next().value;
    if (!lane) return;
    const item = lane.head;
    lanes.delete(lane.room);
    lane.head = item.next;
    if (lane.head) lanes.set(lane.room, lane);
    pending--;
    try {
      item.resolve(item.run());
    } catch (error) {
      item.reject(error);
    }
  };

  const schedule = () => {
    if (!pending || scheduled || running) return;
    const task = {};
    scheduled = task;
    postTask(() => {
      if (scheduled !== task) return;
      scheduled = null;
      running = true;
      onSliceStart?.();
      try {
        const started = performance.now();
        for (let count = 0; pending && count < SLICE_MESSAGES; count++) {
          runNext();
          if (count + 1 >= MIN_SLICE_MESSAGES && performance.now() - started >= SLICE_MS) break;
        }
      } finally {
        running = false;
        onSliceEnd?.(pending > 0);
      }
      schedule();
    });
  };

  const discard = (lane) => {
    for (let item = lane.head; item; item = item.next) {
      pending--;
      item.resolve();
    }
  };

  return {
    submit(room, run, receivedAt) {
      const isMessage = receivedAt !== undefined;
      if (isMessage) {
        if (receivedAt - lastMessageAt >= QUIET_MS || receivedAt < lastMessageAt) inlineRemaining = INLINE_MESSAGES;
        lastMessageAt = receivedAt;
      }
      const lane = lanes.get(room);
      if (!lane && !running && (!isMessage || inlineRemaining > 0)) {
        if (isMessage) inlineRemaining--;
        running = true;
        try {
          return Promise.resolve(run());
        } catch (error) {
          return Promise.reject(error);
        } finally {
          running = false;
          schedule();
        }
      }

      return new Promise((resolve, reject) => {
        const item = { run, resolve, reject, next: null };
        if (lane) {
          lane.tail.next = item;
          lane.tail = item;
        } else {
          lanes.set(room, { room, head: item, tail: item });
        }
        // Receive is push-only. If it outruns scheduling, make one item of progress, rather
        // than let memory grow or lose a publication (which might be a confirmation or clear).
        if (++pending > MAX_PENDING) runNext();
        schedule();
      });
    },
    cancel(room) {
      const lane = lanes.get(room);
      if (!lane) return;
      lanes.delete(room);
      discard(lane);
    },
    reset() {
      for (const lane of lanes.values()) discard(lane);
      lanes.clear();
      if (scheduled) onSliceEnd?.(false);
      scheduled = null;
      lastMessageAt = -Infinity;
      inlineRemaining = INLINE_MESSAGES;
    },
  };
}
