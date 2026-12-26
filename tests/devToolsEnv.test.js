import { describe, expect, it } from 'vitest';
import { isDevToolsEnabled } from '../src/main/utils/devToolsEnv.js';

describe('isDevToolsEnabled', () => {
  it('enables automatic DevTools only for an explicit opt-in in development', () => {
    expect(isDevToolsEnabled(true, '1')).toBe(true);
    expect(isDevToolsEnabled(true, 'true')).toBe(true);
    expect(isDevToolsEnabled(true, ' TRUE ')).toBe(true);
  });

  it('stays off by default, for any other value, and outside development', () => {
    for (const value of [undefined, '', '0', 'false', 'yes', '2']) {
      expect(isDevToolsEnabled(true, value)).toBe(false);
    }
    // Production never auto-opens DevTools, even with the opt-in set.
    expect(isDevToolsEnabled(false, '1')).toBe(false);
    expect(isDevToolsEnabled(false, 'true')).toBe(false);
  });
});
