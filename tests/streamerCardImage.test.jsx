import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import StreamerCardImage from '../src/renderer/src/components/Chat/StreamerCardImage';

const reportAssetFailure = vi.fn();
beforeEach(() => {
  reportAssetFailure.mockClear();
  vi.stubGlobal('telemetry', { reportAssetFailure });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const thumb = 'https://stream.kick.com/private-path/thumb.jpg?token=fixture#fragment';
const banner = 'https://images.kick.com/banner.jpg';

const setup = (sources, chatroomId = 42) => {
  const { container } = render(<StreamerCardImage sources={sources} alt="fixture" chatroomId={chatroomId} />);
  const image = (src) => container.querySelector(`img[src="${src}"]`);
  const visible = () => [...container.querySelectorAll('img:not([hidden])')].map((img) => img.getAttribute('src'));
  return { container, image, visible };
};

it('shows the banner immediately while the thumbnail is still loading', () => {
  const { image, visible } = setup([thumb, banner]);
  expect(visible()).toEqual([banner]);
  // The thumbnail is already requested in the background.
  expect(image(thumb)).not.toBeNull();
});

it('swaps to the thumbnail once it has loaded', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.load(image(thumb));
  expect(visible()).toEqual([thumb]);
});

it('prefers the thumbnail even when the banner finishes loading after it', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.load(image(thumb));
  fireEvent.load(image(banner));
  expect(visible()).toEqual([thumb]);
  expect(reportAssetFailure).not.toHaveBeenCalled();
});

it('keeps the banner and stops requesting the thumbnail after it fails', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.error(image(thumb));
  expect(visible()).toEqual([banner]);
  expect(image(thumb)).toBeNull();
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'stream_thumbnail', host: 'kick_stream', fallback: 'alternate_pending', chatroomId: 42 }],
  ]);
});

it('reports an already-loaded alternate even when React batches both image events', () => {
  const { image, visible } = setup([thumb, banner]);
  act(() => {
    fireEvent.load(image(banner));
    fireEvent.error(image(thumb));
  });
  expect(visible()).toEqual([banner]);
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'stream_thumbnail', host: 'kick_stream', fallback: 'alternate_loaded', chatroomId: 42 }],
  ]);
});

it('shows the thumbnail when there is no banner, and the banner when there is no thumbnail', () => {
  expect(setup([thumb, undefined]).visible()).toEqual([thumb]);
  cleanup();
  expect(setup([undefined, banner]).visible()).toEqual([banner]);
  expect(reportAssetFailure).not.toHaveBeenCalled();
});

it('reports a lone banner in the banner role even when the thumbnail is missing', () => {
  const { image, visible } = setup([undefined, banner], '42');
  fireEvent.error(image(banner));
  expect(visible()).toEqual([]);
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'channel_banner', host: 'kick_images', fallback: 'hidden', chatroomId: 42 }],
  ]);
});

it('does not count the same source twice or treat it as its own fallback', () => {
  const { container, image, visible } = setup([thumb, thumb]);
  expect(container.querySelectorAll('img')).toHaveLength(1);
  fireEvent.error(image(thumb));
  expect(visible()).toEqual([]);
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'stream_thumbnail', host: 'kick_stream', fallback: 'hidden', chatroomId: 42 }],
  ]);
});

it('shows the thumbnail when the banner fails first', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.error(image(banner));
  expect(visible()).toEqual([thumb]);
  expect(reportAssetFailure.mock.calls).toEqual([
    [{ role: 'channel_banner', host: 'kick_images', fallback: 'alternate_pending', chatroomId: 42 }],
  ]);
});

it('renders nothing once every source has failed', () => {
  const { container, image } = setup([thumb, banner]);
  fireEvent.error(image(thumb));
  fireEvent.error(image(banner));
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('.chatStreamerCardHeader')).toBeNull();
  expect(reportAssetFailure.mock.calls.at(-1)).toEqual([
    { role: 'channel_banner', host: 'kick_images', fallback: 'hidden', chatroomId: 42 },
  ]);
});

it('shows the thumbnail that arrives after a card with no image source, and nothing before it', () => {
  const v1 = 'https://images.kick.com/video_thumbnails/synthetic/synthetic/720.webp?versionId=v1';
  const { container, rerender } = render(<StreamerCardImage sources={[undefined, undefined]} alt="fixture" chatroomId={42} />);
  expect(container.querySelector('.chatStreamerCardHeader')).toBeNull();
  rerender(<StreamerCardImage sources={[v1, undefined]} alt="fixture" chatroomId={42} />);
  expect([...container.querySelectorAll('img:not([hidden])')].map((img) => img.getAttribute('src'))).toEqual([v1]);
});

it('shows a replacement thumbnail after the earlier one failed', () => {
  const v1 = 'https://images.kick.com/video_thumbnails/synthetic/synthetic/720.webp?versionId=v1';
  const { container, rerender } = render(<StreamerCardImage sources={[thumb, banner]} alt="fixture" chatroomId={42} />);
  fireEvent.error(container.querySelector(`img[src="${thumb}"]`));
  rerender(<StreamerCardImage sources={[v1, banner]} alt="fixture" chatroomId={42} />);
  fireEvent.load(container.querySelector(`img[src="${v1}"]`));
  expect([...container.querySelectorAll('img:not([hidden])')].map((img) => img.getAttribute('src'))).toEqual([v1]);
});
