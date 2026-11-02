import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "../../providers/SettingsProvider";
import { useDocumentVisible, useElementVisible } from "../../utils/documentVisibility";
import { resolveEmoteSource } from "./emoteAssets";
import { firstFrameCache } from "./firstFrameCache";

// Animation runs only when the user keeps "Animate Emotes" on and the document is visible. Both inputs are shared
// app-wide, so every occurrence follows the same policy. `responsive` opts into the 1x-4x srcSet (7TV message emotes).
const useFirstFrame = (url, imageRef) => {
  const [settled, setSettled] = useState(null);
  const lifetime = useMemo(() => ({ url }), [url]);

  useEffect(() => {
    if (!url) return undefined;
    let active = true;
    firstFrameCache.request(url).then((entry) => {
      if (active) {
        setSettled({ lifetime, entry });
        if (entry.failed) imageRef.current?.dispatchEvent(new Event("error"));
      }
    });
    return () => {
      active = false;
      firstFrameCache.release(url);
    };
  }, [url, lifetime, imageRef]);

  return url && settled?.lifetime === lifetime ? settled.entry : null;
};

const EmoteImage = memo(({ type, id, file, responsive = false, ...imgProps }) => {
  const { settings } = useSettings();
  const visible = useDocumentVisible();
  const imageRef = useRef(null);
  const onScreen = useElementVisible(imageRef);
  const animate = settings?.general?.animateEmotes !== false && visible && onScreen;

  const source = resolveEmoteSource({ type, id, file, animate, responsive });
  const frame = useFirstFrame(source.mode === "decode" ? source.src : null, imageRef);

  if (source.mode !== "decode") {
    return <img {...imgProps} ref={imageRef} data-emote-type={type} data-emote-id={id} src={source.src} srcSet={source.srcSet} />;
  }

  // A failed still dispatches the normal image error event; it never re-enables animation.
  return <img {...imgProps} ref={imageRef} data-emote-type={type} data-emote-id={id} src={frame?.src} />;
});

EmoteImage.displayName = "EmoteImage";

export default EmoteImage;
