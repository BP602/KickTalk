import { useState } from "react";

// Renders the fallback when there is no URL or it has failed to load, so a dead CDN link never shows a broken-image icon.
// The failed URL is remembered instead of a boolean so a refreshed URL gets a fresh attempt.
const ImageWithFallback = ({ src, fallback = null, ...imgProps }) => {
  const [failedSrc, setFailedSrc] = useState(null);
  if (!src || failedSrc === src) return fallback;
  return <img {...imgProps} src={src} onError={() => setFailedSrc(src)} />;
};

export default ImageWithFallback;
