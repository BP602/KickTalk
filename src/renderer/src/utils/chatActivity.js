import { createContext, useContext, useSyncExternalStore } from "react";

// How long a chat pane goes without a new message or input before it counts as quiet.
export const QUIET_MS = 30_000;

// One per chat pane. `touch` runs for every pointer move, so it only notes the time; a single timer, which exists only
// while something subscribes, checks later whether the pane went quiet.
export const createChatActivity = (quietMs = QUIET_MS) => {
  const listeners = new Set();
  let lastAt = performance.now();
  let active = true;
  let timer = null;

  const set = (value) => {
    active = value;
    listeners.forEach((listener) => listener());
  };
  const check = () => {
    const left = lastAt + quietMs - performance.now();
    timer = left > 0 ? setTimeout(check, left) : null;
    if (timer === null) set(false);
  };

  return {
    touch() {
      lastAt = performance.now();
      if (active) return;
      set(true);
      if (listeners.size && timer === null) check();
    },
    subscribe(listener) {
      listeners.add(listener);
      if (active && timer === null) timer = setTimeout(check, Math.max(0, lastAt + quietMs - performance.now()));
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        clearTimeout(timer);
        timer = null;
      };
    },
    isActive: () => active,
  };
};

export const ChatActivityContext = createContext(null);

const subscribeNever = () => () => {};
const always = () => true;

// Whether the surrounding chat is in use. Always true outside a chat pane or when the caller does not care.
export const useChatActive = (enabled) => {
  const activity = useContext(ChatActivityContext);
  const followed = enabled ? activity : null;
  return useSyncExternalStore(followed?.subscribe ?? subscribeNever, followed?.isActive ?? always, always);
};
