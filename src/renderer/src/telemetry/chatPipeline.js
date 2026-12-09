// Tracks whether Kick chat messages dispatched by the realtime client reach the chat store.
// A quiet room never stalls: a stall needs at least `minPending` dispatched messages spread
// over `stallMs` with none applied. Healthy rooms emit nothing; a stall emits one
// chat.pipeline.stalled and, once a message is applied or the room closes, one chat.pipeline.recovered.
const STALL_MS = 60_000;
const MIN_PENDING = 5;

export function createChatPipelineWatchdog({ emit, context = () => ({}), now = () => Date.now(), stallMs = STALL_MS, minPending = MIN_PENDING }) {
  const rooms = new Map();
  const entry = (id) => {
    const key = String(id);
    let room = rooms.get(key);
    if (!room) {
      room = { pending: 0, pendingSince: null, lastAppliedAt: null, stalledAt: null };
      rooms.set(key, room);
    }
    return room;
  };
  const recovered = (id, room, outcome, at) => emit('chat.pipeline.recovered', {
    'chatroom.id': id, 'pipeline.stage': 'store', 'pipeline.outcome': outcome,
    'pipeline.stalled_ms': at - room.stalledAt, 'pipeline.pending_messages': room.pending, ...context(),
  });

  return {
    dispatched(id) {
      const at = now();
      const room = entry(id);
      room.pending += 1;
      room.pendingSince ??= at;
      if (room.stalledAt !== null || room.pending < minPending || at - room.pendingSince < stallMs) return;
      room.stalledAt = at;
      emit('chat.pipeline.stalled', {
        'chatroom.id': id, 'pipeline.stage': 'store', 'pipeline.pending_messages': room.pending,
        'pipeline.pending_ms': at - room.pendingSince,
        ...(room.lastAppliedAt === null ? {} : { 'pipeline.ms_since_apply': at - room.lastAppliedAt }),
        ...context(),
      });
    },

    applied(id) {
      const at = now();
      const room = entry(id);
      if (room.stalledAt !== null) recovered(id, room, 'applied', at);
      room.pending = 0;
      room.pendingSince = null;
      room.stalledAt = null;
      room.lastAppliedAt = at;
    },

    // A dispatched duplicate was handled but did not change the store.
    skipped(id) {
      const room = rooms.get(String(id));
      if (!room?.pending) return;
      room.pending -= 1;
      if (room.pending === 0) room.pendingSince = null;
    },

    removed(id) {
      const room = rooms.get(String(id));
      if (room && room.stalledAt !== null) recovered(id, room, 'room_closed', now());
      rooms.delete(String(id));
    },

    // Time since this window's store last applied a chat message in the room; null if it never has.
    msSinceApply(id) {
      const at = rooms.get(String(id))?.lastAppliedAt;
      return at == null ? null : Math.max(0, now() - at);
    },

    snapshot() {
      let stalled = 0;
      for (const room of rooms.values()) if (room.stalledAt !== null) stalled += 1;
      return { rooms: rooms.size, stalled };
    },
  };
}
