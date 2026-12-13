import { useState, useEffect, useRef, useCallback, memo } from "react";
import { useShallow } from "zustand/shallow";
import { IconButton } from "@carbon/react";
import useChatStore from "../../providers/ChatProvider";
import { useAllStvEmotes } from "./hooks/useAllStvEmotes";
import { useViewerCount } from "./hooks/useViewerCount";
import { useStvChannelPresence } from "../../utils/stvChannelPresence";
import { ChartBarHorizontalIcon, CoinsIcon, PushPinIcon, UserIcon, Sword, XIcon } from "@phosphor-icons/react";
import Pin from "./Pin";
import Poll from "./Poll";
import Predictions from "./Predictions";
import { convertDateToHumanReadable } from "../../utils/ChatUtils";
import StreamerCardImage from "./StreamerCardImage";
import StreamTitle from "./StreamTitle";
import RoomSwitcher from "./RoomSwitcher";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../Shared/ContextMenu";

const compactCount = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const viewersLabel = (viewers) => `${viewers.toLocaleString()} ${viewers === 1 ? "viewer" : "viewers"}`;
// An open chatters dialog gets the growing chatter and 7TV lists at most this often.
const CHATTERS_SYNC_MS = 1_000;

const StreamerInfo = memo(
  ({
    streamerData,
    isStreamerLive,
    chatroomId,
    userChatroomInfo,
    settings,
    updateSettings,
    handleSearch,
    showCloseButton,
    closeLabel = "Close split pane",
    onClose,
    onChangeRoom,
  }) => {
    const [showPinnedMessage, setShowPinnedMessage] = useState(true);
    const [showPoll, setShowPoll] = useState(true);
    const hidePoll = useCallback(() => setShowPoll(false), []);
    const [showPrediction, setShowPrediction] = useState(true);
    const hidePrediction = useCallback(() => setShowPrediction(false), []);
    const [showStreamerCard, setShowStreamerCard] = useState(false);
    const [streamlinkSettings, setStreamlinkSettings] = useState({ enabled: false, quality: "best" });

    const refresh7TVEmotes = useChatStore((state) => state.refresh7TVEmotes);
    const refreshKickEmotes = useChatStore((state) => state.refreshKickEmotes);

    const pinDetails = useChatStore(useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.pinDetails));
    const pollDetails = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId)?.pollDetails);
    const signedIn = useChatStore((state) => Boolean(state.currentUser));
    const predictionDetails = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId)?.predictionDetails);
    const refreshPrediction = useChatStore((state) => state.refreshPrediction);
    const slug = streamerData?.slug;
    const livestreamId = isStreamerLive ? (streamerData?.livestream?.id ?? null) : null;
    const viewers = useViewerCount(livestreamId, streamerData?.livestream?.viewer_count);

    useEffect(() => {
      if (pinDetails) {
        setShowPinnedMessage(true);
      }
    }, [pinDetails]);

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

    // Get Streamlink settings and subscribe to changes
    useEffect(() => {
      let unsubscribe = () => {};
      const init = async () => {
        try {
          const settings = await window.app.store.get("streamlink");
          if (settings) setStreamlinkSettings(settings);
        } catch (error) {
          console.error("Failed to get Streamlink settings:", error);
        }
        try {
          unsubscribe = window.app.store.onUpdate((delta) => {
            if (delta && Object.prototype.hasOwnProperty.call(delta, "streamlink")) {
              setStreamlinkSettings(delta.streamlink || { enabled: false, quality: "best" });
            }
          });
        } catch (e) {
          console.warn("Failed to subscribe to settings updates:", e);
        }
      };
      init();
      return () => {
        try { unsubscribe && unsubscribe(); } catch {}
      };
    }, []);

    const handleRefresh7TV = () => {
      refresh7TVEmotes(chatroomId);
    };

    const handleRefreshKickEmotes = () => {
      refreshKickEmotes(chatroomId);
    };

    const canModerate = userChatroomInfo?.is_broadcaster || userChatroomInfo?.is_moderator || userChatroomInfo?.is_super_admin;

    // F5 to refresh streamer info
    useEffect(() => {
      const handleKeyPress = (event) => {
        if (event.key === "F5") {
          handleRefresh7TV();
          handleRefreshKickEmotes();
        }
      };

      window.addEventListener("keydown", handleKeyPress);

      return () => {
        window.removeEventListener("keydown", handleKeyPress);
      };
    }, [chatroomId, handleRefresh7TV, handleRefreshKickEmotes]);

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
              {onChangeRoom ? (
                <RoomSwitcher chatroomId={chatroomId} name={streamerData?.user?.username} onChangeRoom={onChangeRoom} />
              ) : (
                <span className="streamerName">{streamerData?.user?.username}</span>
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
              {isStreamerLive && <StreamTitle title={streamerData?.livestream?.session_title} />}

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

              <ChattersBtn chatroomId={chatroomId} streamerData={streamerData} viewers={viewers} />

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

              {pinDetails && (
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
                  className="splitPaneCloseBtn"
                  onClick={onClose}>
                  <XIcon size={20} aria-hidden="true" />
                </IconButton>
              )}
            </div>
          </div>
        </ContextMenuTrigger>

        <ContextMenuContent>
          <ContextMenuItem onSelect={handleRefresh7TV}>Refresh 7TV Emotes</ContextMenuItem>
          <ContextMenuItem onSelect={handleRefreshKickEmotes}>Refresh Kick Emotes</ContextMenuItem>
          <ContextMenuItem onSelect={handleSearch}>Search</ContextMenuItem>
          {showCloseButton && (
            <ContextMenuItem onSelect={onClose}>Close Pane</ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => window.open(`https://kick.com/${streamerData?.slug}`, "_blank")}>
            Open Stream in Browser
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => window.open(`https://player.kick.com/${streamerData?.slug}`, "_blank")}>
            Open Player in Browser
          </ContextMenuItem>
          {streamlinkSettings.enabled && (
            <ContextMenuItem onSelect={async () => {
              try {
                const { available } = await window.app.utils.checkStreamlinkAvailable();
                if (!available) {
                  try {
                    await window.app.store.set("streamlink", { ...streamlinkSettings, enabled: false });
                  } catch {}
                  window.app.utils.showNotification({
                    type: "warning",
                    title: "Streamlink Not Available",
                    message: "Streamlink is not installed. Please install it and re-enable in Settings.",
                    buttons: ["OK"]
                  });
                  return;
                }
                const result = await window.app.utils.launchStreamlink(streamerData?.slug);
                if (!result.success) {
                  console.error("Failed to launch Streamlink:", result.error);
                }
              } catch (error) {
                console.error("Error launching Streamlink:", error);
              }
            }}>
              Open Stream in Streamlink
            </ContextMenuItem>
          )}
          {canModerate && (
            <ContextMenuItem onSelect={() => window.open(`https://kick.com/${streamerData?.slug}/moderator`, "_blank")}>
              Open Mod View in Browser
            </ContextMenuItem>
          )}
        </ContextMenuContent>

        <div className="chatOverlays">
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
        </div>
      </ContextMenu>
    );
  },
);

// Opens the chatters dialog. While live it also shows the viewer count; the dialog explains that the two differ.
const ChattersBtn = memo(
  ({ chatroomId, streamerData, viewers }) => {
    const chatters = useChatStore(useShallow((state) => state.chatters[chatroomId] || []));
    const userChatroomInfo = useChatStore(
      useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.userChatroomInfo),
    );

    const allStvEmotes = useAllStvEmotes(chatroomId);
    const stvUsers = useStvChannelPresence(streamerData?.user_id);
    // True from opening the dialog until main reports it closed or showing another room.
    const [syncing, setSyncing] = useState(false);
    const lastSync = useRef(0);

    useEffect(() => {
      if (!syncing) return undefined;
      return window.app.chattersDialog.onClosed((closedRoom) => {
        if (String(closedRoom) === String(chatroomId)) setSyncing(false);
      });
    }, [syncing, chatroomId]);

    useEffect(() => {
      if (!syncing) return undefined;
      const wait = Math.max(0, lastSync.current + CHATTERS_SYNC_MS - Date.now());
      const timer = setTimeout(() => {
        lastSync.current = Date.now();
        window.app.chattersDialog.update(chatroomId, { chatters, stvUsers });
      }, wait);
      return () => clearTimeout(timer);
    }, [syncing, chatroomId, chatters, stvUsers]);

    const handleChattersBtn = (e) => {
      e.preventDefault();
      lastSync.current = Date.now();
      setSyncing(true);

      const chattersData = {
        chatters: chatters || [],
        stvUsers,
        streamerData,
        channel7TVEmotes: allStvEmotes,
        userChatroomInfo,
        chatroomId,
        // The dialog keeps refreshing the count itself while it is open, for streamerData.livestream.
        viewers,
      };

      window.app.chattersDialog.open(chattersData);
    };

    return (
      <IconButton
        kind="ghost"
        size="sm"
        label={viewers === null ? "Chatters" : `Chatters (${viewersLabel(viewers)})`}
        align="bottom-end"
        onClick={handleChattersBtn}
        className={viewers === null ? "chattersBtn chatMinorIconBtn" : "chattersBtn chattersBtnWithCount chatMinorIconBtn"}>
        {viewers !== null && (
          <span className="chattersBtnCount" aria-hidden="true">
            {compactCount.format(viewers)}
          </span>
        )}
        <UserIcon size={14} aria-hidden="true" />
      </IconButton>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.chatroomId === nextProps.chatroomId &&
      prevProps.streamerData === nextProps.streamerData &&
      prevProps.viewers === nextProps.viewers
    );
  },
);

export default StreamerInfo;
