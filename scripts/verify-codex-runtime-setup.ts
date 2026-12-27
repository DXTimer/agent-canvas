import { Database } from "bun:sqlite";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexRuntimeService } from "../packages/daemon/src/codex-runtime/service";
import {
  verifyCodexManifest,
  readCodexManifest,
} from "../packages/daemon/src/codex-runtime/releases";
import { commandPath } from "../packages/daemon/src/system/commands";
import { sha256File } from "../packages/daemon/src/codex-runtime/probe";
import { createCodexAppServerProvider } from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider";
import type {
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";

const args = process.argv.slice(2);
if (!args.includes("--output"))
  throw new Error(
    "Use --output evidence.json [--manifest SIGNED-RECOMMENDATION.json]. By default this reads the published signed feed, downloads the official promoted package and runs real account discovery.",
  );
const manifest = args.includes("--manifest")
  ? verifyCodexManifest(
      JSON.parse(await readFile(resolve(args[args.indexOf("--manifest") + 1]!), "utf8")),
    )
  : await readCodexManifest();
const root = await mkdtemp(join(tmpdir(), "canvas-codex-setup-acceptance-"));
const home = join(root, "home");
await mkdir(home);
await copyFile(
  join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  join(home, "auth.json"),
);
const db = new Database(join(root, "daemon.sqlite"));
db.exec("CREATE TABLE codex_runtime_state(host_id TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
let available = 0;
let provider: ReturnType<typeof createCodexAppServerProvider> | undefined;
let binding: ProviderSessionBinding | undefined;
const at = () => new Date().toISOString();
const session: SessionRecord = {
  id: "runtime-upgrade-acceptance",
  hostId: "acceptance",
  contextId: "workspace",
  runtimeAdapter: "codex-cli",
  status: "created",
  title: "Runtime upgrade acceptance",
  prompt: "Reply with exactly: runtime-upgrade-ok. Do not use tools.",
  createdAt: at(),
  updatedAt: at(),
};
const events: RuntimeEvent[] = [];
const workspace = join(root, "workspace");
await mkdir(workspace);
const context = {
  id: "workspace",
  hostId: "acceptance",
  path: workspace,
  type: "repo_worktree" as const,
  label: "Acceptance workspace",
  createdAt: at(),
  lastUsedAt: at(),
};
let refreshed = false;
const service = new CodexRuntimeService({
  db,
  hostId: "acceptance",
  directory: join(root, "runtime"),
  authEnvironment: () => ({ ...process.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home }),
  manifest: async () => manifest,
  available: () => {
    available++;
  },
  refreshSessions: async () => {
    if (!provider || !binding) throw new Error("No owned acceptance process.");
    await provider.assertRuntimeRefreshable(binding);
    await provider.stopSession(binding);
    binding = provider.resumeSession({ session, context });
    await provider.discoverCatalog(binding);
    await provider.assertRuntimeRefreshable(binding);
    refreshed = true;
    return [];
  },
});
try {
  await service.start(false);
  const external = service.state().installations.filter((item) => item.source === "external");
  const initial = service.selected();
  const instance: ProviderInstanceRecord = {
    id: "codex-app-server",
    hostId: "acceptance",
    kind: "codex-cli",
    transport: "codex-app-server",
    label: "Real upgrade acceptance",
    enabled: true,
    config: {
      codexHome: home,
      approvalPolicy: "never",
      sandbox: "read-only",
      launchArgs: `--strict-config -c project_doc_max_bytes=0 -c 'developer_instructions=""'`,
    },
    createdAt: at(),
    updatedAt: at(),
  };
  provider = createCodexAppServerProvider({
    instance,
    lookupSession: () => session,
    updateAdapterSessionId: (_id, id) => {
      session.adapterSessionId = id;
    },
  });
  provider.onEvent((event) => events.push(event));
  binding = provider.startSession({
    session,
    context,
    request: { runtimeAdapter: "codex-cli", prompt: session.prompt },
  });
  const turnDeadline = Date.now() + 120000;
  while (!events.some((event) => event.type === "turn_finished")) {
    if (Date.now() > turnDeadline || events.some((event) => event.type === "error" && event.fatal))
      throw new Error("The original real Codex process did not complete its acceptance turn.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const nativeId = session.adapterSessionId;
  const turnsBefore = await provider.readNativeTurnIds(binding);
  const action = service.act({ action: "setup" });
  const deadline = Date.now() + 12 * 60000;
  let previousStage = "";
  while (true) {
    const job = service.state().jobs.find((item) => item.id === action.jobId)!;
    if (job.stage !== previousStage) {
      console.log(job.stage);
      previousStage = job.stage;
    }
    if (job.state === "failed" || job.state === "cancelled")
      throw new Error(job.error ?? job.stage);
    if (
      job.state === "completed" &&
      !service.state().jobs.some((item) => item.state === "queued" || item.state === "running")
    )
      break;
    if (Date.now() > deadline) throw new Error("Managed setup timed out.");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const selected = service.selected();
  if (
    !refreshed ||
    session.adapterSessionId !== nativeId ||
    JSON.stringify(await provider.readNativeTurnIds(binding)) !== JSON.stringify(turnsBefore) ||
    events.filter((event) => event.type === "turn_started").length !== 1 ||
    binding.runtimePayload?.codexRuntime?.generation !== selected?.generation
  )
    throw new Error(
      "The runtime update did not safely resume the same native thread on the selected generation.",
    );
  if (
    !selected ||
    selected.source !== "managed" ||
    commandPath("codex") !== selected.executable ||
    service.state().account !== "signed_in"
  )
    throw new Error("The installed runtime was not immediately selected and authenticated.");
  for (const runtime of external)
    if ((await sha256File(runtime.executable)) !== runtime.fingerprint)
      throw new Error("Setup changed an external CLI.");
  if (
    !service.acceptsConductorRuntime(selected.executable, selected.version) ||
    service.acceptsConductorRuntime(selected.executable, "0.999.0") ||
    service.acceptsConductorRuntime("/unrelated/codex", selected.version)
  )
    throw new Error("Conductor promotion did not stay scoped to the exact signed managed binary.");
  const state = service.state();
  // Only the isolated acceptance home's credentials change. The owned chat
  // retains its existing credentials and native thread throughout this check.
  await rm(join(home, "auth.json"));
  await service.discover();
  if (service.state().account !== "signed_out")
    throw new Error("The isolated real runtime did not report missing authentication.");
  await copyFile(
    join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
    join(home, "auth.json"),
  );
  service.act({ action: "configure", automaticUpdates: false });
  const accountCheck = service.act({ action: "check" });
  const accountDeadline = Date.now() + 30000;
  while (true) {
    const job = service.state().jobs.find((item) => item.id === accountCheck.jobId)!;
    if (job.state === "completed") break;
    if (job.state === "failed" || job.state === "cancelled" || Date.now() > accountDeadline)
      throw new Error("The managed real-runtime account check failed.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (
    service.state().account !== "signed_in" ||
    service.selected()?.generation !== selected.generation
  )
    throw new Error("Check now did not rediscover authentication without installing an update.");
  service.act({ action: "configure", automaticUpdates: state.settings.automaticUpdates });
  const restarted = new CodexRuntimeService({
    db,
    hostId: "acceptance",
    directory: join(root, "runtime"),
    register: false,
    authEnvironment: () => ({ ...process.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home }),
    refreshSessions: async () => [],
  });
  await restarted.start(false);
  if (restarted.selected()?.fingerprint !== selected.fingerprint)
    throw new Error("Runtime selection did not survive daemon restart.");
  if (!restarted.acceptsConductorRuntime(selected.executable, selected.version))
    throw new Error("Signed conductor acceptance did not survive daemon restart.");
  restarted.stop();
  const evidence = {
    schema: 1,
    harness: "actual-codex-app-server",
    passedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    initialSource: initial?.source,
    initialVersion: initial?.version,
    selectedSource: selected.source,
    version: selected.version,
    executableSha256: selected.fingerprint,
    checks: {
      signedRecommendation: true,
      publishedRecommendationFeed: !args.includes("--manifest"),
      officialArtifactDownload: true,
      immutableInstallation: true,
      isolatedHandshake: true,
      accountReuse: true,
      accountRediscoveredWithoutUpdate: true,
      immediateCommandSelection: true,
      restartSelection: true,
      externalCliUnchanged: true,
      automaticUpdatesEnabled: state.settings.automaticUpdates,
      availabilityRefreshed: available > 1,
      refreshedOnSelectedGeneration: refreshed,
      sameNativeThread: true,
      noDuplicateTurns: true,
      exactConductorPromotion: true,
    },
  };
  await writeFile(
    resolve(args[args.indexOf("--output") + 1]!),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify({ passed: true, version: selected.version, source: selected.source }));
} finally {
  await service.shutdown();
  if (provider && binding) await provider.stopSession(binding);
  db.close();
  await rm(root, { recursive: true, force: true });
}
