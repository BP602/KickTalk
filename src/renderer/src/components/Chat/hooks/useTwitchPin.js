import { useEffect } from "react";
import useChatStore from "../../../providers/ChatProvider";

// Twitch sends no event when a pin changes, so the bar reads it again this often.
const REFRESH_MS = 60_000;

/**
 * The message pinned in Twitch room `roomId` (`twitch:<id>`), or null. Only moderators can read it, so it is read
 * while the signed-in account may moderate the room: on open, every minute, and just after the pin expires.
 * Polling pauses while the window is hidden and resumes with one immediate read when it is shown again.
 */
export function useTwitchPin(roomId) {
  const canModerate = useChatStore((state) => (roomId ? state.canModerateTwitch?.(roomId) === true : false));
  const refreshTwitchPin = useChatStore((state) => state.refreshTwitchPin);
  const pin = useChatStore((state) => (canModerate ? (state.twitchPins?.[roomId] ?? null) : null));
  const endsAt = pin?.endsAt ?? null;

  useEffect(() => {
    if (!roomId) return;
    void refreshTwitchPin(roomId);
    if (!canModerate) return;
    const refresh = () => void refreshTwitchPin(roomId);
    let timer;
    const start = () => {
      stop();
      timer = setInterval(refresh, REFRESH_MS);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        refresh();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [roomId, canModerate, refreshTwitchPin]);

  useEffect(() => {
    if (!roomId || !canModerate || !endsAt) return;
    const timer = setTimeout(() => void refreshTwitchPin(roomId), Math.max(0, Date.parse(endsAt) - Date.now()) + 1000);
    return () => clearTimeout(timer);
  }, [roomId, canModerate, endsAt, refreshTwitchPin]);

  return pin;
}
