import { mergeMessages } from "../../providers/roomViews";

const EMPTY = [];

function changedInPlace(next, previous) {
  return next !== previous && (!next?.length || next.length < (previous?.length ?? 0) ||
    next.at(-1).arrival === previous?.at(-1)?.arrival);
}

// One dirty flag (the scheduled callback), never a backlog of snapshots. Read BOTH
// rooms at publication time so a delayed frame always catches up in one merge.
export function createChatFeed(store, roomId, pairedId, interval) {
  let primary, secondary, snapshot;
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
  return {
    getSnapshot: () => snapshot,
    subscribe(notify) {
      let frame = null;
      let timer = null;
      let due = 0;
      const cancel = () => {
        clearTimeout(timer);
        if (frame !== null) cancelAnimationFrame(frame);
        timer = frame = null;
      };
      const publish = () => {
        if (read()) notify();
      };
      const refresh = (now) => {
        // Accumulate deadlines, not rounded frame counts (e.g. 60 updates/s on 144 Hz).
        if (now + 0.5 < due) {
          frame = requestAnimationFrame(refresh);
          return;
        }
        frame = null;
        due = (now - due >= interval ? now : due) + interval;
        publish();
      };
      const scheduleFrame = () => {
        timer = null;
        frame = requestAnimationFrame(refresh);
      };
      const unsubscribe = store.subscribe((state, previous) => {
        const a = state.messages;
        const b = previous.messages;
        if (a === b || (a[roomId] === b[roomId] && (!pairedId || a[pairedId] === b[pairedId]))) return;
        // Never hold a cleared account, redaction or removal until a custom timer fires.
        if (changedInPlace(a[roomId], b[roomId]) || (pairedId && changedInPlace(a[pairedId], b[pairedId]))) {
          cancel();
          publish();
          return;
        }
        if (frame !== null || timer !== null) return;
        if (interval >= 100) timer = setTimeout(scheduleFrame, interval);
        else scheduleFrame();
      });
      // Cover store changes between render and subscription.
      publish();
      return () => {
        unsubscribe();
        cancel();
      };
    },
  };
}
