import { afterEach, expect, it, vi } from "vitest";
import { reportAssetFailure } from "../src/renderer/src/telemetry/assetFailure.js";

afterEach(() => vi.unstubAllGlobals());

const hostFor = (src) => {
  const reportAssetFailure_ = vi.fn();
  vi.stubGlobal("window", { telemetry: { reportAssetFailure: reportAssetFailure_ } });
  reportAssetFailure({ src }, "emote", "placeholder");
  return reportAssetFailure_.mock.calls[0][0].host;
};

it("buckets Twitch and 7TV media hosts without leaking other hosts", () => {
  expect(hostFor("https://static-cdn.jtvnw.net/emoticons/v2/1/default/dark/1.0")).toBe("twitch_cdn");
  expect(hostFor("https://cdn.7tv.app/emote/abc/1x.webp")).toBe("seventv_cdn");
  expect(hostFor("https://images.kick.com/a.png")).toBe("kick_images");
  expect(hostFor("https://evil-jtvnw.net.example.com/a.png")).toBe("other");
  expect(hostFor("https://notcdn.7tv.app.example.com/a.png")).toBe("other");
});
