import { useEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton } from "@carbon/react";
import { ArrowUpRightIcon, CopyIcon, PushPinIcon, XIcon } from "@phosphor-icons/react";
import TwitchMessage, { TwitchBadges, twitchProfileUrl } from "../Messages/TwitchMessage";
import { StvBadges } from "../Cosmetics/Badges";
import { TooltipProvider } from "../Shared/Tooltip";
import { isChatEventVisible } from "../../utils/ChatUtils";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";
import { hidesTwitchCardRow } from "../../utils/twitchCardRows";

/**
 * The Twitch user card in the user window: the sender's recent messages as this app holds them, read only. `card`
 * is what the main window opened it with (`sender`, `room`, `badges`, `badgeMap`, `userStyle`, `emoteSets`, `logs`);
 * its rows render through the native Twitch row with the card's own 7TV data, never a live room or account. The
 * card is keyed by its session, so every opening starts unpinned.
 */
export default function TwitchUserCard({ card, settings }) {
  const { sender, room } = card;
  const [pinned, setPinned] = useState(false);
  const listRef = useRef(null);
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
        </div>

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
