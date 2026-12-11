import { memo, useEffect, useReducer } from "react";
import { canChatInFollowersMode, followersModeLabel, slowModeLabel } from "./chatModes";

// Full-width notice above the composer, shown only when a restriction blocks this user right now:
// followers-only without an eligible follow, or slow mode after Kick rejected a send as too fast.
// `sendBlock` is the last blocking rejection: { code: 'FOLLOWERS_ONLY_ERROR' } or { code: 'SLOW_MODE_ERROR', until }.
const InfoBar = memo(({ modes, userChatroomInfo, sendBlock }) => {
  const [, tick] = useReducer((count) => count + 1, 0);
  const slowUntil = sendBlock?.code === "SLOW_MODE_ERROR" ? sendBlock.until : 0;

  useEffect(() => {
    if (!(slowUntil > Date.now())) return undefined;
    const id = setInterval(() => {
      tick();
      if (Date.now() >= slowUntil) clearInterval(id);
    }, 250);
    return () => clearInterval(id);
  }, [slowUntil]);

  const followersBlocked =
    sendBlock?.code === "FOLLOWERS_ONLY_ERROR" ||
    (modes.followers && !canChatInFollowersMode(userChatroomInfo, modes.followersMinutes));
  const slowRemainingSeconds = Math.ceil((slowUntil - Date.now()) / 1000);

  let notice = "";
  if (followersBlocked) notice = followersModeLabel(modes);
  else if (slowRemainingSeconds > 0) notice = `${slowModeLabel(modes)}: wait ${slowRemainingSeconds}s`;

  if (!notice) return null;
  return (
    <div className="chatInfoBar">
      <span>{notice}</span>
    </div>
  );
});

export default InfoBar;
