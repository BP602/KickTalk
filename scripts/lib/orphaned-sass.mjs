import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

// Parent and session from /proc/<pid>/stat. The process name before them may contain spaces and brackets.
const statOf = pid => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const [, parent, , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { parent, session };
};

// Stops Sass compilers from this `node_modules` folder whose build is gone (Linux only). The caller passes the folder,
// because electron-vite bundles this file into the config and import.meta then points elsewhere. One killed just after it started its
// compiler leaves it waiting forever, and cannot clean up itself. A live compiler runs in its parent's session; one left
// behind has been handed to another process, outside it.
export function stopOrphanedSass(nodeModules) {
  if (process.platform !== 'linux') return [];
  const compiler = path.join(realpathSync(nodeModules), 'sass-embedded-');
  const stopped = [];
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith(compiler)) continue;
      const { parent, session } = statOf(pid);
      if (statOf(parent).session === session) continue;
      process.kill(Number(pid));
      stopped.push(Number(pid));
    } catch {
      // It ended meanwhile, or belongs to another user.
    }
  }
  return stopped;
}
