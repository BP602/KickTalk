import { Toggle } from "@carbon/react";
import SettingsInfo from "./SettingsInfo";
import clsx from "clsx";

export const ChatEventsSection = ({ settingsData, onChange }) => {
  return (
    <div className="settingsContentGeneral">
      <div className="settingsContentSection">
        <div className="settingsSectionHeader">
          <h4>Chat Events</h4>
          <p>Configure which chat events are displayed in the chat window.</p>
        </div>

        <div className="settingsItems">
          {/* Individual event type controls */}
          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.subscriptions !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-subscriptions-label" className="settingsItemTitle" htmlFor="settings-chat-events-subscriptions">Subscriptions</label>
                <SettingsInfo label="Subscriptions">
                  <p>Channel subscription events and gift subscriptions</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-subscriptions"
                aria-labelledby="settings-chat-events-subscriptions-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.subscriptions !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      subscriptions: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.rewards !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-rewards-label" className="settingsItemTitle" htmlFor="settings-chat-events-rewards">Rewards</label>
                <SettingsInfo label="Rewards">
                  <p>Channel point rewards and redemptions</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-rewards"
                aria-labelledby="settings-chat-events-rewards-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.rewards !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      rewards: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.kickGifts !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-kick-gifts-label" className="settingsItemTitle" htmlFor="settings-chat-events-kick-gifts">Kick Gifts</label>
                <SettingsInfo label="Kick Gifts">
                  <p>Kick gift notifications (Hell Yeah, Hype, etc.)</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-kick-gifts"
                aria-labelledby="settings-chat-events-kick-gifts-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.kickGifts !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      kickGifts: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.hosts !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-hosts-label" className="settingsItemTitle" htmlFor="settings-chat-events-hosts">Hosts</label>
                <SettingsInfo label="Hosts">
                  <p>Channel hosting events from other streamers</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-hosts"
                aria-labelledby="settings-chat-events-hosts-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.hosts !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      hosts: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.raids !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-raids-label" className="settingsItemTitle" htmlFor="settings-chat-events-raids">Raids</label>
                <SettingsInfo label="Raids">
                  <p>Raid events when viewers are sent from another channel</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-raids"
                aria-labelledby="settings-chat-events-raids-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.raids !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      raids: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.goalProgress !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-goal-progress-label" className="settingsItemTitle" htmlFor="settings-chat-events-goal-progress">Goal Progress</label>
                <SettingsInfo label="Goal Progress">
                  <p>Follower and subscriber goal progress updates</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-goal-progress"
                aria-labelledby="settings-chat-events-goal-progress-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.goalProgress !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      goalProgress: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.streamStatus !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-stream-status-label" className="settingsItemTitle" htmlFor="settings-chat-events-stream-status">Stream Status</label>
                <SettingsInfo label="Stream Status">
                  <p>Stream online/offline and category change notifications</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-stream-status"
                aria-labelledby="settings-chat-events-stream-status-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.streamStatus !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      streamStatus: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.timeouts !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-timeouts-label" className="settingsItemTitle" htmlFor="settings-chat-events-timeouts">Timeouts</label>
                <SettingsInfo label="Timeouts">
                  <p>Temporary user timeouts and mutes</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-timeouts"
                aria-labelledby="settings-chat-events-timeouts-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.timeouts !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      timeouts: checked,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="settingsItem">
            <div
              className={clsx("settingSwitchItem", {
                active: settingsData?.chatrooms?.eventVisibility?.bans !== false,
              })}>
              <div className="settingsItemTitleWithInfo">
                <label id="settings-chat-events-bans-label" className="settingsItemTitle" htmlFor="settings-chat-events-bans">Bans</label>
                <SettingsInfo label="Bans">
                  <p>Permanent user bans and unbans</p>
                </SettingsInfo>
              </div>

              <Toggle
                id="settings-chat-events-bans"
                aria-labelledby="settings-chat-events-bans-label"
                className="settingsCarbonControl settingsCarbonToggle"
                size="sm"
                hideLabel
                toggled={settingsData?.chatrooms?.eventVisibility?.bans !== false}
                onToggle={(checked) =>
                  onChange("chatrooms", {
                    ...settingsData?.chatrooms,
                    eventVisibility: {
                      ...settingsData?.chatrooms?.eventVisibility,
                      bans: checked,
                    },
                  })
                }
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
