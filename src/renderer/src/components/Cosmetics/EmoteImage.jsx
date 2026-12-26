import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "../../providers/SettingsProvider";
import { useDocumentVisible, useElementVisible } from "../../utils/documentVisibility";
import { resolveEmoteSource } from "./emoteAssets";
import { firstFrameCache, stillPixels } from "./firstFrameCache";
import { useNetworkEpoch } from "../../utils/networkRecovery";

// Animation runs only when the user keeps "Animate Emotes" on and the document is visible. Both inputs are shared
// app-wide, so every occurrence follows the same policy. `responsive` opts into the 1x-4x srcSet (7TV message emotes).
// `size` is the largest height, in CSS pixels, the still is shown at.
export const useFirstFrame = (url, size) => {
  const [settled, setSettled] = useState(null);
  const epoch = useNetworkEpoch();
  const lifetime = useMemo(() => ({ url }), [url]);

  useEffect(() => {
    if (!url) return undefined;
    let active = true;
    const pixels = stillPixels(size);
    firstFrameCache.request(url, pixels).then((entry) => {
      if (active) setSettled({ lifetime, entry });
    });
    return () => {
      active = false;
      firstFrameCache.release(url, pixels);
    };
    // A new epoch asks the cache again; a failed decode is not retained there, a good one is a cache hit.
  }, [url, size, lifetime, epoch]);

  return url && settled?.lifetime === lifetime ? settled.entry : null;
};

// Chat rows, the picker and suggestions show emotes at up to 32px; larger uses pass `stillSize`.
const EmoteImage = memo(({ type, id, file, responsive = false, stillSize = 32, ...imgProps }) => {
  const { settings } = useSettings();
  const visible = useDocumentVisible();
  const imageRef = useRef(null);
  const onScreen = useElementVisible(imageRef);
  const animate = settings?.general?.animateEmotes !== false && visible && onScreen;

  const source = resolveEmoteSource({ type, id, file, animate, responsive });
  const frame = useFirstFrame(source.mode === "decode" ? source.src : null, stillSize);

  // The last source the browser loaded directly. When an emote that was already shown turns static (offscreen or
  // hidden document), it keeps that source while its still decodes, and for good if the decode fails.
  const [direct, setDirect] = useState(null);
  const { onLoad } = imgProps;
  const handleLoad = (event) => {
    if (source.mode !== "decode" && (direct?.src !== source.src || direct?.srcSet !== source.srcSet)) {
      setDirect({ src: source.src, srcSet: source.srcSet });
    }
    onLoad?.(event);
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
        src={source.src}
        srcSet={source.srcSet}
        onLoad={handleLoad}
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
