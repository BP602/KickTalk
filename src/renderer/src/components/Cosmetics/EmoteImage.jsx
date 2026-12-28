import { memo, useEffect, useMemo, useRef, useState } from "react";
import { resolveEmoteSource } from "./emoteAssets";
import { firstFrameCache, stillPixels } from "./firstFrameCache";
import { useNetworkEpoch } from "../../utils/networkRecovery";
import { useAnimate } from "./useAnimate";
import { reportCosmeticFailure } from "../../telemetry/assetFailure";

// The first frame of `url`, or null until it is decoded. `size` is the largest height, in CSS pixels, it is shown at.
// `role` names the kind of image in telemetry.
export const useFirstFrame = (url, size, role) => {
  const [settled, setSettled] = useState(null);
  const epoch = useNetworkEpoch();
  const lifetime = useMemo(() => ({ url }), [url]);

  useEffect(() => {
    if (!url) return undefined;
    let active = true;
    const pixels = stillPixels(size);
    firstFrameCache.request(url, pixels, role).then((entry) => {
      if (active) setSettled({ lifetime, entry });
    });
    return () => {
      active = false;
      firstFrameCache.release(url, pixels);
    };
    // A new epoch asks the cache again; a failed decode is not retained there, a good one is a cache hit.
  }, [url, size, role, lifetime, epoch]);

  return url && settled?.lifetime === lifetime ? settled.entry : null;
};

// `responsive` opts into the 1x-4x srcSet (7TV message emotes). Chat rows, the picker and suggestions show emotes at up
// to 32px; larger uses pass `stillSize`.
const EmoteImage = memo(({ type, id, file, responsive = false, stillSize = 32, ...imgProps }) => {
  const imageRef = useRef(null);
  const animate = useAnimate(imageRef);

  const source = resolveEmoteSource({ type, id, file, animate, responsive });
  const frame = useFirstFrame(source.mode === "decode" ? source.src : null, stillSize, "emote");

  // The last source the browser loaded directly. When an emote that was already shown turns static (offscreen,
  // hidden document or quiet chat), it keeps that source while its still decodes, and for good if the still fails.
  const [direct, setDirect] = useState(null);
  const [failedStill, setFailedStill] = useState(null);
  const shown = source.mode === "provider" && failedStill === source.src ? direct : source;
  const { onLoad, onError } = imgProps;
  const handleLoad = (event) => {
    if (shown === source && source.mode !== "decode" && (direct?.src !== source.src || direct?.srcSet !== source.srcSet)) {
      setDirect({ src: source.src, srcSet: source.srcSet });
    }
    onLoad?.(event);
  };
  const handleError = (event) => {
    reportCosmeticFailure("emote", shown === source && source.mode === "provider" ? "still" : "original", source.src);
    if (source.mode === "provider" && direct) setFailedStill(source.src);
    else onError?.(event);
  };

  const failed = frame?.failed === true;
  const hasFallback = direct !== null;
  useEffect(() => {
    // Only an emote with nothing to show reports a failed still through the normal image error event.
    if (failed && !hasFallback) imageRef.current?.dispatchEvent(new Event("error"));
  }, [failed, hasFallback]);

  if (source.mode !== "decode") {
    return (
      <img
        {...imgProps}
        ref={imageRef}
        data-emote-type={type}
        data-emote-id={id}
        src={shown.src}
        srcSet={shown.srcSet}
        onLoad={handleLoad}
        onError={handleError}
      />
    );
  }

  const still = frame && !failed ? frame.src : null;
  return (
    <img
      {...imgProps}
      ref={imageRef}
      data-emote-type={type}
      data-emote-id={id}
      src={still ?? direct?.src}
      srcSet={still ? undefined : direct?.srcSet}
    />
  );
});

EmoteImage.displayName = "EmoteImage";

export default EmoteImage;
