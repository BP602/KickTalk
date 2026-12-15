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
    resolve: (query) => call("resolve", query),
    badges: (broadcasterId) => call("badges", broadcasterId),
    emotes: (broadcasterId) => call("emotes", broadcasterId),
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
