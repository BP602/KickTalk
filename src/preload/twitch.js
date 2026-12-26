// Renderer-facing Twitch bridge, exposed as window.app.twitch. It only forwards to main, which validates
// every request and the sending window; no credentials or Twitch network access exist in the renderer.

const subscribe = (ipcRenderer, channel, callback) => {
  if (typeof callback !== "function") return () => {};
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

export function createTwitchBridge(ipcRenderer) {
  const call = (method, ...args) => ipcRenderer.invoke(`twitch:${method}`, ...args);

  return {
    status: () => call("status"),
    login: () => call("login"),
    cancel: () => call("cancel"),
    logout: () => call("logout"),
    // Opt in or out of streamer and moderator events; opting in may open Twitch's consent page.
    setElevated: (enabled) => call("elevated", enabled),
    // Opt in or out of moderation actions; opting in may open Twitch's consent page.
    setModeration: (enabled) => call("moderation", enabled),
    // Delete, pin or unpin a message, or time out, ban or unban a user: `{ accountId, broadcasterId, action, userId?,
    // messageId?, duration?, reason? }`, answered `{ ok }` or `{ ok: false, reason }`.
    moderate: (payload) => call("moderate", payload),
    // The room's pinned message for a moderator, `{ accountId, broadcasterId }`, answered `{ ok: true, pin }` (null
    // when none is pinned) or `{ ok: false, reason }`.
    pinned: (payload) => call("pinned", payload),
    // The channels the account moderates, `{ accountId, ids }`, and the changes to that list.
    moderatedChannels: () => call("moderated"),
    onModeratedChanged: (callback) => subscribe(ipcRenderer, "twitch:moderatedChanged", callback),
    resolve: (query) => call("resolve", query),
    // `fresh` skips main's session cache for the global sets on a manual refresh.
    badges: (broadcasterId, fresh = false) => call("badges", { broadcasterId, fresh }),
    emotes: (broadcasterId, fresh = false) => call("emotes", { broadcasterId, fresh }),
    // The room's chat modes, or null when unavailable.
    chatSettings: (broadcasterId) => call("chatSettings", broadcasterId),
    send: (payload) => call("send", payload),
    setRooms: (broadcasterIds) => call("setRooms", broadcasterIds),
    retry: (broadcasterId) => call("retry", broadcasterId),
    // Recent chat history; main sends it only when the user has opted in to the history service.
    history: (query) => call("history", query),
    // Muted Twitch users of the signed-in account, `{ revision, accountId, users: [{ id, username }] }`. The chat
    // window publishes the list and answers unmute requests; Settings lists them, asks, and follows the changes.
    muted: () => call("muted"),
    publishMuted: (snapshot) => call("mutedPublish", snapshot),
    unmute: (accountId, userId) => call("unmute", { accountId, userId }),
    onMutedChanged: (callback) => subscribe(ipcRenderer, "twitch:mutedChanged", callback),
    onUnmuteRequest: (callback) => subscribe(ipcRenderer, "twitch:unmuteRequest", callback),
    onStatus: (callback) => subscribe(ipcRenderer, "twitch:statusChanged", callback),
    onEvent: (callback) => subscribe(ipcRenderer, "twitch:event", callback),
  };
}
