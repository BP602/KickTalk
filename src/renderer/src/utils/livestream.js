import { isDeniedThumbnailUrl } from "@utils/services/kick/liveThumbnail";

// Saved livestream data belongs to one broadcast. A copy of Kick's go-live event can arrive without the id;
// that is not evidence of a different broadcast.
const sameBroadcast = (saved, next) => saved?.id == null || next?.id == null || String(saved.id) === String(next.id);

export const usableThumbnail = (thumbnail) => (thumbnail?.url && !isDeniedThumbnailUrl(thumbnail.url) ? thumbnail : null);

// A full channel payload (initial or refreshed room info) answers for the thumbnail: a saved one is never
// kept when the payload has none, and nothing saved from an earlier broadcast is carried over.
export const livestreamFromRoomInfo = (saved, next) => {
  if (!next) return null;
  return { ...(sameBroadcast(saved, next) ? saved : null), ...next, thumbnail: usableThumbnail(next.thumbnail) };
};

// A push event carries only the fields that changed, usually without a thumbnail. The working thumbnail of
// the same broadcast stays; one from an earlier broadcast, or from the denied host, does not.
export const livestreamFromEvent = (saved, next) => {
  if (!next) return null;
  const merged = { ...(sameBroadcast(saved, next) ? saved : null), ...next };
  return "thumbnail" in merged ? { ...merged, thumbnail: usableThumbnail(merged.thumbnail) } : merged;
};
