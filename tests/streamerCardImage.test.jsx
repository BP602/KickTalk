// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import StreamerCardImage from '../src/renderer/src/components/Chat/StreamerCardImage';

afterEach(cleanup);

const thumb = 'https://fixture.invalid/thumb.jpg';
const banner = 'https://fixture.invalid/banner.jpg';

const setup = (sources) => {
  const { container } = render(<StreamerCardImage sources={sources} alt="fixture" />);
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
});

it('keeps the banner and stops requesting the thumbnail after it fails', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.error(image(thumb));
  expect(visible()).toEqual([banner]);
  expect(image(thumb)).toBeNull();
});

it('shows the thumbnail when there is no banner, and the banner when there is no thumbnail', () => {
  expect(setup([thumb, undefined]).visible()).toEqual([thumb]);
  cleanup();
  expect(setup([undefined, banner]).visible()).toEqual([banner]);
});

it('shows the thumbnail when the banner fails first', () => {
  const { image, visible } = setup([thumb, banner]);
  fireEvent.error(image(banner));
  expect(visible()).toEqual([thumb]);
});

it('renders nothing once every source has failed', () => {
  const { container, image } = setup([thumb, banner]);
  fireEvent.error(image(thumb));
  fireEvent.error(image(banner));
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('.chatStreamerCardHeader')).toBeNull();
});
