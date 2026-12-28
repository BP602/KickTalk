import { useMemo, useRef } from "react";
import { useFirstFrame } from "./EmoteImage";
import { useAnimate } from "./useAnimate";

// The style that draws a 7TV paint through a name's letters, or null without a paint. Image paints can be animated, so
// they follow the emote animation policy; `ref` goes on the element that gets the style. The letters are transparent, so
// the original stays until its still is decoded, and for good if that fails.
export const usePaintStyle = (paint) => {
  const ref = useRef(null);
  const url = paint?.backgroundImage?.startsWith("url(") ? paint.url : null;
  const animate = useAnimate(ref, Boolean(url));
  // Not scaled down: `background-size: cover` crops the paint by its own proportions.
  const still = useFirstFrame(url && !animate ? url : null, Infinity, "paint")?.src;
  const style = useMemo(
    () => paint
      ? { backgroundImage: still ? `url("${still}")` : paint.backgroundImage, filter: paint.shadows || undefined }
      : null,
    [paint, still],
  );
  return { ref: url ? ref : undefined, style };
};
