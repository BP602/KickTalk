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
