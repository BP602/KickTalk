import { useState, useSyncExternalStore } from "react";
import { useDocumentVisible } from "../../utils/documentVisibility";
import { useNetworkEpoch } from "../../utils/networkRecovery";

const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => reducedMotion?.matches ?? false;
const subscribeMotion = (notify) => {
  reducedMotion?.addEventListener("change", notify);
  return () => reducedMotion?.removeEventListener("change", notify);
};

// A GIF has no documented still-frame URL. Don't request the animation when motion is disabled.
export default function TwitchChatGif({ url, caption }) {
  const epoch = useNetworkEpoch();
  const [failedEpoch, setFailedEpoch] = useState(null);
  const reduced = useSyncExternalStore(subscribeMotion, prefersReducedMotion, () => false);
  const visible = useDocumentVisible();
  if (failedEpoch === epoch || reduced || !visible) return <span>{caption}</span>;

  return (
    <img
      src={url}
      className="twitchChatGif"
      alt={caption}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailedEpoch(epoch)}
    />
  );
}
