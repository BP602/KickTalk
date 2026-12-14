import clsx from "clsx";
import { Toggle } from "@carbon/react";
import { isLiveNotificationEnabled, setLiveNotification } from "../../../../utils/liveNotifications";

// `rooms` is the `{ id, ids, name }` tab roster the main window passes when it opens this dialog.
const LiveNotificationsSection = ({ settingsData, rooms = [] }) => {
  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Live Notifications</h4>
        <p>
          Get a desktop notification when a streamer goes live. Twitch channels are checked once a minute. You can also
          right-click a tab to change this.
        </p>
      </div>

      <div className="settingsItems">
        {rooms.length === 0 && <p>No chatrooms added.</p>}
        {rooms.map((room) => {
          const enabled = isLiveNotificationEnabled(settingsData?.liveNotifications, room.ids);
          const toggleId = `settings-live-${String(room.id).replace(/[^A-Za-z0-9_-]/g, "_")}`;
          return (
            <div className="settingsItem" key={room.id}>
              <div className={clsx("settingSwitchItem", { active: enabled })}>
                <label id={`${toggleId}-label`} className="settingsItemTitle" htmlFor={toggleId}>
                  {room.name}
                </label>
                <Toggle
                  id={toggleId}
                  aria-labelledby={`${toggleId}-label`}
                  className="settingsCarbonControl settingsCarbonToggle"
                  size="sm"
                  hideLabel
                  toggled={enabled}
                  onToggle={(checked) =>
                    setLiveNotification(room.ids, checked).catch((error) =>
                      console.error("Failed to update live notification setting:", error),
                    )
                  }
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export { LiveNotificationsSection };
