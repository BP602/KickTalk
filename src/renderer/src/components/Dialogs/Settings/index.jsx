import "../../../assets/styles/dialogs/Settings.scss";
import "@assets/styles/dialogs/SettingsCarbon.scss";
import { useEffect, useState } from "react";
import { useSettings } from "../../../providers/SettingsProvider";

import { GeneralSection } from "./Sections/General";
import { TabsSection } from "./Sections/Tabs";
import { ExternalPlayersSection } from "./Sections/ExternalPlayers";
import { AppearanceSection } from "./Sections/Appearance";
import { PerformanceSection } from "./Sections/Performance";
import { MentionsSection } from "./Sections/Mentions";
import { TelemetrySection } from "./Sections/Telemetry";
import { ChatEventsSection } from "./Sections/ChatEvents";
import { LiveNotificationsSection } from "./Sections/LiveNotifications";
import SettingsHeader from "./SettingsHeader";
import SettingsMenu from "./SettingsMenu";
import AboutSection from "./Sections/About";
import { ModerationSection } from "./Sections/Moderation";
import { MutedUsersSection } from "./Sections/MutedUsers";

const Settings = () => {
  const { updateSettings, settings } = useSettings();
  const [activeSection, setActiveSection] = useState("general");
  const [settingsData, setSettingsData] = useState(null);
  const [rooms, setRooms] = useState([]);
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
      if (Array.isArray(data?.rooms)) setRooms(data.rooms);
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

  const handleLogout = () => {
    window.app.logout();
  };

  const pages = {
    general: <GeneralSection settingsData={settingsData} onChange={changeSetting} />,
    tabs: <TabsSection settingsData={settingsData} onChange={changeSetting} />,
    externalPlayers: <ExternalPlayersSection settingsData={settingsData} onChange={changeSetting} />,
    appearance: <AppearanceSection settingsData={settingsData} onChange={changeSetting} />,
    chatEvents: <ChatEventsSection settingsData={settingsData} onChange={changeSetting} />,
    mutedUsers: <MutedUsersSection />,
    moderation: <ModerationSection settingsData={settingsData} onChange={changeSetting} />,
    performance: <PerformanceSection settingsData={settingsData} onChange={changeSetting} />,
    mentions: <MentionsSection settingsData={settingsData} onChange={changeSetting} />,
    liveNotifications: <LiveNotificationsSection settingsData={settingsData} rooms={rooms} />,
    telemetry: <TelemetrySection settingsData={settingsData} onChange={changeSetting} />,
    info: <AboutSection appInfo={appInfo} />,
  };

  return (
    <div className="settingsDialogWrapper">
      <SettingsHeader onClose={() => window.app.settingsDialog.close()} appInfo={appInfo} />

      <div className="settingsDialogContainer">
        <SettingsMenu activeSection={activeSection} setActiveSection={setActiveSection} onLogout={handleLogout} />

        <div className="settingsContent">{pages[activeSection]}</div>
      </div>
    </div>
  );
};

export default Settings;
