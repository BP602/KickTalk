import { describe, expect, it } from 'vitest';
import {
  decideFresh,
  diffOutputs,
  digestOf,
  envPairs,
  parseManifest,
  planTargets,
  trackable,
} from '../scripts/lib/build-inputs.mjs';

const output = (size, mtimeMs) => ({ size, mtimeMs });

describe('planTargets', () => {
  it('returns only the stale targets, in build order', () => {
    expect(planTargets({ main: true, preload: false, renderer: true })).toEqual(['preload']);
  });

  it('treats a target missing from the map as stale', () => {
    expect(planTargets({ main: true })).toEqual(['preload', 'renderer']);
  });

  it('returns every target when forced', () => {
    expect(planTargets({ main: true, preload: true, renderer: true }, true)).toEqual(['main', 'preload', 'renderer']);
  });
});

describe('decideFresh', () => {
  const recorded = { 'out/main/index.js': output(10, 1000) };
  const entry = { digest: 'abc', outputs: recorded };

  it('is stale when nothing was recorded', () => {
    expect(decideFresh(null, 'abc', recorded).fresh).toBe(false);
  });

  it('is stale when the inputs digest differs', () => {
    expect(decideFresh(entry, 'xyz', recorded)).toEqual({ fresh: false, reason: 'inputs changed' });
  });

  it('is fresh when the digest and every output match', () => {
    expect(decideFresh(entry, 'abc', { 'out/main/index.js': output(10, 1000) }).fresh).toBe(true);
  });

  it('is stale when a recorded output is missing', () => {
    expect(decideFresh(entry, 'abc', {}).fresh).toBe(false);
  });

  it('is stale when a recorded output changed size or mtime', () => {
    expect(decideFresh(entry, 'abc', { 'out/main/index.js': output(11, 1000) }).fresh).toBe(false);
    expect(decideFresh(entry, 'abc', { 'out/main/index.js': output(10, 1001) }).fresh).toBe(false);
  });

  it('is stale when an unrecorded file appears under an output root', () => {
    const outputs = { ...recorded, 'out/main/stray.js': output(1, 1) };
    expect(decideFresh(entry, 'abc', outputs).fresh).toBe(false);
  });
});

describe('diffOutputs', () => {
  it('splits differences into missing, changed and extra', () => {
    const recorded = { a: output(1, 1), b: output(1, 1), c: output(1, 1) };
    const current = { a: output(2, 1), c: output(1, 1), d: output(1, 1) };
    expect(diffOutputs(recorded, current)).toEqual({ missing: ['b'], changed: ['a'], extra: ['d'] });
  });
});

describe('parseManifest', () => {
  it('returns null for text that is not JSON', () => {
    expect(parseManifest('{not json')).toBeNull();
  });

  it('returns null for another manifest version', () => {
    expect(parseManifest(JSON.stringify({ version: 2, targets: {} }))).toBeNull();
  });

  it('returns the manifest for the current version', () => {
    expect(parseManifest(JSON.stringify({ version: 1, targets: { main: {} } }))).toEqual({ version: 1, targets: { main: {} } });
  });
});

describe('trackable', () => {
  it('strips the query from a module id', () => {
    expect(trackable('/repo/src/main/index.js?v=1')).toBe('/repo/src/main/index.js');
  });

  it('ignores dependencies, virtual modules and relative ids', () => {
    expect(trackable('/repo/node_modules/vite/dist/index.js')).toBeNull();
    expect(trackable('\0virtual:entry')).toBeNull();
    expect(trackable('src/main/index.js')).toBeNull();
  });
});

describe('envPairs and digestOf', () => {
  it('keeps only the prefixed keys, in a fixed order', () => {
    expect(envPairs({ VITE_B: '2', OTHER: 'x', VITE_A: '1' }, ['VITE_'])).toEqual([['VITE_A', '1'], ['VITE_B', '2']]);
  });

  it('digests the same environment equally whatever order its keys were set in', () => {
    const forward = digestOf(envPairs({ VITE_A: '1', VITE_B: '2' }, ['VITE_']));
    const reverse = digestOf(envPairs({ VITE_B: '2', VITE_A: '1' }, ['VITE_']));
    expect(forward).toBe(reverse);
  });

  it('digests a changed prefixed value differently', () => {
    const before = digestOf(envPairs({ VITE_A: '1' }, ['VITE_']));
    const after = digestOf(envPairs({ VITE_A: '2' }, ['VITE_']));
    expect(before).not.toBe(after);
  });
});
