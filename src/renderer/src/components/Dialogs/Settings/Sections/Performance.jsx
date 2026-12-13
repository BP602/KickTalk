import { NumberInput, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import { DEFAULT_CHAT_HISTORY_LENGTH, DEFAULT_SCROLL_SEEK_VELOCITY } from "@utils/constants";
import SettingsSlider from "./SettingsSlider";

const PerformanceSection = ({ settingsData, onChange }) => {
  const scrollSeekVelocity =
    settingsData?.chatrooms?.scrollSeekVelocityThreshold ?? DEFAULT_SCROLL_SEEK_VELOCITY;


  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Performance</h4>
        <p>Tune chat history and message rendering for smoother scrolling.</p>
      </div>

      <div className="settingsItems">
        <div className="settingsItem">
          <div className={clsx("settingNumericItem", {
            active: (settingsData?.chatHistory?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH) !== DEFAULT_CHAT_HISTORY_LENGTH,
          })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Chat History Length</span>
              <SettingsInfo label="Chat History Length">
                <p>Number of messages to keep in chat history. Higher values use more memory but let you scroll back further.</p>
              </SettingsInfo>
            </div>

            <NumberInput
              id="settings-chat-history-length"
              label="Chat History Length"
              hideLabel
              className="settingsCarbonField narrow"
              size="sm"
              min={1}
              max={2000}
              step={1}
              disableWheel
              value={settingsData?.chatHistory?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH}
              onChange={(_event, { value }) => {
                const length = Math.min(2000, Math.max(1, parseInt(value) || DEFAULT_CHAT_HISTORY_LENGTH));
                onChange("chatHistory", {
                  ...settingsData?.chatHistory,
                  chatHistoryLength: length,
                });
              }}
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.chatrooms?.batching,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-batching-label" className="settingsItemTitle" htmlFor="settings-batching">Enable Batching</label>
              <SettingsInfo label="Enable Batching">
                <p>
                  Enable <b>Visual</b> batching of messages. This means that messages will be displayed in a batch, rather than
                  one by one.
                </p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-batching"
              aria-labelledby="settings-batching-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.chatrooms?.batching || false}
              onToggle={(checked) =>
                onChange("chatrooms", {
                  ...settingsData?.chatrooms,
                  batching: checked,
                })
              }
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.chatrooms?.batching,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Batching Interval</span>
              <SettingsInfo label="Batching Interval">
                <p>The interval at which the chatroom will batch messages (in milliseconds)</p>
              </SettingsInfo>
            </div>

            <SettingsSlider
              id="settings-batching-interval"
              label="Batching Interval"
              value={settingsData?.chatrooms?.batchingInterval || 0}
              min={0}
              max={1000}
              step={100}
              defaultValue={0}
              disabled={!settingsData?.chatrooms?.batching}
              onCommit={(value) => onChange("chatrooms", { ...settingsData?.chatrooms, batchingInterval: value })}
            />
          </div>
        </div>
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: scrollSeekVelocity !== DEFAULT_SCROLL_SEEK_VELOCITY,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">
                Scroll Placeholder Sensitivity
                <span
                  style={{
                    marginLeft: 8,
                    fontSize: 12,
                    opacity: 0.7,
                  }}>
                  {scrollSeekVelocity === 0 ? "Off" : `${scrollSeekVelocity}`}
                </span>
              </span>
              <SettingsInfo label="Scroll Placeholder Sensitivity">
                <p>
                  Adjust how quickly chat switches to lightweight placeholders while scrolling. Set to 0 to
                  disable placeholders entirely.
                </p>
              </SettingsInfo>
            </div>

            <SettingsSlider
              id="settings-scroll-seek-velocity"
              label="Scroll Placeholder Sensitivity"
              value={scrollSeekVelocity}
              min={0}
              max={2000}
              step={50}
              defaultValue={DEFAULT_SCROLL_SEEK_VELOCITY}
              showValue={false}
              onCommit={(value) => {
                const nextValue = Number(value);
                if (!Number.isFinite(nextValue)) return;

                const clampedValue = Math.max(0, Math.min(Math.round(nextValue), 2000));

                onChange("chatrooms", {
                  ...settingsData?.chatrooms,
                  scrollSeekVelocityThreshold: clampedValue,
                });
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export { PerformanceSection };
