// Single-frame snapshots for emotes with no verified still URL (Kick fullsize GIFs, 7TV emotes without file data).
// Each source is fetched and decoded once, frame 0 is stored as one PNG object URL, and at most `limit` snapshots are
// kept. The least recently used snapshot is revoked when the limit is exceeded. Failures are cached too, so a broken
// source is not fetched again on every render.

export const createFirstFrameCache = ({ decodeFirstFrame, limit = 256, revoke = (src) => URL.revokeObjectURL(src) }) => {
  const entries = new Map();

  const request = (url) => {
    const cached = entries.get(url);
    if (cached) {
      entries.delete(url);
      entries.set(url, cached);
      return cached;
    }

    const entry = decodeFirstFrame(url).then(
      (src) => ({ src }),
      () => ({ failed: true }),
    );
    entries.set(url, entry);

    if (entries.size > limit) {
      const [oldestUrl, oldest] = entries.entries().next().value;
      entries.delete(oldestUrl);
      oldest.then((settled) => {
        if (settled.src) revoke(settled.src);
      });
    }
    return entry;
  };

  return { request, size: () => entries.size };
};

// Fetches the source and decodes only frame 0 with ImageDecoder, so no animation timeline is created.
export const decodeFirstFrame = async (url) => {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) throw new Error(`Emote fetch failed with HTTP ${response.status}`);

  const decoder = new ImageDecoder({
    data: await response.arrayBuffer(),
    type: response.headers.get("content-type") || "image/gif",
  });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      const canvas = new OffscreenCanvas(image.displayWidth, image.displayHeight);
      canvas.getContext("2d").drawImage(image, 0, 0);
      return URL.createObjectURL(await canvas.convertToBlob({ type: "image/png" }));
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
};

export const firstFrameCache = createFirstFrameCache({ decodeFirstFrame });
