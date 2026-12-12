import { memo, useEffect, useMemo, useState } from "react";
import { linkPreviewsFor } from "../../utils/linkPreviews";

// Clip lookups per clip id, kept for the window's life so remounted rows (the chat list is virtualized) neither
// refetch nor flash a placeholder. A failed lookup is kept as null: that clip shows no preview.
const clipResults = new Map();
const clipRequests = new Map();
const MAX_CACHED_CLIPS = 200;

const fetchClip = (clipId) => {
  if (!clipRequests.has(clipId)) {
    const request = Promise.resolve()
      .then(() => window.app.kick.getClipInfo(clipId))
      .catch(() => null)
      .then((clip) => {
        clipResults.set(clipId, clip);
        if (clipResults.size > MAX_CACHED_CLIPS) {
          const oldest = clipResults.keys().next().value;
          clipResults.delete(oldest);
          clipRequests.delete(oldest);
        }
        return clip;
      });
    clipRequests.set(clipId, request);
  }
  return clipRequests.get(clipId);
};

const failedImages = new Set();

const compactNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatDuration = (seconds) => {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const ClipPreview = ({ url, clipId }) => {
  const [clip, setClip] = useState(() => clipResults.get(clipId));

  useEffect(() => {
    if (clipResults.has(clipId)) {
      setClip(clipResults.get(clipId));
      return;
    }
    let current = true;
    fetchClip(clipId).then((result) => current && setClip(result));
    return () => {
      current = false;
    };
  }, [clipId]);

  if (clip === null) return null;

  const meta = clip && [clip.channel, clip.views !== null && `${compactNumber.format(clip.views)} views`].filter(Boolean);

  return (
    <a
      className={clip ? "linkPreview linkPreviewClip" : "linkPreview linkPreviewClip loading"}
      href={url}
      target="_blank"
      rel="noreferrer"
      title={clip?.title || url}>
      <span className="linkPreviewThumb">
        {clip && <img src={clip.thumbnailUrl} alt="" referrerPolicy="no-referrer" />}
        {clip?.duration && <span className="linkPreviewDuration">{formatDuration(clip.duration)}</span>}
      </span>
      <span className="linkPreviewInfo">
        <span className="linkPreviewTitle">{clip ? clip.title || "Kick clip" : "Loading clip…"}</span>
        {meta?.length > 0 && <span className="linkPreviewMeta">{meta.join(" · ")}</span>}
        {clip?.creator && <span className="linkPreviewMeta">Clipped by {clip.creator}</span>}
      </span>
    </a>
  );
};

const ImagePreview = ({ url }) => {
  const [failed, setFailed] = useState(() => failedImages.has(url));
  if (failed) return null;

  return (
    <a className="linkPreview linkPreviewImage" href={url} target="_blank" rel="noreferrer" title={url}>
      <img
        src={url}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => {
          failedImages.add(url);
          setFailed(true);
        }}
      />
    </a>
  );
};

// Inline previews under a chat message. Each preview has a fixed height from its first render, so the chat
// list does not move when the image or the clip details arrive.
const LinkPreviews = memo(({ content }) => {
  const previews = useMemo(() => linkPreviewsFor(content), [content]);
  if (!previews.length) return null;

  return (
    <div className="linkPreviews">
      {previews.map((preview) =>
        preview.kind === "clip" ? (
          <ClipPreview key={preview.key} url={preview.url} clipId={preview.clipId} />
        ) : (
          <ImagePreview key={preview.key} url={preview.url} />
        ),
      )}
    </div>
  );
});

export default LinkPreviews;
