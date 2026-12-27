import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { runAutomationPrecheck } from "./precheck";

test("real shell prechecks preserve run, skip and failure exit codes", async () => {
  expect((await runAutomationPrecheck("printf ready", tmpdir())).stdout).toBe("ready");
  expect((await runAutomationPrecheck("exit 1", tmpdir())).exitCode).toBe(1);
  expect((await runAutomationPrecheck("exit 3", tmpdir())).exitCode).toBe(3);
});
test("verbose prechecks retain bounded output without changing the command result", async () => {
  const result = await runAutomationPrecheck(
    "head -c 100000 /dev/zero | tr '\\000' x; printf done >&2",
    tmpdir(),
  );
  expect(result.exitCode).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(Buffer.byteLength(result.stdout + result.stderr)).toBe(64 * 1024);
});

test("a SIGKILLed daemon leaves no orphaned precheck shell or descendants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "automation-precheck-crash-"));
  const marker = join(directory, "pids");
  const module = new URL("./precheck.ts", import.meta.url).pathname;
  const command = `sleep 30 & child=$!; echo "$$ $child" > '${marker}'; wait`;
  const parent = spawn(
    process.execPath,
    [
      "--no-env-file",
      "-e",
      `import {runAutomationPrecheck} from ${JSON.stringify(module)}; await runAutomationPrecheck(${JSON.stringify(command)},${JSON.stringify(directory)});`,
    ],
    { stdio: "ignore" },
  );
  let pids: number[] = [];
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        pids = (await readFile(marker, "utf8")).trim().split(/\s+/u).map(Number);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(pids).toHaveLength(2);
    parent.kill("SIGKILL");
    for (let attempt = 0; attempt < 100; attempt++) {
      const alive = pids.some((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      if (!alive) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    parent.kill("SIGKILL");
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* Already reaped. */
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
});
test("timeout and daemon interruption stop a real command", async () => {
  expect((await runAutomationPrecheck("sleep 10", tmpdir(), 1)).timedOut).toBe(true);
  const controller = new AbortController();
  const result = runAutomationPrecheck("sleep 10", tmpdir(), 30, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await expect(result).rejects.toThrow();
});
