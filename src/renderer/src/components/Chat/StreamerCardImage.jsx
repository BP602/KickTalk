import { useState } from "react";

// Sources are listed best first (live thumbnail, then channel banner). Every source that has not failed
// loads in the background, and the best one that has finished loading is shown. Until any has loaded the
// last (fallback) source is shown, so the card never waits on a slow or denied preferred image. The 16:9
// box is fixed by CSS, so the swap does not shift layout. Renders nothing once every source has failed,
// instead of a broken-image icon.
const StreamerCardImage = ({ sources, alt }) => {
  const [status, setStatus] = useState({});
  const mark = (src, value) => setStatus((current) => (current[src] ? current : { ...current, [src]: value }));

  const usable = [...new Set(sources.filter(Boolean))].filter((src) => status[src] !== "failed");
  if (usable.length === 0) return null;
  const shown = usable.find((src) => status[src] === "loaded") ?? usable[usable.length - 1];

  return (
    <div className="chatStreamerCardHeader">
      {usable.map((src) => (
        <img
          key={src}
          src={src}
          alt={alt}
          hidden={src !== shown}
          onLoad={() => mark(src, "loaded")}
          onError={() => mark(src, "failed")}
        />
      ))}
    </div>
  );
};

export default StreamerCardImage;
