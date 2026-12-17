import "../../../assets/styles/dialogs/Settings.scss";
import "@assets/styles/dialogs/SettingsCarbon.scss";
import { useEffect, useState } from "react";
import { useSettings } from "../../../providers/SettingsProvider";

import { GeneralSection } from "./Sections/General";
import { AccountsSection } from "./Sections/Accounts";
import { TabsSection } from "./Sections/Tabs";
import { ExternalPlayersSection } from "./Sections/ExternalPlayers";
import { AppearanceSection } from "./Sections/Appearance";
import { PerformanceSection } from "./Sections/Performance";
import { MentionsSection } from "./Sections/Mentions";
import { TelemetrySection } from "./Sections/Telemetry";
import { ChatEventsSection } from "./Sections/ChatEvents";
import { LiveNotificationsSection } from "./Sections/LiveNotifications";
import { LIVE_ROOM_ID } from "../../../utils/liveNotifications";
import SettingsHeader from "./SettingsHeader";
import SettingsMenu from "./SettingsMenu";
import AboutSection from "./Sections/About";
import { ModerationSection } from "./Sections/Moderation";
import { MutedUsersSection } from "./Sections/MutedUsers";

const Settings = () => {
  const { updateSettings, settings } = useSettings();
  const [activeSection, setActiveSection] = useState("general");
  const [settingsData, setSettingsData] = useState(null);
  const [liveRooms, setLiveRooms] = useState([]);
  const [kickAccount, setKickAccount] = useState(null);
  const [kickUnavailable, setKickUnavailable] = useState(false);
  const [appInfo, setAppInfo] = useState(null);

  useEffect(() => {
    const getAppInfo = async () => {
      const info = await window.app.getAppInfo();
      setAppInfo(info);
    };
    getAppInfo();
  }, []);

  useEffect(() => {
    const handleDialogData = (data) => {
      // The live-notification roster uses string IDs, including for Kick; a combined tab lists both rooms.
      if (Array.isArray(data?.rooms)) {
        setLiveRooms(
          data.rooms.filter(
            ({ id, ids }) =>
              LIVE_ROOM_ID.test(id) && Array.isArray(ids) && ids.length > 0 && ids.every((roomId) => LIVE_ROOM_ID.test(roomId)),
          ),
        );
      }
      if (Object.hasOwn(data ?? {}, "userData")) {
        setKickAccount(data.userData);
        setKickUnavailable(data.kickUnavailable === true);
      }
      if (JSON.stringify(data?.settings) !== JSON.stringify(settingsData)) {
        setSettingsData(data?.settings);
      }
    };

    const cleanupUserData = window.app.settingsDialog.onData(handleDialogData);
    return () => {
      cleanupUserData();
    };
  }, [settingsData]);

  useEffect(() => {
    if (settings && JSON.stringify(settings) !== JSON.stringify(settingsData)) {
      setSettingsData(settings);
    }
  }, [settings]);

  const changeSetting = (key, value) => {
    try {
      updateSettings(key, value);
    } catch (error) {
      console.error("[Settings]: Failed to save setting:", error);
    }
  };

  const pages = {
    general: <GeneralSection settingsData={settingsData} onChange={changeSetting} />,
    accounts: (
      <AccountsSection
        kickAccount={kickAccount}
        kickUnavailable={kickUnavailable}
        settingsData={settingsData}
        onChange={changeSetting}
      />
    ),
    tabs: <TabsSection settingsData={settingsData} onChange={changeSetting} />,
    externalPlayers: <ExternalPlayersSection settingsData={settingsData} onChange={changeSetting} />,
    appearance: <AppearanceSection settingsData={settingsData} onChange={changeSetting} />,
    chatEvents: <ChatEventsSection settingsData={settingsData} onChange={changeSetting} />,
    mutedUsers: <MutedUsersSection />,
    moderation: <ModerationSection settingsData={settingsData} onChange={changeSetting} />,
    performance: <PerformanceSection settingsData={settingsData} onChange={changeSetting} />,
    mentions: <MentionsSection settingsData={settingsData} onChange={changeSetting} />,
    liveNotifications: <LiveNotificationsSection settingsData={settingsData} rooms={liveRooms} />,
    telemetry: <TelemetrySection settingsData={settingsData} onChange={changeSetting} />,
    info: <AboutSection appInfo={appInfo} />,
  };

  return (
    <div className="settingsDialogWrapper">
      <SettingsHeader onClose={() => window.app.settingsDialog.close()} appInfo={appInfo} />

      <div className="settingsDialogContainer">
        <SettingsMenu activeSection={activeSection} setActiveSection={setActiveSection} />

        <div className="settingsContent">{pages[activeSection]}</div>
      </div>
    </div>
  );
};

export default Settings;
