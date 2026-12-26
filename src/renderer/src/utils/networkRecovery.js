import { useSyncExternalStore } from "react";

// One window `online` listener for the whole renderer. Image fallbacks scope their failure to the epoch it
// happened in, so reconnecting (e.g. after waking from suspend) gives every failed image another attempt.
let epoch = 0;
const listeners = new Set();
let attached = false;
let recoveryTimer = null;

const onOnline = () => {
  epoch += 1;
  listeners.forEach((notify) => notify());
  // Main owns the realtime sockets; tell it the network is back so a prompt
  // attempt can run instead of waiting out the capped backoff. The controller
  // rate-limits prompts and never resets a server-imposed Retry-After floor.
  if (typeof window !== "undefined" && window.app?.kick?.realtime?.networkRecovered) {
    void window.app.kick.realtime.networkRecovered().catch(() => {});
  }
};

// A chat connection coming up proves the network is back, even when Chromium never saw it go offline and so
// never fires `online` (seen after waking from suspend). Rooms connecting together cause one new epoch.
export const noteNetworkRecovered = () => {
  if (recoveryTimer) return;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    onOnline();
  }, 1_000);
};

const subscribe = (notify) => {
  if (!attached) {
    window.addEventListener("online", onOnline);
    attached = true;
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0 && attached) {
      window.removeEventListener("online", onOnline);
      attached = false;
    }
  };
};

export const getNetworkEpoch = () => epoch;
export const useNetworkEpoch = () => useSyncExternalStore(subscribe, getNetworkEpoch, () => 0);
