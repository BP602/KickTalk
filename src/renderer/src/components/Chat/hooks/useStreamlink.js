import { useCallback, useEffect, useState } from "react";

const DISABLED = { enabled: false, quality: "best" };

/**
 * The saved Streamlink settings, kept current, and `launch(platform, channel)`, which opens a Kick slug or Twitch
 * login in Streamlink. A missing Streamlink install turns the setting off and tells the user why.
 */
export function useStreamlink() {
  const [settings, setSettings] = useState(DISABLED);

  useEffect(() => {
    let unsubscribe = () => {};
    let active = true;
    Promise.resolve()
      .then(() => window.app.store.get("streamlink"))
      .then(
        (saved) => {
          if (active && saved) setSettings(saved);
        },
        (error) => console.error("Failed to get Streamlink settings:", error),
      );
    try {
      unsubscribe = window.app.store.onUpdate((delta) => {
        if (delta && Object.prototype.hasOwnProperty.call(delta, "streamlink")) setSettings(delta.streamlink || DISABLED);
      });
    } catch (error) {
      console.warn("Failed to subscribe to settings updates:", error);
    }
    return () => {
      active = false;
      try {
        unsubscribe?.();
      } catch {}
    };
  }, []);

  const launch = useCallback(
    async (platform, channel) => {
      try {
        const { available } = await window.app.utils.checkStreamlinkAvailable();
        if (!available) {
          try {
            await window.app.store.set("streamlink", { ...settings, enabled: false });
          } catch {}
          window.app.utils.showNotification({
            type: "warning",
            title: "Streamlink Not Available",
            message: "Streamlink is not installed. Please install it and re-enable in Settings.",
            buttons: ["OK"],
          });
          return;
        }
        const result = await window.app.utils.launchStreamlink(channel, platform);
        if (!result.success) console.error("Failed to launch Streamlink:", result.error);
      } catch (error) {
        console.error("Error launching Streamlink:", error);
      }
    },
    [settings],
  );

  return { enabled: Boolean(settings.enabled), launch };
}
