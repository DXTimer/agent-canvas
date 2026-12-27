import { expect, test } from "bun:test";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityCache } from "./capabilities-cache";
import { commandVersionAsync } from "./commands";

test("expired capability reads return stale synchronously and schedule exactly one refresh", async () => {
  let now = 0,
    synchronous = 0,
    asynchronous = 0,
    release!: (value: string[]) => void;
  const cache = createCapabilityCache({
    ttlMs: 60,
    now: () => now,
    probeSync: () => {
      synchronous++;
      return ["boot"];
    },
    probeAsync: () => {
      asynchronous++;
      return new Promise<string[]>((resolve) => {
        release = resolve;
      });
    },
  });
  const initial = cache.get();
  expect(initial).toEqual(["boot"]);
  now = 61;
  for (let i = 0; i < 1000; i++) expect(cache.get()).toBe(initial);
  expect(asynchronous).toBe(0);
  await Promise.resolve();
  expect(asynchronous).toBe(1);
  expect(synchronous).toBe(1);
  release(["fresh"]);
  await cache.settled();
  expect(cache.get()).toEqual(["fresh"]);
});

test("failed background refresh retains stale values and backs off for a full TTL", async () => {
  let now = 0,
    attempts = 0;
  const cache = createCapabilityCache({
    ttlMs: 60,
    now: () => now,
    probeSync: () => "boot",
    probeAsync: async () => {
      attempts++;
      throw new Error("unavailable");
    },
  });
  expect(cache.get()).toBe("boot");
  now = 60;
  expect(cache.get()).toBe("boot");
  await cache.settled();
  now = 61;
  expect(cache.get()).toBe("boot");
  await cache.settled();
  expect(attempts).toBe(1);
  now = 120;
  cache.get();
  await cache.settled();
  expect(attempts).toBe(2);
});

test("actual slow version subprocess leaves the event loop responsive and has a hard timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-capability-probe-"));
  try {
    const executable = join(root, "slow-cli");
    await writeFile(executable, "#!/bin/sh\nsleep 0.25\nprintf 'fixture-cli 1.0\\n'\n");
    await chmod(executable, 0o700);
    let completed = false;
    const version = commandVersionAsync("fixture-cli", [], {
      path: executable,
      timeoutMs: 2000,
    }).then((value) => {
      completed = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(completed).toBe(false);
    expect(await version).toBe("fixture-cli 1.0");
    const spinning = join(root, "spinning-cli");
    await writeFile(spinning, "#!/bin/sh\nwhile :; do :; done\n");
    await chmod(spinning, 0o700);
    const start = performance.now();
    expect(
      await commandVersionAsync("spinning-cli", [], { path: spinning, timeoutMs: 60 }),
    ).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1500);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
