import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const controls = vi.hoisted(() => ({
  decode: vi.fn(), revoke: vi.fn(), cache: null, createCache: null, publish: null,
}));
vi.mock('../src/renderer/src/components/Cosmetics/firstFrameCache', async importOriginal => {
  const actual = await importOriginal();
  controls.createCache = () => actual.createFirstFrameCache({
    limit: 16, decodeFirstFrame: url => controls.decode(url), revoke: url => controls.revoke(url),
  });
  return {
    ...actual,
    firstFrameCache: {
      request: url => controls.cache.request(url),
      release: url => controls.cache.release(url),
      size: () => controls.cache.size(),
    },
  };
});

import { KickBadges, KickTalkBadges, StvBadges } from '../src/renderer/src/components/Cosmetics/Badges';
import SettingsProvider from '../src/renderer/src/providers/SettingsProvider';

const STV_URL = 'https://cdn.7tv.app/badge/badge-1/3x.webp';
const KICK_SUB_URL = 'https://images.kick.test/subscriber.webp';
const KICKTALK_URL = 'https://cdn.kicktalk.app/Founder.webp';
const blob = url => `blob:${url}`;

const settings = (animateEmotes) => ({ general: { animateEmotes } });

beforeEach(() => {
  window.app = { store: {
    get: async () => settings(false),
    onUpdate: callback => { controls.publish = callback; return () => { controls.publish = null; }; },
  } };
  vi.clearAllMocks();
  controls.cache = controls.createCache();
  controls.decode.mockImplementation(async url => blob(url));
});
afterEach(() => { cleanup(); delete window.app; });

const publish = (animateEmotes) => act(async () => { controls.publish({ general: { animateEmotes } }); });
const image = (name) => screen.getByAltText(name);

it('renders a 7TV badge from its first frame while keeping its wrapper, alt and hover card', async () => {
  const { container } = render(
    <SettingsProvider>
      <StvBadges badge={{ id: 'badge-1', title: '7TV Subscriber', url: STV_URL }} />
    </SettingsProvider>,
  );

  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(blob(STV_URL)));
  expect(controls.decode).toHaveBeenCalledExactlyOnceWith(STV_URL);
  expect(container.querySelector('.chatroomBadge > .chatroomBadgeIcon')).toBe(image('7TV Subscriber'));

  fireEvent.mouseEnter(container.querySelector('.chatroomBadge'), { clientX: 10, clientY: 10 });
  const card = container.querySelector('.tooltipItem');
  expect(within(card).getByRole('img', { name: '7TV Subscriber' }).getAttribute('src')).toBe(blob(STV_URL));
  expect(card.textContent).toContain('7TV Subscriber');
  expect(card.querySelector('.badgeTooltipPlatform').textContent).toBe('7TV');
});

it('renders plain badge variants from the first frame with their native title', async () => {
  render(
    <SettingsProvider>
      <StvBadges badge={{ id: 'badge-1', title: '7TV Subscriber', url: STV_URL }} tooltip={false} />
    </SettingsProvider>,
  );

  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(blob(STV_URL)));
  expect(image('7TV Subscriber').getAttribute('title')).toBe('7TV Subscriber');
});

it('shares one snapshot across repeated 7TV badge occurrences', async () => {
  const badge = { id: 'badge-1', title: '7TV Subscriber', url: STV_URL };
  render(
    <SettingsProvider>
      <StvBadges badge={badge} />
      <StvBadges badge={badge} />
    </SettingsProvider>,
  );

  await waitFor(() => {
    const images = screen.getAllByAltText('7TV Subscriber');
    expect(images).toHaveLength(2);
    images.forEach((node) => expect(node.getAttribute('src')).toBe(blob(STV_URL)));
  });
  expect(controls.decode).toHaveBeenCalledTimes(1);
});

it('handles Kick subscriber and KickTalk badges while leaving vector Kick badges untouched', async () => {
  render(
    <SettingsProvider>
      <KickBadges
        badges={[{ type: 'subscriber', count: 3, text: 'Subscriber' }]}
        subscriberBadges={[{ months: 1, badge_image: { src: KICK_SUB_URL } }]}
      />
      <KickBadges badges={[{ type: 'moderator' }]} />
      <KickTalkBadges badges={[{ type: 'Founder', title: 'Founder' }]} />
    </SettingsProvider>,
  );

  await waitFor(() => expect(image('subscriber').getAttribute('src')).toBe(blob(KICK_SUB_URL)));
  await waitFor(() => expect(image('Founder').getAttribute('src')).toBe(blob(KICKTALK_URL)));
  expect(image('moderator').getAttribute('src')).toBe('https://cdn.kicktalk.app/Badges/moderator.svg');
  expect(controls.decode.mock.calls.map(([url]) => url).sort()).toEqual([KICK_SUB_URL, KICKTALK_URL].sort());
});

it('switches a mounted badge between still and animated sources as the setting changes', async () => {
  render(
    <SettingsProvider>
      <StvBadges badge={{ id: 'badge-1', title: '7TV Subscriber', url: STV_URL }} />
    </SettingsProvider>,
  );
  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(blob(STV_URL)));

  await publish(true);
  expect(image('7TV Subscriber').getAttribute('src')).toBe(STV_URL);
  fireEvent.load(image('7TV Subscriber'));

  await publish(false);
  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(blob(STV_URL)));
  expect(controls.decode).toHaveBeenCalledTimes(1);
});

it('keeps an animated badge that already loaded when switching to static if its still fails', async () => {
  window.app.store.get = async () => settings(true);
  render(
    <SettingsProvider>
      <StvBadges badge={{ id: 'badge-1', title: '7TV Subscriber', url: STV_URL }} />
    </SettingsProvider>,
  );
  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(STV_URL));
  fireEvent.load(image('7TV Subscriber'));

  controls.decode.mockRejectedValueOnce(new Error('Unsupported image'));
  await publish(false);
  await waitFor(() => expect(controls.decode).toHaveBeenCalledWith(STV_URL));
  await act(async () => {});
  expect(image('7TV Subscriber').getAttribute('src')).toBe(STV_URL);
});

it('falls back to the original badge when a fresh still fails, then hides it on an image error', async () => {
  controls.decode.mockRejectedValueOnce(new Error('Offline'));
  const { container } = render(
    <SettingsProvider>
      <KickTalkBadges badges={[{ type: 'Founder', title: 'Founder' }]} />
    </SettingsProvider>,
  );

  await waitFor(() => expect(controls.decode).toHaveBeenCalledWith(KICKTALK_URL));
  await waitFor(() => expect(image('Founder').getAttribute('src')).toBe(KICKTALK_URL));
  fireEvent.error(image('Founder'));
  expect(container.querySelector('.chatroomBadge')).toBeNull();

  act(() => { window.dispatchEvent(new Event('online')); });
  expect(image('Founder').getAttribute('src')).toBe(KICKTALK_URL);
});

it('animates again when a badge that failed to load comes back', async () => {
  const observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.callback([{ target, isIntersecting: target.isConnected }]); }
    unobserve() {}
    disconnect() {}
  });
  window.app.store.get = async () => settings(true);
  render(
    <SettingsProvider>
      <StvBadges badge={{ id: 'badge-1', title: '7TV Subscriber', url: STV_URL }} />
    </SettingsProvider>,
  );
  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(STV_URL));

  const failed = image('7TV Subscriber');
  fireEvent.error(failed);
  // The browser reports a removed element as no longer on screen.
  act(() => observers.at(-1).callback([{ target: failed, isIntersecting: false }]));
  act(() => window.dispatchEvent(new Event('online')));
  await waitFor(() => expect(image('7TV Subscriber').getAttribute('src')).toBe(STV_URL));
  vi.unstubAllGlobals();
});

it('turns animated badges into stills while the document is hidden and restores them when visible', async () => {
  window.app.store.get = async () => settings(true);
  const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const setVisibility = (value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };
  try {
    render(
      <SettingsProvider>
        <KickTalkBadges badges={[{ type: 'Founder', title: 'Founder' }]} />
      </SettingsProvider>,
    );
    await waitFor(() => expect(image('Founder').getAttribute('src')).toBe(KICKTALK_URL));

    setVisibility('hidden');
    await waitFor(() => expect(image('Founder').getAttribute('src')).toBe(blob(KICKTALK_URL)));
    setVisibility('visible');
    expect(image('Founder').getAttribute('src')).toBe(KICKTALK_URL);
  } finally {
    if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor);
    else delete document.visibilityState;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }
});
