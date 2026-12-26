import { getNetworkEpoch } from "../../utils/networkRecovery";

// Snapshot height for an image shown `size` CSS pixels tall on this display.
export const stillPixels = (size) => Math.ceil(size * (globalThis.devicePixelRatio || 1));

// First-frame snapshots are shared across occurrences of the same URL and height. Mounted consumers retain their
// snapshot; only unused entries are eligible for LRU eviction. The idle cache and simultaneous decodes are bounded
// independently. A failed decode is shared until `getEpoch()` changes (the network came back), then decoded again.
// Callers release with the height they requested: recomputing it after the display scale changed would free another entry.
export const createFirstFrameCache = ({
  decodeFirstFrame, limit = 256, concurrency = 4, revoke = (src) => URL.revokeObjectURL(src), getEpoch = () => 0,
}) => {
  const entries = new Map();
  const queued = [];
  let decoding = 0;
  const keyFor = (url, pixels) => `${url}|${pixels}`;

  const trim = () => {
    for (const [key, entry] of entries) {
      if (entries.size <= limit) break;
      if (entry.users !== 0) continue;
      entries.delete(key);
      entry.promise.then((result) => { if (result.src) revoke(result.src); });
    }
  };

  const pump = () => {
    while (decoding < concurrency && queued.length) {
      const entry = queued.shift();
      if (entries.get(keyFor(entry.url, entry.pixels)) !== entry) {
        entry.resolve({ failed: true });
        continue;
      }
      // Every consumer released this URL before its decode started, so it no longer has a use. Drop it
      // instead of spending decode time on a snapshot nobody will show; a later request starts a fresh decode.
      if (entry.users === 0) {
        entries.delete(keyFor(entry.url, entry.pixels));
        entry.resolve({ failed: true });
        continue;
      }
      decoding += 1;
      Promise.resolve().then(() => decodeFirstFrame(entry.url, entry.pixels)).then(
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

  const request = (url, pixels) => {
    const key = keyFor(url, pixels);
    let entry = entries.get(key);
    if (entry?.failed && entry.epoch !== getEpoch()) {
      // Keep the consumers that still hold the URL.
      const { users } = entry;
      entries.delete(key);
      entry = { url, users, epoch: getEpoch(), pixels };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      queued.push(entry);
    } else if (entry) {
      entries.delete(key);
    } else {
      entry = { url, users: 0, epoch: getEpoch(), pixels };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      queued.push(entry);
    }
    entry.users += 1;
    entries.set(key, entry);
    trim();
    pump();
    return entry.promise;
  };

  const release = (url, pixels) => {
    const entry = entries.get(keyFor(url, pixels));
    if (!entry) return;
    entry.users = Math.max(0, entry.users - 1);
    trim();
  };

  return { request, release, size: () => entries.size };
};

// Fetches the source and decodes only frame 0 with ImageDecoder, so no animation timeline is created. The
// snapshot is scaled down to `pixels` tall (never up), so wide emotes stay sharp and nothing larger is kept.
export const decodeFirstFrame = async (url, pixels) => {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) throw new Error(`Emote fetch failed with HTTP ${response.status}`);

  const decoder = new ImageDecoder({
    data: await response.arrayBuffer(),
    type: response.headers.get("content-type") || "image/gif",
  });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      const scale = Math.min(1, pixels / image.displayHeight);
      const width = Math.max(1, Math.round(image.displayWidth * scale));
      const height = Math.max(1, Math.round(image.displayHeight * scale));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d").drawImage(image, 0, 0, width, height);
      return URL.createObjectURL(await canvas.convertToBlob({ type: "image/png" }));
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
};

export const firstFrameCache = createFirstFrameCache({ decodeFirstFrame, getEpoch: getNetworkEpoch });
