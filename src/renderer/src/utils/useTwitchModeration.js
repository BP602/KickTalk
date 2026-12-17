import { useCallback, useEffect, useMemo, useState } from "react";
import useChatStore from "../providers/ChatProvider";
import { TWITCH_PIN_SECONDS, twitchModerationFailure } from "../providers/twitchModeration";

const actions = {
  delete: { pending: "Deleting…", accepted: "Message deleted." },
  ban: { pending: "Banning…", accepted: "Ban accepted." },
  timeout: { pending: "Timing out…", accepted: "Timeout accepted." },
  unban: { pending: "Unbanning…", accepted: "Unban accepted." },
  pin: { pending: "Pinning…", accepted: "Message pinned." },
  unpin: { pending: "Unpinning…", accepted: "Message unpinned." },
};
// Actions on the message itself; Twitch takes no user for them.
const messageActions = new Set(["delete", "pin", "unpin"]);

const pendingTargets = new Set();

/**
 * Moderation of one Twitch row's message (`messageId`) or sender (`userId`) in `roomId`, with the same
 * pending/accepted/error feedback as Kick rows. `run(action, minutes)` resolves whether Twitch accepted it; `minutes`
 * is the timeout length, which Twitch takes in seconds.
 */
export function useTwitchModeration(roomId, userId, messageId) {
  const twitchModerate = useChatStore((state) => state.twitchModerate);
  // Each row has its own feedback, even if the row is reused for another message before a response arrives.
  const scope = useMemo(() => ({}), [roomId, userId, messageId]);
  const [feedback, setFeedback] = useState(null);
  useEffect(() => {
    if (feedback?.phase !== "accepted") return;
    const timer = setTimeout(() => setFeedback((previous) => (previous === feedback ? null : previous)), 3500);
    return () => clearTimeout(timer);
  }, [feedback]);

  const run = useCallback(async (action, minutes) => {
    const onMessage = messageActions.has(action);
    if (!roomId || (onMessage ? !messageId : !userId)) return false;
    const target = onMessage ? `${roomId}/message/${messageId}` : `${roomId}/${userId}`;
    if (pendingTargets.has(target)) return false;
    const { pending, accepted } = actions[action];
    const request = { scope, action, minutes, phase: "pending", text: pending };
    pendingTargets.add(target);
    setFeedback(request);
    let result;
    try {
      result = await twitchModerate({
        roomId,
        action,
        ...(onMessage ? { messageId } : { userId }),
        ...(action === "timeout" && { duration: minutes * 60 }),
        ...(action === "pin" && { duration: TWITCH_PIN_SECONDS }),
      });
    } catch {
      result = { ok: false, reason: "uncertain" };
    } finally {
      pendingTargets.delete(target);
    }
    const ok = result?.ok === true;
    setFeedback((previous) =>
      previous === request
        ? { ...request, phase: ok ? "accepted" : "error", text: ok ? accepted : twitchModerationFailure(result?.reason) }
        : previous,
    );
    return ok;
  }, [scope, twitchModerate, roomId, userId, messageId]);

  return { feedback: feedback?.scope === scope ? feedback : null, run };
}
