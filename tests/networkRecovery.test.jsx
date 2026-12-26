import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import ImageWithFallback from '../src/renderer/src/components/Shared/ImageWithFallback';
import { noteNetworkRecovered } from '../src/renderer/src/utils/networkRecovery';
import LinkPreviews from '../src/renderer/src/components/Messages/LinkPreviews';
import { StvBadges } from '../src/renderer/src/components/Cosmetics/Badges';
import { createFirstFrameCache } from '../src/renderer/src/components/Cosmetics/firstFrameCache';

vi.mock('../src/renderer/src/components/Cosmetics/BadgeTooltip', () => ({ default: () => null }));

beforeEach(() => {
  vi.stubGlobal('telemetry', { reportAssetFailure: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const goOnline = () => act(() => { window.dispatchEvent(new Event('online')); });

it('ImageWithFallback shows the fallback after an error and the image again after online', () => {
  const { container } = render(<ImageWithFallback src="https://cdn/a.webp" fallback={<span data-testid="ph" />} />);
  fireEvent.error(container.querySelector('img'));
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[data-testid=ph]')).not.toBeNull();
  goOnline();
  expect(container.querySelector('img')).not.toBeNull();
});

it('ImageWithFallback tries again once a chat connection reports the network is back, without `online`', () => {
  vi.useFakeTimers();
  try {
    const { container } = render(<ImageWithFallback src="https://cdn/t.webp" fallback={<span data-testid="ph" />} />);
    fireEvent.error(container.querySelector('img'));
    noteNetworkRecovered();
    noteNetworkRecovered();
    expect(container.querySelector('img')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(container.querySelector('img')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('online prompts main once for a realtime attempt, even when the bridge rejects', async () => {
  // The module caches the window listener across tests, so drive onOnline through
  // noteNetworkRecovered's timer instead of re-attaching a listener.
  const networkRecovered = vi.fn().mockRejectedValue(new Error('fixture ipc failure'));
  vi.useFakeTimers();
  try {
    window.app = { kick: { realtime: { networkRecovered } } };
    noteNetworkRecovered();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(networkRecovered).toHaveBeenCalledTimes(1);
    await Promise.resolve();
  } finally {
    delete window.app;
    vi.useRealTimers();
  }
});

it('a failed link-preview image renders again after online, even after remount', () => {
  const url = 'https://i.imgur.com/pic.png';
  const first = render(<LinkPreviews content={url} mode="images" />);
  fireEvent.error(first.container.querySelector('img'));
  expect(first.container.querySelector('img')).toBeNull();
  first.unmount();

  const second = render(<LinkPreviews content={url} mode="images" />);
  expect(second.container.querySelector('img')).toBeNull();
  goOnline();
  expect(second.container.querySelector('img')).not.toBeNull();
});

it('a failed badge is hidden, not broken, and retried after online', () => {
  const { container } = render(<StvBadges badge={{ url: 'https://cdn/b.webp', title: 'b' }} tooltip={false} />);
  fireEvent.error(container.querySelector('img'));
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('.chatroomBadge')).toBeNull();
  goOnline();
  expect(container.querySelector('img')).not.toBeNull();
});

it('firstFrameCache decodes again a URL whose decode failed once the network epoch changes', async () => {
  const decodeFirstFrame = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('blob:ok');
  let epoch = 0;
  const cache = createFirstFrameCache({ decodeFirstFrame, revoke: vi.fn(), getEpoch: () => epoch });
  expect(await cache.request('u')).toEqual({ failed: true });
  epoch = 1;
  expect(await cache.request('u')).toEqual({ src: 'blob:ok' });
  expect(decodeFirstFrame).toHaveBeenCalledTimes(2);
  cache.release('u');
  cache.release('u');
});
