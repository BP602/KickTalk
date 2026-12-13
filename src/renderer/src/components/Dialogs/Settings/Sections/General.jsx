import React, { useState, useCallback, useEffect, useRef } from "react";
import { Button, DismissibleTag, Dropdown, NumberInput, TextInput, Toggle } from "@carbon/react";
import "@assets/styles/dialogs/SettingsCarbon.scss";
import SettingsInfo from "./SettingsInfo";
import { FolderOpen } from "@phosphor-icons/react";
import CarbonSlider from "../../../Shared/CarbonSlider";
import ColorPicker from "../../../Shared/ColorPicker";
import NotificationFilePicker from "../../../Shared/NotificationFilePicker";
import clsx from "clsx";
import { CHAT_MUTING_SETTINGS, DEFAULT_CHAT_HISTORY_LENGTH, DEFAULT_SCROLL_SEEK_VELOCITY } from "@utils/constants";
import { useDebounceCallback } from "../../../../utils/hooks";
import TelemetryHealth from "./TelemetryHealth";
import ProblemReport from "./ProblemReport";

const THEME_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "dark", label: "Dark" },
  { value: "blue", label: "Blue" },
  { value: "purple", label: "Purple" },
  { value: "red", label: "Red" },
];

const TIMESTAMP_OPTIONS = [
  "disabled",
  "h:mm",
  "hh:mm",
  "h:mm a",
  "hh:mm a",
  "h:mm:ss",
  "hh:mm:ss",
  "h:mm:ss a",
  "hh:mm:ss a",
].map((value) => ({ value, label: value === "disabled" ? "Disabled" : value }));

const QUALITY_OPTIONS = ["best", "1080p60", "1080p", "720p60", "720p", "480p", "360p", "160p", "audio_only", "worst"].map(
  (value) => ({ value, label: value }),
);

const LINK_PREVIEW_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "clips", label: "Kick clips" },
  { value: "images", label: "Clips and images" },
  { value: "full", label: "All links" },
];

const optionToString = (item) => item?.label ?? "";

// Keep dragging responsive without writing every intermediate value to disk.
const SettingsSlider = ({ id, label, value, min, max, step, disabled = false, showValue = true, onCommit }) => {
  const [current, setCurrent] = useState(value);
  const latest = useRef(value);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const persist = useDebounceCallback(
    useCallback((next) => commitRef.current(next), []),
    300,
  );
  const decimals = (String(step).split(".")[1] || "").length;

  useEffect(() => {
    latest.current = value;
    setCurrent(value);
  }, [value]);

  return (
    <div className="settingsCarbonSlider">
      <CarbonSlider
        id={id}
        labelText={label}
        hideLabel
        hideTextInput
        className="settingsCarbonControl"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={current}
        onChange={({ value: raw }) => {
          const next = Number(Number(raw).toFixed(decimals));
          if (!Number.isFinite(next) || next === latest.current) return;
          latest.current = next;
          setCurrent(next);
          persist(next);
        }}
      />
      {showValue && <span className="settingsCarbonSliderValue">{current}</span>}
    </div>
  );
};

const GeneralSection = ({ settingsData, onChange }) => {
  const selectedTheme = THEME_OPTIONS.find(({ value }) => value === settingsData?.customTheme?.current) ?? THEME_OPTIONS[0];

  return (
    <div className="settingsContentGeneral">
      <div className="settingsContentSection">
        <div className="settingsSectionHeader">
          <h4>General</h4>
          <p>Select what general app settings you want to change.</p>
        </div>

        <div className="settingsItems">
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
                active: settingsData?.general?.animateEmotes !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-animate-emotes-label" className="settingsItemTitle" htmlFor="settings-animate-emotes">Animate Emotes</label>
                <SettingsInfo label="Animate Emotes">
                  <p>Off shows Kick and 7TV emotes as a still frame. Animation also pauses while KickTalk is hidden or minimized.</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-animate-emotes"
                aria-labelledby="settings-animate-emotes-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.general?.animateEmotes !== false}
                onToggle={(checked) =>
                  onChange("general", {
                    ...settingsData?.general,
                    animateEmotes: checked,
                  })
                }
              />
            </div>
          </div>
          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.general?.timestampFormat !== "disabled",
              })}>
              <div className="settingsItemTitleWithInfo">
                <span className="settingsItemTitle">Show Timestamps</span>
                <SettingsInfo label="Show Timestamps">
                  <p>Display timestamps next to chat messages (12-hour vs 24-hour, with/without seconds)</p>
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
                selectedItem={TIMESTAMP_OPTIONS.find(({ value }) => value === settingsData?.general?.timestampFormat) ?? null}
                onChange={({ selectedItem }) =>
                  selectedItem && onChange("general", { ...settingsData?.general, timestampFormat: selectedItem.value })
                }
              />
            </div>
          </div>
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
        </div>
      </div>
    </div>
  );
};

const ChatroomSection = ({ settingsData, onChange }) => {
  const scrollSeekVelocity =
    settingsData?.chatrooms?.scrollSeekVelocityThreshold ?? DEFAULT_SCROLL_SEEK_VELOCITY;

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Chatroom</h4>
        <p>Select what chatroom settings you want to change.</p>
      </div>

      <div className="settingsItems">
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
                  onCommit={(value) => onChange("chatrooms", { ...settingsData?.chatrooms, [key]: value })}
                />
              </div>
            </div>
          );
        })}
        <div className="settingsItem">
          <div
            className={clsx("settingSwitchItem", {
              active: settingsData?.chatrooms?.showModActions,
            })}>
            <div className="settingsItemTitleWithInfo">
              <label id="settings-mod-actions-label" className="settingsItemTitle" htmlFor="settings-mod-actions">Show Mod Actions</label>
              <SettingsInfo label="Show Mod Actions">
                <p>Display moderation actions (timeouts, bans, etc.) in chat</p>
              </SettingsInfo>
            </div>

            <Toggle
              id="settings-mod-actions"
              aria-labelledby="settings-mod-actions-label"
              className="settingsCarbonControl settingsCarbonToggle"
              size="sm"
              hideLabel
              toggled={settingsData?.chatrooms?.showModActions || false}
              onToggle={(checked) =>
                onChange("chatrooms", {
                  ...settingsData?.chatrooms,
                  showModActions: checked,
                })
              }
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
                  Show previews under chat links. <b>Kick clips</b>: clip cards. <b>Clips and images</b>: also images from
                  known image hosts (kappalol, imgur, Discord). <b>All links</b>: also a title and picture for any other
                  https link.
                </p>
                <p>Previews load from your computer, so linked sites see your IP address. With All links that is every site linked in chat.</p>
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
      </div>
    </div>
  );
};

const CosmeticsSection = ({ settingsData, onChange }) => {
  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Cosmetics</h4>
        <p>Select what cosmetics you want rendered in the chatrooms.</p>
      </div>

      <div className="settingsItems">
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
        {/* <div className="settingsItem">
                    <div
                      className={clsx("settingSwitchItem", {
                        active: settingsData?.sevenTV?.paints,
                      })}>
                      <span className="settingsItemTitle">7TV Paints</span>

                      <Toggle
                        id="settings-seventv-paints"
                        aria-labelledby="settings-seventv-paints-label"
                        className="settingsCarbonControl settingsCarbonToggle"
                        size="sm"
                        hideLabel
                        toggled={settingsData?.sevenTV?.paints || false}
                        onToggle={(checked) =>
                          changeSetting("sevenTV", {
                            ...settingsData?.sevenTV,
                            paints: checked,
                          })
                        }
                      />
                    </div>
                  </div> */}
        {/* <div className="settingsItem">
                    <div
                      className={clsx("settingSwitchItem", {
                        active: settingsData?.sevenTV?.badges,
                      })}>
                      <span className="settingsItemTitle">7TV Badges</span>

                      <Toggle
                        id="settings-seventv-badges"
                        aria-labelledby="settings-seventv-badges-label"
                        className="settingsCarbonControl settingsCarbonToggle"
                        size="sm"
                        hideLabel
                        toggled={settingsData?.sevenTV?.badges || false}
                        onToggle={(checked) =>
                          changeSetting("sevenTV", {
                            ...settingsData?.sevenTV,
                            badges: checked,
                          })
                        }
                      />
                    </div>
                  </div> */}
      </div>
    </div>
  );
};

const NotificationsSection = ({ settingsData, onChange }) => {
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
        <h4>Notifications</h4>
        <p>Select what notifications you want to receive.</p>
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
                <p>Enable desktop notifications when mentioned or highlighted phrases are detected</p>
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
              value={settingsData?.notifications?.volume ?? 0.1}
              min={0}
              max={1}
              step={0.1}
              disabled={!settingsData?.notifications?.sound}
              onCommit={(value) => onChange("notifications", { ...settingsData?.notifications, volume: value })}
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

const TelemetrySection = ({ settingsData, onChange }) => (
  <div className="settingsContentSection">
    <div className="settingsSectionHeader">
      <h4>Telemetry & Analytics</h4>
      <p>Control data collection and usage analytics.</p>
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
                <p>Additional Streamlink arguments, including player options via --player-args. Defaults to --player-args="--cache=no --speed=1.01" for mpv. Use the Kick Low Latency toggle for --kick-low-latency; it takes precedence over saved copies here. Leave empty to add no custom arguments.</p>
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

export { GeneralSection, ChatroomSection, CosmeticsSection, NotificationsSection, TelemetrySection, ExternalPlayersSection };
