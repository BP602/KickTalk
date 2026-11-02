// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StreamerCardImage from '../src/renderer/src/components/Chat/StreamerCardImage';

afterEach(cleanup);

const thumb = 'https://fixture.invalid/thumb.jpg';
const banner = 'https://fixture.invalid/banner.jpg';

it('shows the live thumbnail first', () => {
  render(<StreamerCardImage sources={[thumb, banner]} alt="fixture" />);
  expect(screen.getByAltText('fixture').getAttribute('src')).toBe(thumb);
});

it('falls back to the banner when the thumbnail fails to load', () => {
  render(<StreamerCardImage sources={[thumb, banner]} alt="fixture" />);
  fireEvent.error(screen.getByAltText('fixture'));
  expect(screen.getByAltText('fixture').getAttribute('src')).toBe(banner);
});

it('uses the banner when there is no thumbnail', () => {
  render(<StreamerCardImage sources={[undefined, banner]} alt="fixture" />);
  expect(screen.getByAltText('fixture').getAttribute('src')).toBe(banner);
});

it('renders nothing once every source has failed', () => {
  const { container } = render(<StreamerCardImage sources={[thumb, banner]} alt="fixture" />);
  fireEvent.error(screen.getByAltText('fixture'));
  fireEvent.error(screen.getByAltText('fixture'));
  expect(screen.queryByAltText('fixture')).toBeNull();
  expect(container.querySelector('.chatStreamerCardHeader')).toBeNull();
});
