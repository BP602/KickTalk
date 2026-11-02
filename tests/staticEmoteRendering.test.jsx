import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../src/renderer/src/providers/SettingsProvider', () => ({
  useSettings: () => ({ settings: { general: { animateEmotes: false } } }),
}));

import { MessageParser } from '../src/renderer/src/utils/MessageParser';

it('renders 7TV message and overlay stills at responsive resolution without losing their names', () => {
  const emote = (id, name, flags) => ({
    id, name, flags,
    file: { name: '1x.webp', static_name: '1x_static.webp', width: 28, height: 28 },
  });
  const html = renderToStaticMarkup(<>{MessageParser({
    message: { id: 'static-fixture', content: 'FixtureBase FixtureOverlay' },
    sevenTVEmotes: [{ emotes: [emote('base', 'FixtureBase', 0), emote('overlay', 'FixtureOverlay', 256)] }],
    sevenTVSettings: { emotes: true },
    chatroomId: 42,
  })}</>);
  expect(html).toContain('https://cdn.7tv.app/emote/base/1x_static.webp');
  expect(html).toContain('https://cdn.7tv.app/emote/base/4x_static.webp 4x');
  expect(html).toContain('https://cdn.7tv.app/emote/overlay/1x_static.webp');
  expect(html).toContain('alt="FixtureBase"');
  expect(html).toContain('alt=" FixtureOverlay"');
  expect(html).not.toMatch(/\/\d+x\.webp/);
});
