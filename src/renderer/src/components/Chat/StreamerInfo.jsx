import { useState, useEffect, useCallback, memo } from "react";
import { useShallow } from "zustand/shallow";
import { IconButton } from "@carbon/react";
import useChatStore from "../../providers/ChatProvider";
import ChattersButton from "./ChattersButton";
import { useViewerCount } from "./hooks/useViewerCount";
import { useStreamlink } from "./hooks/useStreamlink";
import { useTwitchEventCards } from "./hooks/useTwitchEventCards";
import {
  ChartBarHorizontalIcon,
  CoinsIcon,
  DotsThreeIcon,
  MagnifyingGlassIcon,
  PushPinIcon,
  Sword,
  XIcon,
} from "@phosphor-icons/react";
import TabAvatar from "../Navbar/TabAvatar";
import SplitPaneDropButton from "../SplitPaneDropButton";
import Pin from "./Pin";
import TwitchPin from "./TwitchPin";
import { useTwitchPin } from "./hooks/useTwitchPin";
import Poll from "./Poll";
import Predictions from "./Predictions";
import { convertDateToHumanReadable } from "../../utils/ChatUtils";
import StreamerCardImage from "./StreamerCardImage";
import StreamTitle from "./StreamTitle";
import ConsoleWaveform from "./ConsoleWaveform";
import { viewersLabel } from "../../utils/viewersLabel";
import { channelUrl } from "./PlatformLogo";
import { combinedLive } from "../../utils/chatDisplay";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../Shared/ContextMenu";


const StreamerInfo = memo(
  ({
    streamerData,
    isStreamerLive,
    chatroomId,
    userChatroomInfo,
    settings,
    updateSettings,
    handleSearch,
    onRefreshEmotes,
    showCloseButton,
    closeLabel = "Close split pane",
    onClose,
    platforms,
    twitchRoom,
    allStvEmotes,
  }) => {
    const [showPinnedMessage, setShowPinnedMessage] = useState(true);
    const [showPoll, setShowPoll] = useState(true);
    const hidePoll = useCallback(() => setShowPoll(false), []);
    const [showPrediction, setShowPrediction] = useState(true);
    const hidePrediction = useCallback(() => setShowPrediction(false), []);
    const [showStreamerCard, setShowStreamerCard] = useState(false);
    const streamlink = useStreamlink();
    const twitchEvents = useTwitchEventCards(twitchRoom, settings);

    const pinDetails = useChatStore(useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.pinDetails));
    const pollDetails = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId)?.pollDetails);
    const signedIn = useChatStore((state) => Boolean(state.currentUser));
    const predictionDetails = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId)?.predictionDetails);
    const refreshPrediction = useChatStore((state) => state.refreshPrediction);
    const slug = streamerData?.slug;
    const livestreamId = isStreamerLive ? (streamerData?.livestream?.id ?? null) : null;
    const viewers = useViewerCount(livestreamId, streamerData?.livestream?.viewer_count);

    // One Pin Message toggle covers the Kick pin and, in a combined room, the Twitch pin; a new pin shows either way.
    const twitchPin = useTwitchPin(twitchRoom?.id);
    const twitchPinId = twitchPin?.messageId;
    useEffect(() => {
      if (pinDetails || twitchPinId) {
        setShowPinnedMessage(true);
      }
    }, [pinDetails, twitchPinId]);

    const showsPoll = settings?.chatrooms?.eventVisibility?.polls !== false && Boolean(pollDetails);
    // A new poll shows even if the previous one was hidden.
    const pollShownAt = pollDetails?.shownAt;
    useEffect(() => {
      if (pollShownAt) setShowPoll(true);
    }, [pollShownAt]);

    // Predictions need an account: Kick broadcasts them only to signed-in viewers, and the endpoint has the own bet.
    const predictionsEnabled = settings?.chatrooms?.eventVisibility?.predictions !== false;
    const showsPrediction = predictionsEnabled && signedIn && Boolean(predictionDetails);
    const predictionShownAt = predictionDetails?.shownAt;
    useEffect(() => {
      if (predictionShownAt) setShowPrediction(true);
    }, [predictionShownAt]);
    useEffect(() => {
      if (predictionsEnabled && signedIn && slug) refreshPrediction(chatroomId, slug);
    }, [predictionsEnabled, signedIn, slug, chatroomId, refreshPrediction]);

    const isConsole = settings?.customTheme?.current === "console";
    const isLiquidGlass = settings?.customTheme?.current === "liquid-glass";
    const streamerName = <span className="streamerName">{streamerData?.user?.username}</span>;
    const canModerate = userChatroomInfo?.is_broadcaster || userChatroomInfo?.is_moderator || userChatroomInfo?.is_super_admin;
    // A combined room names the platform on each browser action; twitchRoom is set only for a combined pair.
    // Stream actions show only for a platform that is live.
    const kick = twitchRoom ? "Kick " : "";
    const twitchLogin = twitchRoom?.live ? twitchRoom.slug || twitchRoom.username : null;
    const canModerateTwitch = useChatStore((state) => (twitchRoom ? state.canModerateTwitch?.(twitchRoom.id) === true : false));
    const hasBrowserActions = isStreamerLive || Boolean(twitchLogin) || canModerate || canModerateTwitch;

    const handleToggleModMode = () => {
      updateSettings("moderation", {
        ...settings?.moderation,
        quickModTools: !settings?.moderation?.quickModTools || false,
      });
    };

    return (
      <ContextMenu>
        <ContextMenuTrigger>
          <div className="chatStreamerInfo">
            <div className="chatStreamerInfoContent">
              {isLiquidGlass ? (
                <>
                  <span className="lgHeaderAvatar">
                    <TabAvatar
                      src={streamerData?.user?.profile_pic}
                      alt={`${streamerData?.user?.username || "channel"}'s profile`}
                      chatroomId={chatroomId}
                    />
                  </span>
                  <div className="lgHeaderIdentity">
                    <div className="lgHeaderNameRow">
                      {streamerName}
                      {platforms}
                    </div>
                    <ChattersButton
                      chatroomId={chatroomId}
                      streamerData={streamerData}
                      userChatroomInfo={userChatroomInfo}
                      channel7TVEmotes={allStvEmotes}
                      twitchRoom={twitchRoom}
                      kickViewers={viewers}
                      liquidGlassStyle
                      isLive={isStreamerLive}
                    />
                  </div>
                </>
              ) : (
                <>
                  {streamerName}
                  {platforms}
                  {isConsole && (
                    <ChattersButton
                      chatroomId={chatroomId}
                      streamerData={streamerData}
                      userChatroomInfo={userChatroomInfo}
                      channel7TVEmotes={allStvEmotes}
                      twitchRoom={twitchRoom}
                      kickViewers={viewers}
                      consoleStyle
                    />
                  )}
                </>
              )}
            </div>

            <div
              className="chatStreamerLiveStatus"
              onMouseOver={() => setShowStreamerCard(true)}
              onMouseLeave={() => setShowStreamerCard(false)}
              onMouseDown={async (e) => {
                if (e.button === 1 && streamerData?.slug) {
                  window.open(`https://kick.com/${streamerData?.slug}`, "_blank");
                }
              }}>
              {isStreamerLive ? (
                <StreamTitle title={streamerData?.livestream?.session_title} />
              ) : (
                twitchLogin && twitchRoom.title && <StreamTitle title={twitchRoom.title} />
              )}

              {showStreamerCard && isStreamerLive && (
                <div className="chatStreamerCard">
                  <div className="chatStreamerCardContent">
                    <StreamerCardImage
                      sources={[streamerData?.livestream?.thumbnail?.url, streamerData?.banner_image?.url]}
                      alt={streamerData?.user?.username}
                      chatroomId={chatroomId}
                    />

                    <div className="chatStreamerCardBody">
                      <span className="chatStreamerCardTitle">{streamerData?.livestream?.session_title}</span>
                      <p>
                        Live for {convertDateToHumanReadable(streamerData?.livestream?.created_at)}
                        {viewers !== null && ` with ${viewersLabel(viewers)}`}
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="chatStreamerInfoActions">
              {(canModerate || canModerateTwitch) && (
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
                <ChattersButton
                  chatroomId={chatroomId}
                  streamerData={streamerData}
                  userChatroomInfo={userChatroomInfo}
                  channel7TVEmotes={allStvEmotes}
                  twitchRoom={twitchRoom}
                  kickViewers={viewers}
                  showStatus={settings?.customTheme?.current === "swiss"}
                  live={combinedLive(streamerData ? isStreamerLive === true : undefined, ...(twitchRoom ? [twitchRoom.live] : []))}
                />
              )}
              {isConsole && <ConsoleWaveform kickId={chatroomId} twitchId={twitchRoom?.id} />}
              {isLiquidGlass && (
                <div className="lgHeaderActionPill">
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Search Chat History"
                    align="bottom-end"
                    className="chatMinorIconBtn lgHeaderPillBtn"
                    onClick={handleSearch}>
                    <MagnifyingGlassIcon size={17} weight="regular" aria-hidden="true" />
                  </IconButton>
                  <SplitPaneDropButton />
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Refresh Emotes"
                    align="bottom-end"
                    className="chatMinorIconBtn lgHeaderPillBtn"
                    onClick={onRefreshEmotes}>
                    <DotsThreeIcon size={19} weight="bold" aria-hidden="true" />
                  </IconButton>
                </div>
              )}

              {twitchEvents.buttons}

              {showsPrediction && (
                <IconButton
                  kind="ghost"
                  size="sm"
                  label="Prediction"
                  align="bottom-end"
                  className="predictionBtn chatMinorIconBtn"
                  aria-pressed={showPrediction}
                  onClick={() => setShowPrediction(!showPrediction)}>
                  <CoinsIcon weight={showPrediction ? "fill" : "regular"} size={14} aria-hidden="true" />
                </IconButton>
              )}

              {showsPoll && (
                <IconButton
                  kind="ghost"
                  size="sm"
                  label="Poll"
                  align="bottom-end"
                  className="pollBtn chatMinorIconBtn"
                  aria-pressed={showPoll}
                  onClick={() => setShowPoll(!showPoll)}>
                  <ChartBarHorizontalIcon weight={showPoll ? "fill" : "regular"} size={14} aria-hidden="true" />
                </IconButton>
              )}

              {(pinDetails || twitchPin) && (
                <IconButton
                  kind="ghost"
                  size="sm"
                  label="Pin Message"
                  align="bottom-end"
                  className="pinnedMessageBtn chatMinorIconBtn"
                  aria-pressed={showPinnedMessage}
                  onClick={() => setShowPinnedMessage(!showPinnedMessage)}>
                  <PushPinIcon weight={showPinnedMessage ? "fill" : "regular"} size={14} aria-hidden="true" />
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
          <ContextMenuItem onSelect={onRefreshEmotes}>Refresh Emotes</ContextMenuItem>
          <ContextMenuItem onSelect={handleSearch}>Search</ContextMenuItem>
          {showCloseButton && (
            <ContextMenuItem onSelect={onClose}>Close Pane</ContextMenuItem>
          )}
          {hasBrowserActions && <ContextMenuSeparator />}
          {isStreamerLive && (
            <>
              <ContextMenuItem onSelect={() => window.open(channelUrl("kick", streamerData?.slug), "_blank")}>
                Open {kick}Stream in Browser
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => window.open(`https://player.kick.com/${streamerData?.slug}`, "_blank")}>
                Open {kick}Player in Browser
              </ContextMenuItem>
            </>
          )}
          {twitchLogin && (
            <ContextMenuItem onSelect={() => window.open(channelUrl("twitch", twitchLogin), "_blank")}>
              Open Twitch Stream in Browser
            </ContextMenuItem>
          )}
          {isStreamerLive && streamlink.enabled && (
            <ContextMenuItem onSelect={() => streamlink.launch("kick", streamerData?.slug)}>
              Open {kick}Stream in Streamlink
            </ContextMenuItem>
          )}
          {twitchLogin && streamlink.enabled && (
            <ContextMenuItem onSelect={() => streamlink.launch("twitch", twitchLogin)}>
              Open Twitch Stream in Streamlink
            </ContextMenuItem>
          )}
          {canModerate && (
            <ContextMenuItem onSelect={() => window.open(`https://kick.com/${streamerData?.slug}/moderator`, "_blank")}>
              Open {kick}Mod View in Browser
            </ContextMenuItem>
          )}
          {canModerateTwitch && (
            <ContextMenuItem
              onSelect={() =>
                window.open(`https://www.twitch.tv/moderator/${encodeURIComponent(twitchRoom.slug || twitchRoom.username)}`, "_blank")
              }>
              Open Twitch Mod View in Browser
            </ContextMenuItem>
          )}
        </ContextMenuContent>

        <div className="chatOverlays">
          {twitchEvents.cards}
          {showsPrediction && (
            <Predictions
              key={predictionDetails.shownAt}
              predictionDetails={predictionDetails}
              chatroomId={chatroomId}
              slug={slug}
              open={showPrediction}
              onHide={hidePrediction}
            />
          )}
          {showsPoll && (
            <Poll
              key={pollDetails.shownAt}
              pollDetails={pollDetails}
              chatroomId={chatroomId}
              slug={streamerData?.slug}
              canVote={signedIn && Boolean(streamerData?.slug)}
              canModerate={Boolean(canModerate)}
              open={showPoll}
              onHide={hidePoll}
            />
          )}
          {pinDetails && (
            <Pin
              pinDetails={pinDetails}
              subscriberBadges={streamerData?.subscriber_badges}
              chatroomName={streamerData?.user?.username}
              showPinnedMessage={showPinnedMessage}
              setShowPinnedMessage={setShowPinnedMessage}
              chatroomId={chatroomId}
              canModerate={canModerate}
              userChatroomInfo={userChatroomInfo}
              linkPreviewMode={settings?.chatrooms?.linkPreviews}
            />
          )}
          {twitchPin && <TwitchPin key={twitchPin.messageId} roomId={twitchRoom.id} pin={twitchPin} open={showPinnedMessage} platformLabel="On Twitch" />}
        </div>
      </ContextMenu>
    );
  },
);

export default StreamerInfo;
