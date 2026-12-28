#!/usr/bin/env node
// Runs the tests affected by local changes: uncommitted ones, plus everything since --base <commit> when given.
//   npm run test:changed [-- --base main] [-- vitest options]
// `vitest --changed` follows imports only. Main-process services, telemetry and scripts are CommonJS that tests load
// with createRequire or start as a process, which it cannot see. So this also follows require() between those files and
// picks every test that names an affected file. Changes that can affect any test run the whole suite.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_ALL = /^(package(-lock)?\.json|vitest\.config\.mjs|\.env.*|tests\/support\/.*|scripts\/lib\/phosphor-imports\.mjs)$/;
const COMMONJS = /^(src\/(main|telemetry)|scripts)\/.*\.(cjs|js)$/;

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
const args = process.argv.slice(2);
const at = args.indexOf('--base');
const [base] = at < 0 ? [] : args.splice(at, 2).slice(1);
if (at >= 0 && !base) throw new Error('--base needs a commit');

const from = base ? execFileSync('git', ['merge-base', base, 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() : 'HEAD';
const changed = [
  ...git('diff', '--name-only', '--no-renames', '-z', from),
  ...git('ls-files', '--others', '--exclude-standard', '-z', 'src', 'utils', 'scripts', 'tests'),
];
if (!changed.length) {
  console.log('test-changed: no changes');
  process.exit(0);
}

const tracked = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', 'src', 'scripts', 'tests');
const text = new Map();
const names = (file, target) => {
  if (!text.has(file)) {
    try { text.set(file, readFileSync(path.join(ROOT, file), 'utf8')); } catch { text.set(file, ''); }
  }
  // By name rather than by path: a match too many only runs another test. require() may leave the extension out.
  const { name, base: basename } = path.parse(target);
  return text.get(file).includes(basename) || text.get(file).includes(`/${name}'`) || text.get(file).includes(`/${name}"`);
};

const affected = new Set(changed);
const commonjs = tracked.filter(file => COMMONJS.test(file));
// A Set visits members added while it is iterated, so this follows whole chains.
for (const target of affected) {
  if (!COMMONJS.test(target)) continue;
  for (const file of commonjs) if (names(file, target)) affected.add(file);
}
const unseen = [...affected].filter(file => COMMONJS.test(file) || /^scripts\//.test(file));
const tests = tracked.filter(file => /\.test\.jsx?$/.test(file) && unseen.some(target => names(file, target)));

// Nothing can be traced from a file that is gone (or was renamed): its importers name a path that no longer resolves.
const gone = git('diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', from).find(file => /^(src|utils|scripts)\//.test(file));
const all = gone ?? changed.find(file => RUN_ALL.test(file));
const vitest = path.join('node_modules', 'vitest', 'vitest.mjs');
const command = all ? ['run'] : ['related', '--run', '--passWithNoTests', ...new Set([...affected, ...tests])];
console.log(all ? `test-changed: ${all} changed, running every test` : `test-changed: ${changed.length} changed files, plus ${tests.length} tests found by name`);
const { status, signal } = spawnSync(process.execPath, [vitest, ...command, ...args], { cwd: ROOT, stdio: 'inherit' });
process.exitCode = status ?? (signal ? 1 : 0);
