import { useState } from "react";
import { reportAssetFailure } from "../../telemetry/assetFailure";
import { useNetworkEpoch } from "../../utils/networkRecovery";

// Renders the fallback when there is no URL or it has failed to load, so a dead CDN link never shows a broken-image icon.
// The failed URL and network epoch are remembered instead of a boolean so a refreshed URL, or reconnecting, gets a fresh attempt.
const ImageWithFallback = ({ src, fallback = null, assetRole, chatroomId, ...imgProps }) => {
  const epoch = useNetworkEpoch();
  const [failed, setFailed] = useState(null);
  if (!src || (failed?.src === src && failed.epoch === epoch)) return fallback;
  const handleError = (event) => {
    setFailed({ src, epoch });
    reportAssetFailure(event.currentTarget, assetRole, fallback ? "placeholder" : "hidden", chatroomId);
  };
  return <img {...imgProps} src={src} onError={handleError} />;
};

export default ImageWithFallback;
