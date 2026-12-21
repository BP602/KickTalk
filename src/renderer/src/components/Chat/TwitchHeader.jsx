import "@assets/styles/components/Chat/PairedChat.scss";
import { useEffect, useState } from "react";
import { IconButton } from "@carbon/react";
import { viewersLabel } from "../../utils/viewersLabel";
import { combinedLive } from "../../utils/chatDisplay";
import { DotsThreeIcon, MagnifyingGlassIcon, PushPinIcon, Sword, XIcon } from "@phosphor-icons/react";
import TabAvatar from "../Navbar/TabAvatar";
import SplitPaneDropButton from "../SplitPaneDropButton";
import useChatStore from "../../providers/ChatProvider";
import ChattersButton from "./ChattersButton";
import PlatformLogo, { PLATFORM_NAMES, channelUrl } from "./PlatformLogo";
import StreamTitle from "./StreamTitle";
import ConsoleWaveform from "./ConsoleWaveform";
import { useStreamlink } from "./hooks/useStreamlink";
import { useTwitchEventCards } from "./hooks/useTwitchEventCards";
import { useTwitchPin } from "./hooks/useTwitchPin";
import TwitchPin from "./TwitchPin";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../Shared/ContextMenu";

const STATUS_LABELS = {
  connecting: "Connecting",
  connected: "Connected",
  reconnecting: "Reconnecting",
  failed: "Connection failed",
  disconnected: "Disconnected",
};

// The platform logo is muted at rest; a dot flags a non-connected state or a gap.
// Clicking it opens the channel on that platform; the tab's connection control retries.
const PlatformStatus = ({ platform, roomId, channel, outlined }) => {
  const connection = useChatStore((state) =>
    platform === "kick" ? state.kickConnectionStates?.[roomId] : state.twitchStates?.[roomId],
  );
  const signedOut = useChatStore((state) => platform === "twitch" && !state.twitchStatus?.account);
  const name = PLATFORM_NAMES[platform];
  const state = signedOut ? "signed-out" : (connection?.state ?? "disconnected");
  const label = [
    `${name} chat: ${signedOut ? "Signed out. Sign in to Twitch in Settings → Accounts" : STATUS_LABELS[state]}`,
    !signedOut && connection?.reason,
    !signedOut && connection?.gap && "Messages may have been missed during the reconnect",
    channel && `Click to open the channel on ${name}`,
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <>
      <IconButton
        kind="ghost"
        size="sm"
        label={label}
        align="bottom-start"
        className="platformStatus"
        data-platform={platform}
        data-connection-state={state}
        data-gap={(!signedOut && connection?.gap) || undefined}
        onClick={channel ? () => window.open(channelUrl(platform, channel), "_blank") : undefined}>
        <PlatformLogo platform={platform} size={14} outlined={outlined} />
        <span className="platformStatusDot" aria-hidden="true" />
      </IconButton>
      <span className="cds--visually-hidden" role="status" aria-atomic="true">
        {label}
      </span>
    </>
  );
};

// The header's connection icons: Kick and/or Twitch, in that order. Channels are a Kick slug and a Twitch login.
export const PlatformStatuses = ({ kickRoomId, kickChannel, twitchRoomId, twitchChannel, outlined }) => (
  <div className="platformStatuses" role="group" aria-label="Chat connections">
    {kickRoomId != null && <PlatformStatus platform="kick" roomId={kickRoomId} channel={kickChannel} />}
    {twitchRoomId != null && <PlatformStatus platform="twitch" roomId={twitchRoomId} channel={twitchChannel} outlined={outlined} />}
  </div>
);

const modViewUrl = (login) => `https://www.twitch.tv/moderator/${encodeURIComponent(login)}`;

// A Twitch-only room's header, laid out like the Kick header (StreamerInfo): name and connection, title, actions.
const TwitchHeader = ({ twitchRoom, settings, updateSettings, onSearch, onRefreshEmotes, showCloseButton, closeLabel = "Close split pane", onClose }) => {
  const { buttons, cards } = useTwitchEventCards(twitchRoom, settings);
  const swiss = settings?.customTheme?.current === "swiss";
  const isConsole = settings?.customTheme?.current === "console";
  const isLiquidGlass = settings?.customTheme?.current === "liquid-glass";
  const name = twitchRoom.displayName || twitchRoom.username;
  const live = twitchRoom.live !== false;
  const login = twitchRoom.slug || twitchRoom.username;
  const url = channelUrl("twitch", login);
  // Open Stream only while the channel is known to be live.
  const streamLive = Boolean(twitchRoom.live);
  const [showCard, setShowCard] = useState(false);
  const viewers = streamLive && Number.isFinite(twitchRoom.viewers) ? twitchRoom.viewers : null;
  const streamlink = useStreamlink();
  const canModerate = useChatStore((state) => state.canModerateTwitch?.(twitchRoom.id) === true);
  const pin = useTwitchPin(twitchRoom.id);
  const pinId = pin?.messageId;
  const [showPin, setShowPin] = useState(true);
  // A new pin shows even if the previous one was hidden.
  useEffect(() => {
    if (pinId) setShowPin(true);
  }, [pinId]);

  const handleToggleModMode = () => {
    updateSettings?.("moderation", { ...settings?.moderation, quickModTools: !settings?.moderation?.quickModTools });
  };

  const nameLink = (
    <a className="streamerName" href={url} target="_blank" rel="noreferrer" title={`Open ${name} on Twitch`}>
      {name}
    </a>
  );
  const statuses = <PlatformStatuses twitchRoomId={twitchRoom.id} twitchChannel={login} outlined={swiss} />;

  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <div className="chatStreamerInfo twitchStreamerInfo">
          <div className="chatStreamerInfoContent">
            {isLiquidGlass ? (
              <>
                <span className="lgHeaderAvatar">
                  <TabAvatar src={twitchRoom.avatar} alt={`${name}'s Twitch profile`} />
                </span>
                <div className="lgHeaderIdentity">
                  <div className="lgHeaderNameRow">
                    {nameLink}
                    {statuses}
                  </div>
                  <ChattersButton twitchRoom={twitchRoom} liquidGlassStyle isLive={streamLive} />
                </div>
              </>
            ) : (
              <>
                {nameLink}
                {statuses}
                {isConsole && <ChattersButton twitchRoom={twitchRoom} consoleStyle />}
              </>
            )}
          </div>
          <div
            className="chatStreamerLiveStatus"
            onMouseOver={() => setShowCard(true)}
            onMouseLeave={() => setShowCard(false)}>
            {live && twitchRoom.title && <StreamTitle title={twitchRoom.title} />}
            {showCard && viewers !== null && (
              <div className="chatStreamerCard">
                <div className="chatStreamerCardContent">
                  <div className="chatStreamerCardBody">
                    {twitchRoom.title && <span className="chatStreamerCardTitle">{twitchRoom.title}</span>}
                    <p>Live with {viewersLabel(viewers)}</p>
                  </div>
                </div>
              </div>
            )}
          </div>
          <div className="chatStreamerInfoActions">
            {canModerate && (
              <IconButton
                kind="ghost"
                size="sm"
                label="Moderator"
                align="bottom-end"
                className="chatStreamerInfoModeratorBtn"
                isSelected={Boolean(settings?.moderation?.quickModTools)}
                onClick={handleToggleModMode}>
                <Sword size={20} aria-hidden="true" />
              </IconButton>
            )}
            {!isConsole && !isLiquidGlass && (
              <ChattersButton twitchRoom={twitchRoom} showStatus={swiss} live={combinedLive(twitchRoom.live)} />
            )}
            {isConsole && <ConsoleWaveform twitchId={twitchRoom.id} />}
            {buttons}
            {pin && (
              <IconButton
                kind="ghost"
                size="sm"
                label="Pin Message"
                align="bottom-end"
                className="pinnedMessageBtn chatMinorIconBtn"
                aria-pressed={showPin}
                onClick={() => setShowPin(!showPin)}>
                <PushPinIcon weight={showPin ? "fill" : "regular"} size={14} aria-hidden="true" />
              </IconButton>
            )}
            {isLiquidGlass ? (
              <div className="lgHeaderActionPill">
                <IconButton
                  kind="ghost"
                  size="sm"
                  label="Search Chat History"
                  align="bottom-end"
                  className="chatMinorIconBtn lgHeaderPillBtn"
                  onClick={onSearch}>
                  <MagnifyingGlassIcon size={17} weight="regular" aria-hidden="true" />
                </IconButton>
                <SplitPaneDropButton />
                <IconButton
                  kind="ghost"
                  size="sm"
                  label="Refresh Emotes"
                  align="bottom-end"
                  className="chatMinorIconBtn lgHeaderPillBtn"
                  disabled={!onRefreshEmotes}
                  onClick={onRefreshEmotes}>
                  <DotsThreeIcon size={19} weight="bold" aria-hidden="true" />
                </IconButton>
              </div>
            ) : (
              <IconButton
                kind="ghost"
                size="sm"
                label="Search Chat History"
                align="bottom-end"
                className="chatMinorIconBtn"
                onClick={onSearch}>
                <MagnifyingGlassIcon size={14} aria-hidden="true" />
              </IconButton>
            )}
            {showCloseButton && (
              <IconButton
                kind="ghost"
                size="sm"
                label={closeLabel}
                align="bottom-end"
                className="splitPaneCloseBtn chatMinorIconBtn"
                onClick={onClose}>
                <XIcon size={14} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={!onRefreshEmotes} onSelect={onRefreshEmotes}>Refresh Emotes</ContextMenuItem>
        <ContextMenuItem onSelect={onSearch}>Search</ContextMenuItem>
        {streamLive && <ContextMenuItem onSelect={() => window.open(url, "_blank")}>Open Stream in Browser</ContextMenuItem>}
        {streamLive && streamlink.enabled && (
          <ContextMenuItem onSelect={() => streamlink.launch("twitch", login)}>Open Stream in Streamlink</ContextMenuItem>
        )}
        {canModerate && (
          <ContextMenuItem onSelect={() => window.open(modViewUrl(login), "_blank")}>Open Mod View in Browser</ContextMenuItem>
        )}
        {showCloseButton && <ContextMenuItem onSelect={onClose}>Close Pane</ContextMenuItem>}
      </ContextMenuContent>
      {(cards || pin) && (
        <div className="chatOverlays">
          {cards}
          {pin && <TwitchPin key={pin.messageId} roomId={twitchRoom.id} pin={pin} open={showPin} />}
        </div>
      )}
    </ContextMenu>
  );
};

export default TwitchHeader;
