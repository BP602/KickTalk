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
    cache.release("a");
    await cache.request("b");
    cache.release("b");
    await cache.request("a"); // a is now the most recently used
    cache.release("a");
    await cache.request("c"); // evicts unused b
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

  it("keeps a mounted image URL alive while other sources overflow the cache", async () => {
    const revoke = vi.fn();
    const cache = createFirstFrameCache({ decodeFirstFrame: async (url) => `blob:${url}`, limit: 2, revoke });
    const mounted = await cache.request("mounted");
    await cache.request("other-a");
    await cache.request("other-b");
    await flushMicrotasks();

    expect(mounted.src).toBe("blob:mounted");
    expect(revoke).not.toHaveBeenCalledWith(mounted.src);
    cache.release("mounted");
    await flushMicrotasks();
    expect(revoke).toHaveBeenCalledWith(mounted.src);
  });

  it("does not revoke a shared snapshot until its last mounted occurrence releases it", async () => {
    const revoke = vi.fn();
    const cache = createFirstFrameCache({ decodeFirstFrame: async (url) => `blob:${url}`, limit: 1, revoke });
    await cache.request("shared");
    await cache.request("shared");
    await cache.request("new");
    cache.release("shared");
    await flushMicrotasks();
    expect(revoke).not.toHaveBeenCalledWith("blob:shared");
    cache.release("shared");
    await flushMicrotasks();
    expect(revoke).toHaveBeenCalledWith("blob:shared");
  });

  it("skips queued decodes whose consumers released before they start and decodes again later", async () => {
    let finishActive;
    const decodeFirstFrame = vi.fn((url) => {
      if (url === "active") return new Promise((resolve) => { finishActive = () => resolve("blob:active"); });
      return Promise.resolve(`blob:${url}`);
    });
    const revoke = vi.fn();
    const cache = createFirstFrameCache({ decodeFirstFrame, concurrency: 1, revoke });

    const active = cache.request("active");
    const abandonedA = cache.request("abandoned-a");
    const abandonedB = cache.request("abandoned-b");
    cache.release("abandoned-a");
    cache.release("abandoned-b");
    await flushMicrotasks();
    expect(decodeFirstFrame.mock.calls.map(([url]) => url)).toEqual(["active"]);

    finishActive();
    expect(await active).toEqual({ src: "blob:active" });
    expect(await abandonedA).toEqual({ failed: true });
    expect(await abandonedB).toEqual({ failed: true });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();

    expect(await cache.request("abandoned-a")).toEqual({ src: "blob:abandoned-a" });
    expect(decodeFirstFrame.mock.calls.map(([url]) => url)).toEqual(["active", "abandoned-a"]);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("keeps shared queued work for a remaining consumer and finishes active work after release", async () => {
    const finish = new Map();
    const decodeFirstFrame = vi.fn((url) => new Promise((resolve) => {
      finish.set(url, () => resolve(`blob:${url}`));
    }));
    const cache = createFirstFrameCache({ decodeFirstFrame, concurrency: 1 });

    const active = cache.request("active");
    const sharedA = cache.request("shared");
    const sharedB = cache.request("shared");
    cache.release("active"); // The decode already started; it must still finish.
    cache.release("shared"); // One consumer still holds the URL.
    await flushMicrotasks();
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);

    finish.get("active")();
    await flushMicrotasks();
    expect(decodeFirstFrame.mock.calls.map(([url]) => url)).toEqual(["active", "shared"]);
    finish.get("shared")();
    expect(await active).toEqual({ src: "blob:active" });
    expect(await sharedA).toEqual({ src: "blob:shared" });
    expect(await sharedB).toEqual({ src: "blob:shared" });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(2);

    expect(await cache.request("active")).toEqual({ src: "blob:active" });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(2);
  });

  it("does not cache skipped queued work as failed while a delayed active failure retries on a new epoch", async () => {
    let failActive;
    let failedOnce = false;
    const decodeFirstFrame = vi.fn((url) => {
      if (url === "bad" && !failedOnce) {
        return new Promise((_, reject) => {
          failActive = () => { failedOnce = true; reject(new Error("offline")); };
        });
      }
      return Promise.resolve(`blob:${url}`);
    });
    let epoch = 0;
    const cache = createFirstFrameCache({ decodeFirstFrame, concurrency: 1, getEpoch: () => epoch });

    const bad = cache.request("bad");
    const skipped = cache.request("skipped");
    cache.release("skipped");
    await flushMicrotasks();
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);

    failActive();
    expect(await bad).toEqual({ failed: true });
    expect(await skipped).toEqual({ failed: true });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);

    expect(await cache.request("bad")).toEqual({ failed: true });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(1);

    expect(await cache.request("skipped")).toEqual({ src: "blob:skipped" });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(2);

    epoch = 1;
    expect(await cache.request("bad")).toEqual({ src: "blob:bad" });
    expect(decodeFirstFrame).toHaveBeenCalledTimes(3);
  });

  it("bounds simultaneous decodes when a picker mounts many unique sources", async () => {
    const completions = [];
    let active = 0;
    let peak = 0;
    const cache = createFirstFrameCache({
      concurrency: 2,
      decodeFirstFrame: (url) => new Promise((resolve) => {
        active += 1;
        peak = Math.max(peak, active);
        completions.push(() => { active -= 1; resolve(`blob:${url}`); });
      }),
    });
    const results = ["a", "b", "c", "d"].map(cache.request);
    await flushMicrotasks();
    expect(completions).toHaveLength(2);
    completions.shift()();
    await flushMicrotasks();
    expect(completions).toHaveLength(2);
    while (completions.length) {
      completions.shift()();
      await flushMicrotasks();
    }
    expect((await Promise.all(results)).map((result) => result.src)).toEqual(["blob:a", "blob:b", "blob:c", "blob:d"]);
    expect(peak).toBe(2);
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
