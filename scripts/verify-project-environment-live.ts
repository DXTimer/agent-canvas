/** Actual standalone delivery and isolated daemon/control startup; no deployment. */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { developmentEnvironment } from "./development-environment";

if (!process.argv.includes("--live")) throw new Error("Explicit --live required.");
const root = resolve(import.meta.dir, "..");
const cli = process.env.AGENT_CANVAS_ACCEPTANCE_CLI ?? join(root, "dist/agent-canvas");
const bootstrap = [
  "INFISICAL_CLIENT_ID",
  "INFISICAL_CLIENT_SECRET",
  "INFISICAL_TOKEN",
  "INFISICAL_ACCESS_TOKEN",
  "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
];
const localFile = join(root, ".agent-canvas/local/development.env");
const localText = await readFile(localFile, "utf8").catch((error) => {
  if (error.code === "ENOENT") return "";
  throw error;
});
const expected = parseEnv(localText);
const evidence: Record<string, unknown> = { cli, startedAt: new Date().toISOString() };
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function command(args: string[], input?: string) {
  const child = Bun.spawn([cli, ...args], {
    cwd: root,
    env: {
      ...process.env,
      ...Object.fromEntries(bootstrap.map((key) => [key, "acceptance-bootstrap-canary"])),
      AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:1",
      ACCEPTANCE_DEVELOPMENT_ONLY: "must-not-reach-production",
    },
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  check(
    code === 0,
    `Standalone ${args.slice(0, 3).join(" ")} failed (exit ${code}; output suppressed).`,
  );
  check(
    !`${stdout}${stderr}`.includes("acceptance-bootstrap-canary"),
    "Bootstrap appeared in command output.",
  );
  return stdout;
}
const childCheck = `
const expected = JSON.parse(await new Response(Bun.stdin.stream()).text());
const passed = Object.entries(expected.values).every(([key, value]) => process.env[key] === value)
  && expected.absent.every((key) => process.env[key] === undefined);
console.log(JSON.stringify({passed}));
process.exit(passed ? 0 : 1);
`;
async function delivery(
  name: string,
  values: Record<string, string | undefined>,
  absent: string[],
) {
  const output = await command(
    [
      "env",
      "run",
      name,
      "--target",
      "app",
      "--",
      process.execPath,
      "--no-env-file",
      "-e",
      childCheck,
    ],
    JSON.stringify({ values, absent }),
  );
  check(JSON.parse(output).passed, `${name} child environment differed.`);
}

const inspection = JSON.parse(await command(["env", "inspect", "development"]));
check(inspection.name === "development", "Wrong inspected environment.");
await command(["env", "render", "development", "--target", "app"]);
const outputFile = join(root, ".env");
const generated = parseEnv(await readFile(outputFile, "utf8"));
check(
  Object.entries(expected).every(([key, value]) => generated[key] === value),
  "Local values changed during rendering.",
);
check(((await stat(outputFile)).mode & 0o777) === 0o600, "Generated output is not owner-only.");
check(
  !bootstrap.some((key) => Object.hasOwn(generated, key)),
  "Generated file contains bootstrap variables.",
);
await delivery("development", expected, bootstrap);
await delivery("production", { NODE_ENV: "production" }, [
  ...bootstrap,
  ...Object.keys(expected),
  "ACCEPTANCE_DEVELOPMENT_ONLY",
]);
evidence.standalone = {
  inspect: true,
  render: true,
  developmentRun: true,
  productionRun: true,
  localKeys: Object.keys(expected),
  mode: "0600",
};
// This repository currently has no application secret references. These checks
// establish delivery/isolation, not fresh Infisical production authentication.

async function unusedPort(): Promise<number> {
  const server = createServer();
  return new Promise((yes, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      check(address && typeof address !== "string", "No test listener address.");
      server.close((error) => (error ? no(error) : yes(address.port)));
    });
  });
}
async function reachable(url: string) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
}
const dataDir = await mkdtemp(join(tmpdir(), "ac-project-environment-live-"));
const daemonPort = await unusedPort();
let controlPort = await unusedPort();
while (controlPort === daemonPort) controlPort = await unusedPort();
const daemonUrl = `http://127.0.0.1:${daemonPort}/health`;
const controlUrl = `http://127.0.0.1:${controlPort}`;
let supervisor: ReturnType<typeof spawn> | undefined;
let log = "";
try {
  const isolated = {
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_CONTROL_PORT: String(controlPort),
    AGENT_CANVAS_ALLOWED_ROOTS: root,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: controlUrl,
  };
  const env = { ...process.env, ...isolated };
  const prepared = await developmentEnvironment(root, env);
  check(
    Object.entries(isolated).every(([key, value]) => prepared[key] === value),
    "Local overrides would defeat acceptance isolation; not starting.",
  );
  supervisor = spawn(process.execPath, ["--no-env-file", "scripts/dev.mjs"], {
    cwd: root,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  supervisor.on("error", () => {
    log += "[spawn failed]";
  });
  for (const stream of [supervisor.stdout, supervisor.stderr]) {
    stream?.on("data", (chunk) => {
      log = (log + String(chunk)).slice(-128_000);
    });
  }
  const deadline = Date.now() + 40_000;
  let ready = false;
  while (Date.now() < deadline) {
    check(
      supervisor.exitCode === null && supervisor.signalCode === null,
      "Development supervisor exited before readiness; logs suppressed.",
    );
    if (
      (await reachable(daemonUrl)) &&
      (await reachable(`${controlUrl}/@vite/client`)) &&
      (await reachable(`${controlUrl}/health`))
    ) {
      ready = true;
      break;
    }
    await Bun.sleep(200);
  }
  check(ready, "Isolated daemon/control readiness timed out; logs suppressed.");
  const accessResponse = await fetch(`http://127.0.0.1:${daemonPort}/api/secrets/access`, {
    signal: AbortSignal.timeout(5000),
  });
  check(accessResponse.ok, "Compiled daemon fleet-access route is unavailable.");
  const access = await accessResponse.json();
  check(
    access.authorizationBoundary === "project" && Array.isArray(access.hosts),
    "Unexpected fleet-access status contract.",
  );
  const accessText = JSON.stringify(access);
  check(
    !/clientSecret|clientId|accessToken/.test(accessText),
    "Fleet-access status exposed credential fields.",
  );
  const referencesResponse = await fetch(
    `http://127.0.0.1:${daemonPort}/api/secrets/access/references`,
  );
  check(
    referencesResponse.ok && referencesResponse.headers.get("cache-control") === "no-store",
    "Compiled reference discovery route is unavailable or cacheable.",
  );
  const references = await referencesResponse.json();
  check(
    Array.isArray(references) &&
      references.every((ref) =>
        Object.keys(ref).every((key) =>
          ["connection", "projectId", "environment", "path", "key"].includes(key),
        ),
      ),
    "Reference discovery exposed non-reference fields.",
  );
  const environmentsUrl = `http://127.0.0.1:${daemonPort}/api/project-environments`;
  const environmentsResponse = await fetch(`${environmentsUrl}?projectId=acceptance-absent`);
  check(
    environmentsResponse.ok && Array.isArray(await environmentsResponse.json()),
    "Compiled project-environment actions are unavailable.",
  );
  const preflight = await fetch(`${environmentsUrl}/checkout`, {
    method: "OPTIONS",
    headers: {
      origin: controlUrl,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
  check(
    preflight.ok &&
      preflight.headers.get("access-control-allow-origin") === controlUrl &&
      preflight.headers.get("access-control-allow-methods")?.includes("PUT"),
    "Specification saves lack protected cross-origin preflight.",
  );
  const retired = await fetch(`http://127.0.0.1:${daemonPort}/api/secrets/transfer`, {
    method: "POST",
    headers: { origin: controlUrl, "content-type": "application/json" },
    body: "{}",
  });
  check(retired.status === 404, "Retired secret-file transfer still exposes a route.");
  evidence.startup = {
    daemonHealth: true,
    viteClient: true,
    proxiedHealth: true,
    isolatedData: true,
    redactedFleetAccessRoute: true,
    checkoutEnvironmentRoutes: true,
    protectedSpecificationPreflight: true,
    retiredFileTransferNotFound: true,
  };
} finally {
  if (supervisor?.pid) {
    const groupSignal = (signal: NodeJS.Signals) => {
      try {
        process.kill(-supervisor!.pid!, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    groupSignal("SIGTERM");
    const deadline = Date.now() + 8_000;
    while (
      Date.now() < deadline &&
      ((await reachable(daemonUrl)) || (await reachable(`${controlUrl}/@vite/client`)))
    )
      await Bun.sleep(200);
    groupSignal("SIGKILL");
    check(
      !(await reachable(daemonUrl)) && !(await reachable(`${controlUrl}/@vite/client`)),
      "Acceptance children still listening; retaining isolated data.",
    );
  }
  await rm(dataDir, { recursive: true, force: true });
}
evidence.cleanup = { childrenStopped: true, isolatedDataRemoved: true };
console.log(JSON.stringify(evidence, null, 2));
