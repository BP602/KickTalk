import "@assets/styles/components/Chat/PairedChat.scss";
import { IconButton } from "@carbon/react";
import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";
import ChattersButton from "./ChattersButton";
import PlatformLogo, { PLATFORM_NAMES, channelUrl } from "./PlatformLogo";
import StreamTitle from "./StreamTitle";
import { useStreamlink } from "./hooks/useStreamlink";
import { useTwitchEventCards } from "./hooks/useTwitchEventCards";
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
const PlatformStatus = ({ platform, roomId, channel }) => {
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
        <PlatformLogo platform={platform} size={14} />
        <span className="platformStatusDot" aria-hidden="true" />
      </IconButton>
      <span className="cds--visually-hidden" role="status" aria-atomic="true">
        {label}
      </span>
    </>
  );
};

// The header's connection icons: Kick and/or Twitch, in that order. Channels are a Kick slug and a Twitch login.
export const PlatformStatuses = ({ kickRoomId, kickChannel, twitchRoomId, twitchChannel }) => (
  <div className="platformStatuses" role="group" aria-label="Chat connections">
    {kickRoomId != null && <PlatformStatus platform="kick" roomId={kickRoomId} channel={kickChannel} />}
    {twitchRoomId != null && <PlatformStatus platform="twitch" roomId={twitchRoomId} channel={twitchChannel} />}
  </div>
);

export function TwitchEmoteRefreshItems({ roomId, paired = false }) {
  const signedIn = useChatStore((state) => Boolean(state.twitchStatus?.account));
  const refresh = useChatStore((state) => state.refreshTwitchEmotes);
  return (
    <>
      <ContextMenuItem disabled={!signedIn} onSelect={() => refresh(roomId, "native")}>
        Refresh Twitch Emotes
      </ContextMenuItem>
      <ContextMenuItem disabled={!signedIn} onSelect={() => refresh(roomId, "7tv")}>
        {paired ? "Refresh Twitch 7TV Emotes" : "Refresh 7TV Emotes"}
      </ContextMenuItem>
    </>
  );
}

// A Twitch-only room's header, laid out like the Kick header (StreamerInfo): name and connection, title, actions.
const TwitchHeader = ({ twitchRoom, settings, onSearch, showCloseButton, closeLabel = "Close split pane", onClose }) => {
  const { buttons, cards } = useTwitchEventCards(twitchRoom, settings);
  const name = twitchRoom.displayName || twitchRoom.username;
  const live = twitchRoom.live !== false;
  const login = twitchRoom.slug || twitchRoom.username;
  const url = channelUrl("twitch", login);
  // Open Stream only while the channel is known to be live.
  const streamLive = Boolean(twitchRoom.live);
  const streamlink = useStreamlink();

  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <div className="chatStreamerInfo twitchStreamerInfo">
          <div className="chatStreamerInfoContent">
            <a className="streamerName" href={url} target="_blank" rel="noreferrer" title={`Open ${name} on Twitch`}>
              {name}
            </a>
            <PlatformStatuses twitchRoomId={twitchRoom.id} twitchChannel={login} />
          </div>
          <div className="chatStreamerLiveStatus">
            {live && twitchRoom.title && <StreamTitle title={twitchRoom.title} />}
          </div>
          <div className="chatStreamerInfoActions">
            <ChattersButton twitchRoom={twitchRoom} />
            {buttons}
            <IconButton
              kind="ghost"
              size="sm"
              label="Search Chat History"
              align="bottom-end"
              className="chatMinorIconBtn"
              onClick={onSearch}>
              <MagnifyingGlassIcon size={14} aria-hidden="true" />
            </IconButton>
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
        <TwitchEmoteRefreshItems roomId={twitchRoom.id} />
        <ContextMenuItem onSelect={onSearch}>Search</ContextMenuItem>
        {streamLive && <ContextMenuItem onSelect={() => window.open(url, "_blank")}>Open Stream in Browser</ContextMenuItem>}
        {streamLive && streamlink.enabled && (
          <ContextMenuItem onSelect={() => streamlink.launch("twitch", login)}>Open Stream in Streamlink</ContextMenuItem>
        )}
        {showCloseButton && <ContextMenuItem onSelect={onClose}>Close Pane</ContextMenuItem>}
      </ContextMenuContent>
      {cards && <div className="chatOverlays">{cards}</div>}
    </ContextMenu>
  );
};

export default TwitchHeader;
