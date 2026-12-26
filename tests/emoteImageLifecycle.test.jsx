import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const controls = vi.hoisted(() => ({
  decode: vi.fn(), revoke: vi.fn(), cache: null, createCache: null, limit: 1, publish: null,
}));
vi.mock('../src/renderer/src/components/Cosmetics/firstFrameCache', async importOriginal => {
  const actual = await importOriginal();
  controls.createCache = () => actual.createFirstFrameCache({
    limit: controls.limit, decodeFirstFrame: url => controls.decode(url), revoke: url => controls.revoke(url),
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
import EmoteImage from '../src/renderer/src/components/Cosmetics/EmoteImage';
import Emote from '../src/renderer/src/components/Cosmetics/Emote';
import SettingsProvider from '../src/renderer/src/providers/SettingsProvider';

beforeEach(() => {
  window.app = { store: {
    get: async () => ({ general: { animateEmotes: false } }),
    onUpdate: callback => { controls.publish = callback; return () => { controls.publish = null; }; },
  } };
  vi.clearAllMocks();
  controls.limit = 1;
  controls.cache = controls.createCache();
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

it('skips queued still decodes when a picker unmounts and decodes a skipped emote again on remount', async () => {
  controls.limit = 64;
  controls.cache = controls.createCache();
  const pending = [];
  controls.decode.mockImplementation(url => new Promise(resolve => {
    pending.push({ url, resolve });
  }));
  const ids = Array.from({ length: 10 }, (_, index) => `picker-fixture-${index}`);
  const urlOf = id => `https://files.kick.com/emotes/${id}/fullsize`;
  const picker = render(
    <SettingsProvider>
      {ids.map(id => <EmoteImage key={id} type="kick" id={id} alt={id} />)}
    </SettingsProvider>,
  );
  await waitFor(() => expect(pending).toHaveLength(4));
  expect(pending.map(({ url }) => url)).toEqual(ids.slice(0, 4).map(urlOf));
  picker.unmount();

  const targetId = 'picker-target-fixture';
  const targetUrl = urlOf(targetId);
  const chat = render(
    <SettingsProvider><EmoteImage type="kick" id={targetId} alt="Target" /></SettingsProvider>,
  );
  expect(pending).toHaveLength(4);
  await act(async () => {
    for (const { url, resolve } of pending.splice(0)) resolve(`blob:${url}`);
  });
  await waitFor(() => expect(pending.length).toBeGreaterThan(0));
  expect(pending.map(({ url }) => url)).toEqual([targetUrl]);
  expect(controls.decode).toHaveBeenCalledTimes(5);
  await act(async () => { pending.shift().resolve(`blob:${targetUrl}`); });
  await waitFor(() => expect(screen.getByAltText('Target').getAttribute('src')).toBe(`blob:${targetUrl}`));
  expect(controls.decode.mock.calls.map(([url]) => url)).toEqual([...ids.slice(0, 4).map(urlOf), targetUrl]);

  controls.decode.mockImplementation(async url => `blob:${url}`);
  const skippedUrl = urlOf(ids[6]);
  const remount = render(
    <SettingsProvider><EmoteImage type="kick" id={ids[6]} alt="Remounted" /></SettingsProvider>,
  );
  await waitFor(() => expect(screen.getByAltText('Remounted').getAttribute('src')).toBe(`blob:${skippedUrl}`));
  expect(controls.decode).toHaveBeenCalledTimes(6);
  expect(controls.decode).toHaveBeenLastCalledWith(skippedUrl);
  chat.unmount();
  remount.unmount();
});

it('keeps a delayed active failure cached across remount without poisoning skipped work', async () => {
  controls.limit = 64;
  controls.cache = controls.createCache();
  const calls = [];
  const pending = [];
  let rejectActive;
  controls.decode.mockImplementation(url => {
    calls.push(url);
    if (url.endsWith('/delayed-fixture-a/fullsize')) {
      return new Promise((_, reject) => {
        rejectActive = () => reject(new Error('offline'));
      });
    }
    return new Promise(resolve => { pending.push({ resolve }); });
  });
  const ids = Array.from({ length: 5 }, (_, index) => `delayed-fixture-${String.fromCharCode(97 + index)}`);
  const picker = render(
    <SettingsProvider>
      {ids.map(id => <EmoteImage key={id} type="kick" id={id} alt={id} />)}
    </SettingsProvider>,
  );
  await waitFor(() => expect(pending).toHaveLength(3));
  expect(rejectActive).toBeTypeOf('function');
  picker.unmount();

  await act(async () => {
    rejectActive();
    for (const { resolve } of pending.splice(0)) resolve('blob:resolved');
  });
  await waitFor(() => expect(controls.cache.size()).toBe(4));
  expect(calls).toHaveLength(4);

  const activeUrl = `https://files.kick.com/emotes/${ids[0]}/fullsize`;
  const retry = render(
    <SettingsProvider><Emote type="kick" emote={{ id: ids[0], name: 'DelayedEmote' }} /></SettingsProvider>,
  );
  expect((await screen.findByTitle('DelayedEmote (failed to load)')).textContent).toBe('De');
  expect(calls).toHaveLength(4);
  expect(calls.filter(url => url === activeUrl)).toHaveLength(1);

  controls.decode.mockImplementation(async url => {
    calls.push(url);
    return `blob:${url}`;
  });
  const skippedUrl = `https://files.kick.com/emotes/${ids[4]}/fullsize`;
  const remount = render(
    <SettingsProvider><EmoteImage type="kick" id={ids[4]} alt="SkippedAgain" /></SettingsProvider>,
  );
  await waitFor(() => expect(screen.getByAltText('SkippedAgain').getAttribute('src')).toBe(`blob:${skippedUrl}`));
  expect(calls.filter(url => url === skippedUrl)).toHaveLength(1);
  expect(calls).toHaveLength(5);
  retry.unmount();
  remount.unmount();
});
