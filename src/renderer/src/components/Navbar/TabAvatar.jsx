import { useState } from "react";

// Renders nothing once this URL has failed, so a dead CDN link never shows a broken-image icon.
// The failed URL is remembered instead of a boolean so a refreshed URL gets a fresh attempt.
const TabAvatar = ({ src, alt }) => {
  const [failedSrc, setFailedSrc] = useState(null);
  if (!src || failedSrc === src) return null;
  return <img className="profileImage" src={src} alt={alt} onError={() => setFailedSrc(src)} />;
};

export default TabAvatar;
