// Decides whether DevTools may be opened automatically at window creation.
// Only an explicit opt-in in development does that; production never opens them
// automatically. F12 still toggles DevTools in development (optimizer.watchWindowShortcuts).
export const isDevToolsEnabled = (isDev, value) =>
  Boolean(isDev) && ["1", "true"].includes(String(value ?? "").trim().toLowerCase());
