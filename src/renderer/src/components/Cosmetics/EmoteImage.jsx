import { memo, useEffect, useState } from "react";
import { useSettings } from "../../providers/SettingsProvider";
import { useDocumentVisible } from "../../utils/documentVisibility";
import { resolveEmoteSource } from "./emoteAssets";
import { firstFrameCache } from "./firstFrameCache";

// Animation runs only when the user keeps "Animate Emotes" on and the document is visible. Both inputs are shared
// app-wide, so every occurrence follows the same policy. `responsive` opts into the 1x-4x srcSet (7TV message emotes).
const useFirstFrame = (url) => {
  const [settled, setSettled] = useState(null);

  useEffect(() => {
    if (!url) return undefined;
    let active = true;
    firstFrameCache.request(url).then((entry) => {
      if (active) setSettled({ url, entry });
    });
    return () => {
      active = false;
    };
  }, [url]);

  return url && settled?.url === url ? settled.entry : null;
};

const EmoteImage = memo(({ type, id, file, responsive = false, ...imgProps }) => {
  const { settings } = useSettings();
  const visible = useDocumentVisible();
  const animate = settings?.general?.animateEmotes !== false && visible;

  const source = resolveEmoteSource({ type, id, file, animate, responsive });
  const frame = useFirstFrame(source.mode === "decode" ? source.src : null);

  if (source.mode !== "decode") {
    return <img {...imgProps} src={source.src} srcSet={source.srcSet} />;
  }

  // A failed snapshot falls back to the animated source instead of leaving the occurrence empty
  const src = frame?.failed ? source.src : frame?.src;
  return <img {...imgProps} src={src} />;
});

EmoteImage.displayName = "EmoteImage";

export default EmoteImage;
