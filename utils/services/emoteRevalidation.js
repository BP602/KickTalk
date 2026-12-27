// Let Chromium reuse fresh public responses, revalidate stale ones when possible,
// and honor Cache-Control (including no-store) and Vary without a separate cache.
const startupRequest = {
  cache: "default",
  credentials: "omit",
  headers: { Accept: "application/json, text/plain, */*" },
};
// An explicit refresh bypasses the cached response even if it is still fresh.
const refreshRequest = { ...startupRequest, cache: "reload" };

const readPublicEmotes = async (url, request) => {
  // Use the preload's browser fetch, not Node's fetch (which has no HTTP cache).
  let response = await window.fetch(url, request);
  // A usable cached representation turns a 304 into a 200. If a naked 304 makes
  // it through, ask for a body rather than treating an empty response as current.
  if (response.status === 304 && request === startupRequest) {
    response = await window.fetch(url, refreshRequest);
  }
  if (response.status !== 200) {
    const error = new Error(`Public emote request failed (${response.status})`);
    error.response = { status: response.status };
    throw error;
  }
  const data = await response.json();
  if (data == null) throw new Error("Missing public emote response body");
  return { status: response.status, data };
};

export const revalidatePublicEmotes = (url) => readPublicEmotes(url, startupRequest);
export const refreshPublicEmotes = (url) => readPublicEmotes(url, refreshRequest);
