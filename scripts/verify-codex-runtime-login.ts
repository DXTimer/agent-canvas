import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeCodex } from "../packages/daemon/src/codex-runtime/probe";
import { CodexRuntimeService } from "../packages/daemon/src/codex-runtime/service";

const args = process.argv.slice(2);
if (!args.includes("--executable") || !args.includes("--output"))
  throw new Error(
    "Use --executable PATH --output evidence.json. This starts and cancels real browser and device-code login flows in an empty isolated Codex home. It does not complete authorization or change your credentials.",
  );
const runtime = await probeCodex(resolve(args[args.indexOf("--executable") + 1]!), "external");
if (!runtime.usable) throw new Error("Codex compatibility check failed.");
const root = await mkdtemp(join(tmpdir(), "canvas-codex-login-acceptance-"));
const home = join(root, "home");
await mkdir(home);
const db = new Database(":memory:");
db.exec("CREATE TABLE codex_runtime_state(host_id TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
const service = new CodexRuntimeService({
  db,
  hostId: "acceptance",
  directory: join(root, "runtime"),
  discover: async () => [runtime],
  authEnvironment: () => ({
    PATH: process.env.PATH,
    HOME: root,
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: home,
  }),
  refreshSessions: async () => [],
});
const checks: Record<
  string,
  { started: boolean; cancelled?: boolean; actionableFailure?: boolean }
> = {};
try {
  await service.start(false);
  if (service.state().account !== "signed_out")
    throw new Error("Login acceptance must use an empty, signed-out home.");
  for (const deviceCode of [false, true]) {
    const action = service.act({ action: "login", deviceCode });
    const end = Date.now() + 45000;
    for (;;) {
      const job = service.state().jobs.find((item) => item.id === action.jobId)!;
      if (job.login) {
        if (
          !job.login.url.startsWith("https://auth.openai.com/") ||
          !!job.login.code !== deviceCode
        )
          throw new Error("Real login did not provide the expected browser/device contract.");
        service.act({ action: "cancel", jobId: job.id });
        // Wait for the owned login process to close before starting the next flow.
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (service.state().jobs.find((item) => item.id === job.id)?.login)
          throw new Error("Cancellation retained a login URL or code.");
        checks[deviceCode ? "deviceCode" : "browser"] = { started: true, cancelled: true };
        break;
      }
      if (job.state === "failed") {
        if (!job.error?.includes("device-code login"))
          throw new Error("Unsupported native login lacked actionable guidance.");
        checks[deviceCode ? "deviceCode" : "browser"] = { started: false, actionableFailure: true };
        break;
      }
      if (Date.now() > end) throw new Error("The real login flow did not report a result.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const evidence = {
    schema: 1,
    harness: "actual-codex-app-server",
    version: runtime.version,
    platform: process.platform,
    arch: process.arch,
    passedAt: new Date().toISOString(),
    checks,
    authorizationCompleted: false,
    existingCredentialsChanged: false,
  };
  await writeFile(
    resolve(args[args.indexOf("--output") + 1]!),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify({ version: runtime.version, checks }));
} finally {
  await service.shutdown();
  db.close();
  await rm(root, { recursive: true, force: true });
}
