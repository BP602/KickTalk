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
    resolve: (query) => call("resolve", query),
    badges: (broadcasterId) => call("badges", broadcasterId),
    emotes: (broadcasterId) => call("emotes", broadcasterId),
    send: (payload) => call("send", payload),
    setRooms: (broadcasterIds) => call("setRooms", broadcasterIds),
    retry: (broadcasterId) => call("retry", broadcasterId),
    // Recent chat history; main sends it only when the user has opted in to the history service.
    history: (query) => call("history", query),
    onStatus: (callback) => subscribe(ipcRenderer, "twitch:statusChanged", callback),
    onEvent: (callback) => subscribe(ipcRenderer, "twitch:event", callback),
  };
}
