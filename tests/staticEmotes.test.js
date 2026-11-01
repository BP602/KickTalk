import { describe, expect, it, vi } from "vitest";
import { resolveEmoteSource, stillKind } from "../src/renderer/src/components/Cosmetics/emoteAssets.js";
import { createFirstFrameCache } from "../src/renderer/src/components/Cosmetics/firstFrameCache.js";
import { createVisibilitySignal } from "../src/renderer/src/utils/documentVisibility.js";

// File entries as the 7TV API reports them for an animated emote (static_name differs) and a single-frame emote.
const ANIMATED_STV_FILE = { name: "1x.webp", static_name: "1x_static.webp" };
const SINGLE_FRAME_STV_FILE = { name: "1x.webp", static_name: "1x.webp" };

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("emote still sources", () => {
  it("classifies 7TV files by static_name and leaves Kick to the first-frame path", () => {
    expect(stillKind("stv", ANIMATED_STV_FILE)).toBe("provider");
    expect(stillKind("stv", SINGLE_FRAME_STV_FILE)).toBe("single-frame");
    expect(stillKind("stv", undefined)).toBe("decode");
    expect(stillKind("kick", undefined)).toBe("decode");
  });

  it("serves the 7TV provider still for an animated emote when animation is off", () => {
    expect(resolveEmoteSource({ type: "stv", id: "P", file: ANIMATED_STV_FILE, animate: false })).toEqual({
      mode: "provider",
      src: "https://cdn.7tv.app/emote/P/1x_static.webp",
      srcSet: undefined,
    });
  });

  it("keeps the animated 7TV source when animation is on", () => {
    expect(resolveEmoteSource({ type: "stv", id: "P", file: ANIMATED_STV_FILE, animate: true })).toMatchObject({
      mode: "animated",
      src: "https://cdn.7tv.app/emote/P/1x.webp",
    });
  });

  it("builds a provider still srcSet for responsive 7TV message emotes", () => {
    const { srcSet } = resolveEmoteSource({ type: "stv", id: "P", file: ANIMATED_STV_FILE, animate: false, responsive: true });
    expect(srcSet).toBe(
      [1, 2, 3, 4].map((s) => `https://cdn.7tv.app/emote/P/${s}x_static.webp ${s}x`).join(", "),
    );
  });

  it("reuses the animated URL for single-frame 7TV emotes so no extra request is made", () => {
    expect(resolveEmoteSource({ type: "stv", id: "R", file: SINGLE_FRAME_STV_FILE, animate: false })).toMatchObject({
      mode: "animated",
      src: "https://cdn.7tv.app/emote/R/1x.webp",
    });
  });

  it("routes Kick emotes to first-frame decoding when animation is off and to the GIF when on", () => {
    expect(resolveEmoteSource({ type: "kick", id: "1730762", animate: false })).toMatchObject({
      mode: "decode",
      src: "https://files.kick.com/emotes/1730762/fullsize",
    });
    expect(resolveEmoteSource({ type: "kick", id: "1730762", animate: true })).toMatchObject({
      mode: "animated",
      src: "https://files.kick.com/emotes/1730762/fullsize",
    });
  });
});

describe("first-frame cache", () => {
  it("decodes each source once and serves later requests from the cache", async () => {
    const decodeFirstFrame = vi.fn(async (url) => `blob:${url}`);
    const cache = createFirstFrameCache({ decodeFirstFrame, limit: 4, revoke: vi.fn() });

    const first = await cache.request("a");
    const second = await cache.request("a");

    expect(first).toEqual({ src: "blob:a" });
    expect(second).toEqual(first);
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);
  });

  it("keeps at most `limit` snapshots and revokes the least recently used one", async () => {
    const revoke = vi.fn();
    const cache = createFirstFrameCache({ decodeFirstFrame: async (url) => `blob:${url}`, limit: 2, revoke });

    await cache.request("a");
    await cache.request("b");
    await cache.request("a"); // a is now the most recently used
    await cache.request("c"); // evicts b
    await flushMicrotasks();

    expect(cache.size()).toBe(2);
    expect(revoke).toHaveBeenCalledWith("blob:b");
    expect(revoke).not.toHaveBeenCalledWith("blob:a");
  });

  it("caches failures so a broken source is not fetched again on every render", async () => {
    const decodeFirstFrame = vi.fn(async () => {
      throw new Error("HTTP 404");
    });
    const cache = createFirstFrameCache({ decodeFirstFrame, revoke: vi.fn() });

    expect(await cache.request("missing")).toEqual({ failed: true });
    expect(await cache.request("missing")).toEqual({ failed: true });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);
  });
});

describe("shared visibility signal", () => {
  it("uses one document listener for every subscriber and removes it with the last one", () => {
    const doc = new EventTarget();
    doc.visibilityState = "visible";
    const addSpy = vi.spyOn(doc, "addEventListener");
    const removeSpy = vi.spyOn(doc, "removeEventListener");
    const signal = createVisibilitySignal(doc);
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = signal.subscribe(first);
    const unsubscribeSecond = signal.subscribe(second);
    expect(addSpy).toHaveBeenCalledTimes(1);

    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(signal.isVisible()).toBe(false);

    unsubscribeFirst();
    expect(removeSpy).not.toHaveBeenCalled();
    unsubscribeSecond();
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });
});
