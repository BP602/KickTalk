import { Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";

const TabsSection = ({ settingsData, onChange }) => {
  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Tabs</h4>
        <p>Control how the chatroom tabs are displayed.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.showTabImages,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-tab-images-label" className="settingsItemTitle" htmlFor="settings-tab-images">
                Show Tab Images
              </label>
              <SettingsInfo label="Show Tab Images">
                <p>Display streamer profile pictures in chatroom tabs</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-tab-images"
              aria-labelledby="settings-tab-images-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.general?.showTabImages ?? false}
              onToggle={(checked) =>
                onChange("general", {
                  ...settingsData?.general,
                  showTabImages: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.compactChatroomsList,
            })}
          >
            <div className="settingsItemTitleWithInfo">
              <label id="settings-compact-chatrooms-label" className="settingsItemTitle" htmlFor="settings-compact-chatrooms">Compact Chatroom List</label>
              <SettingsInfo label="Compact Chatroom List">
                <p>
                  Display chatroom tabs in a more compact layout to save
                  space
                </p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-compact-chatrooms"
              aria-labelledby="settings-compact-chatrooms-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.general?.compactChatroomsList || false}
              onToggle={(checked) =>
                onChange("general", {
                  ...settingsData?.general,
                  compactChatroomsList: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.wrapChatroomsList,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-wrap-chatrooms-label" className="settingsItemTitle" htmlFor="settings-wrap-chatrooms">Wrap Chatrooms List</label>
              <SettingsInfo label="Wrap Chatrooms List">
                <p>Allow chatroom tabs to wrap to multiple lines when there are many open</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-wrap-chatrooms"
              aria-labelledby="settings-wrap-chatrooms-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.general?.wrapChatroomsList || false}
              onToggle={(checked) =>
                onChange("general", {
                  ...settingsData?.general,
                  wrapChatroomsList: checked,
                })
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export { TabsSection };
