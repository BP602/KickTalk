import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import { Toggle } from "@carbon/react";

const ModerationSection = ({ settingsData, onChange }) => {
  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Moderation</h4>
        <p>Customize your moderation experience.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.moderation?.quickModTools,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-quick-mod-tools-label" className="settingsItemTitle" htmlFor="settings-quick-mod-tools">
                Quick Mod Tools
              </label>
              <SettingsInfo label="Quick Mod Tools">
                <p>Enable quick moderation tools in chat messages</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-quick-mod-tools"
              aria-labelledby="settings-quick-mod-tools-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.moderation?.quickModTools || false}
              onToggle={(checked) =>
                onChange("moderation", {
                  ...settingsData?.moderation,
                  quickModTools: checked,
                })
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export { ModerationSection };
