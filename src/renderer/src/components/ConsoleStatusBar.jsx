import { useEffect, useState } from "react";
import { CheckIcon } from "@phosphor-icons/react";
import useChatStore, { roomRates } from "../providers/ChatProvider";
import PlatformLogo from "./Chat/PlatformLogo";

const SAMPLE_MS = 1000;

const summarizePlatformState = (states, roomIds) => {
  if (!roomIds.length) return "idle";
  let connected = 0;
  let connecting = 0;
  for (const id of roomIds) {
    const state = (states?.[id] ?? states?.[String(id)])?.state;
    if (state === "connected") connected++;
    else if (state === "connecting" || state === "reconnecting") connecting++;
  }
  if (connected > 0) return "connected";
  if (connecting > 0) return "connecting";
  return "disconnected";
};

const ConsoleStatusBar = ({ shownRoomCount = 0, appVersion = "" }) => {
  const chatrooms = useChatStore((state) => state.chatrooms);
  const kickStates = useChatStore((state) => state.kickConnectionStates);
  const twitchStates = useChatStore((state) => state.twitchStates);
  const twitchSignedIn = useChatStore((state) => Boolean(state.twitchStatus?.account));
  const [totalRate, setTotalRate] = useState(0);

  const kickIds = chatrooms.filter((room) => room.platform !== "twitch").map((room) => room.id);
  const twitchIds = chatrooms.filter((room) => room.platform === "twitch").map((room) => room.id);

  const kickStatus = summarizePlatformState(kickStates, kickIds);
  const twitchStatus = twitchSignedIn ? summarizePlatformState(twitchStates, twitchIds) : "signed-out";

  const overallState =
    kickStatus === "connected" || twitchStatus === "connected"
      ? "connected"
      : kickStatus === "connecting" || twitchStatus === "connecting"
        ? "connecting"
        : "standby";

  const overallLabel =
    overallState === "connected" ? "CONNECTED" : overallState === "connecting" ? "CONNECTING" : "STANDBY";

  useEffect(() => {
    const readRate = () => {
      const rooms = useChatStore.getState().chatrooms;
      let sum = 0;
      for (const room of rooms) {
        sum += room.platform === "twitch" ? roomRates.read(undefined, room.id) : roomRates.read(room.id, undefined);
      }
      setTotalRate(Math.round(sum * 10) / 10);
    };
    readRate();
    const timer = setInterval(readRate, SAMPLE_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <footer className="consoleStatusBar" aria-label="Console status">
      <div className="consoleStatusGroup">
        <span className="consoleStatusConnection" data-state={overallState}>
          <span className="consoleStatusLamp" aria-hidden="true" />
          <strong>{overallLabel}</strong>
        </span>

        <span className="consoleStatusDivider" aria-hidden="true" />

        <span className="consoleStatusPlatforms">
          <span className="consoleStatusLabel">PLATFORMS:</span>
          <span className="consolePlatformBadge" data-platform="kick" data-state={kickStatus}>
            <span className="consolePlatformGlyph consolePlatformGlyph-kick" aria-hidden="true">
              <PlatformLogo platform="kick" size={11} />
            </span>
            <span>Kick</span>
            {kickStatus === "connected" && <CheckIcon className="consolePlatformCheck" size={12} weight="bold" aria-hidden="true" />}
          </span>
          <span className="consolePlatformBadge" data-platform="twitch" data-state={twitchStatus}>
            <span className="consolePlatformGlyph consolePlatformGlyph-twitch" aria-hidden="true">
              <PlatformLogo platform="twitch" size={11} />
            </span>
            <span>Twitch</span>
            {twitchStatus === "connected" && <CheckIcon className="consolePlatformCheck" size={12} weight="bold" aria-hidden="true" />}
          </span>
        </span>

        <span className="consoleStatusDivider" aria-hidden="true" />

        <span className="consoleStatusMetric">
          <span className="consoleStatusLabel">CHANNELS:</span>
          <strong>
            {shownRoomCount}/{chatrooms.length}
          </strong>
        </span>

        <span className="consoleStatusDivider" aria-hidden="true" />

        <span className="consoleStatusMetric consoleStatusRate">
          <span className="consoleStatusLabel">RATE:</span>
          <strong>{totalRate.toFixed(1)} msg/s</strong>
        </span>
      </div>

      <span className="consoleStatusVersion">KICKTALK {appVersion}</span>
    </footer>
  );
};

export default ConsoleStatusBar;
