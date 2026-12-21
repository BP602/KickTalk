import { useState, useEffect, useCallback } from "react";
import { IconButton } from "@carbon/react";
import { MinusIcon, SquareIcon, XIcon, GearIcon, SignInIcon, BellIcon, PlusIcon } from "@phosphor-icons/react";

import "@assets/styles/components/TitleBar.scss";
import Updater from "./Updater";
import SplitPaneDropButton from "./SplitPaneDropButton";
import useChatStore from "../providers/ChatProvider";
import { getLiveNotificationRoster } from "../utils/liveNotifications";

const TitleBar = ({ mentionsOpen = false, onToggleMentions, onToggleAddChatroom, swiss, isConsole = false }) => {
  const [appInfo, setAppInfo] = useState({});
  const currentUser = useChatStore((state) => state.currentUser);
  const kickProfileUnavailable = useChatStore((state) => state.kickProfileUnavailable);
  const twitchAccountId = useChatStore((state) => state.twitchStatus?.account?.id);
  const cacheCurrentUser = useChatStore((state) => state.cacheCurrentUser);

  useEffect(() => {
    const getAppInfo = async () => {
      const appInfo = await window.app.getAppInfo();
      setAppInfo(appInfo);
    };

    getAppInfo();
    
    // Cache user info if not already cached
    if (!currentUser) {
      cacheCurrentUser();
    }
  }, [currentUser, cacheCurrentUser]);

  const openSettings = useCallback(() => {
    const { chatrooms, pairs } = useChatStore.getState();
    return window.app.settingsDialog.open({
      userData: currentUser,
      kickUnavailable: kickProfileUnavailable,
      rooms: getLiveNotificationRoster(chatrooms, pairs),
    });
  }, [currentUser, kickProfileUnavailable]);

  useEffect(() => window.app?.settingsDialog?.onOpenRequest?.(openSettings), [openSettings]);

  const handleAuthBtn = useCallback((e) => {
    const cords = [e.clientX, e.clientY];

    window.app.authDialog.open({ cords });
  }, []);

  return (
    <div className="titleBar">
      <div className="titleBarLeft">
        {isConsole ? (
          <>
            <span className="consoleBrandMark" aria-hidden="true" />
            <span className="titleBarBrand">KICKTALK</span>
            <span className="titleBarVersion">{appInfo.appVersion}</span>
            <span className="consoleBrandDivider" aria-hidden="true" />
            <span className="consoleBrandTagline">MULTI-PLATFORM LIVESTREAM CHAT CLIENT</span>
          </>
        ) : swiss ? (
          <>
            <span className="titleBarBrand">KickTalk</span>
            <span className="titleBarVersion">v {appInfo.appVersion}</span>
          </>
        ) : (
          <span className="titleBarBrand">KickTalk {appInfo.appVersion}</span>
        )}
      </div>

      <Updater />

      <div className="titleBarRight">
        <div className="titleBarControls">
          <IconButton
            className="titleBarAddChatroomBtn"
            wrapperClasses="titleBarIconSlot"
            kind="ghost"
            size="sm"
            label="Add chatroom"
            align="bottom-end"
            aria-haspopup="dialog"
            onClick={onToggleAddChatroom}>
            <PlusIcon weight="bold" size={14} aria-hidden="true" />
          </IconButton>
          <SplitPaneDropButton />
          {!currentUser?.id && !kickProfileUnavailable && (
            <IconButton
              className="titleBarSignInBtn"
              wrapperClasses="titleBarIconSlot"
              kind="ghost"
              size="sm"
              label="Sign in to Kick"
              align="bottom-end"
              onClick={handleAuthBtn}>
              <SignInIcon weight="bold" size={14} aria-hidden="true" />
            </IconButton>
          )}
          {(currentUser?.id || twitchAccountId) && (
            <IconButton
              className="titleBarMentionsBtn"
              wrapperClasses="titleBarIconSlot"
              kind="ghost"
              size="sm"
              label="Mentions"
              align="bottom-end"
              aria-pressed={mentionsOpen}
              onClick={onToggleMentions}>
              <BellIcon weight={mentionsOpen ? "fill" : "bold"} size={14} aria-hidden="true" />
            </IconButton>
          )}
          <IconButton
            className="titleBarSettingsBtn"
            wrapperClasses="titleBarIconSlot"
            kind="ghost"
            size="sm"
            label="Settings"
            align="bottom-end"
            onClick={openSettings}>
            <GearIcon weight="bold" size={14} aria-hidden="true" />
          </IconButton>
          <button className="minimize" onClick={() => window.app.minimize()}>
            <MinusIcon weight="bold" size={12} aria-label="Minimize" />
          </button>
          <button className="maximize" onClick={() => window.app.maximize()}>
            <SquareIcon weight="bold" size={12} aria-label="Maximize" />
          </button>
          <button className="close" onClick={() => window.app.close()}>
            <XIcon weight="bold" size={14} aria-label="Close" />
          </button>
        </div>
      </div>
    </div>
  );
};

export default TitleBar;
