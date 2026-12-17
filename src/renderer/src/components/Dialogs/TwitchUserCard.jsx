import { useEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton } from "@carbon/react";
import {
  ArrowUpRightIcon,
  CopyIcon,
  EyeSlashIcon,
  EyeIcon,
  GavelIcon,
  PushPinIcon,
  UserPlusIcon,
  XIcon,
} from "@phosphor-icons/react";
import TwitchMessage, { TwitchBadges, twitchProfileUrl } from "../Messages/TwitchMessage";
import { StvBadges } from "../Cosmetics/Badges";
import { TooltipProvider } from "../Shared/Tooltip";
import { isChatEventVisible } from "../../utils/ChatUtils";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";
import { hidesTwitchCardRow } from "../../utils/twitchCardRows";
import { useTwitchCardModeration } from "../../utils/useTwitchCardModeration";
import { TIMEOUT_PRESETS } from "../../utils/timeoutPresets";

/**
 * The Twitch user card shows the sender's retained messages without exposing chat actions on the log rows.
 * The card-level mute targets only this sender, through the live chat window that opened the card.
 */
export default function TwitchUserCard({ card, settings }) {
  const { sender, room } = card;
  const [pinned, setPinned] = useState(false);
  const [changingMute, setChangingMute] = useState(null);
  const [muteError, setMuteError] = useState("");
  const listRef = useRef(null);
  const { feedback: modFeedback, run: runModeration } = useTwitchCardModeration(card.sessionId);
  const modPending = modFeedback?.phase === "pending";
  const name = sender.displayName || sender.username;
  const profileUrl = twitchProfileUrl(sender.username);
  const showRemovals = isChatEventVisible(settings?.chatrooms?.eventVisibility, "messageRemovals");
  const rows = useMemo(() => card.logs.filter((row) => !hidesTwitchCardRow(row, showRemovals)), [card.logs, showRemovals]);
  const detached = useMemo(
    () => ({ emoteSets: card.emoteSets, userStyle: card.userStyle }),
    [card.emoteSets, card.userStyle],
  );
  const stvStyle = useMemo(
    () => applyStvCosmeticSettings(card.userStyle, settings?.sevenTV),
    [card.userStyle, settings?.sevenTV],
  );
  const paint = stvStyle?.paint;
  const stvBadge = stvStyle?.badge;

  useEffect(() => {
    void window.app.userDialog.pin(false);
  }, []);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [rows]);

  const togglePin = async () => {
    await window.app.userDialog.pin(!pinned);
    setPinned(!pinned);
  };

  const toggleMute = async () => {
    const next = !card.muted;
    setChangingMute(next);
    setMuteError("");
    let ok;
    try {
      ok = await window.app.userDialog.setTwitchMuted(card.sessionId, next);
    } catch {
      ok = false;
    }
    setChangingMute(null);
    if (!ok) setMuteError(next ? "Couldn’t mute this user." : "Couldn’t unmute this user.");
  };

  return (
    <TooltipProvider>
      <div className="userDialog" data-platform="twitch">
        <header className="userDialogHead">
          <div className="userDialogAvatar">
            <span className="userDialogAvatarInitial" aria-hidden="true">
              {name?.[0]?.toUpperCase() || "?"}
            </span>
          </div>

          <div className="userDialogIdentity">
            <h1 className="userDialogName">
              {paint ? (
                <span
                  className="userDialogNamePaint"
                  style={{ backgroundImage: paint.backgroundImage, filter: paint.shadows || undefined }}>
                  {name}
                </span>
              ) : (
                <span style={{ color: sender.identity?.color || undefined }}>{name}</span>
              )}
            </h1>
            {(card.badges.length > 0 || stvBadge) && (
              <div className="userDialogBadges">
                <TwitchBadges badges={card.badges} badgeMap={card.badgeMap} />
                {stvBadge?.url && <StvBadges badge={stvBadge} tooltip={false} />}
              </div>
            )}
          </div>

          <div className="userDialogHeadActions">
            <IconButton
              kind="ghost"
              size="sm"
              label={pinned ? "Unpin" : "Pin"}
              align="bottom-end"
              isSelected={pinned}
              onClick={togglePin}>
              <PushPinIcon weight="fill" size={16} aria-hidden="true" />
            </IconButton>
            <IconButton
              kind="ghost"
              size="sm"
              label="Copy username"
              align="bottom-end"
              onClick={() => navigator.clipboard.writeText(sender.username)}>
              <CopyIcon weight="fill" size={16} aria-hidden="true" />
            </IconButton>
            <IconButton
              kind="ghost"
              size="sm"
              label="Close"
              align="bottom-end"
              onClick={() => window.app.userDialog.close()}>
              <XIcon weight="bold" size={16} aria-hidden="true" />
            </IconButton>
          </div>
        </header>

        <div className="userDialogActions">
          <Button
            kind="secondary"
            size="sm"
            renderIcon={ArrowUpRightIcon}
            disabled={!profileUrl}
            onClick={() => window.open(profileUrl, "_blank", "noopener,noreferrer")}>
            Open on Twitch
          </Button>
          <Button
            kind="secondary"
            size="sm"
            disabled={!card.canMute || changingMute !== null}
            renderIcon={card.muted ? EyeIcon : EyeSlashIcon}
            title="Applies only in KickTalk, not on Twitch."
            onClick={toggleMute}>
            {changingMute === null ? (card.muted ? "Unmute" : "Mute") : changingMute ? "Muting…" : "Unmuting…"}
          </Button>
        </div>
        {muteError && <p className="userDialogMessagesEmpty" role="alert">{muteError}</p>}

        {card.canModerate && (
          <div className="userDialogModeration" role="group" aria-label="Moderation">
            <span className="userDialogModerationLabel" id="userDialogTimeoutLabel">
              Timeout
            </span>
            <div className="userDialogTimeouts" role="group" aria-labelledby="userDialogTimeoutLabel">
              {TIMEOUT_PRESETS.map(({ label, minutes }) => (
                <Button key={label} kind="ghost" size="sm" disabled={modPending} onClick={() => void runModeration("timeout", minutes)}>
                  {modPending && modFeedback.action === "timeout" && modFeedback.minutes === minutes ? "…" : label}
                </Button>
              ))}
            </div>
            <div className="userDialogModerationBans">
              <Button
                kind="ghost"
                size="sm"
                renderIcon={UserPlusIcon}
                disabled={modPending}
                onClick={() => void runModeration("unban")}>
                {modPending && modFeedback.action === "unban" ? modFeedback.text : "Unban"}
              </Button>
              <Button
                kind="danger--ghost"
                size="sm"
                renderIcon={GavelIcon}
                disabled={modPending}
                onClick={() => void runModeration("ban")}>
                {modPending && modFeedback.action === "ban" ? modFeedback.text : "Ban"}
              </Button>
            </div>
            {modFeedback && (
              <span className="kickModerationFeedback" role={modFeedback.phase === "error" ? "alert" : "status"}>
                {modFeedback.text}
              </span>
            )}
          </div>
        )}

        <section className="userDialogMessages" aria-label="Recent Messages">
          <h2 className="userDialogMessagesHead">
            Recent Messages <span className="userDialogMessagesCount">{rows.length}</span>
          </h2>
          <div className="userDialogMessagesList" ref={listRef}>
            {rows.length ? (
              rows.map((row) => (
                <TwitchMessage
                  key={row.id}
                  type="dialog"
                  detached={detached}
                  message={row}
                  room={room}
                  badges={card.badgeMap}
                  settings={settings}
                />
              ))
            ) : (
              <p className="userDialogMessagesEmpty">{`No messages from ${name} seen yet.`}</p>
            )}
          </div>
        </section>
      </div>
    </TooltipProvider>
  );
}
