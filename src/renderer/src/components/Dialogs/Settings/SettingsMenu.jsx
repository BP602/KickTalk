import KickTalkLogo from "../../../assets/logos/KickTalkLogo.svg?asset";
import { Button } from "@carbon/react";
import { SignOutIcon } from "@phosphor-icons/react";
import clsx from "clsx";

// Carbon passes the icon class and aria-hidden; the button's text names it.
const SignOutButtonIcon = (props) => <SignOutIcon size={16} weight="bold" {...props} />;

const SETTINGS_MENU = [
  {
    header: "App",
    pages: [
      { key: "general", label: "General" },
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

const SettingsMenu = ({ activeSection, setActiveSection, onLogout }) => (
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

    <div className="settingsMenuFooter">
      <Button kind="ghost" size="md" className="settingsMenuFooterBtn" renderIcon={SignOutButtonIcon} onClick={onLogout}>
        Sign Out
      </Button>
    </div>
  </div>
);

export default SettingsMenu;
