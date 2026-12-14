import { useState, useEffect } from "react";
import { Button, Dropdown, TextInput, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";

const QUALITY_OPTIONS = ["best", "1080p60", "1080p", "720p60", "720p", "480p", "360p", "160p", "audio_only", "worst"].map(
  (value) => ({ value, label: value }),
);

const optionToString = (item) => item?.label ?? "";

// Streamlink's guide to using a Twitch account (Turbo, subscriptions) through its own config file.
const STREAMLINK_TWITCH_AUTH_GUIDE = "https://streamlink.github.io/cli/plugins/twitch.html#authentication";

const ExternalPlayersSection = ({ settingsData, onChange }) => {
  const [streamlinkInfo, setStreamlinkInfo] = useState({ available: false, path: "", checking: false });

  const checkAvailability = async () => {
    try {
      setStreamlinkInfo((s) => ({ ...s, checking: true }));
      const res = await window.app.utils.checkStreamlinkAvailable();
      setStreamlinkInfo({ available: !!res?.available, path: res?.path || "", checking: false });
      return res;
    } catch (e) {
      console.warn("[Settings]: Streamlink availability check failed:", e);
      setStreamlinkInfo({ available: false, path: "", checking: false });
      return { available: false };
    }
  };

  useEffect(() => {
    // Initial probe
    checkAvailability();
    // Recheck when user enables the feature
  }, []);

  useEffect(() => {
    if (settingsData?.streamlink?.enabled) {
      checkAvailability();
    }
  }, [settingsData?.streamlink?.enabled]);

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>External Players</h4>
        <p>Configure external media players like Streamlink for better streaming performance.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.streamlink?.enabled,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-streamlink-enabled-label" className="settingsItemTitle" htmlFor="settings-streamlink-enabled">Enable Streamlink</label>
              <SettingsInfo label="Enable Streamlink">
                <p>Enable Streamlink integration to open streams in external media players. Requires Streamlink to be installed.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-streamlink-enabled"
              aria-labelledby="settings-streamlink-enabled-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.streamlink?.enabled || false}
              onToggle={async (checked) => {
                if (checked) {
                  try {
                    const { available, path } = await window.app.utils.checkStreamlinkAvailable();
                    setStreamlinkInfo({ available: !!available, path: path || "", checking: false });
                    if (!available) {
                      window.alert("Streamlink not found. Please install Streamlink, then enable this setting.");
                      // Force disable in settings if user attempted to enable
                      onChange("streamlink", {
                        ...settingsData?.streamlink,
                        enabled: false,
                      });
                      return;
                    }
                  } catch (e) {
                    console.error("[Settings]: Failed to check Streamlink availability:", e);
                    window.alert("Could not verify Streamlink availability. Please try again.");
                    onChange("streamlink", {
                      ...settingsData?.streamlink,
                      enabled: false,
                    });
                    return;
                  }
                }
                onChange("streamlink", {
                  ...settingsData?.streamlink,
                  enabled: checked,
                });
              }}
            />
          </div>
        </div>

        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.streamlink?.enabled && (settingsData?.streamlink?.kickLowLatency ?? true),
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="streamlink-kick-low-latency-label" className="settingsItemTitle" htmlFor="streamlink-kick-low-latency">Kick Low Latency</label>
              <SettingsInfo label="Kick Low Latency">
                <p>Enable Kick low-latency mode on the next stream launch. On by default. This toggle controls --kick-low-latency, including any saved copies in Custom Arguments.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="streamlink-kick-low-latency"
              aria-labelledby="streamlink-kick-low-latency-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.streamlink?.kickLowLatency ?? true}
              disabled={!settingsData?.streamlink?.enabled}
              onToggle={(checked) =>
                onChange("streamlink", {
                  ...settingsData?.streamlink,
                  kickLowLatency: checked,
                })
              }
            />
          </div>
        </div>

        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.streamlink?.enabled && (settingsData?.streamlink?.twitchLowLatency ?? true),
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="streamlink-twitch-low-latency-label" className="settingsItemTitle" htmlFor="streamlink-twitch-low-latency">Twitch Low Latency</label>
              <SettingsInfo label="Twitch Low Latency">
                <p>Enable Twitch low-latency mode on the next stream launch. On by default. This toggle controls --twitch-low-latency, including any saved copies in Custom Arguments. Streamlink filters out Twitch ads on its own.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="streamlink-twitch-low-latency"
              aria-labelledby="streamlink-twitch-low-latency-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.streamlink?.twitchLowLatency ?? true}
              disabled={!settingsData?.streamlink?.enabled}
              onToggle={(checked) =>
                onChange("streamlink", {
                  ...settingsData?.streamlink,
                  twitchLowLatency: checked,
                })
              }
            />
          </div>
        </div>

        <div className="settingsItem">
          <div className="settingNumericItem">
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Twitch Turbo</span>
              <SettingsInfo label="Twitch Turbo">
                <p>Streamlink skips Twitch ads on its own, pausing the stream while they run. With Twitch Turbo, Streamlink can avoid them by sending your twitch.tv browser login, set up in Streamlink's own Twitch config file as its guide describes. KickTalk's Twitch sign-in cannot be used for this, and KickTalk never stores that token.</p>
              </SettingsInfo>
            </div>

            <div className="settingsCarbonFieldGroup">
              <Button
                kind="secondary"
                size="sm"
                onClick={() => window.app.utils.openExternal(STREAMLINK_TWITCH_AUTH_GUIDE)}>
                Open Streamlink Guide
              </Button>
            </div>
          </div>
        </div>

        <div className="settingsItem">
          <div className={clsx("settingNumericItem")}> 
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Streamlink Path</span>
              <SettingsInfo label="Streamlink Path">
                <p>Detected Streamlink executable path. Click Refresh after installing or updating your PATH.</p>
              </SettingsInfo>
            </div>

            <div className="settingsCarbonFieldGroup">
              <TextInput
                id="settings-streamlink-path"
                labelText="Streamlink Path"
                hideLabel
                className="settingsCarbonField wide"
                size="sm"
                readOnly
                placeholder={streamlinkInfo.checking ? "Checking..." : (streamlinkInfo.available ? streamlinkInfo.path : "Not installed")}
                value={streamlinkInfo.available ? (streamlinkInfo.path || "") : ""}
                disabled={!settingsData?.streamlink?.enabled}
              />
              <Button
                kind="secondary"
                size="sm"
                disabled={!settingsData?.streamlink?.enabled || streamlinkInfo.checking}
                onClick={checkAvailability}>
                {streamlinkInfo.checking ? "Refreshing..." : "Refresh"}
              </Button>
              {!streamlinkInfo.available && (
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => window.app.utils.openExternal("https://streamlink.github.io/install.html")}>
                  Install Streamlink
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.streamlink?.enabled && settingsData?.streamlink?.quality !== "best",
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Stream Quality</span>
              <SettingsInfo label="Stream Quality">
                <p>Select preferred stream quality. Falls back to "best" if unavailable.</p>
              </SettingsInfo>
            </div>

            <Dropdown
              id="settings-stream-quality"
              titleText="Stream Quality"
              label="Stream Quality"
              className="settingsCarbonControl settingsCarbonDropdown"
              size="sm"
              hideLabel
              autoAlign
              disabled={!settingsData?.streamlink?.enabled}
              items={QUALITY_OPTIONS}
              itemToString={optionToString}
              selectedItem={
                QUALITY_OPTIONS.find(({ value }) => value === (settingsData?.streamlink?.quality || "best")) ?? QUALITY_OPTIONS[0]
              }
              onChange={({ selectedItem }) =>
                selectedItem && onChange("streamlink", { ...settingsData?.streamlink, quality: selectedItem.value })
              }
            />
          </div>
        </div>

        <div className="settingsItem">
          <div className={clsx("settingNumericItem", {
            active: settingsData?.streamlink?.enabled && settingsData?.streamlink?.player,
          })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Player Command</span>
              <SettingsInfo label="Player Command">
                <p>Specify the media player command (default: "mpv"; e.g., "vlc", "/usr/bin/vlc"). Leave empty to use Streamlink's automatic player detection.</p>
              </SettingsInfo>
            </div>

            <TextInput
              id="settings-streamlink-player"
              labelText="Player Command"
              hideLabel
              className="settingsCarbonField wide"
              size="sm"
              placeholder="Default: mpv (empty uses auto-detect)"
              value={settingsData?.streamlink?.player ?? "mpv"}
              disabled={!settingsData?.streamlink?.enabled}
              onChange={(e) =>
                onChange("streamlink", {
                  ...settingsData?.streamlink,
                  player: e.target.value,
                })
              }
            />
          </div>
        </div>

        <div className="settingsItem">
          <div className={clsx("settingNumericItem", {
            active: settingsData?.streamlink?.enabled && settingsData?.streamlink?.customArgs,
          })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Custom Arguments</span>
              <SettingsInfo label="Custom Arguments">
                <p>Additional Streamlink arguments, including player options via --player-args. Defaults to --player-args="--cache=no --speed=1.01" for mpv. Use the Kick and Twitch Low Latency toggles for --kick-low-latency and --twitch-low-latency; they take precedence over saved copies here. Leave empty to add no custom arguments.</p>
              </SettingsInfo>
            </div>

            <TextInput
              id="settings-streamlink-custom-args"
              labelText="Custom Arguments"
              hideLabel
              className="settingsCarbonField wide"
              size="sm"
              placeholder={'Default: --player-args="--cache=no --speed=1.01" (low latency uses toggle)'}
              value={settingsData?.streamlink?.customArgs ?? '--player-args="--cache=no --speed=1.01"'}
              disabled={!settingsData?.streamlink?.enabled}
              onChange={(e) =>
                onChange("streamlink", {
                  ...settingsData?.streamlink,
                  customArgs: e.target.value,
                })
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export { ExternalPlayersSection };
