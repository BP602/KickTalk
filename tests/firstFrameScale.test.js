import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFirstFrameCache, decodeFirstFrame, stillPixels } from '../src/renderer/src/components/Cosmetics/firstFrameCache.js';

describe('first-frame snapshot scaling', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');

  afterEach(() => {
    if (originalDescriptor) Object.defineProperty(globalThis, 'devicePixelRatio', originalDescriptor);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sizes a snapshot for the height it is shown at on this display', () => {
    Object.defineProperty(globalThis, 'devicePixelRatio', { value: 1.5, configurable: true });
    expect(stillPixels(32)).toBe(48);
    expect(stillPixels(64)).toBe(96);
  });

  it('scales a first frame down to the shown height, keeps wide emotes sharp and never upscales', async () => {
    const canvases = [];
    class FakeCanvas {
      constructor(width, height) { this.width = width; this.height = height; canvases.push(this); }
      getContext() { return { drawImage: vi.fn() }; }
      async convertToBlob() { return new Blob(); }
    }
    let decoded = { width: 336, height: 112 };
    class FakeImageDecoder {
      constructor() { this.closed = false; }
      async decode() { return { image: { displayWidth: decoded.width, displayHeight: decoded.height, close: vi.fn() } }; }
      close() { this.closed = true; }
    }
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    vi.stubGlobal('ImageDecoder', FakeImageDecoder);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, headers: { get: () => 'image/gif' }, arrayBuffer: async () => new ArrayBuffer(0) })));
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:still') });

    await decodeFirstFrame('https://fixture.invalid/emote.gif', 64);
    expect([canvases.at(-1).width, canvases.at(-1).height]).toEqual([192, 64]);

    decoded = { width: 24, height: 12 };
    await decodeFirstFrame('https://fixture.invalid/small.gif', 64);
    expect([canvases.at(-1).width, canvases.at(-1).height]).toEqual([24, 12]);
  });

  it('keeps one snapshot per size and frees each size on its own', async () => {
    const url = 'https://fixture.invalid/emote.gif';
    const decode = vi.fn(async (_url, pixels) => `blob:${pixels}`);
    const revoke = vi.fn();
    const cache = createFirstFrameCache({ decodeFirstFrame: decode, revoke, limit: 1 });
    await cache.request(url, 32);
    await cache.request(url, 64);
    expect(decode.mock.calls).toEqual([[url, 32], [url, 64]]);
    cache.release(url, 32);
    await Promise.resolve();
    expect(revoke.mock.calls).toEqual([['blob:32']]);
    expect(cache.size()).toBe(1);
  });
});
