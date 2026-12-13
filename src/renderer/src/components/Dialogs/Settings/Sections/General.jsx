import { Dropdown, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import SettingsSlider from "./SettingsSlider";
import clsx from "clsx";

const THEME_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "dark", label: "Dark" },
  { value: "blue", label: "Blue" },
  { value: "purple", label: "Purple" },
  { value: "red", label: "Red" },
];

const GeneralSection = ({ settingsData, onChange }) => {
  const selectedTheme = THEME_OPTIONS.find(({ value }) => value === settingsData?.customTheme?.current) ?? THEME_OPTIONS[0];
  const zoomPercent = Math.round((Number.isFinite(settingsData?.zoomFactor) ? settingsData.zoomFactor : 1) * 100);

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>General</h4>
        <p>Choose how KickTalk looks and behaves as an app.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: selectedTheme.value !== "default",
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Theme</span>
              <SettingsInfo label="Theme">
                <p>Select the theme you want to use for the app</p>
              </SettingsInfo>
            </div>

            <Dropdown
              id="settings-theme"
              titleText="Theme"
              label="Theme"
              className="settingsCarbonControl settingsCarbonDropdown"
              size="sm"
              hideLabel
              autoAlign
              direction="top"
              items={THEME_OPTIONS}
              selectedItem={selectedTheme}
              onChange={({ selectedItem }) => {
                if (selectedItem) {
                  onChange("customTheme", { ...settingsData?.customTheme, current: selectedItem.value });
                }
              }}
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.alwaysOnTop,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-always-on-top-label" className="settingsItemTitle" htmlFor="settings-always-on-top">Always on Top</label>
              <SettingsInfo label="Always on Top">
                <p>Keep the KickTalk window always visible above other applications</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-always-on-top"
              aria-labelledby="settings-always-on-top-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.general?.alwaysOnTop || false}
              onToggle={(checked) =>
                onChange("general", {
                  ...settingsData?.general,
                  alwaysOnTop: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.autoUpdate !== false,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-auto-update-label" className="settingsItemTitle" htmlFor="settings-auto-update">Auto Update</label>
              <SettingsInfo label="Auto Update">
                <p>Automatically check for and download KickTalk updates on startup</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-auto-update"
              aria-labelledby="settings-auto-update-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.general?.autoUpdate !== false}
              onToggle={(checked) =>
                onChange("general", {
                  ...settingsData?.general,
                  autoUpdate: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: zoomPercent !== 100,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Zoom</span>
              <SettingsInfo label="Zoom">
                <p>Scale the main window, in percent. Ctrl + / Ctrl − also zoom the window and Ctrl+0 resets it to 100%.</p>
              </SettingsInfo>
            </div>

            <SettingsSlider
              id="settings-zoom"
              label="Zoom"
              value={zoomPercent}
              min={80}
              max={150}
              step={10}
              defaultValue={100}
              onCommit={(percent) => onChange("zoomFactor", percent / 100)}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export { GeneralSection };
