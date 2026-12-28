// Freshness of the electron-vite outputs. build-local rebuilds only the targets reported stale, and the e2e runner
// refuses to test outputs reported stale. Both read the same manifest, so they cannot disagree.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MANIFEST = path.join(REPO, '.scratch', 'build', 'manifest.json');
export const TARGETS = ['main', 'preload', 'renderer'];
const VERSION = 1;
// Packages whose version changes the emitted bundles.
const PACKAGES = ['electron', 'electron-vite', 'vite', '@vitejs/plugin-react'];

const sha = data => createHash('sha256').update(data).digest('hex');
export const abs = file => path.join(REPO, file);
export const rel = file => path.relative(REPO, file).split(path.sep).join('/');

// Pure decisions

// The file behind a module id, or null for ids that are not source files we track.
export function trackable(id) {
  if (!id || id.includes('\0') || !path.isAbsolute(id)) return null;
  const file = id.replace(/\?.*$/, '');
  return file.includes('/node_modules/') ? null : file;
}

// Every value electron-vite can compile into some target, sorted so the order keys were set in does not matter. The same
// list for all targets: rebuilding one too many is cheap, and which prefix belongs to which target stays its business.
// NODE_ENV is left out: build-local always builds for production, and the e2e runner checks from another environment.
export const envPairs = env => Object.keys(env)
  .filter(key => /^((MAIN|PRELOAD|RENDERER)_)?VITE_/.test(key))
  .sort()
  .map(key => [key, env[key]]);

// Files vite can emit without listing them as inputs, such as an image named only in a stylesheet's url().
export const isAsset = file => !/\.(c|m)?jsx?$/.test(file);

export const digestOf = snapshot => sha(JSON.stringify(snapshot));

export const isDotenv = name => /^\.env(\.|$)/.test(name);

export function diffOutputs(recorded, current) {
  const missing = Object.keys(recorded).filter(file => !Object.hasOwn(current, file));
  const changed = Object.keys(recorded).filter(file => Object.hasOwn(current, file)
    && (current[file].size !== recorded[file].size || current[file].mtimeMs !== recorded[file].mtimeMs));
  const extra = Object.keys(current).filter(file => !Object.hasOwn(recorded, file));
  return { missing, changed, extra };
}

// `entry` is the recorded target, or null. `digest` and `outputs` are the current state.
export function decideFresh(entry, digest, outputs) {
  if (!entry) return { fresh: false, reason: 'no completed build recorded' };
  if (entry.digest !== digest) return { fresh: false, reason: 'inputs changed' };
  const { missing, changed, extra } = diffOutputs(entry.outputs, outputs);
  const differ = [
    ...missing.map(file => `missing ${file}`),
    ...changed.map(file => `changed ${file}`),
    ...extra.map(file => `extra ${file}`),
  ];
  if (differ.length) return { fresh: false, reason: `outputs differ: ${differ.slice(0, 3).join(', ')}` };
  return { fresh: true, reason: 'up to date' };
}

// `fresh` maps target name to a boolean. A target missing from the map counts as stale.
export const planTargets = (fresh, force = false) => TARGETS.filter(name => force || !fresh[name]);

// Returns null for anything that is not a manifest of this version, so every target is then rebuilt.
export function parseManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return null;
  }
  return manifest?.version === VERSION && manifest.targets && typeof manifest.targets === 'object' ? manifest : null;
}

// IO

const hashFile = file => {
  try {
    return sha(readFileSync(file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
export { hashFile };

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file) : [file];
  });
}
const listFiles = dir => walk(dir).sort();

const versions = () => ({
  node: process.version,
  ...Object.fromEntries(PACKAGES.map(pkg => [pkg, JSON.parse(readFileSync(abs(`node_modules/${pkg}/package.json`), 'utf8')).version])),
});

// Everything a target's output depends on, read from disk now. Build time and check time use this one function, so
// their digests compare. `inputs` is [repo-relative path, hash] pairs.
export function snapshot(name, plan, inputs) {
  return {
    version: VERSION,
    target: name,
    versions: versions(),
    names: [...listFiles(abs('src')), ...listFiles(abs('utils'))].map(rel).sort(),
    dotenv: readdirSync(REPO).filter(isDotenv).sort().map(file => [file, hashFile(abs(file))]),
    env: envPairs(process.env),
    assets: [...(name === 'renderer' ? listFiles(abs('src/renderer')).filter(isAsset) : []), ...listFiles(abs('resources'))]
      .map(file => [rel(file), hashFile(file)]),
    publicDir: plan.publicDir ? listFiles(abs(plan.publicDir)).map(file => [rel(file), hashFile(file)]) : null,
    extras: plan.extras.map(file => [file, hashFile(abs(file))]),
    inputs,
  };
}

export function statOutputs(roots) {
  const outputs = {};
  for (const root of roots) {
    for (const file of walk(abs(root))) {
      const { size, mtimeMs } = statSync(file);
      outputs[rel(file)] = { size, mtimeMs };
    }
  }
  return outputs;
}

const emptyManifest = () => ({ version: VERSION, targets: {} });

export function loadManifest() {
  if (!existsSync(MANIFEST)) return emptyManifest();
  return parseManifest(readFileSync(MANIFEST, 'utf8')) ?? emptyManifest();
}

// Written through a rename, so a reader never sees a half-written manifest.
export function writeManifest(manifest) {
  mkdirSync(path.dirname(MANIFEST), { recursive: true });
  const tmp = `${MANIFEST}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(tmp, MANIFEST);
}

export function checkTarget(name, entry) {
  if (!entry) return decideFresh(null);
  const inputs = entry.inputs.map(file => [file, hashFile(abs(file))]);
  return decideFresh(entry, digestOf(snapshot(name, entry, inputs)), statOutputs(entry.outputRoots));
}

// Lists the source files behind every module of a build, once its graph is complete.
export function createRecorder() {
  const graph = new Set();
  let outDir = null;
  return {
    plugin: {
      name: 'build-inputs',
      enforce: 'pre',
      configResolved(config) {
        outDir = config.build.outDir;
      },
      buildEnd() {
        for (const id of [...this.getModuleIds(), ...this.getWatchFiles()]) {
          const file = trackable(id);
          if (file && existsSync(file)) graph.add(file);
        }
      },
    },
    files: () => [...graph].map(rel).sort(),
    outDir: () => outDir,
  };
}

// True when a file is gone or was written at or after `time`, so a build started then may have read something else.
export const touchedSince = (file, time) => (statSync(abs(file), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >= time;

// Problems that stop an e2e run on the current outputs. Empty when the outputs are usable.
export function buildProblems() {
  if (!existsSync(MANIFEST)) return mtimeProblems();
  const manifest = loadManifest();
  return TARGETS.flatMap(name => {
    const { fresh, reason } = checkTarget(name, manifest.targets[name]);
    return fresh ? [] : [`out/${name} is stale (${reason}); run node scripts/build-local.mjs`];
  });
}

// Without a manifest (a plain `npm run build`), outputs count as fresh when nothing under src/ or utils/ is newer.
const newerThan = (dir, time) => readdirSync(dir, { withFileTypes: true }).some(entry => {
  const file = path.join(dir, entry.name);
  return entry.isDirectory() ? newerThan(file, time) : statSync(file).mtimeMs > time;
});

function mtimeProblems() {
  const entry = abs('out/main/index.js');
  if (!existsSync(entry)) return ['out/main/index.js is missing; run npx electron-vite build first'];
  const builtAt = statSync(entry).mtimeMs;
  if (['src', 'utils'].some(dir => newerThan(abs(dir), builtAt))) {
    return ['out/ is older than src/ or utils/; run npx electron-vite build first'];
  }
  return [];
}
