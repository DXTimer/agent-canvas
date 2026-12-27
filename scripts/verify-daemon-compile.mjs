import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { writeCompiledDaemonEntry } from "./claude-sdk-compiled-entry.mjs";

const port = process.env.AGENT_CANVAS_VERIFY_DAEMON_COMPILE_PORT ?? "5147";
const outDir = resolve(".tmp/verify-daemon-compile");
const executable = `${outDir}/agent-canvas-daemon`;
const baseUrl = `http://127.0.0.1:${port}`;
// Compiled cold starts can exceed 12 seconds on a busy desktop. This checks
// packaging and health, not a startup-performance SLO; retain a bounded wait.
const healthTimeoutMs = Number(
  process.env.AGENT_CANVAS_VERIFY_DAEMON_COMPILE_HEALTH_TIMEOUT_MS ?? 60_000,
);
if (!Number.isSafeInteger(healthTimeoutMs) || healthTimeoutMs < 1000 || healthTimeoutMs > 300_000)
  throw new Error(
    "Compiled daemon health timeout must be an integer from 1000 to 300000 milliseconds.",
  );

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), "canvas-compiled-search-")));
const workspace = join(isolatedRoot, "workspace");
const dataDir = join(isolatedRoot, "data");
for (const directory of ["src", ".git", "node_modules", "ignored"])
  mkdirSync(`${workspace}/${directory}`, { recursive: true });
writeFileSync(`${workspace}/src/bundled-search-proof.ts`, "export const bundled = true;\n");
writeFileSync(`${workspace}/.hidden-proof`, "hidden files remain searchable\n");
writeFileSync(`${workspace}/.git/config`, "git internals must remain excluded\n");
writeFileSync(`${workspace}/node_modules/excluded-proof.ts`, "dependency internals\n");
writeFileSync(`${workspace}/ignored/excluded-proof.ts`, "ignored files\n");
writeFileSync(`${workspace}/.ignore`, "ignored/\n");
const compiledDaemonEntry = writeCompiledDaemonEntry({
  root: resolve("."),
  directory: `${outDir}/build`,
});

const build = spawn(
  "bun",
  [
    "build",
    "--compile",
    "--target=bun",
    "--root",
    resolve("packages/daemon/src"),
    "--outfile",
    executable,
    compiledDaemonEntry,
    resolve("packages/daemon/src/db/worker/db-worker.ts"),
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let buildOutput = "";
build.stdout.on("data", (chunk) => {
  buildOutput += chunk.toString();
});
build.stderr.on("data", (chunk) => {
  buildOutput += chunk.toString();
});

const [buildCode] = await once(build, "exit");
if (buildCode !== 0) throw new Error(`Compiled daemon build failed.\n${buildOutput}`);

const daemon = spawn(executable, {
  // Prove the shipped binary works away from the checkout, without a system rg.
  cwd: workspace,
  env: {
    ...process.env,
    PATH: "",
    AGENT_CANVAS_RIPGREP_EXECUTABLE: "",
    AGENT_CANVAS_DAEMON_PORT: port,
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let daemonOutput = "";
daemon.stdout.on("data", (chunk) => {
  daemonOutput += chunk.toString();
});
daemon.stderr.on("data", (chunk) => {
  daemonOutput += chunk.toString();
});

async function waitForHealth() {
  const startedAt = Date.now();
  const deadline = startedAt + healthTimeoutMs;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null || daemon.signalCode !== null)
      throw new Error(`Compiled daemon exited before becoming healthy.\n${daemonOutput}`);
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, deadline - Date.now()))),
      });
      if (response.ok) return { health: await response.json(), startupMs: Date.now() - startedAt };
    } catch {
      /* The server may still be starting. */
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(`Compiled daemon did not become healthy.\n${daemonOutput}`);
}

try {
  const { health, startupMs } = await waitForHealth();
  const contextsResponse = await fetch(`${baseUrl}/api/contexts?scope=local`);
  if (!contextsResponse.ok) throw new Error("Compiled daemon workspace discovery failed.");
  const contexts = await contextsResponse.json();
  const context = contexts.find((item) => item.path === workspace);
  if (!context) throw new Error("Compiled daemon did not discover the isolated workspace.");
  const query = new URLSearchParams({ contextId: context.id, query: "" });
  const response = await fetch(
    `${baseUrl}/api/conversation/drafts/${crypto.randomUUID()}/paths?${query}`,
  );
  if (!response.ok)
    throw new Error(`Bundled ripgrep search failed: ${response.status} ${await response.text()}`);
  const { contexts: matches } = await response.json();
  const paths = matches.map((item) => item.path);
  for (const path of ["src/", "src/bundled-search-proof.ts", ".hidden-proof"])
    if (!paths.includes(path)) throw new Error(`Bundled search missed ${path}.`);
  if (paths.some((path) => /^(?:\.git|node_modules|ignored)\//.test(path)))
    throw new Error("Bundled search included ignored or internal files.");
  query.set("query", "NO_MATCH_EXPECTED");
  const emptyResponse = await fetch(
    `${baseUrl}/api/conversation/drafts/${crypto.randomUUID()}/paths?${query}`,
  );
  if (!emptyResponse.ok || (await emptyResponse.json()).contexts.length)
    throw new Error("Bundled search did not return a successful empty result.");
  console.log(
    JSON.stringify(
      {
        ok: true,
        executable,
        startupMs,
        healthTimeoutMs,
        daemonVersion: health.daemonVersion,
        release: health.release,
        ripgrep: {
          boundary: "actual compiled daemon HTTP workspace search",
          systemPath: "empty",
          workingDirectory: "isolated workspace without source or node_modules",
          paths,
          emptyQueryResult: true,
        },
      },
      null,
      2,
    ),
  );
} finally {
  daemon.kill("SIGTERM");
  await Promise.race([once(daemon, "exit"), new Promise((resolve) => setTimeout(resolve, 1000))]);
  rmSync(isolatedRoot, { recursive: true, force: true });
}
