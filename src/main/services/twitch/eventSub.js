import WebSocket from "ws";
import { ROOM_LIMITS } from "../../../../utils/constants.js";
import { BROADCASTER_TYPES, MODERATOR_TYPES, VIEWER_TYPES, MAX_SOCKETS, SOCKET_SUBSCRIPTIONS } from "./subscriptionTypes.js";

const ENDPOINT = "wss://eventsub.wss.twitch.tv/ws";
const ROOM_LIMIT = ROOM_LIMITS.twitch.max;
const VIEWER = VIEWER_TYPES.map(({ type }) => type);
const BROADCASTER = BROADCASTER_TYPES.map(({ type }) => type);
const MODERATOR = MODERATOR_TYPES.map(({ type }) => type);
const OWN = [...VIEWER, ...BROADCASTER, ...MODERATOR];
const MODERATED = [...VIEWER, ...MODERATOR];
const ELEVATED = new Set([...BROADCASTER, ...MODERATOR]);
const JOIN_LIMIT = 20;
const JOIN_WINDOW_MS = 10_000;
// Twitch's documented chat join rate limit is 20 channels per 10 seconds, and a channel.chat.message
// subscription is the join (other chat room subscriptions do not join again once it exists). One join
// batch is therefore a safe global ceiling for subscription POSTs in flight across all rooms and sockets.
const MAX_IN_FLIGHT = 20;
const CHAT_TYPE = "channel.chat.message";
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

// `diagnose` receives bounded transport diagnostics (reason codes, counts, a status); it never sees payloads,
// URLs or error text, and a failing callback never affects the transport.
export function createEventSub({ helix, emit, diagnose, WebSocketImpl = WebSocket }) {
  const rooms = new Map();
  const shards = new Set();
  const seen = new Set();
  const joinTimes = [];
  let access = { elevated: false };
  let closed = false;
  let joinTimer;
  let inFlight = 0;

  function report(event) {
    try {
      diagnose?.({ shards: shards.size, rooms: rooms.size, ...event });
    } catch {
      // A diagnostic failure must not change reconnect behavior.
    }
  }

  function state(room, value, reason, gap = false) {
    if (room.state === value && room.reason === reason && !gap) return;
    room.state = value;
    room.reason = reason;
    emit({ kind: "state", broadcasterId: room.id, state: value, ...(reason && { reason }), ...(gap && { gap }) });
  }

  const eligible = (room) => room.admitted && !room.failure;
  const live = (owner) => owner.shard.session === owner;
  function typesFor(room) {
    if (!access.elevated) return VIEWER;
    if (room.id === access.accountId) return OWN;
    return access.moderated.has(room.id) ? MODERATED : VIEWER;
  }

  function assign(room, shard) {
    room.shard?.rooms.delete(room);
    room.shard = shard;
    shard?.rooms.add(room);
  }

  function addShard() {
    const shard = { rooms: new Set(), backoff: 1000, attempts: 0 };
    shards.add(shard);
    return shard;
  }

  function plannedFree(shard) {
    let free = SOCKET_SUBSCRIPTIONS;
    for (const room of shard.rooms) free -= typesFor(room).length;
    return free;
  }

  function hasJoin(id) {
    for (const shard of shards) if (shard.session?.joins.has(id)) return true;
    return false;
  }

  function freeSlots(shard) {
    const joins = shard.session?.joins;
    let free = SOCKET_SUBSCRIPTIONS;
    // Slots are reserved across provisioning and DELETEs. During recovery keep at least the
    // viewer slots for every room assigned to this shard, even before its new join starts.
    if (joins) for (const join of joins.values()) free -= join.slots.size;
    for (const room of shard.rooms) {
      const join = joins?.get(room.id);
      if (!join || join.cancelled) free -= VIEWER.length;
    }
    return free;
  }

  function reconnecting(room, join, reason) {
    const gap = Boolean(join?.slots.get("channel.chat.message")?.id);
    state(room, "reconnecting", reason, gap);
  }

  function rebalance() {
    const budgets = new Map();
    for (const shard of shards) budgets.set(shard, plannedFree(shard));
    for (const [source, initial] of budgets) {
      let free = initial;
      while (free < 0) {
        // Keep rooms in place when their shard can absorb the upgrade. On an overloaded shard,
        // moving the largest bundles first frees the most space for each viewer join retired.
        let room;
        let size = 0;
        for (const candidate of source.rooms) {
          const count = typesFor(candidate).length;
          if (count > size) {
            room = candidate;
            size = count;
          }
        }
        let target;
        for (const [shard, capacity] of budgets) {
          if (shard !== source && capacity >= size) {
            target = shard;
            break;
          }
        }
        // The admitted rooms require at most 60 × 11 + 19 slots, so when all three
        // shards exist, at least one can fit even the largest bundle (30 slots).
        if (!target) {
          target = addShard();
          budgets.set(target, SOCKET_SUBSCRIPTIONS);
        }
        budgets.set(target, budgets.get(target) - size);
        free += size;
        budgets.set(source, free);
        const owner = source.session;
        const join = owner?.joins.get(room.id);
        assign(room, target);
        if (join && !join.cancelled) {
          reconnecting(room, join);
          cancelJoin(owner, join);
        }
      }
    }
  }

  function dispose(link, graceful = false) {
    if (!link) return;
    clearTimeout(link.timer);
    link.finish?.();
    if (graceful) {
      const { shard, socket } = link;
      const retiring = (shard.retiring ||= new Set());
      retiring.add(socket);
      socket.once("close", () => retiring.delete(socket));
      socket.close();
    } else {
      link.socket?.terminate();
    }
  }

  function dropSession(shard) {
    const { primary, handoff, retiring, session } = shard;
    shard.primary = shard.handoff = shard.session = undefined;
    if (session) for (const join of session.joins.values()) join.controller.abort();
    dispose(primary);
    dispose(handoff);
    if (retiring) {
      for (const socket of retiring) socket.terminate();
      retiring.clear();
    }
  }

  function removeShard(shard) {
    shards.delete(shard);
    clearTimeout(shard.retryTimer);
    dropSession(shard);
  }

  function loseSocket(link, reason) {
    const { shard } = link;
    if (link !== shard.primary && link !== shard.handoff) return;
    const lost = shard.session;
    dropSession(shard);
    if (!shard.rooms.size) {
      removeShard(shard);
      pump();
      return;
    }
    if (lost && Date.now() - lost.opened >= STABLE_SESSION_MS) {
      shard.backoff = 1000;
      shard.attempts = 0;
    }
    shard.attempts += 1;
    report({ reason, shardRooms: shard.rooms.size, attempt: shard.attempts });
    for (const room of shard.rooms) {
      const join = lost?.joins.get(room.id);
      reconnecting(room, join?.cancelled ? undefined : join, "connection-lost");
    }
    shard.retryTimer = setTimeout(() => {
      shard.retryTimer = undefined;
      pump();
    }, shard.backoff);
    shard.backoff = Math.min(shard.backoff * 2, STABLE_SESSION_MS);
  }

  function watch(link, duration) {
    clearTimeout(link.timer);
    // A link with no keepalive timeout never received its welcome.
    link.timer = setTimeout(() => loseSocket(link, link.keepalive ? "keepalive_timeout" : "welcome_timeout"), duration);
  }

  function openSocket(shard, url, replacing = false) {
    const link = { shard };
    if (replacing) {
      link.ready = new Promise((resolve) => {
        link.finish = resolve;
      });
      shard.handoff = link;
    } else {
      shard.primary = link;
    }
    try {
      link.socket = new WebSocketImpl(url, {
        followRedirects: false,
        handshakeTimeout: WELCOME_TIMEOUT_MS,
        maxPayload: 256 * 1024,
        perMessageDeflate: false,
      });
    } catch {
      loseSocket(link, "ws_construct_failed");
      return;
    }
    link.socket.on("error", () => loseSocket(link, "socket_error"));
    link.socket.on("close", () => loseSocket(link, "socket_closed"));
    link.socket.on("message", (data, binary) => {
      if (!binary && (link === shard.primary || link === shard.handoff)) receive(link, data);
    });
    watch(link, WELCOME_TIMEOUT_MS);
  }

  function welcome(link, welcomeSession) {
    const id = welcomeSession?.id;
    const timeout = welcomeSession?.keepalive_timeout_seconds;
    if (typeof id !== "string" || !id || !Number.isFinite(timeout) || timeout <= 0 || timeout > 600) return;
    const { shard } = link;
    link.keepalive = timeout * 1000;
    if (link === shard.handoff) {
      // Twitch migrates the existing subscription IDs. Keep both the join records and dedup set.
      const old = shard.primary;
      shard.primary = link;
      shard.handoff = undefined;
      shard.session.id = id;
      link.finish();
      link.finish = undefined;
      dispose(old, true);
      for (const join of shard.session.joins.values()) {
        if (!join.cancelled && join.joined) state(join.room, "connected");
      }
    } else {
      shard.session = { shard, id, opened: Date.now(), joins: new Map() };
    }
    watch(link, link.keepalive);
    pump();
  }

  function deliver(join, type, metadata, event) {
    const id = metadata.message_id;
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    if (seen.size > DEDUP_LIMIT) seen.delete(seen.values().next().value);
    const moderate = join.slots.get("channel.moderate");
    const typedModeration = type === "channel.chat.clear_user_messages" && moderate?.id && !moderate.retiring;
    emit({
      kind: "notification",
      broadcasterId: join.room.id,
      type,
      event,
      timestamp: metadata.message_timestamp,
      ...(typedModeration && { typedModeration: true }),
    });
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
    const { shard } = link;
    if (link !== shard.primary) return;
    const owner = shard.session;
    if (messageType === "session_reconnect") {
      if (shard.handoff) return;
      const url = reconnectUrl(payload?.session?.reconnect_url);
      if (!url) {
        loseSocket(link, "bad_reconnect_url");
        return;
      }
      watch(link, link.keepalive);
      for (const join of owner.joins.values()) {
        if (!join.cancelled && join.joined) state(join.room, "reconnecting");
      }
      openSocket(shard, url, true);
      return;
    }
    if (messageType !== "notification" && messageType !== "revocation" && messageType !== "session_keepalive") return;
    watch(link, link.keepalive);
    if (messageType === "session_keepalive") return;

    const subscription = payload?.subscription;
    const type = metadata.subscription_type;
    const join = owner.joins.get(subscription?.condition?.broadcaster_user_id);
    const slot = join?.slots.get(type);
    const id = subscription?.id;
    if (!slot || join.cancelled || slot.retiring || subscription.type !== type || typeof id !== "string" || !id)
      return;
    const event = payload.event;
    if (messageType === "notification" && event?.broadcaster_user_id !== join.room.id) return;
    if (slot.id === id) {
      if (messageType === "notification") deliver(join, type, metadata, event);
      else revoke(owner, join, type);
    } else if (slot.pending && join.wanted.includes(type)) {
      // Frames may arrive before the corresponding Helix response. Only use them if that response confirms the ID.
      const early = (slot.early ||= []);
      if (early.length === 16) early.shift();
      early.push({ id, metadata, event });
    }
  }

  function failRoom(owner, join, reason, status) {
    join.room.failure = reason;
    assign(join.room, undefined);
    state(join.room, "failed", reason);
    report({ reason: reason.replaceAll("-", "_"), broadcasterId: join.room.id, status });
    cancelJoin(owner, join);
  }

  function unavailable(join, type) {
    join.slots.delete(type);
    (join.unavailable ||= new Set()).add(type);
  }

  function revoke(owner, join, type) {
    if (ELEVATED.has(type)) unavailable(join, type);
    else {
      join.slots.delete(type);
      failRoom(owner, join, "subscription-revoked");
    }
    pump();
  }

  function deleteSubscription(owner, join, type, slot) {
    if (slot.retiring) return slot.retiring;
    const finish = () => {
      join.slots.delete(type);
      if (live(owner) && !join.cancelled) {
        reconcile(owner);
        pump();
      }
    };
    return (slot.retiring = helix.unsubscribe(slot.id).then(finish, finish));
  }

  function cancelJoin(owner, join) {
    if (join.cancelled) return;
    join.cancelled = true;
    // A live session's POST may already be accepted by Twitch; let it finish so retireJoin can
    // delete its returned ID. Only dropSession aborts requests, once the session itself is gone.
    for (const [type, slot] of join.slots) {
      if (!slot.id && !slot.pending) join.slots.delete(type);
    }
    if (!join.pending) void retireJoin(owner, join);
  }

  async function retireJoin(owner, join) {
    if (!live(owner)) return;
    // Keep the reservation until DELETEs settle so re-adding a room cannot race an old subscription.
    const deletes = [];
    for (const [type, slot] of join.slots) {
      if (slot.id) deletes.push(deleteSubscription(owner, join, type, slot));
    }
    await Promise.all(deletes);
    if (!live(owner)) return;
    owner.joins.delete(join.room.id);
    reconcile(owner);
    pump();
  }

  function reconcile(owner) {
    for (const join of owner.joins.values()) {
      if (join.cancelled) continue;
      join.wanted = typesFor(join.room);
      if (join.unavailable) {
        for (const type of join.unavailable) if (!join.wanted.includes(type)) join.unavailable.delete(type);
      }
      for (const [type, slot] of join.slots) {
        if (join.wanted.includes(type)) continue;
        if (slot.pending) slot.early = undefined;
        else if (slot.id) void deleteSubscription(owner, join, type, slot);
        else join.slots.delete(type);
      }
    }
    let free = freeSlots(owner.shard);
    for (const join of owner.joins.values()) {
      if (join.cancelled) continue;
      for (const type of join.wanted) {
        if (free <= 0) return;
        if (!join.slots.has(type) && !join.unavailable?.has(type)) {
          join.slots.set(type, {});
          free -= 1;
        }
      }
    }
  }

  function waitHandoff(join, link) {
    const { signal } = join.controller;
    if (!link || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      link.ready.then(done, done);
    });
  }

  async function subscribe(owner, join, type) {
    const { shard } = owner;
    const source = shard.primary;
    const request = () =>
      helix.subscribe({ type, broadcasterId: join.room.id, sessionId: owner.id, signal: join.controller.signal });
    try {
      return await request();
    } catch (error) {
      // A request sent on the old welcome ID can miss if Twitch moves the session mid-request.
      if (error?.status !== 404) throw error;
      while (shard.handoff && live(owner) && !join.cancelled && !join.controller.signal.aborted)
        await waitHandoff(join, shard.handoff);
      if (!live(owner) || join.cancelled || join.controller.signal.aborted || !join.wanted.includes(type))
        return undefined;
      if (source === shard.primary) throw error;
      return request();
    }
  }

  function slotReady(join, type, slot) {
    if (join.cancelled || slot.id || slot.pending || slot.retiring) return false;
    if (!join.wanted.includes(type) || join.unavailable?.has(type)) return false;
    // channel.chat.message is the documented join; the remaining chat room subscriptions wait for it so
    // one room consumes one join and does not count against the join limit several times over.
    if (type !== CHAT_TYPE && join.wanted.includes(CHAT_TYPE) && !join.slots.get(CHAT_TYPE)?.id) return false;
    return true;
  }

  function allSubscribed(join) {
    for (const [type, slot] of join.slots) {
      if (!slot.id && join.wanted.includes(type) && !join.unavailable?.has(type)) return false;
    }
    return true;
  }

  function settle(owner, join) {
    if (!live(owner) || join.cancelled || join.pending || !allSubscribed(join)) return;
    join.joined = true;
    state(join.room, owner.shard.handoff ? "reconnecting" : "connected");
  }

  async function provisionSlot(owner, join, type, slot) {
    try {
      let id;
      let error;
      try {
        id = await subscribe(owner, join, type);
      } catch (caught) {
        error = caught;
      } finally {
        slot.pending = false;
      }
      if (error) {
        if (!live(owner) || join.cancelled) return;
        if (!ELEVATED.has(type)) {
          failRoom(owner, join, error?.status === 429 ? "subscription-limit" : "subscription-failed", error?.status);
          return;
        }
        if (join.wanted.includes(type)) unavailable(join, type);
        else join.slots.delete(type);
        return;
      }
      slot.id = id;
      const { early } = slot;
      slot.early = undefined;
      if (!live(owner) || join.cancelled) {
        // A POST may finish after its session was dropped or cancelled. Remove a late subscription
        // when the transport is still running; Twitch drops it itself after close.
        if (id && !closed && !live(owner)) void helix.unsubscribe(id).catch(() => {});
        return;
      }
      if (!join.wanted.includes(type)) {
        if (id) void deleteSubscription(owner, join, type, slot);
        else join.slots.delete(type);
        return;
      }
      if (id && early) {
        for (const frame of early) {
          if (frame.id !== id) continue;
          if (frame.metadata.message_type === "revocation") {
            revoke(owner, join, type);
            break;
          }
          deliver(join, type, frame.metadata, frame.event);
        }
      }
    } finally {
      join.pending -= 1;
      inFlight -= 1;
      if (!join.cancelled) settle(owner, join);
      else if (!join.pending) void retireJoin(owner, join);
      pump();
    }
  }

  function startSlot(owner, join, type, slot) {
    slot.pending = true;
    join.pending += 1;
    inFlight += 1;
    void provisionSlot(owner, join, type, slot);
  }

  function dispatch(primary) {
    for (const room of rooms.values()) {
      if (inFlight >= MAX_IN_FLIGHT) return;
      if (!eligible(room)) continue;
      const shard = room.shard;
      const owner = shard?.session;
      const join = owner?.joins.get(room.id);
      if (!join || join.cancelled) continue;
      if (shard.handoff || shard.retryTimer || (shard.primary && !owner)) continue;
      for (const [type, slot] of join.slots) {
        if (inFlight >= MAX_IN_FLIGHT) return;
        if ((type === CHAT_TYPE) !== primary || !slotReady(join, type, slot)) continue;
        startSlot(owner, join, type, slot);
      }
    }
  }

  function pump() {
    clearTimeout(joinTimer);
    joinTimer = undefined;
    if (closed) return;
    for (const shard of shards) {
      if (!shard.rooms.size && !shard.session?.joins.size) removeShard(shard);
    }
    const now = Date.now();
    while (joinTimes.length && now - joinTimes[0] >= JOIN_WINDOW_MS) joinTimes.shift();
    for (const room of rooms.values()) {
      if (!eligible(room)) continue;
      let shard = room.shard;
      let owner = shard?.session;
      if (owner?.joins.has(room.id)) continue;
      if (shard?.handoff || shard?.retryTimer || (shard?.primary && !owner)) continue;
      // Re-adds and moves must wait for the previous join's DELETEs, even on another shard.
      if (hasJoin(room.id)) continue;
      if (joinTimes.length >= JOIN_LIMIT) {
        joinTimer ??= setTimeout(pump, joinTimes[0] + JOIN_WINDOW_MS - now);
        continue;
      }
      const wanted = typesFor(room);
      if (!shard) {
        let waiting = false;
        for (const candidate of shards) {
          if (plannedFree(candidate) < wanted.length) continue;
          if (candidate.session && !candidate.handoff && freeSlots(candidate) >= wanted.length) {
            shard = candidate;
            break;
          }
          waiting = true;
        }
        if (!shard) {
          if (waiting || shards.size >= MAX_SOCKETS) continue;
          shard = addShard();
        }
        assign(room, shard);
        owner = shard.session;
      }
      if (!owner) {
        openSocket(shard, ENDPOINT);
        continue;
      }
      if (freeSlots(shard) + VIEWER.length < wanted.length) continue;
      const slots = new Map();
      for (const type of wanted) slots.set(type, {});
      owner.joins.set(room.id, { room, slots, wanted, controller: new AbortController(), pending: 0 });
      joinTimes.push(now);
    }
    // Start every room's chat join before any room's remaining subscriptions.
    dispatch(true);
    dispatch(false);
  }

  return {
    setRooms(ids) {
      if (closed) return;
      const desired = new Set(ids);
      for (const [id, room] of rooms) {
        if (desired.has(id)) continue;
        rooms.delete(id);
        const owner = room.shard?.session;
        const join = owner?.joins.get(id);
        if (join) cancelJoin(owner, join);
        assign(room, undefined);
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
        else {
          state(room, "failed", "room-limit");
          report({ reason: "room_limit", broadcasterId: room.id });
        }
      }
      pump();
    },
    setAccess({ accountId, elevated, moderated }) {
      if (closed) return;
      access = { accountId, elevated, moderated: new Set(moderated) };
      rebalance();
      for (const { session } of shards) if (session) reconcile(session);
      pump();
    },
    // Open EventSub sockets, for the problem report.
    shardCount: () => shards.size,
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
      clearTimeout(joinTimer);
      for (const shard of shards) removeShard(shard);
      rooms.clear();
      seen.clear();
    },
  };
}
