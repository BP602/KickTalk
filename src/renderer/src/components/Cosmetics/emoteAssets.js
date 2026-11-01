// Emote image sources and the animation policy shared by every emote occurrence. Pure functions only; rendering
// lives in EmoteImage.jsx.
//
// Still sources, verified against real assets:
// - 7TV publishes `static_name` next to an animated `name`. PETPET (animated, frame_count 5) lists `1x.webp` and
//   `1x_static.webp`; the static file is one frame, the animated file has five ANMF frames. An emote whose
//   `static_name` equals `name` (reckH, frame_count 1) is already a single frame.
// - Kick `files.kick.com/emotes/<id>/fullsize` is an animated GIF (33 frames for emote 1730762) with no verified
//   still URL, so static Kick occurrences use a first-frame snapshot (firstFrameCache.js).

const STV_SCALES = [1, 2, 3, 4];

const stvUrl = (id, file) => `https://cdn.7tv.app/emote/${id}/${file}`;
const kickUrl = (id) => `https://files.kick.com/emotes/${id}/fullsize`;

const animatedSrc = (type, id) => (type === "stv" ? stvUrl(id, "1x.webp") : kickUrl(id));
const animatedSrcSet = (id) => STV_SCALES.map((scale) => `${stvUrl(id, `${scale}x.webp`)} ${scale}x`).join(", ");
const providerSrcSet = (id) => STV_SCALES.map((scale) => `${stvUrl(id, `${scale}x_static.webp`)} ${scale}x`).join(", ");

// "provider": 7TV names a still for this animated emote. "single-frame": the stored file is already still.
// "decode": no still is known (Kick, or 7TV emotes without file metadata), so the first frame is decoded.
export const stillKind = (type, file) => {
  if (type !== "stv" || !file?.name || !file.static_name) return "decode";
  return file.static_name === file.name ? "single-frame" : "provider";
};

// `file` is the 7TV host file entry the app keeps on each emote. `responsive` opts into the 1x-4x srcSet.
// "animated" and "provider" return a src the browser loads directly; "decode" returns the animated source as the
// input for the first-frame snapshot, and the caller must not render it.
export const resolveEmoteSource = ({ type, id, file, animate, responsive = false }) => {
  const kind = stillKind(type, file);
  if (animate || kind === "single-frame") {
    return {
      mode: "animated",
      src: animatedSrc(type, id),
      srcSet: responsive && type === "stv" ? animatedSrcSet(id) : undefined,
    };
  }
  if (kind === "provider") {
    return {
      mode: "provider",
      src: stvUrl(id, "1x_static.webp"),
      srcSet: responsive ? providerSrcSet(id) : undefined,
    };
  }
  return { mode: "decode", src: animatedSrc(type, id), srcSet: undefined };
};
