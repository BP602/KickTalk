import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useViewerCount } from '../src/renderer/src/components/Chat/hooks/useViewerCount';

const MINUTE = 60_000;
let getLivestreamViewers;
let hidden;

// Lets the awaited bridge call settle and its state update apply.
const settle = () => act(async () => {});

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  // jsdom defines `hidden` on Document.prototype; an own getter shadows it.
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  getLivestreamViewers = vi.fn();
  window.app = { kick: { getLivestreamViewers } };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete document.hidden;
  delete window.app;
});

describe('useViewerCount', () => {
  it('shows the channel-info count until the first refresh, then each minute’s latest count', async () => {
    let resolveFirst;
    getLivestreamViewers.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }));
    const { result } = renderHook(() => useViewerCount(5, 100));
    expect(result.current).toBe(100);
    expect(getLivestreamViewers).toHaveBeenCalledWith(5);

    await act(async () => resolveFirst({ viewers: 120, showViewCount: true }));
    expect(result.current).toBe(120);

    getLivestreamViewers.mockResolvedValueOnce({ viewers: 140, showViewCount: true });
    await act(async () => vi.advanceTimersByTime(MINUTE));
    expect(getLivestreamViewers).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(140);
  });

  it('keeps the last count when a refresh fails or Kick no longer reports the livestream', async () => {
    getLivestreamViewers.mockResolvedValueOnce({ viewers: 120, showViewCount: true });
    const { result } = renderHook(() => useViewerCount(5, 100));
    await settle();

    getLivestreamViewers.mockRejectedValueOnce(new Error('offline'));
    await act(async () => vi.advanceTimersByTime(MINUTE));
    expect(result.current).toBe(120);

    getLivestreamViewers.mockResolvedValueOnce(null);
    await act(async () => vi.advanceTimersByTime(MINUTE));
    expect(result.current).toBe(120);
  });

  it('hides a count the broadcaster hides', async () => {
    getLivestreamViewers.mockResolvedValueOnce({ viewers: 120, showViewCount: false });
    const { result } = renderHook(() => useViewerCount(5, 100));
    await settle();
    expect(result.current).toBeNull();
  });

  it('does not poll while the window is hidden and refreshes once it is visible again', async () => {
    getLivestreamViewers.mockResolvedValue({ viewers: 120, showViewCount: true });
    renderHook(() => useViewerCount(5, 100));
    await settle();
    expect(getLivestreamViewers).toHaveBeenCalledTimes(1);

    hidden = true;
    await act(async () => vi.advanceTimersByTime(3 * MINUTE));
    expect(getLivestreamViewers).toHaveBeenCalledTimes(1);

    hidden = false;
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(getLivestreamViewers).toHaveBeenCalledTimes(2);
  });

  it('drops a previous livestream’s count and stops polling when the channel goes offline', async () => {
    getLivestreamViewers.mockResolvedValue({ viewers: 120, showViewCount: true });
    const { result, rerender } = renderHook(({ id, initial }) => useViewerCount(id, initial), {
      initialProps: { id: 5, initial: 100 },
    });
    await settle();
    expect(result.current).toBe(120);

    // A new livestream starts from its own channel-info count, not the old stream's latest.
    getLivestreamViewers.mockReturnValueOnce(new Promise(() => {}));
    rerender({ id: 6, initial: 7 });
    expect(result.current).toBe(7);

    rerender({ id: null, initial: undefined });
    expect(result.current).toBeNull();
    const calls = getLivestreamViewers.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(3 * MINUTE));
    expect(getLivestreamViewers).toHaveBeenCalledTimes(calls);
  });
});
