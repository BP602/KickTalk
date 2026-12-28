import { Dropdown, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import { CHAT_MUTING_SETTINGS, TIMESTAMP_FORMATS } from "@utils/constants";
import { chatTimestampFormat } from "../../../../utils/chatDisplay";
import SettingsSlider from "./SettingsSlider";

const TIMESTAMP_OPTIONS = TIMESTAMP_FORMATS.map((value) => ({ value, label: value === "disabled" ? "Disabled" : value }));

const LINK_PREVIEW_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "clips", label: "Kick clips" },
  { value: "images", label: "Clips and images" },
  { value: "full", label: "All links" },
];

const ANIMATE_EMOTES_OPTIONS = [
  { value: true, label: "Always" },
  { value: "active", label: "When active" },
  { value: false, label: "Never" },
];

const optionToString = (item) => item?.label ?? "";

const AppearanceSection = ({ settingsData, onChange }) => {
  const swiss = settingsData?.customTheme?.current === "swiss";
  const isConsole = settingsData?.customTheme?.current === "console";
  const isLiquidGlass = settingsData?.customTheme?.current === "liquid-glass";
  const timestampFormat = chatTimestampFormat(settingsData);
  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Appearance</h4>
        <p>Adjust how chat messages and emotes are displayed.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: timestampFormat !== "disabled",
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Show Timestamps</span>
              <SettingsInfo label="Show Timestamps">
                <p>Display timestamps next to chat messages (12-hour vs 24-hour, with/without seconds)</p>
                {swiss && <p>Swiss Modernist remembers this setting separately.</p>}
                {isConsole && <p>Console remembers this setting separately.</p>}
                {isLiquidGlass && <p>Liquid Glass remembers this setting separately.</p>}
              </SettingsInfo>
            </div>

            <Dropdown
              id="settings-timestamp-format"
              titleText="Show Timestamps"
              label="Show Timestamps"
              className="settingsCarbonControl settingsCarbonDropdown"
              size="sm"
              hideLabel
              autoAlign
              items={TIMESTAMP_OPTIONS}
              itemToString={optionToString}
              selectedItem={TIMESTAMP_OPTIONS.find(({ value }) => value === timestampFormat) ?? null}
              onChange={({ selectedItem }) => {
                if (!selectedItem) return;
                if (swiss) onChange("customTheme", { ...settingsData.customTheme, swissTimestampFormat: selectedItem.value });
                else if (isConsole) onChange("customTheme", { ...settingsData.customTheme, consoleTimestampFormat: selectedItem.value });
                else if (isLiquidGlass) {
                  onChange("customTheme", { ...settingsData.customTheme, liquidGlassTimestampFormat: selectedItem.value });
                } else onChange("general", { ...settingsData?.general, timestampFormat: selectedItem.value });
              }}
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.chatrooms?.showInfoBar,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-info-bar-label" className="settingsItemTitle" htmlFor="settings-info-bar">Show Chat Mode Bar</label>
              <SettingsInfo label="Show Chat Mode Bar">
                <p>Show an icon beside the emote buttons for active chat modes (slow mode, followers only, etc.), and a notice above chat input when a mode blocks you from sending</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-info-bar"
              aria-labelledby="settings-info-bar-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.chatrooms?.showInfoBar || false}
              onToggle={(checked) =>
                onChange("chatrooms", {
                  ...settingsData?.chatrooms,
                  showInfoBar: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: (settingsData?.chatrooms?.linkPreviews ?? "images") !== "off",
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Link Previews</span>
              <SettingsInfo label="Link Previews">
                <p>
                  Show previews under links in Kick and Twitch chat. <b>Kick clips</b>: clip cards for links to Kick
                  clips. <b>Clips and images</b>: also images from known hosts (kappalol, imgur, Discord). <b>All links</b>:
                  also a title and picture for other HTTPS links that provide them.
                </p>
                <p>Preview hosts see your IP address. All links can contact any eligible HTTPS site linked in chat.</p>
              </SettingsInfo>
            </div>

            <Dropdown
              id="settings-link-previews"
              titleText="Link Previews"
              label="Link Previews"
              className="settingsCarbonControl settingsCarbonDropdown"
              size="sm"
              hideLabel
              autoAlign
              items={LINK_PREVIEW_OPTIONS}
              itemToString={optionToString}
              selectedItem={LINK_PREVIEW_OPTIONS.find(({ value }) => value === (settingsData?.chatrooms?.linkPreviews ?? "images"))}
              onChange={({ selectedItem }) =>
                selectedItem && onChange("chatrooms", { ...settingsData?.chatrooms, linkPreviews: selectedItem.value })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.general?.animateEmotes !== false,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Animate Emotes</span>
              <SettingsInfo label="Animate Emotes">
                <p><b>When active</b>: emotes, badges and animated 7TV paints in a chat stop moving after 30 seconds without a new message or any mouse, scroll or keyboard use in that chat, and start again with the next one. Uses less CPU in quiet chats. Native Twitch GIFs keep playing.</p>
                <p><b>Never</b>: Kick and 7TV emotes, animated badges and animated 7TV paints are still frames, and native Twitch GIFs are replaced with their captions.</p>
                <p>Animation always pauses while KickTalk is hidden or minimized.</p>
              </SettingsInfo>
            </div>

            <Dropdown
              id="settings-animate-emotes"
              titleText="Animate Emotes"
              label="Animate Emotes"
              className="settingsCarbonControl settingsCarbonDropdown"
              size="sm"
              hideLabel
              autoAlign
              items={ANIMATE_EMOTES_OPTIONS}
              itemToString={optionToString}
              selectedItem={ANIMATE_EMOTES_OPTIONS.find(({ value }) => value === (settingsData?.general?.animateEmotes ?? true))}
              onChange={({ selectedItem }) =>
                selectedItem && onChange("general", { ...settingsData?.general, animateEmotes: selectedItem.value })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.sevenTV?.emotes,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-seventv-emotes-label" className="settingsItemTitle" htmlFor="settings-seventv-emotes">7TV Emotes</label>
              <SettingsInfo label="7TV Emotes">
                <p>Enable 7TV emotes in chat messages and emote picker</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-seventv-emotes"
              aria-labelledby="settings-seventv-emotes-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.sevenTV?.emotes || false}
              onToggle={(checked) =>
                onChange("sevenTV", {
                  ...settingsData?.sevenTV,
                  emotes: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.sevenTV?.paints !== false,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-seventv-paints-label" className="settingsItemTitle" htmlFor="settings-seventv-paints">7TV Paints</label>
              <SettingsInfo label="7TV Paints">
                <p>Off shows usernames in their normal color instead of their 7TV paint, in chat, the user dialog and the chatters list.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-seventv-paints"
              aria-labelledby="settings-seventv-paints-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.sevenTV?.paints !== false}
              onToggle={(checked) =>
                onChange("sevenTV", {
                  ...settingsData?.sevenTV,
                  paints: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.sevenTV?.badges !== false,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-seventv-badges-label" className="settingsItemTitle" htmlFor="settings-seventv-badges">7TV Badges</label>
              <SettingsInfo label="7TV Badges">
                <p>Off hides 7TV badges next to usernames in chat, the user dialog and the chatters list.</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-seventv-badges"
              aria-labelledby="settings-seventv-badges-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.sevenTV?.badges !== false}
              onToggle={(checked) =>
                onChange("sevenTV", {
                  ...settingsData?.sevenTV,
                  badges: checked,
                })
              }
            />
          </div>
        </div>
        {CHAT_MUTING_SETTINGS.map(({ key, fallback, label, subject }) => {
          const percent = settingsData?.chatrooms?.[key] ?? fallback;
          return (
            <div className="settingsItem" key={key}>
              <div
                className={clsx("settingSwitchItem", {
                  active: percent > 0,
                })}>
                <div className="settingsItemTitleWithInfo">
                  <span className="settingsItemTitle">{label}</span>
                  <SettingsInfo label={label}>
                    <p>How faded {subject} look until you hover the message, in percent. 0 keeps them fully visible.</p>
                  </SettingsInfo>
                </div>

                <SettingsSlider
                  id={`settings-${key}`}
                  label={label}
                  value={percent}
                  min={0}
                  max={100}
                  step={10}
                  defaultValue={fallback}
                  onCommit={(value) => onChange("chatrooms", { ...settingsData?.chatrooms, [key]: value })}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export { AppearanceSection };
