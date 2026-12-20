import { useCallback } from "react";
import { GearIcon, BellIcon, PlusIcon, SignInIcon } from "@phosphor-icons/react";
import useChatStore from "../providers/ChatProvider";
import { getLiveNotificationRoster } from "../utils/liveNotifications";
import Updater from "./Updater";

export const LiquidGlassSidebarHeader = ({ onToggleAddChatroom }) => {
  return (
    <div className="lgSidebarHeader">
      <div className="lgWindowControls" role="group" aria-label="Window controls">
        <button
          type="button"
          className="lgTrafficDot lgTrafficClose"
          aria-label="Close"
          title="Close"
          onClick={() => window.app.close()}
        />
        <button
          type="button"
          className="lgTrafficDot lgTrafficMinimize"
          aria-label="Minimize"
          title="Minimize"
          onClick={() => window.app.minimize()}
        />
        <button
          type="button"
          className="lgTrafficDot lgTrafficMaximize"
          aria-label="Maximize"
          title="Maximize"
          onClick={() => window.app.maximize()}
        />
      </div>

      <div className="lgBrandRow">
        <span className="lgBrandTitle">KickTalk</span>
        <button
          type="button"
          className="lgCircleButton lgAddButton"
          aria-label="Add chatroom"
          aria-haspopup="dialog"
          title="Add chatroom"
          onClick={onToggleAddChatroom}>
          <PlusIcon size={17} weight="bold" aria-hidden="true" />
        </button>
      </div>

      <Updater />
      <div className="lgChannelsHeading">Channels</div>
    </div>
  );
};

export const LiquidGlassSidebarFooter = ({ mentionsOpen = false, onToggleMentions }) => {
  const currentUser = useChatStore((state) => state.currentUser);
  const kickProfileUnavailable = useChatStore((state) => state.kickProfileUnavailable);
  const twitchAccountId = useChatStore((state) => state.twitchStatus?.account?.id);

  const openSettings = useCallback(() => {
    const { chatrooms, pairs } = useChatStore.getState();
    return window.app.settingsDialog.open({
      userData: currentUser,
      kickUnavailable: kickProfileUnavailable,
      rooms: getLiveNotificationRoster(chatrooms, pairs),
    });
  }, [currentUser, kickProfileUnavailable]);

  const handleAuthBtn = useCallback((event) => {
    window.app.authDialog.open({ cords: [event.clientX, event.clientY] });
  }, []);

  const showMentions = Boolean(currentUser?.id || twitchAccountId);
  const showSignIn = !currentUser?.id && !kickProfileUnavailable;

  return (
    <div className="lgSidebarFooter">
      <button type="button" className="lgSettingsPill" onClick={openSettings}>
        <GearIcon size={17} weight="regular" aria-hidden="true" />
        <span>Settings</span>
      </button>

      {showSignIn && (
        <button
          type="button"
          className="lgCircleButton"
          aria-label="Sign in to Kick"
          title="Sign in to Kick"
          onClick={handleAuthBtn}>
          <SignInIcon size={16} weight="bold" aria-hidden="true" />
        </button>
      )}

      {showMentions && (
        <button
          type="button"
          className="lgCircleButton"
          aria-label="Mentions"
          aria-pressed={mentionsOpen}
          title="Mentions"
          onClick={onToggleMentions}>
          <BellIcon size={17} weight={mentionsOpen ? "fill" : "regular"} aria-hidden="true" />
        </button>
      )}
    </div>
  );
};
