import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../src/renderer/src/providers/SettingsProvider', () => ({
  useSettings: () => ({ settings: { general: { animateEmotes: false } } }),
}));

import { MessageParser } from '../src/renderer/src/utils/MessageParser';

const emote = (id, name, extra = {}) => ({
  id,
  name,
  flags: 0,
  file: { name: '1x.webp', static_name: '1x_static.webp', width: 28, height: 28 },
  ...extra,
});

const parse = (message, sevenTVEmotes, props = {}) =>
  MessageParser({ message, sevenTVEmotes, sevenTVSettings: { emotes: true }, ...props });

const emoteComponents = (parts) => parts.filter((part) => part?.props?.emote).map((part) => part.props);

const renderedIds = (parts) => emoteComponents(parts).map((props) => props.emote.id);

it('uses the first exact-case matching emote across sets', () => {
  const sets = [
    { emotes: [emote('first-id', 'Same', { alias: 'OriginalName' })] },
    { emotes: [emote('second-id', 'Same'), emote('lower-id', 'Lower')] },
  ];
  const parts = parse({ id: 'overlap-1', content: 'Same same Lower' }, sets);

  const components = emoteComponents(parts);
  expect(components.map((props) => props.emote)).toMatchObject([
    { id: 'first-id', name: 'Same', alias: 'OriginalName', platform: '7tv' },
    { id: 'lower-id', name: 'Lower', platform: '7tv' },
  ]);
  expect(renderToStaticMarkup(<>{parts}</>)).toContain('same');
});

it('overlays emotes with nonzero flags, including 256, and keeps overlay alias metadata', () => {
  const sets = [
    {
      emotes: [
        emote('base-id', 'Base', { alias: 'BaseAlias' }),
        emote('overlay-id', 'Overlay', { alias: 'OverlayAlias', flags: 256 }),
        emote('second-overlay-id', 'OverlayTwo', { alias: 'OverlayTwoAlias', flags: 1 }),
        emote('other-base-id', 'OtherBase', { alias: 'OtherAlias' }),
      ],
    },
  ];
  const parts = parse({ id: 'overlay-1', content: 'Base Overlay OverlayTwo OtherBase' }, sets);

  const components = emoteComponents(parts);
  expect(components).toHaveLength(2);
  expect(components[0].emote).toMatchObject({ id: 'base-id', alias: 'BaseAlias', isZeroWidth: false });
  expect(components[0].overlaidEmotes.map(({ id, name, alias, isZeroWidth, platform }) => ({
    id,
    name,
    alias,
    isZeroWidth,
    platform,
  }))).toEqual([
    { id: 'overlay-id', name: 'Overlay', alias: 'OverlayAlias', isZeroWidth: true, platform: '7tv' },
    { id: 'second-overlay-id', name: 'OverlayTwo', alias: 'OverlayTwoAlias', isZeroWidth: true, platform: '7tv' },
  ]);
  expect(components[1].emote).toMatchObject({
    id: 'other-base-id',
    alias: 'OtherAlias',
    isZeroWidth: false,
  });
  expect(components[1].overlaidEmotes).toEqual([]);
});

it('reparses the same message when the emote list is absent, arrives late, or is replaced', () => {
  const message = { id: 'list-identity-1', content: 'Old Late' };
  const withOld = [{ emotes: [emote('old-id', 'Old'), emote('late-id', 'Late')] }];
  const lateOnly = [{ emotes: [emote('late-id', 'Late')] }];

  expect(renderedIds(parse(message, undefined))).toEqual([]);
  expect(renderedIds(parse(message, withOld))).toEqual(['old-id', 'late-id']);

  const replaced = parse(message, lateOnly);
  expect(renderedIds(replaced)).toEqual(['late-id']);
  const html = renderToStaticMarkup(<>{replaced}</>);
  expect(html).toContain('Old');
  expect(html).not.toContain('https://cdn.7tv.app/emote/old-id/');

  expect(renderedIds(parse(message, undefined))).toEqual([]);
});

it('ignores disabled emote mode and does not reuse the disabled result once enabled', () => {
  const sets = [{ emotes: [emote('enabled-id', 'Enabled')] }];
  const message = { id: 'disabled-1', content: 'Enabled' };

  const disabled = parse(message, sets, { sevenTVSettings: { emotes: false } });
  expect(emoteComponents(disabled)).toEqual([]);
  expect(renderToStaticMarkup(<>{disabled}</>)).toContain('Enabled');

  const enabled = parse(message, sets);
  expect(renderedIds(enabled)).toEqual(['enabled-id']);

  const missingSetting = parse(message, sets, { sevenTVSettings: undefined });
  expect(emoteComponents(missingSetting)).toEqual([]);
});
