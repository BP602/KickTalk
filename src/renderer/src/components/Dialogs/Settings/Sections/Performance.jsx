import { NumberInput, Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";
import { DEFAULT_CHAT_HISTORY_LENGTH, DEFAULT_SCROLL_SEEK_VELOCITY, ROOM_LIMITS, roomLimit } from "@utils/constants";
import { CHAT_REFRESH_STOPS, DEFAULT_CHAT_FPS, chatRefreshMode } from "@utils/chatRefresh";
import SettingsSlider from "./SettingsSlider";
import { chatPerformanceEnabled } from "../../../../utils/chatDisplay";

const refreshLabel = (index) => {
  const rate = CHAT_REFRESH_STOPS[index];
  if (rate === "custom") return "Custom";
  if (rate === "display") return "Uncapped";
  return `${rate} FPS`;
};

const ROOM_LIMIT_ITEMS = [
  {
    platform: "kick",
    title: "Kick chatroom limit",
    risk: "Each Kick chatroom adds requests to Kick when KickTalk starts or reconnects. With many chatrooms, Kick may temporarily refuse requests and some chatrooms may not load.",
  },
  {
    platform: "twitch",
    title: "Twitch chatroom limit",
    risk: `Twitch connects at most 20 channels every 10 seconds, so many Twitch chatrooms take longer to connect. ${ROOM_LIMITS.twitch.max} is the most one Twitch chat connection supports.`,
  },
];

const PerformanceSection = ({ settingsData, onChange }) => {
  const chatrooms = settingsData?.chatrooms;
  const refreshMode = chatRefreshMode(chatrooms);
  const refreshIndex = CHAT_REFRESH_STOPS.indexOf(refreshMode);
  const swiss = settingsData?.customTheme?.current === "swiss";
  const showChatPerformance = chatPerformanceEnabled(settingsData);
  const scrollSeekVelocity = chatrooms?.scrollSeekVelocityThreshold ?? DEFAULT_SCROLL_SEEK_VELOCITY;

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Performance</h4>
        <p>Set how often live chat updates, measure its performance, tune history scrolling, and limit open chatrooms.</p>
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
              active: refreshMode !== DEFAULT_CHAT_FPS,
            })}>
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">Chat FPS limit</span>
              <SettingsInfo label="Chat FPS limit">
                <p>Lower the limit to save resources, or match your monitor for more frequent chat updates.</p>
                <p>Uncapped uses every available display frame. Custom uses a batching interval instead.</p>
                <p>This limits list updates, not incoming messages. Actual FPS depends on your display and PC.</p>
              </SettingsInfo>
            </div>

            <SettingsSlider
              id="settings-chat-refresh"
              label="Chat FPS limit"
              value={refreshIndex}
              min={0}
              max={CHAT_REFRESH_STOPS.length - 1}
              step={1}
              defaultValue={CHAT_REFRESH_STOPS.indexOf(DEFAULT_CHAT_FPS)}
              formatLabel={refreshLabel}
              onCommit={(index) => onChange("chatrooms", { ...chatrooms, refreshMode: CHAT_REFRESH_STOPS[index] })}
            />
          </div>
        </div>
        {refreshMode === "custom" && (
          <div className="settingsItem">
            <div className="settingSwitchItem active">
              <div className="settingsItemTitleWithInfo">
                <span className="settingsItemTitle">Batching Interval</span>
                <SettingsInfo label="Batching Interval">
                  <p>Time between live chat updates, in milliseconds. Set to 0 to update without a batching delay.</p>
                </SettingsInfo>
              </div>

              <SettingsSlider
                id="settings-batching-interval"
                label="Batching Interval"
                value={chatrooms?.batchingInterval ?? 0}
                min={0}
                max={1000}
                step={100}
                defaultValue={0}
                onCommit={(value) =>
                  onChange("chatrooms", { ...chatrooms, refreshMode: "custom", batchingInterval: value })
                }
              />
            </div>
          </div>
        )}
        <div className="settingsItem">
          <div className={clsx("settingSwitchItem", { active: showChatPerformance })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-show-chat-performance-label" className="settingsItemTitle" htmlFor="settings-show-chat-performance">
                Show chat performance
              </label>
              <SettingsInfo label="Show chat performance">
                <p>
                  Compare incoming and mounted messages per second, averaged over the last minute.
                  Pending, skipped and 95th-percentile delay update every second.
                </p>
                <p>These measurements stay on your device and do not measure display FPS.</p>
                {swiss && <p>Swiss Modernist remembers this setting separately.</p>}
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-show-chat-performance"
              aria-labelledby="settings-show-chat-performance-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={showChatPerformance}
              onToggle={(checked) => {
                if (swiss) onChange("customTheme", { ...settingsData.customTheme, swissShowChatPerformance: checked });
                else onChange("chatrooms", { ...chatrooms, showChatPerformance: checked });
              }}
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
                  Adjust how quickly chat switches to lightweight placeholders while scrolling through history.
                  This does not affect live chat. Set to 0 to disable placeholders.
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
                  ...chatrooms,
                  scrollSeekVelocityThreshold: clampedValue,
                });
              }}
            />
          </div>
        </div>
        {ROOM_LIMIT_ITEMS.map(({ platform, title, risk }) => {
          const { setting, fallback, max } = ROOM_LIMITS[platform];
          const value = roomLimit(chatrooms, platform);
          const id = `settings-${platform}-room-limit`;
          return (
            <div className="settingsItem" key={platform}>
              <div className={clsx("settingNumericItem", { active: value !== fallback })}>
                <div className="settingsItemTitleWithInfo">
                  <label id={`${id}-label`} className="settingsItemTitle" htmlFor={id}>
                    {title}
                  </label>
                  <SettingsInfo label={title}>
                    <p>
                      Most chatrooms you can open on this platform, from 1 to {max}. A combined Kick and Twitch tab
                      uses one of each.
                    </p>
                    <p>Lowering the limit does not close open chatrooms. More chatrooms also use more memory and CPU.</p>
                  </SettingsInfo>
                </div>

                <NumberInput
                  id={id}
                  label={title}
                  hideLabel
                  aria-describedby={`${id}-risk`}
                  className="settingsCarbonField narrow"
                  size="sm"
                  min={1}
                  max={max}
                  step={1}
                  disableWheel
                  value={value}
                  onChange={(_event, { value: raw }) => {
                    const next = Math.min(max, Math.max(1, parseInt(raw) || fallback));
                    if (next !== value) onChange("chatrooms", { ...chatrooms, [setting]: next });
                  }}
                />
                <p id={`${id}-risk`} className="settingsItemNote">
                  {risk}
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export { PerformanceSection };
