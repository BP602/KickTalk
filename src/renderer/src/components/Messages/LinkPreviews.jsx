import { memo, useEffect, useMemo, useState } from "react";
import { linkPreviewsFor } from "../../utils/linkPreviews";
import { useNetworkEpoch } from "../../utils/networkRecovery";

// Clip and page lookups, kept for the window's life so remounted rows (the chat list is virtualized) neither refetch
// nor flash a placeholder. A failed lookup is kept as null: that link shows no preview.
const loaders = {
  clip: (clipId) => window.app.kick.getClipInfo(clipId),
  page: (url) => window.app.linkPreview.get(url),
};
const lookupResults = new Map();
const lookupRequests = new Map();
const MAX_CACHED_LOOKUPS = 200;

const lookup = (key, load) => {
  if (!lookupRequests.has(key)) {
    const request = Promise.resolve()
      .then(load)
      .catch(() => null)
      .then((result) => {
        lookupResults.set(key, result);
        if (lookupResults.size > MAX_CACHED_LOOKUPS) {
          const oldest = lookupResults.keys().next().value;
          lookupResults.delete(oldest);
          lookupRequests.delete(oldest);
        }
        return result;
      });
    lookupRequests.set(key, request);
  }
  return lookupRequests.get(key);
};

// undefined while loading, then the result or null.
const useLookup = (kind, arg) => {
  const key = `${kind}:${arg}`;
  const [result, setResult] = useState(() => lookupResults.get(key));

  useEffect(() => {
    if (lookupResults.has(key)) {
      setResult(lookupResults.get(key));
      return;
    }
    let current = true;
    lookup(key, () => loaders[kind](arg)).then((value) => current && setResult(value));
    return () => {
      current = false;
    };
  }, [key, kind, arg]);

  return result;
};

// URL -> network epoch it failed in. Remembered across remounts, but only until the next `online`.
const failedImages = new Map();

const compactNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatDuration = (seconds) => {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const ClipPreview = ({ url, clipId }) => {
  const clip = useLookup("clip", clipId);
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
        {clip && <img src={clip.thumbnailUrl} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" fetchpriority="low" />}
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
  const epoch = useNetworkEpoch();
  const [failedEpoch, setFailedEpoch] = useState(() => failedImages.get(url) ?? null);
  if (failedEpoch === epoch) return null;

  return (
    <a className="linkPreview linkPreviewImage" href={url} target="_blank" rel="noreferrer" title={url}>
      <img
        src={url}
        alt=""
        referrerPolicy="no-referrer"
        loading="lazy"
        decoding="async"
        fetchpriority="low"
        onError={() => {
          failedImages.set(url, epoch);
          setFailedEpoch(epoch);
        }}
      />
    </a>
  );
};

// Any other https link ("All links"): the page's Open Graph title and picture, fetched by main. A link that turns out
// to be an image shows as one.
const PagePreview = ({ url }) => {
  const page = useLookup("page", url);
  const epoch = useNetworkEpoch();
  const [failedEpoch, setFailedEpoch] = useState(null);
  const imageFailed = failedEpoch === epoch;
  if (page === null) return null;
  if (page?.kind === "image") return <ImagePreview url={page.url} />;

  const host = new URL(url).hostname.replace(/^www\./, "");
  const showThumb = !page || (page.image && !imageFailed);

  return (
    <a
      className={page ? "linkPreview linkPreviewPage" : "linkPreview linkPreviewPage loading"}
      href={url}
      target="_blank"
      rel="noreferrer"
      title={page?.title || url}>
      {showThumb && (
        <span className="linkPreviewThumb">
          {page && <img src={page.image} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" fetchpriority="low" onError={() => setFailedEpoch(epoch)} />}
        </span>
      )}
      <span className="linkPreviewInfo">
        <span className="linkPreviewTitle">{page ? page.title || host : "Loading preview…"}</span>
        <span className="linkPreviewMeta">{page?.siteName || host}</span>
      </span>
    </a>
  );
};

const previewComponents = { clip: ClipPreview, image: ImagePreview, page: PagePreview };

// Inline previews under a chat message. Each preview has a fixed height from its first render, so the chat
// list does not move when the image or the details arrive. mode is the Link Previews setting.
const LinkPreviews = memo(({ content, mode = "images" }) => {
  const previews = useMemo(() => linkPreviewsFor(content, mode), [content, mode]);
  if (!previews.length) return null;

  return (
    <div className="linkPreviews">
      {previews.map(({ kind, key, url, clipId }) => {
        const Preview = previewComponents[kind];
        return <Preview key={key} url={url} clipId={clipId} />;
      })}
    </div>
  );
});

export default LinkPreviews;
