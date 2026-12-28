import { getNetworkEpoch } from "../utils/networkRecovery";

const classifyHost = (src) => {
  let url;
  try {
    url = new URL(src);
  } catch {
    return "other";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "other";

  const { hostname } = url;
  if (hostname === "stream.kick.com") return "kick_stream";
  if (hostname === "images.kick.com") return "kick_images";
  if (hostname === "files.kick.com") return "kick_files";
  if (hostname === "cdn.7tv.app") return "seventv_cdn";
  if (hostname === "cdn.kicktalk.app") return "kicktalk_cdn";
  if (hostname === "static-cdn.jtvnw.net" || hostname.endsWith(".jtvnw.net") || hostname.endsWith(".twitchcdn.net")) {
    return "twitch_cdn";
  }
  return hostname === "kick.com" || hostname.endsWith(".kick.com") ? "kick" : "other";
};

export const reportAssetFailure = (image, role, fallback, chatroomId) => {
  const telemetry = window.telemetry;
  if (!telemetry?.reportAssetFailure) return;

  const payload = { role, host: classifyHost(image.currentSrc || image.src), fallback };
  const roomId = typeof chatroomId === "string" ? Number(chatroomId) : chatroomId;
  if (Number.isSafeInteger(roomId) && roomId > 0 &&
      (typeof chatroomId !== "string" || String(roomId) === chatroomId)) {
    payload.chatroomId = roomId;
  }
  telemetry.reportAssetFailure(payload);
};

// How long a failure that may come from the reader's own connection waits for a sign that it did.
const CONNECTION_CHECK_MS = 30_000;
const waiting = new Set();

// An emote, badge or paint that failed. `variant` is the "still" or the "original"; an <img> gives no reason. Without an
// answer from the server the connection may be down, and then every image in view fails. Such a failure is only reported
// if the app stayed online and nothing had to reconnect.
export const reportCosmeticFailure = (role, variant, src, reason = "unknown") => {
  const telemetry = window.telemetry;
  if (!telemetry?.reportAssetFailure) return;
  const payload = { role, host: classifyHost(src), variant, reason };
  if (reason !== "network" && reason !== "unknown") {
    telemetry.reportAssetFailure(payload);
    return;
  }
  const key = `${role}:${payload.host}:${variant}:${reason}`;
  if (!navigator.onLine || waiting.has(key)) return;
  waiting.add(key);
  const epoch = getNetworkEpoch();
  setTimeout(() => {
    waiting.delete(key);
    if (navigator.onLine && epoch === getNetworkEpoch()) telemetry.reportAssetFailure(payload);
  }, CONNECTION_CHECK_MS);
};
