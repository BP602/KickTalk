import { useState } from "react";
import { reportAssetFailure } from "../../telemetry/assetFailure";

// Renders the fallback when there is no URL or it has failed to load, so a dead CDN link never shows a broken-image icon.
// The failed URL is remembered instead of a boolean so a refreshed URL gets a fresh attempt.
const ImageWithFallback = ({ src, fallback = null, assetRole, chatroomId, ...imgProps }) => {
  const [failedSrc, setFailedSrc] = useState(null);
  if (!src || failedSrc === src) return fallback;
  const handleError = (event) => {
    setFailedSrc(src);
    reportAssetFailure(event.currentTarget, assetRole, fallback ? "placeholder" : "hidden", chatroomId);
  };
  return <img {...imgProps} src={src} onError={handleError} />;
};

export default ImageWithFallback;
