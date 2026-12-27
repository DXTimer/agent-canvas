import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Builds a real executable and boots it.
 *
 * Every other test in this repository runs from source, where the worker is the
 * `.ts` file sitting next to its client and the path is always right. That is
 * why a release which could not start its own database shipped, and reached a
 * fleet host: the failure exists only in the compiled artifact, so only a test
 * that compiles can see it.
 *
 * Two things have to agree for the daemon to start, and they are declared in
 * different files. The build must pass the worker as its own entrypoint
 * (`release.ts`), because the bundler does not trace it from the `new Worker`
 * call site. And the runtime must ask for the compiled `.js` at the path the
 * bundler gave it beneath the entrypoints' common root (`db-client.ts`), not
 * the `.ts` it has on disk in dev. Getting either wrong is `ModuleNotFound`, at
 * boot, fatal — not a fallback to something slower.
 */

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A port the kernel just told us was free, rather than a guess.
 *
 * The first version of this test rolled a random port in 4100-4900, which
 * contains 4127 — the port a developer's own daemon is listening on. It would
 * then either fail to bind or, worse, health-check the wrong daemon and pass.
 */
async function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  return port;
}

function workspace() {
  // Build on the project filesystem, as the release build does. Bun 1.3.9
  // can emit a zero-filled runtime when compiling onto a separate /tmp tmpfs.
  const buildRoot = join(process.cwd(), ".tmp");
  mkdirSync(buildRoot, { recursive: true });
  const root = mkdtempSync(join(buildRoot, "agent-canvas-compile-"));
  roots.push(root);
  return root;
}

test("a compiled daemon can start its database worker", async () => {
  const root = workspace();
  const executable = join(root, "daemon");
  const build = Bun.spawnSync([
    "bun",
    "build",
    "--compile",
    "--outfile",
    executable,
    "packages/daemon/src/index.ts",
    "packages/daemon/src/db/worker/db-worker.ts",
  ]);
  expect(build.exitCode).toBe(0);

  const port = await freePort();
  const runtimeRoot = mkdtempSync(join(tmpdir(), "agent-canvas-runtime-"));
  roots.push(runtimeRoot);
  const dataDir = join(runtimeRoot, "data");
  const daemon = Bun.spawn([executable], {
    cwd: runtimeRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_ALLOWED_ROOTS: runtimeRoot,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const deadline = Date.now() + 45_000;
    let health: Response | undefined;
    while (Date.now() < deadline) {
      if (daemon.exitCode !== null) break;
      try {
        health = await fetch(`http://127.0.0.1:${port}/health`);
        if (health.ok) break;
      } catch {
        // Not listening yet.
      }
      await Bun.sleep(500);
    }

    if (!health?.ok) {
      // The failure this test exists for prints a resolution error naming the
      // path it could not find, which is the thing worth seeing.
      const stderr = await new Response(daemon.stderr).text();
      throw new Error(`compiled daemon never became healthy:\n${stderr.slice(-2_000)}`);
    }
    expect((await health.json()).ok).toBe(true);
  } finally {
    daemon.kill();
    await daemon.exited;
  }
}, 90_000);
