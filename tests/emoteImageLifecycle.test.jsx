import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const controls = vi.hoisted(() => ({ decode: vi.fn(), revoke: vi.fn(), cache: null, publish: null }));
vi.mock('../src/renderer/src/components/Cosmetics/firstFrameCache', async importOriginal => {
  const actual = await importOriginal();
  controls.cache = actual.createFirstFrameCache({
    limit: 1, decodeFirstFrame: url => controls.decode(url), revoke: url => controls.revoke(url),
  });
  return { ...actual, firstFrameCache: controls.cache };
});
import EmoteImage from '../src/renderer/src/components/Cosmetics/EmoteImage';
import Emote from '../src/renderer/src/components/Cosmetics/Emote';
import SettingsProvider from '../src/renderer/src/providers/SettingsProvider';

beforeEach(() => {
  window.app = { store: {
    get: async () => ({ general: { animateEmotes: false } }),
    onUpdate: callback => { controls.publish = callback; return () => { controls.publish = null; }; },
  } };
  vi.clearAllMocks();
  controls.decode.mockImplementation(async url => `blob:${url}`);
});
afterEach(() => { cleanup(); delete window.app; });

it('reports a failed first-frame decode to the existing visible emote error placeholder', async () => {
  controls.decode.mockRejectedValueOnce(new Error('Unsupported image'));
  render(<SettingsProvider><Emote type="kick" emote={{ id: 'failed-fixture', name: 'BrokenEmote' }} /></SettingsProvider>);
  expect((await screen.findByTitle('BrokenEmote (failed to load)')).textContent).toBe('Br');
  expect(screen.getByAltText('BrokenEmote').getAttribute('src')).toBeNull();
});

it('keeps an emote that already loaded when its still fails after it turns static', async () => {
  const url = 'https://files.kick.com/emotes/shown-fixture/fullsize';
  window.app.store.get = async () => ({ general: { animateEmotes: true } });
  render(<SettingsProvider><Emote type="kick" emote={{ id: 'shown-fixture', name: 'ShownEmote' }} /></SettingsProvider>);
  await waitFor(() => expect(screen.getByAltText('ShownEmote').getAttribute('src')).toBe(url));
  fireEvent.load(screen.getByAltText('ShownEmote'));
  controls.decode.mockRejectedValueOnce(new Error('Unsupported image'));
  await act(async () => { controls.publish({ general: { animateEmotes: false } }); });
  await waitFor(() => expect(controls.decode).toHaveBeenCalledWith(url));
  await act(async () => {});
  expect(screen.queryByTitle('ShownEmote (failed to load)')).toBeNull();
  expect(screen.getByAltText('ShownEmote').getAttribute('src')).toBe(url);
});

it('does not render a revoked snapshot from a previous static lifetime during the replacement decode', async () => {
  const url = 'https://files.kick.com/emotes/lifetime-fixture/fullsize';
  const oldSnapshot = `blob:${url}`;
  render(<SettingsProvider><EmoteImage type="kick" id="lifetime-fixture" alt="Fixture" /></SettingsProvider>);
  await waitFor(() => expect(screen.getByAltText('Fixture').getAttribute('src')).toBe(oldSnapshot));
  await act(async () => { controls.publish({ general: { animateEmotes: true } }); });
  expect(screen.getByAltText('Fixture').getAttribute('src')).toBe(url);
  await act(async () => {
    await controls.cache.request('https://fixture.invalid/cache-pressure');
    controls.cache.release('https://fixture.invalid/cache-pressure');
  });
  expect(controls.revoke).toHaveBeenCalledWith(oldSnapshot);
  let finish;
  controls.decode.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { controls.publish({ general: { animateEmotes: false } }); });
  expect(screen.getByAltText('Fixture').getAttribute('src')).not.toBe(oldSnapshot);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => { finish('blob:replacement'); });
  expect(screen.getByAltText('Fixture').getAttribute('src')).toBe('blob:replacement');
});
