import { kickClipIdPattern, urlRegex } from "@utils/constants";

// Hosts whose links are the image itself. Previews load automatically, so only these hosts are contacted.
export const imagePreviewHosts = new Set([
  "kappalol.com",
  "i.nuuls.com",
  "i.imgur.com",
  "i.redd.it",
  "pbs.twimg.com",
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

const kickHosts = new Set(["kick.com", "www.kick.com"]);
const MAX_PREVIEWS = 2;

const clipIdOf = (url) => {
  if (!kickHosts.has(url.hostname)) return null;
  // kick.com/<channel>/clips/<id> or kick.com/<channel>?clip=<id>
  const [, , section, pathId] = url.pathname.split("/");
  const clipId = section === "clips" ? pathId : url.searchParams.get("clip");
  return clipId && kickClipIdPattern.test(clipId) ? clipId : null;
};

// Main checks the full rules (registered domain, public addresses); this skips links it would refuse anyway.
const isPageCandidate = (url) =>
  !url.port && !url.username && url.hostname.includes(".") && !/^[\d.]+$/.test(url.hostname) && !url.hostname.startsWith("[");

const previewFor = (url, href, mode) => {
  const clipId = clipIdOf(url);
  if (clipId) return { kind: "clip", key: clipId, url: href, clipId };
  if (mode === "clips") return null;
  if (imagePreviewHosts.has(url.hostname) && url.pathname.length > 1) return { kind: "image", key: url.href, url: url.href };
  return mode === "full" && isPageCandidate(url) ? { kind: "page", key: url.href, url: url.href } : null;
};

// The previews for a message, in message order, once each, at most two. The mode is the Link Previews setting:
// "off", "clips" (Kick clips), "images" (clips and allowlisted https images) or "full" (also any other https page).
export const linkPreviewsFor = (content, mode = "images") => {
  if (mode === "off" || typeof content !== "string" || !content.includes("http")) return [];
  const previews = [];
  const seen = new Set();
  for (const match of content.matchAll(urlRegex)) {
    // Sentence punctuation after a link is not part of it.
    const href = match[0].replace(/[.,!?)\]]+$/, "");
    let url;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if (url.protocol !== "https:") continue;
    const preview = previewFor(url, href, mode);
    if (!preview || seen.has(preview.key)) continue;
    seen.add(preview.key);
    previews.push(preview);
    if (previews.length === MAX_PREVIEWS) break;
  }
  return previews;
};
