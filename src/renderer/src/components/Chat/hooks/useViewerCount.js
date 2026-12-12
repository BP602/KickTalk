import { useEffect, useState } from "react";

const POLL_INTERVAL_MS = 60_000;

// The live viewer count of a livestream. Until the first refresh it is `initialViewers` (from the channel info); then
// it is Kick's latest count, refreshed on mount, every minute while the window is visible, and when the window becomes
// visible again. A failed refresh keeps the last count. Null when the count is unknown, there is no livestream, or the
// broadcaster hides it.
export function useViewerCount(livestreamId, initialViewers) {
  const [latest, setLatest] = useState(null);

  useEffect(() => {
    if (!livestreamId) return undefined;
    let active = true;
    const refresh = async () => {
      if (document.hidden) return;
      let result;
      try {
        result = await window.app.kick.getLivestreamViewers(livestreamId);
      } catch {
        // Offline or rate-limited: keep the last count and try again on the next refresh.
        return;
      }
      if (active && result) setLatest({ livestreamId, ...result });
    };
    const onVisibilityChange = () => {
      if (!document.hidden) refresh();
    };
    refresh();
    const timer = setInterval(refresh, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [livestreamId]);

  if (!livestreamId) return null;
  if (latest?.livestreamId === livestreamId) return latest.showViewCount ? latest.viewers : null;
  return Number.isSafeInteger(initialViewers) && initialViewers >= 0 ? initialViewers : null;
}
