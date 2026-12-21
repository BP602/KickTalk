// The v2 channel payload points live thumbnails at stream.kick.com, which answers 403 AccessDenied.
// The v1 payload carries the same livestream with a loadable images.kick.com thumbnail.
const DENIED_THUMBNAIL_HOST = "stream.kick.com";

export const isDeniedThumbnailUrl = (url) =>
  typeof url === "string" && URL.canParse(url) && new URL(url).hostname === DENIED_THUMBNAIL_HOST;
