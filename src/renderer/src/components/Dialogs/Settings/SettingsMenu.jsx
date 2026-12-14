import KickTalkLogo from "../../../assets/logos/KickTalkLogo.svg?asset";
import clsx from "clsx";

const SETTINGS_MENU = [
  {
    header: "App",
    pages: [
      { key: "general", label: "General" },
      { key: "accounts", label: "Accounts" },
      { key: "tabs", label: "Tabs" },
      { key: "externalPlayers", label: "External Players" },
    ],
  },
  {
    header: "Chat",
    pages: [
      { key: "appearance", label: "Appearance" },
      { key: "chatEvents", label: "Chat Events" },
      { key: "mutedUsers", label: "Muted Users" },
      { key: "moderation", label: "Moderation" },
      { key: "performance", label: "Performance" },
    ],
  },
  {
    header: "Notifications",
    pages: [
      { key: "mentions", label: "Mentions" },
      { key: "liveNotifications", label: "Live" },
    ],
  },
  {
    header: "Privacy",
    pages: [{ key: "telemetry", label: "Telemetry" }],
  },
];

const SettingsMenu = ({ activeSection, setActiveSection }) => (
  <div className="settingsMenu">
    <div className="settingsMenuItems">
      {SETTINGS_MENU.map(({ header, pages }) => (
        <div className="settingsMenuSection" key={header}>
          <div className="settingsMenuSectionHeader">
            <h5>{header}</h5>
          </div>

          {pages.map(({ key, label }) => (
            <div className="settingsMenuSectionItem" key={key}>
              <button
                className={clsx("settingsMenuSectionItemBtn", { active: activeSection === key })}
                onClick={() => setActiveSection(key)}>
                {label}
              </button>
            </div>
          ))}
        </div>
      ))}
      <div className="settingsMenuSection">
        <div className="settingsMenuSectionItem">
          <button
            className={clsx("settingsMenuSectionItemBtn", "settingsMenuSectionAppInfo", {
              active: activeSection === "info",
            })}
            onClick={() => setActiveSection("info")}>
            <span>About KickTalk</span>
            <img src={KickTalkLogo} width={16} height={16} alt="KickTalk Logo" />
          </button>
        </div>
      </div>
    </div>
  </div>
);

export default SettingsMenu;
