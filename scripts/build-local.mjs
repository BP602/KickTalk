#!/usr/bin/env node
// Rebuilds only the electron-vite targets whose inputs changed since their last completed build, and nothing when none
// changed. `npm run build` stays a full, unconditional build; --force rebuilds every target.
import { readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  REPO, TARGETS, abs, checkTarget, createRecorder, digestOf, hashFile, loadManifest, planTargets, rel, snapshot,
  statOutputs, touchedSince, writeManifest,
} from './lib/build-inputs.mjs';

const { values: options } = parseArgs({ options: { force: { type: 'boolean', default: false } } });

// Read by the electron-vite config, which otherwise removes the manifest on every load.
process.env.KT_BUILD_LOCAL = '1';
process.env.NODE_ENV = 'production';
process.chdir(REPO);

const LOCK = path.join(REPO, '.scratch', 'build', 'build.lock');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

let held = false;
function release() {
  if (!held) return;
  rmSync(LOCK, { force: true });
  held = false;
}

// One build at a time. A second run waits, then finds the first run's outputs fresh. A lock left by a dead process is
// taken over.
async function acquire() {
  mkdirSync(path.dirname(LOCK), { recursive: true });
  for (;;) {
    try {
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      held = true;
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let text;
    try {
      text = readFileSync(LOCK, 'utf8').trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue;
    }
    const owner = Number(text);
    if (text === '' || (Number.isInteger(owner) && alive(owner))) await sleep(250);
    else rmSync(LOCK, { force: true });
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    release();
    process.exit(128 + os.constants.signals[signal]);
  });
}

function setEntry(name, entry) {
  const manifest = loadManifest();
  if (entry) manifest.targets[name] = entry;
  else delete manifest.targets[name];
  writeManifest(manifest);
}

// Everything the target's output depends on beyond the source graph vite records. Config dependencies come from
// electron-vite, so a new import in the config is covered without listing it here.
function targetPlan(viteConfig, configFile, configDeps, root) {
  const copies = (viteConfig.plugins ?? []).flat().flatMap(plugin => plugin?.copies ?? []);
  const input = viteConfig.build?.rollupOptions?.input;
  const inputs = typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
  const extras = [
    configFile,
    ...configDeps.filter(file => !file.includes('node_modules')),
    'package.json',
    'package-lock.json',
    ...inputs,
    ...copies.map(copy => copy.from),
  ].filter(Boolean).map(file => rel(path.resolve(file)));
  const publicDir = viteConfig.publicDir ?? 'public';
  return {
    extras: [...new Set(extras)].sort(),
    publicDir: publicDir === false ? null : rel(path.resolve(root, publicDir)),
    copyRoots: [...new Set(copies.map(copy => rel(path.dirname(copy.to))))],
  };
}

async function buildTarget(name, viteConfig, configFile, configDeps, viteBuild) {
  const root = viteConfig.root ? path.resolve(viteConfig.root) : REPO;
  const plan = targetPlan(viteConfig, configFile, configDeps, root);
  // Dropped before the build, so a failed or interrupted build is never reused.
  setEntry(name, null);
  const before = JSON.stringify(snapshot(name, plan, []));
  const startedAt = Date.now();
  const recorder = createRecorder();
  await viteBuild({
    ...viteConfig,
    build: { ...viteConfig.build, watch: null },
    plugins: [recorder.plugin, ...(viteConfig.plugins ?? [])],
  });
  const files = recorder.files();
  const inputs = files.map(file => [file, hashFile(abs(file))]);
  // Nothing vite read may have been written since the build started, and the rest of the state must not have moved.
  const verified = !files.some(file => touchedSince(file, startedAt))
    && JSON.stringify(snapshot(name, plan, [])) === before;
  if (!verified) {
    console.warn(`[build-local] ${name}: inputs changed during the build; not recorded for reuse`);
    return;
  }
  // electron-vite fills in build.outDir (out/<target>) itself, so the real root is only known once vite has resolved it.
  const outputRoots = [...new Set([recorder.outDir(), ...plan.copyRoots].map(dir => rel(path.resolve(dir))))];
  setEntry(name, {
    digest: digestOf(snapshot(name, plan, inputs)),
    inputs: files,
    extras: plan.extras,
    publicDir: plan.publicDir,
    outputRoots,
    outputs: statOutputs(outputRoots),
  });
}

async function run() {
  const manifest = loadManifest();
  const checks = Object.fromEntries(TARGETS.map(name => [name, checkTarget(name, manifest.targets[name])]));
  const fresh = Object.fromEntries(TARGETS.map(name => [name, checks[name].fresh]));
  const stale = planTargets(fresh, options.force);
  for (const name of TARGETS) {
    const state = stale.includes(name) ? `rebuild (${options.force ? 'forced' : checks[name].reason})` : 'up to date, reused';
    console.log(`[build-local] ${name}: ${state}`);
  }
  if (!stale.length) return;

  // Mirrors electron-vite's own build() step by step, so each target's output matches a full `npm run build`.
  const { resolveConfig } = await import('electron-vite');
  const { build: viteBuild } = await import('vite');
  process.env.NODE_ENV_ELECTRON_VITE = 'production';
  const resolved = await resolveConfig({
    root: REPO,
    logLevel: 'info',
    clearScreen: false,
    build: { sourcemap: undefined, outDir: undefined },
  }, 'build', 'production');
  if (!resolved.config) throw new Error('electron-vite found no config to build');
  for (const name of stale) {
    await buildTarget(name, resolved.config[name], resolved.configFile, resolved.configFileDependencies, viteBuild);
  }
}

await acquire();
try {
  await run();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  release();
}
// A failed build can leave work behind that keeps the process alive. electron-vite's own command exits explicitly too.
process.exit();
