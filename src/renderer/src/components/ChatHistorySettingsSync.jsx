import { useEffect } from "react";
import { useSettings } from "../providers/SettingsProvider";
import useChatStore from "../providers/ChatProvider";

/**
 * Component to sync chat history settings and chatroom limits from SettingsProvider to ChatProvider
 * This component ensures that chat message and room limits are updated when settings change
 */
const ChatHistorySettingsSync = () => {
  const { settings } = useSettings();
  const updateChatHistorySettings = useChatStore((state) => state.updateChatHistorySettings);
  const setRoomLimits = useChatStore((state) => state.setRoomLimits);
  const maxKickRooms = settings?.chatrooms?.maxKickRooms;
  const maxTwitchRooms = settings?.chatrooms?.maxTwitchRooms;

  useEffect(() => {
    setRoomLimits({ maxKickRooms, maxTwitchRooms });
  }, [maxKickRooms, maxTwitchRooms, setRoomLimits]);

  useEffect(() => {
    if (settings?.chatHistory) {
      // Sync chat history settings to the chat store
      updateChatHistorySettings(settings.chatHistory);
    }
  }, [settings?.chatHistory, updateChatHistorySettings]);

  return null; // This component doesn't render anything
};

export default ChatHistorySettingsSync;