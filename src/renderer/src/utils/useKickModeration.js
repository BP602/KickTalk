import { useEffect, useMemo, useState } from "react";

const actions = {
  ban: { method: "getBanUser", pending: "Banning…", accepted: "Ban accepted." },
  timeout: { method: "getTimeoutUser", pending: "Timing out…", accepted: "Timeout accepted." },
  unban: { method: "getUnbanUser", pending: "Unbanning…", accepted: "Unban accepted." },
};

const pendingTargets = new Set();
const failure = {
  signed_out: "Sign in to Kick to moderate.",
  forbidden: "Kick did not allow this action.",
  rejected: "Kick rejected this action.",
  uncertain: "Couldn’t confirm the action. Check chat before trying again.",
};

export function useKickModeration(room, username) {
  // Each visible target has its own feedback, even if a detached card switches users before a response arrives.
  const scope = useMemo(() => ({}), [room, username]);
  const [feedback, setFeedback] = useState(null);
  useEffect(() => {
    if (feedback?.phase !== "accepted" || feedback.scope !== scope) return;
    const timer = setTimeout(() => setFeedback((previous) => previous === feedback ? null : previous), 3500);
    return () => clearTimeout(timer);
  }, [feedback, scope]);

  const run = async (action, minutes) => {
    if (!room || !username) return false;
    const target = `${room.toLowerCase()}/${username.toLowerCase()}`;
    if (pendingTargets.has(target)) return false;
    const { method, pending, accepted } = actions[action];
    const request = { scope, action, minutes, phase: "pending", text: pending };
    pendingTargets.add(target);
    setFeedback(request);
    let result;
    try {
      result = action === "timeout"
        ? await window.app.modActions[method](room, username, minutes)
        : await window.app.modActions[method](room, username);
    } catch {
      result = { ok: false, reason: "uncertain" };
    } finally {
      pendingTargets.delete(target);
    }
    const ok = result?.ok === true;
    setFeedback((previous) => previous === request ? {
      ...request,
      phase: ok ? "accepted" : "error",
      text: ok ? accepted : (failure[result?.reason] ?? failure.uncertain),
    } : previous);
    return ok;
  };

  return { feedback: feedback?.scope === scope ? feedback : null, run };
}
