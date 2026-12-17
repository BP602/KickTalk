// Twitch's native GIF fragments point to the GIPHY media CDN. Keep the provider's full URL,
// including its query string, but never turn other fragment URLs into automatic image requests.
const GIPHY_MEDIA_HOST = /^media\d*\.giphy\.com$/;

export function twitchGifUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("https://") || /[\s\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.port && GIPHY_MEDIA_HOST.test(url.hostname) && url.pathname.startsWith("/media/")) return value;
  } catch {
    // Leave the caption visible if the URL isn't usable.
  }
  return null;
}
