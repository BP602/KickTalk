import { describe, expect, it } from 'vitest';
import { needsPackaging } from '../scripts/ci-needs-packaging.mjs';

describe('scripts/ci-needs-packaging.mjs', () => {
  it('skips packaging when only repository files changed', () => {
    expect(needsPackaging(['AGENTS.md', 'README.md', 'docs/a.md', 'tests/a.test.js', 'e2e/support/b.mjs', 'jsconfig.json', '.lsp.json'])).toBe(false);
  });

  it.each([
    'src/main/index.js',
    'utils/constants.js',
    'package-lock.json',
    'electron-builder.yml',
    'electron.vite.config.mjs',
    'scripts/lib/phosphor-imports.mjs',
    '.github/workflows/ci.yml',
    'PRIVACY.md',
    'resources/icons/x.png',
    'src/docs/a.md',
    'some-new-file',
  ])('packages when %s changed, even next to a skippable file', file => {
    expect(needsPackaging(['AGENTS.md', file])).toBe(true);
  });
});
