import { useRef, useState } from "react";
import { reportAssetFailure } from "../../telemetry/assetFailure";
import { useNetworkEpoch } from "../../utils/networkRecovery";

// Sources are listed best first (live thumbnail, then channel banner). Every source that has not failed
// loads in the background, and the best one that has finished loading is shown. Until any has loaded the
// last (fallback) source is shown, so the card never waits on a slow or denied preferred image. The 16:9
// box is fixed by CSS, so the swap does not shift layout. Renders nothing once every source has failed,
// instead of a broken-image icon.
const StreamerCardImage = ({ sources, alt, chatroomId }) => {
  const [thumbnail, banner] = sources;
  const epoch = useNetworkEpoch();
  const [status, setStatus] = useState(() => new Map());
  // Image events can arrive before React commits the previous update.
  const observedStatus = useRef(status);
  // Back online: forget failures (loaded sources stay) so failed sources are requested again.
  const seenEpoch = useRef(epoch);
  if (seenEpoch.current !== epoch) {
    seenEpoch.current = epoch;
    const kept = new Map([...observedStatus.current].filter(([, value]) => value !== "failed"));
    observedStatus.current = kept;
    if (kept.size !== status.size) setStatus(kept);
  }
  const mark = (image, src, value) => {
    const current = observedStatus.current;
    if (current.has(src)) return;
    const next = new Map(current).set(src, value);
    observedStatus.current = next;
    setStatus(next);

    if (value !== "failed") return;
    const isThumbnail = src === thumbnail;
    const alternate = isThumbnail ? banner : thumbnail;
    const alternateStatus = next.get(alternate);
    const fallback = alternateStatus === "loaded" ? "alternate_loaded"
      : alternate && alternateStatus !== "failed" ? "alternate_pending"
      : "hidden";
    reportAssetFailure(image, isThumbnail ? "stream_thumbnail" : "channel_banner", fallback, chatroomId);
  };

  const usable = sources.filter((src, index) => src && (index === 0 || src !== thumbnail) && status.get(src) !== "failed");
  if (usable.length === 0) return null;
  const shown = usable.find((src) => status.get(src) === "loaded") ?? usable[usable.length - 1];

  return (
    <div className="chatStreamerCardHeader">
      {usable.map((src) => (
        <img
          key={src}
          src={src}
          alt={alt}
          hidden={src !== shown}
          decoding="async"
          // The banner is the fallback: keep it fetching in parallel so the card never waits on the
          // thumbnail (deliberate, see fix/live-thumbnail-merge), but below the preferred thumbnail.
          fetchpriority={src === thumbnail ? "high" : "low"}
          onLoad={(event) => mark(event.currentTarget, src, "loaded")}
          onError={(event) => mark(event.currentTarget, src, "failed")}
        />
      ))}
    </div>
  );
};

export default StreamerCardImage;
