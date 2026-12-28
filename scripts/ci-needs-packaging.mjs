#!/usr/bin/env node
// Decides whether CI has to build the installers: prints `package=true` or `package=false` for $GITHUB_OUTPUT.
//   node scripts/ci-needs-packaging.mjs <base commit> <head commit>
// Skips only when every file changed since the base is on the list below. An unknown file, an unknown base or a git
// error means yes. For pushes the base must be the last commit whose CI run passed, not the previous push: a newer push
// cancels a running one, whose changes would then never be packaged.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Neither built nor packaged; electron-builder.yml excludes each of them. PRIVACY.md is missing on purpose: the Windows
// installer shows it. So is scripts/, which the build configuration imports from.
const NOT_PACKAGED = [
  /^(docs|e2e|manual-tests|tests)\//,
  /^(AGENTS|README)\.md$/,
  /^(playwright|vitest)\.config\.mjs$/,
  /^eslint\.config\.js$/,
  /^(jsconfig|\.lsp)\.json$/,
  /^\.privacy-filter-reviewed-findings$/,
];

export const needsPackaging = files => files.some(file => !NOT_PACKAGED.some(pattern => pattern.test(file)));

function changedFiles(base, head) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  git('merge-base', '--is-ancestor', base, head);
  // Without rename detection both the old and the new path are listed.
  return git('diff', '--name-only', '--no-renames', '-z', base, head).split('\0').filter(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let needed = true;
  try {
    const files = changedFiles(process.argv[2], process.argv[3]);
    needed = needsPackaging(files);
    console.error(`${files.length} changed files since ${process.argv[2]}; packaging ${needed ? 'needed' : 'not needed'}`);
  } catch (error) {
    console.error(`packaging needed: cannot compare with "${process.argv[2] ?? ''}" (${error.message.split('\n')[0]})`);
  }
  console.log(`package=${needed}`);
}
