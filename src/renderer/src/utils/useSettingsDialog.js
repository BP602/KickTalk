import { useCallback, useEffect } from "react";
import useChatStore from "../providers/ChatProvider";
import { getLiveNotificationRoster } from "./liveNotifications";

// Opens the Settings dialog with the current user and room roster.
export const useOpenSettings = () => {
  const currentUser = useChatStore((state) => state.currentUser);
  const kickProfileUnavailable = useChatStore((state) => state.kickProfileUnavailable);

  return useCallback(() => {
    const { chatrooms, pairs } = useChatStore.getState();
    return window.app.settingsDialog.open({
      userData: currentUser,
      kickUnavailable: kickProfileUnavailable,
      rooms: getLiveNotificationRoster(chatrooms, pairs),
    });
  }, [currentUser, kickProfileUnavailable]);
};

// Main asks the renderer to open Settings (the tray menu does) so the dialog receives the room roster.
// Mount this once per window, above any theme-specific chrome.
export const useSettingsOpenRequests = () => {
  const openSettings = useOpenSettings();
  useEffect(() => window.app?.settingsDialog?.onOpenRequest?.(openSettings), [openSettings]);
};
