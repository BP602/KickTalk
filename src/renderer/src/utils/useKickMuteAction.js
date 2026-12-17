import { useState } from "react";
import { setKickUserMuted } from "./kickMutes.js";

export function useKickMuteAction(sender) {
  const [feedback, setFeedback] = useState(null);
  return {
    pending: feedback?.pending ?? null,
    error: feedback?.error,
    async run(muted) {
      if (feedback?.pending != null) return;
      setFeedback({ pending: muted });
      const ok = await setKickUserMuted(sender, muted);
      setFeedback(ok ? null : { error: muted ? "Couldn't mute this user. Try again." : "Couldn't unmute this user. Try again." });
    },
  };
}
