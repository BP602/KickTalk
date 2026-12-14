export const CHAT_REFRESH_STOPS = ["custom", 15, 20, 30, 60, 75, 90, 120, 144, 165, 180, 240, 360, "display"];
export const DEFAULT_CHAT_FPS = 60;

export function chatRefreshMode(chatrooms) {
  const mode = chatrooms?.refreshMode;
  if (CHAT_REFRESH_STOPS.includes(mode)) return mode;
  // Preserve the actual cadence of profiles saved before the FPS slider.
  if (mode === "economy") return 20;
  if (mode === "balanced") return DEFAULT_CHAT_FPS;
  return chatrooms?.batching && chatrooms.batchingInterval > 0 ? "custom" : DEFAULT_CHAT_FPS;
}

export function chatRefreshInterval(chatrooms) {
  const mode = chatRefreshMode(chatrooms);
  if (mode === "display") return 0;
  if (mode === "custom") return chatrooms.batchingInterval || 0;
  return 1000 / mode;
}
