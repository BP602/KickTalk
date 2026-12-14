import WebSocket from "ws";

const ENDPOINT = "wss://eventsub.wss.twitch.tv/ws";
const TYPES = [
  "channel.chat.message",
  "channel.chat.message_delete",
  "channel.chat.clear_user_messages",
  "channel.chat.clear",
  // Subs, resubs, gifts, raids and announcements.
  "channel.chat.notification",
];
// One socket can hold 300 subscriptions. Each room uses one chat join and one subscription per type.
const ROOM_LIMIT = Math.floor(300 / TYPES.length);
const JOIN_LIMIT = 20;
const JOIN_WINDOW_MS = 10_000;
const CONCURRENT_JOINS = 4;
const WELCOME_TIMEOUT_MS = 10_000;
const STABLE_SESSION_MS = 30_000;
const DEDUP_LIMIT = 4096;

function reconnectUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const { href } = new URL(value);
    if (!href.includes("#") && (href === ENDPOINT || href.startsWith(`${ENDPOINT}?`))) return href;
  } catch {
    // Never use an unparseable or off-origin server-supplied URL.
  }
  return null;
}

export function createEventSub({ helix, emit, WebSocketImpl = WebSocket }) {
  const rooms = new Map();
  const seen = new Set();
  const joinTimes = [];
  let retiring;
  let primary = null;
  let handoff = null;
  let session = null;
  let closed = false;
  let backoff = 1000;
  let retryTimer;
  let joinTimer;
  let inFlight = 0;

  function state(room, value, reason, gap = false) {
    if (room.state === value && room.reason === reason && !gap) return;
    room.state = value;
    room.reason = reason;
    emit({ kind: "state", broadcasterId: room.id, state: value, ...(reason && { reason }), ...(gap && { gap }) });
  }

  const eligible = (room) => room.admitted && !room.failure;
  function needsSocket() {
    for (const room of rooms.values()) if (eligible(room)) return true;
    return false;
  }

  function dispose(link, graceful = false) {
    if (!link) return;
    clearTimeout(link.timer);
    link.finish?.();
    if (graceful) {
      retiring ||= new Set();
      retiring.add(link.socket);
      link.socket.once("close", () => retiring.delete(link.socket));
      link.socket.close();
    } else {
      link.socket?.terminate();
    }
  }

  function dropSession() {
    const old = primary;
    const next = handoff;
    primary = handoff = session = null;
    dispose(old);
    dispose(next);
    if (retiring) {
      for (const socket of retiring) socket.terminate();
      retiring.clear();
    }
  }

  function idle() {
    clearTimeout(retryTimer);
    clearTimeout(joinTimer);
    retryTimer = joinTimer = undefined;
    backoff = 1000;
    dropSession();
  }

  function loseSocket(link) {
    if (link !== primary && link !== handoff) return;
    const lost = session;
    dropSession();
    if (!needsSocket()) return;
    if (lost && Date.now() - lost.opened >= STABLE_SESSION_MS) backoff = 1000;
    for (const room of rooms.values()) {
      if (!eligible(room)) continue;
      const join = lost?.joins.get(room.id);
      const gap = join?.room === room && !join.cancelled && join.subscriptions.has(TYPES[0]);
      state(room, "reconnecting", "connection-lost", gap);
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      pump();
    }, backoff);
    backoff = Math.min(backoff * 2, STABLE_SESSION_MS);
  }

  function watch(link, duration) {
    clearTimeout(link.timer);
    link.timer = setTimeout(() => loseSocket(link), duration);
  }

  function openSocket(url, replacing = false) {
    const link = {};
    if (replacing) {
      link.ready = new Promise((resolve) => {
        link.finish = resolve;
      });
      handoff = link;
    } else {
      primary = link;
    }
    try {
      link.socket = new WebSocketImpl(url, {
        followRedirects: false,
        handshakeTimeout: WELCOME_TIMEOUT_MS,
        maxPayload: 256 * 1024,
        perMessageDeflate: false,
      });
    } catch {
      loseSocket(link);
      return;
    }
    link.socket.on("error", () => loseSocket(link));
    link.socket.on("close", () => loseSocket(link));
    link.socket.on("message", (data, binary) => {
      if (!binary && (link === primary || link === handoff)) receive(link, data);
    });
    watch(link, WELCOME_TIMEOUT_MS);
  }

  function welcome(link, welcomeSession) {
    const id = welcomeSession?.id;
    const timeout = welcomeSession?.keepalive_timeout_seconds;
    if (typeof id !== "string" || !id || !Number.isFinite(timeout) || timeout <= 0 || timeout > 600) return;
    link.keepalive = timeout * 1000;
    if (link === handoff) {
      // Twitch migrates the existing subscription IDs. Keep both the join records and dedup set.
      const old = primary;
      primary = link;
      handoff = null;
      session.id = id;
      link.finish();
      link.finish = undefined;
      dispose(old, true);
      for (const join of session.joins.values()) {
        if (!join.cancelled && !join.provisioning) state(join.room, "connected");
      }
    } else {
      session = { id, opened: Date.now(), joins: new Map() };
    }
    watch(link, link.keepalive);
    pump();
  }

  function deliver(join, type, metadata, event) {
    const id = metadata.message_id;
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    if (seen.size > DEDUP_LIMIT) seen.delete(seen.values().next().value);
    emit({ kind: "notification", broadcasterId: join.room.id, type, event, timestamp: metadata.message_timestamp });
  }

  function receive(link, data) {
    let body;
    try {
      body = JSON.parse(data);
    } catch {
      return;
    }
    const { metadata, payload } = body || {};
    const messageType = metadata?.message_type;
    if (!link.keepalive) {
      if (messageType === "session_welcome") welcome(link, payload?.session);
      return;
    }
    if (link !== primary) return;
    if (messageType === "session_reconnect") {
      if (handoff) return;
      const url = reconnectUrl(payload?.session?.reconnect_url);
      if (!url) {
        loseSocket(link);
        return;
      }
      watch(link, link.keepalive);
      for (const join of session.joins.values()) {
        if (!join.cancelled && !join.provisioning) state(join.room, "reconnecting");
      }
      openSocket(url, true);
      return;
    }
    if (messageType !== "notification" && messageType !== "revocation" && messageType !== "session_keepalive") return;
    watch(link, link.keepalive);
    if (messageType === "session_keepalive") return;

    const subscription = payload?.subscription;
    const type = metadata.subscription_type;
    const join = session.joins.get(subscription?.condition?.broadcaster_user_id);
    const id = subscription?.id;
    if (!join || join.cancelled || !TYPES.includes(type) || subscription.type !== type || typeof id !== "string" || !id)
      return;
    const event = payload.event;
    if (messageType === "notification" && event?.broadcaster_user_id !== join.room.id) return;
    if (join.subscriptions.get(type) === id) {
      if (messageType === "notification") deliver(join, type, metadata, event);
      else revoke(session, join, type);
    } else if (join.pendingType === type) {
      // Frames may arrive before the corresponding Helix response. Only use them if that response confirms the ID.
      join.early ||= [];
      if (join.early.length === 16) join.early.shift();
      join.early.push({ id, metadata, event });
    }
  }

  function failRoom(owner, join, reason) {
    join.room.failure = reason;
    state(join.room, "failed", reason);
    cancelJoin(owner, join);
  }

  function revoke(owner, join, type) {
    join.subscriptions.delete(type);
    failRoom(owner, join, "subscription-revoked");
    pump();
  }

  function cancelJoin(owner, join) {
    if (join.cancelled) return;
    join.cancelled = true;
    if (!join.provisioning) void retireJoin(owner, join);
  }

  async function retireJoin(owner, join) {
    if (session !== owner) return;
    // Keep the reservation until DELETEs settle so re-adding a room cannot race an old subscription.
    await Promise.allSettled(Array.from(join.subscriptions.values(), (id) => helix.unsubscribe(id)));
    if (session !== owner) return;
    owner.joins.delete(join.room.id);
    pump();
  }

  async function provision(owner, join) {
    try {
      for (const type of TYPES) {
        while (handoff && session === owner && !join.cancelled) await handoff.ready;
        if (session !== owner || join.cancelled) break;
        join.pendingType = type;
        const source = primary;
        const subscribe = () => helix.subscribe({ type, broadcasterId: join.room.id, sessionId: owner.id });
        let id;
        try {
          id = await subscribe();
        } catch (error) {
          // A request sent on the old welcome ID can miss if Twitch moves the session mid-request.
          if (error?.status !== 404) throw error;
          while (handoff && session === owner && !join.cancelled) await handoff.ready;
          if (session !== owner || join.cancelled) break;
          if (source === primary) throw error;
          id = await subscribe();
        }
        join.subscriptions.set(type, id);
        join.pendingType = undefined;
        const early = join.early;
        join.early = undefined;
        if (early && session === owner && !join.cancelled) {
          for (const frame of early) {
            if (frame.id !== id) continue;
            if (frame.metadata.message_type === "revocation") {
              revoke(owner, join, type);
              break;
            }
            deliver(join, type, frame.metadata, frame.event);
          }
        }
      }
      if (session === owner && !join.cancelled) state(join.room, handoff ? "reconnecting" : "connected");
    } catch (error) {
      if (session === owner && !join.cancelled) {
        failRoom(owner, join, error?.status === 429 ? "subscription-limit" : "subscription-failed");
      }
    } finally {
      join.provisioning = false;
      inFlight -= 1;
      if (join.cancelled) void retireJoin(owner, join);
      pump();
    }
  }

  function pump() {
    clearTimeout(joinTimer);
    joinTimer = undefined;
    if (closed || !needsSocket()) {
      idle();
      return;
    }
    if (retryTimer || handoff || (primary && !session) || inFlight >= CONCURRENT_JOINS) return;
    const now = Date.now();
    while (joinTimes.length && now - joinTimes[0] >= JOIN_WINDOW_MS) joinTimes.shift();
    for (const room of rooms.values()) {
      if (!eligible(room) || session?.joins.has(room.id)) continue;
      if (joinTimes.length >= JOIN_LIMIT) {
        joinTimer = setTimeout(pump, joinTimes[0] + JOIN_WINDOW_MS - now);
        break;
      }
      if (!primary) {
        openSocket(ENDPOINT);
        break;
      }
      if (session.joins.size >= ROOM_LIMIT) break;
      const join = { room, subscriptions: new Map(), provisioning: true, cancelled: false };
      session.joins.set(room.id, join);
      inFlight += 1;
      joinTimes.push(now);
      void provision(session, join);
      if (inFlight >= CONCURRENT_JOINS) break;
    }
  }

  return {
    setRooms(ids) {
      if (closed) return;
      const desired = new Set(ids);
      for (const [id, room] of rooms) {
        if (desired.has(id)) continue;
        rooms.delete(id);
        const join = session?.joins.get(id);
        if (join) cancelJoin(session, join);
        state(room, "disconnected");
      }
      for (const id of desired) {
        if (!rooms.has(id)) rooms.set(id, { id });
      }
      let index = 0;
      for (const room of rooms.values()) {
        const admitted = index++ < ROOM_LIMIT;
        if (admitted === room.admitted) {
          // A renderer whose store restarted without navigating resends its rooms; state() would dedupe the
          // unchanged state and leave it showing "disconnected" while notifications keep arriving.
          if (room.state)
            emit({ kind: "state", broadcasterId: room.id, state: room.state, ...(room.reason && { reason: room.reason }) });
          continue;
        }
        room.admitted = admitted;
        if (admitted) state(room, "connecting");
        else state(room, "failed", "room-limit");
      }
      pump();
    },
    retry(id) {
      const room = rooms.get(id);
      if (closed || !room?.admitted || !room.failure) return;
      room.failure = undefined;
      state(room, "connecting");
      pump();
    },
    close() {
      if (closed) return;
      closed = true;
      idle();
      rooms.clear();
      seen.clear();
    },
  };
}
