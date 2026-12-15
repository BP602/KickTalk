import { useState, useCallback } from "react";
import { Button, DismissibleTag, TextInput, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import { FolderOpen } from "@phosphor-icons/react";
import ColorPicker from "../../../Shared/ColorPicker";
import NotificationFilePicker from "../../../Shared/NotificationFilePicker";
import SettingsSlider from "./SettingsSlider";

const MentionsSection = ({ settingsData, onChange }) => {
  const [openColorPicker, setOpenColorPicker] = useState(false);

  const handleColorChange = useCallback(
    (color) => {
      onChange("notifications", {
        ...settingsData?.notifications,
        backgroundRgba: color,
      });
    },
    [settingsData, onChange],
  );

  const handleAddPhrase = useCallback(
    (e) => {
      const value = e.target.value.trim();
      if ((settingsData?.notifications?.phrases || []).includes(value)) return;
      if (e.key === "Enter" && value.length > 0) {
        onChange("notifications", {
          ...settingsData?.notifications,
          phrases: [...(settingsData?.notifications?.phrases || []), value],
        });
        e.target.value = "";
      }
    },
    [settingsData?.notifications?.phrases, onChange],
  );

  const removePhrase = useCallback(
    (phrase) => {
      onChange("notifications", {
        ...settingsData?.notifications,
        phrases: settingsData?.notifications?.phrases.filter((p) => p !== phrase),
      });
    },
    [settingsData?.notifications, onChange],
  );

  const getNotificationFiles = useCallback(async () => {
    const files = await window.app.notificationSounds.getAvailable();
    return files;
  }, []);

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Mentions & Highlights</h4>
        <p>Choose how you are alerted when you are mentioned or a phrase matches.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.notifications?.enabled,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-notifications-enabled-label" className="settingsItemTitle" htmlFor="settings-notifications-enabled">Enable Notifications</label>
              <SettingsInfo label="Enable Notifications">
                <p>Collect new mentions, replies to you, and matching phrases from Kick and Twitch in Mentions.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-notifications-enabled"
              aria-labelledby="settings-notifications-enabled-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.notifications?.enabled || false}
              onToggle={(checked) =>
                onChange("notifications", {
                  ...settingsData?.notifications,
                  enabled: checked,
                })
              }
            />
          </div>
        </div>

        <div className="settingsItem extended">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.notifications?.sound,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-notifications-sound-label" className="settingsItemTitle" htmlFor="settings-notifications-sound">Play Sound</label>
              <SettingsInfo label="Play Sound">
                <p>Play a sound when notifications are triggered</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-notifications-sound"
              aria-labelledby="settings-notifications-sound-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.notifications?.sound || false}
              onToggle={(checked) =>
                onChange("notifications", {
                  ...settingsData?.notifications,
                  sound: checked,
                })
              }
            />
          </div>

          <div
            className={clsx("settingSliderItem settingsExtendedItem", {
              active: settingsData?.notifications?.sound,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Volume</span>
              <SettingsInfo label="Volume">
                <p>Adjust the volume level for notification sounds</p>
              </SettingsInfo>
            </div>

            <SettingsSlider
              id="settings-notifications-volume"
              label="Volume"
              value={settingsData?.notifications?.volume ?? 0.2}
              min={0}
              max={1}
              step={0.1}
              defaultValue={0.2}
              disabled={!settingsData?.notifications?.sound}
              onCommit={(value) => onChange("notifications", { ...settingsData?.notifications, volume: value })}
            />
          </div>
          <div
            className={clsx("settingSliderItem settingsExtendedItem", {
              active: settingsData?.notifications?.sound,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Sound File</span>
              <SettingsInfo label="Sound File">
                <p>Select the sound file to play when notifications are triggered</p>
              </SettingsInfo>
            </div>

            <NotificationFilePicker
              disabled={!settingsData?.notifications?.sound}
              getOptions={getNotificationFiles}
              onChange={onChange}
              settingsData={settingsData}
            />
          </div>
          <div
            className={clsx("settingSliderItem settingsExtendedItem", {
              active: settingsData?.notifications?.sound,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Upload Sound</span>
              <SettingsInfo label="Upload Sound">
                <p>Upload a custom sound file to play when notifications are triggered (mp3 or wav)</p>
              </SettingsInfo>
            </div>

            <Button
              kind="secondary"
              size="sm"
              renderIcon={FolderOpen}
              disabled={!settingsData?.notifications?.sound}
              onClick={() => window.app.notificationSounds.openFolder()}>
              Select File
            </Button>
          </div>
        </div>

        <div className="settingsItem extended">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.notifications?.background,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-notifications-background-label" className="settingsItemTitle" htmlFor="settings-notifications-background">Show Highlights</label>
              <SettingsInfo label="Show Highlights">
                <p>Highlight messages containing your username or custom phrases with a background color</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-notifications-background"
              aria-labelledby="settings-notifications-background-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.notifications?.background || false}
              onToggle={(checked) =>
                onChange("notifications", {
                  ...settingsData?.notifications,
                  background: checked,
                })
              }
            />
          </div>

          <div
            className={clsx("settingSwitchItem settingsExtendedItem", {
              active: settingsData?.notifications?.background,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Highlight Color</span>
              <SettingsInfo label="Highlight Color">
                <p>Choose the background color for highlighted messages</p>
              </SettingsInfo>
            </div>

            <ColorPicker
              initialColor={settingsData?.notifications?.backgroundRgba || { r: 255, g: 255, b: 0, a: 0.5 }}
              isColorPickerOpen={openColorPicker}
              setIsColorPickerOpen={setOpenColorPicker}
              handleColorChange={handleColorChange}
              disabled={!settingsData?.notifications?.background}
            />
          </div>

          <div
            className={clsx("settingInputItem settingsExtendedItem", {
              active: settingsData?.notifications?.background,
            })}>
            <div className="highlightPhrasesHeader">
              <div className="settingsItemTitleWithInfo">
                <span className="settingsItemTitle">Highlight Phrases</span>
                <SettingsInfo label="Highlight Phrases">
                  <p>Add custom words or phrases that will trigger highlights and notifications</p>
                </SettingsInfo>
              </div>
              <TextInput
                id="settings-highlight-phrase"
                labelText="Add highlight phrase"
                hideLabel
                className="settingsCarbonField"
                size="sm"
                placeholder="Add new phrase..."
                onKeyDown={handleAddPhrase}
              />
            </div>

            <div className="highlightPhrases">
              {settingsData?.notifications?.phrases.length > 0 ? (
                <>
                  {settingsData?.notifications?.phrases.map((phrase) => (
                    <DismissibleTag
                      key={phrase}
                      type="gray"
                      text={phrase}
                      title={`Remove ${phrase}`}
                      dismissTooltipLabel={`Remove ${phrase}`}
                      onMouseDown={(e) => e.button === 1 && removePhrase(phrase)}
                      onClose={() => removePhrase(phrase)}
                    />
                  ))}
                </>
              ) : (
                <p>No highlight phrases added.</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};


export { MentionsSection };
