import { useCallback, useEffect, useSyncExternalStore } from "react";
import { buildBadgeFromData, buildPaintFromData } from "../providers/CosmeticsProvider";

// Who 7TV reports in each open channel, collected by the chat window from the moment it opens the channel, so the
// chatters dialog shows everyone seen since then however often it is reopened.
//
// 7TV announces a user's entitlements to a channel's subscribers each time their client sends presence there: the 7TV
// extension sends it on joining and on chatting, KickTalk on the schedule in kickPresence.js. Each connection hears
// about a user once, and only users with a 7TV badge, paint or personal emote set are announced at all. Dispatches name
// no channel, so each channel gets its own connection; the same subscription sends each paint and badge definition
// before the first entitlement that uses it.

export const STV_EVENT_API = "wss://events.7tv.io/v3";
const RECONNECT_MS = 5_000;
// A shared outage closes every channel together; space out their reconnects over at most this window.
const RECONNECT_SPACING_MS = 100;
const MAX_RETRY_STAGGER_MS = 5_000;
// A burst of new channels opens only this many 7TV connections at once; each settled handshake frees the next.
const MAX_INITIAL_STARTS = 5;
// A handshake that never opens or closes gives up its slot after this long, so a stalled connection cannot hold the queue.
const INITIAL_START_DEADLINE_MS = 500;
const NONE = [];

// Kick user id of the channel → { id, socket, admission, users, paints, badges, list }.
const channels = new Map();
// Kick user id of the channel → { id, entry, dueAt, retryAt } for channels waiting to reconnect at an absolute time.
const retries = new Map();
// Kick user id of the channel → callbacks to run when its list changes.
const listeners = new Map();
// New channels waiting for an initial connection slot, and the entries currently holding one → handshake deadline.
const initialQueue = [];
const starting = new Map();
let retryTimer = null;
let admissionTimer = null;

// The Kick identity and selected 7TV paint and badge of the user an entitlement dispatch names, or null when they have
// no Kick connection.
export function presenceUser(body) {
  const user = body?.object?.user;
  const kick = user?.connections?.find((connection) => connection.platform === "KICK");
  if (!user?.id || !kick?.id || !kick.username) return null;
  return {
    kickId: String(kick.id),
    username: kick.username,
    displayName: kick.display_name || kick.username,
    paintId: user.style?.paint_id || null,
    badgeId: user.style?.badge_id || null,
  };
}

// The paint or badge a cosmetic dispatch defines, keyed by kind, or null for anything else.
const cosmeticDefinition = (body) => {
  const object = body?.object;
  if (!object || object.user) return null;
  const build = { PAINT: buildPaintFromData, BADGE: buildBadgeFromData }[object.kind];
  const cosmetic = build?.(object.data);
  return cosmetic ? { key: object.kind === "PAINT" ? "paints" : "badges", cosmetic } : null;
};

const changed = (id) => {
  const entry = channels.get(id);
  if (entry) entry.list = null;
  listeners.get(id)?.forEach((listener) => listener());
};

const takeDueRetry = (now) => {
  let due = null;
  for (const retry of retries.values()) {
    if (retry.retryAt > now) continue;
    if (due && retry.retryAt >= due.retryAt) continue;
    due = retry;
  }
  if (due) retries.delete(due.id);
  return due;
};

const drainRetries = () => {
  retryTimer = null;
  try {
    for (let due = takeDueRetry(Date.now()); due; due = takeDueRetry(Date.now())) {
      if (channels.get(due.id) === due.entry) connect(due.id, due.entry);
    }
  } finally {
    armRetry();
  }
};

const armRetry = () => {
  clearTimeout(retryTimer);
  retryTimer = null;
  let next = null;
  for (const retry of retries.values()) {
    if (!next || retry.retryAt < next.retryAt) next = retry;
  }
  if (next) retryTimer = setTimeout(drainRetries, Math.max(0, next.retryAt - Date.now()));
};

const assignRetries = () => {
  const pending = [...retries.values()].sort((a, b) => a.dueAt - b.dueAt);
  let previousAt = -Infinity;
  for (const retry of pending) {
    retry.retryAt = Math.min(
      Math.max(retry.dueAt, previousAt + RECONNECT_SPACING_MS),
      retry.dueAt + MAX_RETRY_STAGGER_MS,
    );
    previousAt = retry.retryAt;
  }
  armRetry();
};

const cancelRetry = (id) => {
  if (!retries.delete(id)) return;
  assignRetries();
};

const scheduleRetry = (id, entry) => {
  const dueAt = Date.now() + RECONNECT_MS;
  retries.set(id, { id, entry, dueAt, retryAt: dueAt });
  assignRetries();
};

const releaseInitial = (entry) => {
  if (entry.admission !== "starting") return;
  entry.admission = null;
  starting.delete(entry);
  pumpInitial();
};

const armAdmissionTimer = () => {
  clearTimeout(admissionTimer);
  admissionTimer = null;
  let next = Infinity;
  for (const deadline of starting.values()) {
    if (deadline < next) next = deadline;
  }
  if (next !== Infinity) admissionTimer = setTimeout(expireInitial, Math.max(0, next - Date.now()));
};

const expireInitial = () => {
  admissionTimer = null;
  const now = Date.now();
  for (const [entry, deadline] of starting) {
    if (deadline > now) continue;
    starting.delete(entry);
    if (entry.admission === "starting") {
      entry.admission = null;
      if (entry.socket) entry.socket.onopen = null;
    }
  }
  pumpInitial();
};

const pumpInitial = () => {
  while (starting.size < MAX_INITIAL_STARTS && initialQueue.length > 0) {
    const entry = initialQueue.shift();
    if (entry.admission !== "queued" || channels.get(entry.id) !== entry) continue;
    entry.admission = "starting";
    starting.set(entry, Date.now() + INITIAL_START_DEADLINE_MS);
    connect(entry.id, entry, true);
  }
  armAdmissionTimer();
};

const connect = (id, entry, initial = false) => {
  const socket = new WebSocket(STV_EVENT_API);
  entry.socket = socket;
  if (initial) {
    socket.onopen = () => {
      socket.onopen = null;
      if (entry.socket !== socket) return;
      releaseInitial(entry);
    };
  }
  socket.onmessage = ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.op === 1) {
      const condition = { platform: "KICK", ctx: "channel", id };
      socket.send(JSON.stringify({ op: 35, d: { type: "entitlement.*", condition } }));
      return;
    }
    if (message.op !== 0) return;

    if (message.d?.type === "cosmetic.create") {
      const definition = cosmeticDefinition(message.d.body);
      if (!definition || entry[definition.key].has(definition.cosmetic.id)) return;
      entry[definition.key].set(definition.cosmetic.id, definition.cosmetic);
      changed(id);
      return;
    }

    if (message.d?.type !== "entitlement.create") return;
    const user = presenceUser(message.d.body);
    if (!user) return;
    // One user has an entitlement per badge, paint and emote set; only a new user or a changed style updates the list.
    const known = entry.users.get(user.kickId);
    if (known && known.paintId === user.paintId && known.badgeId === user.badgeId) return;
    entry.users.set(user.kickId, user);
    changed(id);
  };
  socket.onclose = () => {
    socket.onclose = null;
    socket.onopen = null;
    if (entry.socket !== socket) return;
    releaseInitial(entry);
    scheduleRetry(id, entry);
  };
};

// Collects presence for exactly these channels (Kick user ids): starts the new ones and forgets the rest.
export function syncStvPresence(channelIds) {
  const wanted = new Set(channelIds.map(String));
  for (const [id, entry] of channels) {
    if (wanted.has(id)) continue;
    cancelRetry(id);
    if (entry.admission === "queued") {
      const index = initialQueue.indexOf(entry);
      if (index !== -1) initialQueue.splice(index, 1);
    } else if (entry.admission === "starting") {
      starting.delete(entry);
    }
    entry.admission = null;
    if (entry.socket) {
      entry.socket.onopen = null;
      entry.socket.onclose = null;
      entry.socket.close();
    }
    channels.delete(id);
    changed(id);
  }
  for (const id of wanted) {
    if (channels.has(id)) continue;
    const entry = {
      id,
      socket: null,
      admission: "queued",
      users: new Map(),
      paints: new Map(),
      badges: new Map(),
      list: null,
    };
    channels.set(id, entry);
    initialQueue.push(entry);
  }
  pumpInitial();
}

// The users seen in a channel so far, each with their 7TV paint and badge (or null). Stable until the list changes.
export function getStvPresence(channelId) {
  const entry = channelId ? channels.get(String(channelId)) : null;
  if (!entry) return NONE;
  entry.list ??= [...entry.users.values()].map(({ paintId, badgeId, ...user }) => ({
    ...user,
    paint: (paintId && entry.paints.get(paintId)) || null,
    badge: (badgeId && entry.badges.get(badgeId)) || null,
  }));
  return entry.list;
}

// Runs `listener` whenever the channel's list changes; returns the unsubscribe function.
export function subscribeStvPresence(channelId, listener) {
  const id = String(channelId);
  if (!listeners.has(id)) listeners.set(id, new Set());
  listeners.get(id).add(listener);
  return () => {
    listeners.get(id)?.delete(listener);
    if (listeners.get(id)?.size === 0) listeners.delete(id);
  };
}

// Keeps presence collected for these channels while the calling component is mounted.
export function useStvPresenceTracking(channelIds) {
  useEffect(() => syncStvPresence(channelIds), [channelIds]);
  useEffect(() => () => syncStvPresence([]), []);
}

// The users 7TV has reported in a channel, re-rendering as more arrive.
export function useStvChannelPresence(channelId) {
  const subscribe = useCallback((listener) => subscribeStvPresence(channelId, listener), [channelId]);
  return useSyncExternalStore(subscribe, () => getStvPresence(channelId));
}
