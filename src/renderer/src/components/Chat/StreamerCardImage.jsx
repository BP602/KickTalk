import { useState } from "react";

// Shows the first source that has not failed to load, so a dead live-thumbnail URL falls back to the
// channel banner. Renders nothing once every source has failed, instead of a broken-image icon.
const StreamerCardImage = ({ sources, alt }) => {
  const [failed, setFailed] = useState([]);
  const src = sources.find((candidate) => candidate && !failed.includes(candidate));
  if (!src) return null;
  return (
    <div className="chatStreamerCardHeader">
      <img src={src} alt={alt} onError={() => setFailed((current) => [...current, src])} />
    </div>
  );
};

export default StreamerCardImage;
