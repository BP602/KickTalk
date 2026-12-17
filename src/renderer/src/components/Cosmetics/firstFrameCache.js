import { getNetworkEpoch } from "../../utils/networkRecovery";

// First-frame snapshots are shared across occurrences. Mounted consumers retain their URL; only unused entries
// are eligible for LRU eviction. The idle cache and simultaneous decodes are bounded independently.
// A failed decode is shared until `getEpoch()` changes (the network came back), then decoded again.
export const createFirstFrameCache = ({
  decodeFirstFrame, limit = 256, concurrency = 4, revoke = (src) => URL.revokeObjectURL(src), getEpoch = () => 0,
}) => {
  const entries = new Map();
  const queued = [];
  let decoding = 0;

  const trim = () => {
    for (const [url, entry] of entries) {
      if (entries.size <= limit) break;
      if (entry.users !== 0) continue;
      entries.delete(url);
      entry.promise.then((result) => { if (result.src) revoke(result.src); });
    }
  };

  const pump = () => {
    while (decoding < concurrency && queued.length) {
      const entry = queued.shift();
      if (entries.get(entry.url) !== entry) {
        entry.resolve({ failed: true });
        continue;
      }
      decoding += 1;
      Promise.resolve().then(() => decodeFirstFrame(entry.url)).then(
        (src) => entry.resolve({ src }),
        () => {
          entry.failed = true;
          entry.resolve({ failed: true });
        },
      ).finally(() => {
        decoding -= 1;
        pump();
      });
    }
  };

  const request = (url) => {
    let entry = entries.get(url);
    if (entry?.failed && entry.epoch !== getEpoch()) {
      // Keep the consumers that still hold the URL.
      const { users } = entry;
      entries.delete(url);
      entry = { url, users, epoch: getEpoch() };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      queued.push(entry);
    } else if (entry) {
      entries.delete(url);
    } else {
      entry = { url, users: 0, epoch: getEpoch() };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      queued.push(entry);
    }
    entry.users += 1;
    entries.set(url, entry);
    trim();
    pump();
    return entry.promise;
  };

  const release = (url) => {
    const entry = entries.get(url);
    if (!entry) return;
    entry.users = Math.max(0, entry.users - 1);
    trim();
  };

  return { request, release, size: () => entries.size };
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

export const firstFrameCache = createFirstFrameCache({ decodeFirstFrame, getEpoch: getNetworkEpoch });
