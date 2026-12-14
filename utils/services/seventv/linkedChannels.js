import queueChannelFetch from "../../fetchQueue.js";
import { getLinkedConnections } from "./stvAPI.js";

const MAX_CANDIDATES = 5;

const twitch = () => globalThis.window?.app?.twitch;

// Kick lookups only ever need the broadcaster identity; the signal (speculative discovery only) lets the queue drop them.
const kickLookup = (signal) => (signal ? { identityOnly: true, signal } : { identityOnly: true });

const normalizeHandle = (handle) =>
  String(handle ?? "")
    .trim()
    .replace(/^@/, "");

// Native broadcaster ID of a raw Kick channel (the ID 7TV links accounts by).
export const kickBroadcasterId = (channel) => {
  const id = channel?.user_id ?? channel?.user?.id;
  return id == null || id === "" ? null : String(id);
};

const twitchBroadcasterId = (channel) => (channel?.id == null || channel.id === "" ? null : String(channel.id));

export const broadcasterId = (platform, channel) =>
  platform === "kick" ? kickBroadcasterId(channel) : platform === "twitch" ? twitchBroadcasterId(channel) : null;

// Raw Kick channel (queueChannelFetch response) or Twitch DTO for a typed handle; null when absent.
export const resolveChannel = async (platform, handle) => {
  const name = normalizeHandle(handle);
  if (!name) return null;
  if (platform === "kick") {
    const channel = await queueChannelFetch(name, kickLookup());
    return channel && channel !== "error" && channel.user && kickBroadcasterId(channel) ? channel : null;
  }
  if (platform === "twitch") {
    const channel = await twitch()?.resolve({ login: name.toLowerCase(), identityOnly: true });
    return channel && twitchBroadcasterId(channel) ? channel : null;
  }
  return null;
};

const resolveTwitchById = async (id) => {
  const channel = await twitch()?.resolve({ id, identityOnly: true });
  // Reject a response for any other ID rather than trusting it.
  return channel && twitchBroadcasterId(channel) === id ? channel : null;
};

// Kick resolves by slug only, so a stale (renamed) connection name must land on the same user ID.
const resolveKickById = async (connection, signal) => {
  const names = [...new Set([connection.username, connection.username.replaceAll("_", "-")])].filter(Boolean);
  for (const name of names) {
    if (signal?.aborted) return null;
    const channel = await queueChannelFetch(name, kickLookup(signal));
    if (signal?.aborted) return null;
    if (channel && channel !== "error" && channel.user && kickBroadcasterId(channel) === connection.id) {
      return channel;
    }
  }
  return null;
};

const settle = async (task, signal) => {
  if (signal?.aborted) return null;
  try {
    return await task();
  } catch {
    return null;
  }
};

// The single open room that 7TV links to `resolved`, or null if none match or the match is ambiguous.
// Open rooms already carry their native IDs, so no provider lookup or Twitch account is needed.
export const findOpenCounterpart = async (platform, resolved, rooms) => {
  const other = platform === "kick" ? "twitch" : platform === "twitch" ? "kick" : null;
  const id = other && rooms.length ? broadcasterId(platform, resolved) : null;
  if (!id) return null;
  let connections;
  try {
    connections = await getLinkedConnections(platform, id);
  } catch {
    return null;
  }
  const linked = new Set(connections.filter((connection) => connection.platform === other).map(({ id }) => id));
  let match = null;
  for (const room of rooms) {
    const id = other === "twitch" ? String(room.broadcasterId ?? "") : kickBroadcasterId(room.streamerData);
    if (!linked.has(id)) continue;
    if (match) return null;
    match = room;
  }
  return match;
};

// Counterpart channels of a resolved channel, via 7TV user.connections on the native ID.
// Null means the 7TV lookup failed; an empty list means no verified channel or a superseded request.
// A caller that aborts must ignore the result. The signal never reaches Twitch IPC.
export const findLinkedChannels = async (platform, resolved, signal) => {
  const other = platform === "kick" ? "twitch" : platform === "twitch" ? "kick" : null;
  const id = other && broadcasterId(platform, resolved);
  if (!id || signal?.aborted) return [];
  let connections;
  try {
    connections = await getLinkedConnections(platform, id, { signal });
  } catch {
    return signal?.aborted ? [] : null;
  }
  if (signal?.aborted) return [];
  const seen = new Set();
  const candidates = connections
    .filter((connection) => {
      if (connection.platform !== other || seen.has(connection.id)) return false;
      seen.add(connection.id);
      return other === "twitch" || Boolean(connection.username);
    })
    .slice(0, MAX_CANDIDATES);
  if (other === "twitch") {
    const found = await Promise.all(
      candidates.map((connection) => settle(() => resolveTwitchById(connection.id), signal)),
    );
    return signal?.aborted ? [] : found.filter(Boolean);
  }
  const found = [];
  for (const connection of candidates) {
    if (signal?.aborted) return [];
    const channel = await settle(() => resolveKickById(connection, signal), signal);
    if (channel) found.push(channel);
  }
  return signal?.aborted ? [] : found;
};
