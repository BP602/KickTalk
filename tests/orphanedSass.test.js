import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stopOrphanedSass } from "../scripts/lib/orphaned-sass.mjs";

let dir;
const pids = [];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// `sleep` under a compiler's name.
const command = (name) => `exec -a "${path.join(dir, name)}" sleep 60`;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "orphaned-sass-"));
});
afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux")("stops only this repository's compilers whose build is gone", async () => {
  // Its own session, like a build started from a terminal; the shell exits and leaves the process behind.
  const leaveBehind = (name) => {
    const { stdout } = spawnSync("setsid", ["--wait", "bash", "-c", `(${command(name)}) >/dev/null 2>&1 & echo $!`], { encoding: "utf8" });
    pids.push(Number(stdout));
    return Number(stdout);
  };
  const orphan = leaveBehind("sass-embedded-linux-x64/dart-sass/src/dart");
  const other = leaveBehind("esbuild/bin/esbuild");
  const live = spawn("bash", ["-c", command("sass-embedded-linux-x64/dart-sass/src/dart")], { stdio: "ignore" }).pid;
  pids.push(live);
  await expect.poll(() => spawnSync("ps", ["-o", "args=", "-p", `${orphan},${live}`], { encoding: "utf8" }).stdout.match(/sass-embedded/g)?.length).toBe(2);

  expect(stopOrphanedSass(dir)).toEqual([orphan]);
  await expect.poll(() => alive(orphan)).toBe(false);
  expect([alive(other), alive(live)]).toEqual([true, true]);
});
