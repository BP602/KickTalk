import { useEffect, useMemo, useState } from "react";
import { twitchModerationFailure } from "../providers/twitchModeration";

const actions = {
  ban: { pending: "Banning…", accepted: "Ban accepted." },
  timeout: { pending: "Timing out…", accepted: "Timeout accepted." },
  unban: { pending: "Unbanning…", accepted: "Unban accepted." },
};

/**
 * Time out, ban or unban the Twitch card's sender through its session, with the same pending/accepted/error feedback
 * as the Kick card. `minutes` is the timeout length; Twitch takes seconds.
 */
export function useTwitchCardModeration(sessionId) {
  // Feedback belongs to one card session, even if a response arrives after the window switched users.
  const scope = useMemo(() => ({}), [sessionId]);
  const [feedback, setFeedback] = useState(null);
  useEffect(() => {
    if (feedback?.phase !== "accepted") return;
    const timer = setTimeout(() => setFeedback((previous) => (previous === feedback ? null : previous)), 3500);
    return () => clearTimeout(timer);
  }, [feedback]);

  const run = async (action, minutes) => {
    if (feedback?.phase === "pending" && feedback.scope === scope) return false;
    const { pending, accepted } = actions[action];
    const request = { scope, action, minutes, phase: "pending", text: pending };
    setFeedback(request);
    let result;
    try {
      result = await window.app.userDialog.twitchModerate(sessionId, {
        action,
        ...(action === "timeout" && { duration: minutes * 60 }),
      });
    } catch {
      result = { ok: false, reason: "uncertain" };
    }
    const ok = result?.ok === true;
    setFeedback((previous) =>
      previous === request
        ? { ...request, phase: ok ? "accepted" : "error", text: ok ? accepted : twitchModerationFailure(result?.reason) }
        : previous,
    );
    return ok;
  };

  return { feedback: feedback?.scope === scope ? feedback : null, run };
}
