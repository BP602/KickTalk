import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LANE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/test-lane.sh",
);

const until = async (predicate, what) => {
  for (let waited = 0; waited < 5000; waited += 10) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};
// Long enough for an unblocked command to have started, including one shared slot retry.
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

// Real flock and real processes. Each command writes <name>.start, then holds its lane until <name>.stop exists.
describe.skipIf(process.platform !== "linux")("scripts/test-lane.sh", () => {
  let dir;
  let children;
  const file = (name) => path.join(dir, name);
  const started = (name) => existsSync(file(`${name}.start`));
  const run = (args, env = {}) => {
    const child = spawn(LANE, args, {
      env: { ...process.env, KT_LANE: "", KT_LANE_DIR: file("lanes"), ...env },
      stdio: "ignore",
      detached: true,
    });
    children.push(child);
    return child;
  };
  const hold = (name, ...flags) =>
    run([
      ...flags,
      "bash",
      "-c",
      `touch "${file(name)}.start"; until [ -e "${file(name)}.stop" ]; do sleep 0.02; done`,
    ]);
  const release = async (name, child) => {
    const exit = once(child, "exit");
    writeFileSync(file(`${name}.stop`), "");
    await exit;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "test-lane-"));
    children = [];
  });
  afterEach(() => {
    for (const { pid } of children)
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps an exclusive command away from everything else", async () => {
    const first = hold("first");
    await until(() => started("first"), "the first command");
    const shared = hold("shared", "--shared");
    await settle();
    expect(started("shared")).toBe(false);
    await release("first", first);
    await until(() => started("shared"), "the shared command");
    const second = hold("second");
    await settle();
    expect(started("second")).toBe(false);
    await release("shared", shared);
    await until(() => started("second"), "the second exclusive command");
    await release("second", second);
  });

  it.skipIf(os.availableParallelism() < 4)(
    "overlaps shared commands but lets a waiting exclusive one go next",
    async () => {
      const a = hold("a", "--shared");
      const b = hold("b", "--shared");
      await until(
        () => started("a") && started("b"),
        "both shared commands to overlap",
      );
      const timing = hold("timing");
      await settle();
      const late = hold("late", "--shared");
      await settle();
      expect([started("timing"), started("late")]).toEqual([false, false]);
      await release("a", a);
      await release("b", b);
      await until(() => started("timing"), "the exclusive command");
      expect(started("late")).toBe(false);
      await release("timing", timing);
      await until(() => started("late"), "the late shared command");
      await release("late", late);
    },
  );

  it("frees the lane when the command is killed", async () => {
    const killed = hold("killed");
    await until(() => started("killed"), "the first command");
    process.kill(-killed.pid, "SIGKILL");
    const next = hold("next");
    await until(() => started("next"), "the next command");
    await release("next", next);
  });

  it("gives shared commands part of the CPU threads, and exclusive ones no limit", async () => {
    const share = async (threads, ...flags) => {
      const bin = mkdtempSync(path.join(dir, "bin-"));
      writeFileSync(path.join(bin, "nproc"), `#!/bin/sh\necho ${threads}\n`, { mode: 0o755 });
      const env = { PATH: `${bin}:${process.env.PATH}`, VITEST_MAX_WORKERS: "", KT_JOBS: "" };
      await once(run([...flags, "bash", "-c", `echo "$VITEST_MAX_WORKERS/$KT_JOBS" > "${bin}/share"`], env), "exit");
      return readFileSync(path.join(bin, "share"), "utf8").trim();
    };
    expect(await share(16, "--shared")).toBe("8/8");
    expect(await share(1, "--shared")).toBe("1/1");
    expect(await share(16)).toBe("/");
    const first = hold("first", "--shared");
    await until(() => started("first"), "the first shared command");
    expect(await share(32, "--shared")).toBe("4/4");
    expect(await share(4, "--shared")).toBe("2/2");
    await release("first", first);
  });

  it("passes on the exit code", async () => {
    expect(
      (await once(run(["--shared", "bash", "-c", "exit 7"]), "exit"))[0],
    ).toBe(7);
  });

  it("runs nested commands without waiting for itself, and refuses exclusive inside shared", async () => {
    expect((await once(run([LANE, "--shared", LANE, "true"]), "exit"))[0]).toBe(
      0,
    );
    expect((await once(run(["--shared", LANE, "true"]), "exit"))[0]).toBe(2);
  });
});
