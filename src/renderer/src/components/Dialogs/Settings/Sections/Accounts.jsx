import { Button, Toggle } from "@carbon/react";
import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

const TWITCH_ERRORS = new Map([
  ["denied", "Twitch sign-in was declined. Try again if you want to connect Twitch."],
  ["authorization_failed", "Twitch could not authorize sign-in. Please try again."],
  ["browser_failed", "KickTalk could not open your browser. Check your default browser and try again."],
  ["exchange_failed", "KickTalk could not finish Twitch sign-in. Please try again."],
  ["listen_failed", "KickTalk could not start the local Twitch sign-in callback. Please try again."],
  ["network", "KickTalk could not reach Twitch. Check your connection and try again."],
  ["port_in_use", "Twitch sign-in needs local port 17653. Close the app using that port and try again."],
  ["scope_missing", "Twitch chat permissions are missing. Sign in again and approve the requested permissions."],
  ["elevated_scope_missing", "Twitch did not grant all event permissions. Try again and approve the requested permissions."],
  ["moderation_scope_missing", "Twitch did not grant all moderation permissions. Try again and approve the requested permissions."],
  ["not_signed_in", "Sign in to Twitch before changing these permissions."],
  ["timeout", "Twitch sign-in timed out. Please try again."],
  ["session_expired", "Your Twitch session expired. Sign in again to reconnect."],
  ["revoked", "Twitch removed access. Sign in again to reconnect."],
  ["account_mismatch", "Your Twitch session no longer matches the account. Sign in again to reconnect."],
  ["client_mismatch", "Your Twitch session no longer matches this build. Sign in again to reconnect."],
]);

const TWITCH_ACTION_ERRORS = {
  login: "KickTalk could not start Twitch sign-in. Please try again.",
  cancel: "KickTalk could not cancel Twitch sign-in. Please try again.",
  logout: "KickTalk could not sign out of Twitch. Please try again.",
  setElevated: "KickTalk could not change Twitch event permissions. Please try again.",
  setModeration: "KickTalk could not change Twitch moderation permissions. Please try again.",
};

const describeTwitch = (status, statusFailed) => {
  if (!status) return statusFailed ? "Twitch account status is unavailable." : "Checking Twitch account status…";
  if (!status.configured) return "This build has no Twitch Client ID.";
  if (status.pending) return "Finish signing in in your browser, then return to KickTalk.";
  return status.account ? `Signed in as ${status.account.login}` : "Not signed in";
};

export const AccountsSection = ({ kickAccount, kickUnavailable = false, settingsData, onChange }) => {
  const historyEnabled = settingsData?.twitch?.recentMessages === true;
  const [kickError, setKickError] = useState(null);
  const [twitchStatus, setTwitchStatus] = useState(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [statusRequest, setStatusRequest] = useState(0);
  const [twitchAction, setTwitchAction] = useState(null);
  const [twitchError, setTwitchError] = useState(null);
  const statusVersion = useRef(0);

  useEffect(() => {
    const twitch = window.app.twitch;
    let active = true;
    let receivedUpdate = false;
    const unsubscribe = twitch.onStatus((status) => {
      receivedUpdate = true;
      statusVersion.current++;
      setTwitchStatus(status);
      setStatusFailed(false);
    });

    // Do not let the initial snapshot replace a status broadcast that arrived while it was in flight.
    twitch.status().then(
      (status) => {
        if (active && !receivedUpdate) setTwitchStatus(status);
      },
      () => {
        if (active && !receivedUpdate) setStatusFailed(true);
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [statusRequest]);

  // Unavailable: a saved session whose profile Kick has not returned yet. Still signed in.
  const kickSignedIn = Boolean(kickAccount?.id) || kickUnavailable;
  const kickName = kickAccount?.username || kickAccount?.streamer_channel?.slug;
  const handleKick = async (event) => {
    setKickError(null);
    try {
      if (kickSignedIn) await window.app.logout();
      else await window.app.authDialog.open({ cords: [event.clientX, event.clientY] });
    } catch {
      setKickError(kickSignedIn ? "Could not sign out of Kick." : "Could not open Kick sign-in.");
    }
  };

  const handleTwitch = async (action, enabled) => {
    setTwitchAction(action);
    setTwitchError(null);
    try {
      const twitch = window.app.twitch;
      if (action === "setElevated" || action === "setModeration") {
        const version = statusVersion.current;
        const status = await twitch[action](enabled);
        if (statusVersion.current === version) setTwitchStatus(status);
      } else {
        await twitch[action]();
      }
    } catch {
      setTwitchError(TWITCH_ACTION_ERRORS[action]);
    } finally {
      setTwitchAction((current) => (current === action ? null : current));
    }
  };

  const publicError = twitchStatus?.error;
  const twitchErrorText =
    twitchError ??
    (publicError && publicError !== "not_configured"
      ? (publicError === "account_mismatch" && twitchStatus.account
        ? `Approve the permissions as ${twitchStatus.account.login}, the account already signed in to KickTalk.`
        : TWITCH_ERRORS.get(publicError) ?? "There was a problem with your Twitch session. Please try again.")
      : null);

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Accounts</h4>
        <p>Kick and Twitch sign-ins are independent. Twitch is optional.</p>
      </div>

      <div className="settingsItems">
        <section className="settingsAccount" aria-labelledby="settings-kick-account">
          <div className="settingsAccountRow">
            <div>
              <h5 id="settings-kick-account">Kick</h5>
              <p>
                {kickSignedIn
                  ? kickName
                    ? `Signed in as ${kickName}`
                    : kickUnavailable
                      ? "Signed in. Can't reach Kick right now."
                      : "Signed in"
                  : "Not signed in"}
              </p>
            </div>
            <Button kind="secondary" size="sm" onClick={handleKick}>
              {kickSignedIn ? "Sign out of Kick" : "Sign in to Kick"}
            </Button>
          </div>
          {kickError && (
            <p className="settingsAccountError" role="alert">
              {kickError}
            </p>
          )}
        </section>

        <section className="settingsAccount" aria-labelledby="settings-twitch-account">
          <div className="settingsAccountRow">
            <div>
              <h5 id="settings-twitch-account">Twitch</h5>
              <p role="status">{describeTwitch(twitchStatus, statusFailed)}</p>
            </div>
            {statusFailed && (
              <Button
                kind="secondary"
                size="sm"
                onClick={() => {
                  setStatusFailed(false);
                  setStatusRequest((request) => request + 1);
                }}
              >
                Check Twitch status again
              </Button>
            )}
            {twitchStatus?.configured &&
              (twitchStatus.pending ? (
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={twitchAction === "cancel"}
                  onClick={() => handleTwitch("cancel")}
                >
                  Cancel Twitch sign-in
                </Button>
              ) : (
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={twitchAction !== null}
                  onClick={() => handleTwitch(twitchStatus.account ? "logout" : "login")}
                >
                  {twitchStatus.account ? "Sign out of Twitch" : "Sign in to Twitch"}
                </Button>
              ))}
          </div>
          {twitchStatus?.account && (
            <p>
              {twitchStatus.sessionOnly
                ? "Secure storage is unavailable. You’ll need to sign in again after restarting KickTalk."
                : "Your Twitch sign-in is saved using your operating system’s secure storage."}
            </p>
          )}
          {twitchStatus?.account && (
            <div className="settingsItem">
              <div className={clsx("settingSwitchItem", { active: twitchStatus.elevated })}>
                <label id="settings-twitch-elevated-label" className="settingsItemTitle" htmlFor="settings-twitch-elevated">
                  Streamer &amp; moderator events
                </label>
                <Toggle
                  id="settings-twitch-elevated"
                  aria-labelledby="settings-twitch-elevated-label"
                  aria-describedby="settings-twitch-elevated-description"
                  className="settingsCarbonControl settingsCarbonToggle"
                  size="sm"
                  hideLabel
                  disabled={twitchStatus.pending || twitchAction !== null}
                  toggled={twitchStatus.elevated === true}
                  onToggle={(enabled) => handleTwitch("setElevated", enabled)}
                />
              </div>
              <p id="settings-twitch-elevated-description">
                Asks Twitch for extra read permissions. Polls, predictions, hype trains, goals, charity, ads and redemptions
                show in your own channel. Typed timeouts and bans and shoutouts show in channels you moderate.
              </p>
              {twitchAction === "setElevated" && !twitchStatus.pending && <p role="status">Updating Twitch event permissions…</p>}
            </div>
          )}
          {twitchStatus?.account && (
            <div className="settingsItem">
              <div className={clsx("settingSwitchItem", { active: twitchStatus.moderation })}>
                <label id="settings-twitch-moderation-label" className="settingsItemTitle" htmlFor="settings-twitch-moderation">
                  Moderation actions
                </label>
                <Toggle
                  id="settings-twitch-moderation"
                  aria-labelledby="settings-twitch-moderation-label"
                  aria-describedby="settings-twitch-moderation-description"
                  className="settingsCarbonControl settingsCarbonToggle"
                  size="sm"
                  hideLabel
                  disabled={twitchStatus.pending || twitchAction !== null}
                  toggled={twitchStatus.moderation === true}
                  onToggle={(enabled) => handleTwitch("setModeration", enabled)}
                />
              </div>
              <p id="settings-twitch-moderation-description">
                Asks Twitch for moderator permissions. Delete messages, time out, ban and unban in your own channel and
                channels you moderate.
              </p>
              {twitchAction === "setModeration" && !twitchStatus.pending && (
                <p role="status">Updating Twitch moderation permissions…</p>
              )}
            </div>
          )}
          {twitchStatus?.configured === false && (
            <div className="settingsAccountSetup">
              <p>Install a build with Twitch configured, or configure a local build:</p>
              <p>
                Register a public application in the Twitch Developer Console with the redirect URL{" "}
                <code>http://localhost:17653/twitch/callback</code>. Set its Client ID as{" "}
                <code>MAIN_VITE_KT_TWITCH_CLIENT_ID</code> in <code>.env</code>, then rebuild KickTalk. No client secret
                is needed.
              </p>
              <Button
                kind="tertiary"
                size="sm"
                href="https://dev.twitch.tv/console/apps"
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Twitch Developer Console
              </Button>
            </div>
          )}
          {twitchErrorText && (
            <p className="settingsAccountError" role="alert">
              {twitchErrorText}
            </p>
          )}
          {twitchStatus?.configured && (
            <div className="settingsItem">
              <div className={clsx("settingSwitchItem", { active: historyEnabled })}>
                <div className="settingsItemTitleWithInfo">
                  <label
                    id="settings-twitch-history-label"
                    className="settingsItemTitle"
                    htmlFor="settings-twitch-history"
                  >
                    Load Twitch chat history
                  </label>
                </div>
                <Toggle
                  id="settings-twitch-history"
                  aria-labelledby="settings-twitch-history-label"
                  aria-describedby="settings-twitch-history-description"
                  className="settingsCarbonControl settingsCarbonToggle"
                  size="sm"
                  hideLabel
                  toggled={historyEnabled}
                  onToggle={(checked) => onChange("twitch", { ...settingsData?.twitch, recentMessages: checked })}
                />
              </div>
              <p id="settings-twitch-history-description">
                Shows recent messages when you open a Twitch chat and fills in messages missed while reconnecting.
                History comes from the third-party{" "}
                <a href="https://recent-messages.robotty.de/" target="_blank" rel="noopener noreferrer">
                  Recent Messages
                </a>{" "}
                service, which receives the channel names you open but never your Twitch sign-in.
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
