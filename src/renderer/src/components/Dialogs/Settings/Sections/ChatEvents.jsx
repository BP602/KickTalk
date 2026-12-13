import { Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";

const CHAT_EVENTS = [
  {
    key: "subscriptions",
    id: "subscriptions",
    label: "Subscriptions",
    info: "Channel subscription events and gift subscriptions",
  },
  { key: "kickGifts", id: "kick-gifts", label: "Kick Gifts", info: "Kick gift notifications (Hell Yeah, Hype, etc.)" },
  { key: "rewards", id: "rewards", label: "Rewards", info: "Channel point rewards and redemptions" },
  { key: "raids", id: "raids", label: "Raids", info: "Raid events when viewers are sent from another channel" },
  { key: "hosts", id: "hosts", label: "Hosts", info: "Channel hosting events from other streamers" },
  {
    key: "goalProgress",
    id: "goal-progress",
    label: "Goal Progress",
    info: "Follower and subscriber goal progress updates",
  },
  {
    key: "streamStatus",
    id: "stream-status",
    label: "Stream Status",
    info: "Stream online/offline and category change notifications",
  },
  { key: "timeouts", id: "timeouts", label: "Timeouts", info: "Temporary user timeouts and mutes" },
  { key: "bans", id: "bans", label: "Bans", info: "Permanent user bans and unbans" },
  { key: "polls", id: "polls", label: "Polls", info: "Channel polls above the chat, with voting" },
  {
    key: "predictions",
    id: "predictions",
    label: "Predictions",
    info: "Channel points predictions above the chat, with betting. Shown only when signed in",
  },
];

export const ChatEventsSection = ({ settingsData, onChange }) => {
  return (
    <div className="settingsContentGeneral">
      <div className="settingsContentSection">
        <div className="settingsSectionHeader">
          <h4>Chat Events</h4>
          <p>Choose which channel events appear in the chat window.</p>
        </div>

        <div className="settingsItems">
          {CHAT_EVENTS.map(({ key, id, label, info }) => {
            const visible = settingsData?.chatrooms?.eventVisibility?.[key] !== false;
            return (
              <div className="settingsItem" key={key}>
                <div className={clsx("settingSwitchItem", { active: visible })}>
                  <div className="settingsItemTitleWithInfo">
                    <label id={`settings-chat-events-${id}-label`} className="settingsItemTitle" htmlFor={`settings-chat-events-${id}`}>
                      {label}
                    </label>
                    <SettingsInfo label={label}>
                      <p>{info}</p>
                    </SettingsInfo>
                  </div>

                  <Toggle
                    id={`settings-chat-events-${id}`}
                    aria-labelledby={`settings-chat-events-${id}-label`}
                    className="settingsCarbonControl settingsCarbonToggle"
                    size="sm"
                    hideLabel
                    toggled={visible}
                    onToggle={(checked) =>
                      onChange("chatrooms", {
                        ...settingsData?.chatrooms,
                        eventVisibility: {
                          ...settingsData?.chatrooms?.eventVisibility,
                          [key]: checked,
                        },
                      })
                    }
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
