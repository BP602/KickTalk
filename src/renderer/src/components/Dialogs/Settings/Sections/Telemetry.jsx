import { Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import TelemetryHealth from "./TelemetryHealth";
import ProblemReport from "./ProblemReport";

const TelemetrySection = ({ settingsData, onChange }) => (
  <div className="settingsContentSection">
    <div className="settingsSectionHeader">
      <h4>Telemetry</h4>
      <p>Choose whether KickTalk shares anonymous usage data and check its status.</p>
    </div>

    <div className="settingsItems">
      <div className="settingsItem">
        <div
          className={clsx("settingSwitchItem", {
            active: settingsData?.telemetry?.enabled,
          })}>
          <div className="settingsItemTitleWithInfo">
            <label id="settings-telemetry-enabled-label" className="settingsItemTitle" htmlFor="settings-telemetry-enabled">Enable Telemetry</label>
            <SettingsInfo label="Enable Telemetry">
              <p>Allow KickTalk to collect anonymous usage data to help improve the application. This includes app performance metrics, error reports, and feature usage statistics. No personal chat data is collected.</p>
            </SettingsInfo>
          </div>

          <Toggle
            id="settings-telemetry-enabled"
            aria-labelledby="settings-telemetry-enabled-label"
            className="settingsCarbonControl settingsCarbonToggle"
            size="sm"
            hideLabel
            toggled={settingsData?.telemetry?.enabled || false}
            onToggle={(checked) =>
              onChange("telemetry", {
                ...settingsData?.telemetry,
                enabled: checked,
              })
            }
          />
        </div>
      </div>
    </div>
    <TelemetryHealth enabled={settingsData?.telemetry?.enabled === true} />
    <ProblemReport />
  </div>
);

export { TelemetrySection };
