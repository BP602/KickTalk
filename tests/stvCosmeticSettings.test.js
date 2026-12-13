import { describe, expect, it } from 'vitest';
import { applyStvCosmeticSettings } from '../src/renderer/src/utils/stvCosmeticSettings';

const paint = { backgroundImage: 'linear-gradient(red, blue)', shadows: 'drop-shadow(0 0 1px red)' };
const badge = { id: 'b1', url: 'https://cdn.7tv.app/badge/b1/3x', title: 'Subscriber' };
const style = { badgeId: 'b1', paintId: 'p1', badge, paint };

describe('applyStvCosmeticSettings', () => {
  it('drops only the paint when paints are off', () => {
    const result = applyStvCosmeticSettings(style, { paints: false, badges: true });
    expect(result).toEqual({ badgeId: 'b1', paintId: 'p1', badge });
    expect('paint' in result).toBe(false);
    expect(style.paint).toBe(paint);
  });

  it('drops only the badge when badges are off', () => {
    const result = applyStvCosmeticSettings(style, { paints: true, badges: false });
    expect(result).toEqual({ badgeId: 'b1', paintId: 'p1', paint });
    expect('badge' in result).toBe(false);
    expect(style.badge).toBe(badge);
  });

  it('drops both when both are off', () => {
    expect(applyStvCosmeticSettings(style, { paints: false, badges: false })).toEqual({ badgeId: 'b1', paintId: 'p1' });
  });

  it('returns the same object when both are on, unset or the settings are missing', () => {
    expect(applyStvCosmeticSettings(style, { paints: true, badges: true })).toBe(style);
    expect(applyStvCosmeticSettings(style, { emotes: true })).toBe(style);
    expect(applyStvCosmeticSettings(style, undefined)).toBe(style);
    expect(applyStvCosmeticSettings(style, null)).toBe(style);
  });

  it('returns the same object when the disabled part is not on the style anyway', () => {
    const paintOnly = { paintId: 'p1', badge: null, paint };
    expect(applyStvCosmeticSettings(paintOnly, { badges: false })).toBe(paintOnly);
  });

  it('keeps a missing style as it is', () => {
    expect(applyStvCosmeticSettings(null, { paints: false, badges: false })).toBeNull();
    expect(applyStvCosmeticSettings(undefined, { paints: false })).toBeUndefined();
  });
});
