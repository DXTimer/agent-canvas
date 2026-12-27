import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createCodexAppServerProvider } from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider";
import { probeCodex, sha256File } from "../packages/daemon/src/codex-runtime/probe";
import { setCodexIdentityResolver } from "../packages/daemon/src/codex-runtime/processes";
import { codexTarget, installCodexRelease } from "../packages/daemon/src/codex-runtime/releases";
import type { ProviderInstanceRecord, RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { verifyCodexMaestroRuntime } from "./verify-codex-maestro-runtime";

const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];
if (!args.includes("--executable") || !args.includes("--output"))
  throw new Error(
    "Use --executable PATH --source desktop|managed --output evidence.json [--archive official-package.tar.gz]. This runs a real authenticated Codex turn and approval.",
  );
const source = option("--source");
if (source !== "desktop" && source !== "managed")
  throw new Error("Acceptance must identify desktop or managed ownership.");
let runtime = await probeCodex(resolve(option("--executable")!), source);
if (!runtime.usable) throw new Error("Candidate Codex runtime is incompatible.");
const archive = args.includes("--archive") ? resolve(option("--archive")!) : undefined;
if (source === "managed" && !archive)
  throw new Error("Managed acceptance requires the exact official package archive.");
const root = await mkdtemp(join(tmpdir(), "canvas-codex-acceptance-"));
if (source === "managed") {
  try {
    const target = codexTarget();
    const installed = await installCodexRelease(
      join(root, "managed"),
      {
        version: runtime.version,
        target,
        executable: "bin/codex",
        sha256: await sha256File(archive!),
        executableSha256: runtime.fingerprint,
        url: `https://github.com/openai/codex/releases/download/rust-v${runtime.version}/codex-package-${target}.tar.gz`,
        acceptanceSha256: "0".repeat(64),
      },
      new AbortController().signal,
      () => {},
      { download: async () => new Response(Bun.file(archive!)) },
    );
    if (installed.fingerprint !== runtime.fingerprint)
      throw new Error("The tested executable does not match the exact official package archive.");
    runtime = installed;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
setCodexIdentityResolver((path) => (path === runtime.executable ? runtime : undefined));
const home = join(root, "codex-home"),
  cwd = join(root, "workspace");
await mkdir(home);
await mkdir(cwd);
// Reuse the user's existing Codex credentials without copying their sessions,
// configuration, plugins or SQLite state into an older runtime.
await copyFile(
  join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  join(home, "auth.json"),
);
const timestamp = () => new Date().toISOString();
const session: SessionRecord = {
  id: `runtime-acceptance-${Date.now()}`,
  hostId: "local",
  contextId: "acceptance",
  runtimeAdapter: "codex-cli",
  status: "created",
  title: "Codex runtime acceptance",
  prompt:
    "Use your shell tool to run exactly: printf runtime-approval-ok > acceptance.txt . The trailing period is punctuation. Request approval if needed; the client will approve it. Then reply with exactly: runtime-stream-ok. Do not run any other commands.",
  createdAt: timestamp(),
  updatedAt: timestamp(),
};
const instance: ProviderInstanceRecord = {
  id: "codex-acceptance",
  kind: "codex-cli",
  hostId: "local",
  label: "Real Codex acceptance",
  transport: "codex-app-server",
  enabled: true,
  config: {
    command: runtime.executable,
    codexHome: home,
    approvalPolicy: "untrusted",
    sandbox: "read-only",
    launchArgs: `--strict-config -c project_doc_max_bytes=0 -c 'developer_instructions=""' -c features.plugins=false -c features.multi_agent=false`,
  },
  createdAt: timestamp(),
  updatedAt: timestamp(),
};
const context = {
  id: "acceptance",
  hostId: "local",
  path: cwd,
  type: "repo_worktree" as const,
  label: "Acceptance workspace",
  createdAt: timestamp(),
  lastUsedAt: timestamp(),
};
const events: RuntimeEvent[] = [];
const provider = createCodexAppServerProvider({
  instance,
  lookupSession: () => session,
  updateAdapterSessionId: (_id, nativeId) => {
    session.adapterSessionId = nativeId;
  },
  now: timestamp,
});
provider.onEvent((event) => events.push(event));
let binding = provider.startSession({
  session,
  context,
  request: { runtimeAdapter: "codex-cli", prompt: session.prompt },
});
async function waitFor(predicate: () => boolean, description: string, timeout = 120000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (events.some((event) => event.type === "error" && event.fatal))
      throw new Error(
        `Real Codex failed during ${description}. Inspect locally; raw provider errors are excluded from public evidence.`,
      );
    if (Date.now() > end) throw new Error(`Real Codex timed out during ${description}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
try {
  await waitFor(
    () => events.some((event) => event.type === "approval_request"),
    "approval request",
  );
  const approval = events.find(
    (event): event is Extract<RuntimeEvent, { type: "approval_request" }> =>
      event.type === "approval_request",
  )!;
  if (!approval.tool.includes("acceptance.txt"))
    throw new Error("The real harness requested an unexpected command; acceptance refused it.");
  let busyBlocked = false;
  try {
    await provider.assertRuntimeRefreshable(binding);
  } catch {
    busyBlocked = true;
  }
  if (!busyBlocked) throw new Error("Refresh did not block a pending approval.");
  const decision = await provider.respondToApproval(binding, approval.requestId, "allow");
  if (decision.status !== "accepted") throw new Error("Real command approval was not accepted.");
  await waitFor(() => events.some((event) => event.type === "turn_finished"), "streamed turn");
  if ((await readFile(join(cwd, "acceptance.txt"), "utf8")) !== "runtime-approval-ok")
    throw new Error("The approved command did not produce its expected result.");
  if (
    !events.some(
      (event) =>
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.contentMode === "delta",
    )
  )
    throw new Error("The actual adapter did not emit streamed text.");
  const nativeId = session.adapterSessionId;
  if (!nativeId) throw new Error("The provider did not persist the native thread ID.");
  const before = await provider.readNativeTurnIds(binding);
  await provider.assertRuntimeRefreshable(binding);
  await provider.stopSession(binding);
  const count = events.filter((event) => event.type === "turn_started").length;
  binding = provider.resumeSession({ session, context });
  await provider.discoverCatalog(binding);
  await provider.assertRuntimeRefreshable(binding);
  const after = await provider.readNativeTurnIds(binding);
  if (
    session.adapterSessionId !== nativeId ||
    JSON.stringify(before) !== JSON.stringify(after) ||
    events.filter((event) => event.type === "turn_started").length !== count
  )
    throw new Error("Native resume changed identity or created a duplicate turn.");
  const catalog = await provider.discoverCatalog(binding);
  const model =
    catalog.models.find((item) => item.id.includes("luna"))?.id ?? catalog.models[0]?.id;
  if (!model) throw new Error("The real runtime did not advertise a usable model.");
  const maestroChecks = await verifyCodexMaestroRuntime(runtime, root, home, model);
  const evidence = {
    schema: 1,
    adapter: 1,
    harness: "actual-codex-app-server",
    source,
    version: runtime.version,
    target: codexTarget(),
    executableSha256: runtime.fingerprint,
    archiveSha256: archive ? await sha256File(archive) : undefined,
    passedAt: timestamp(),
    checks: {
      streamedTurn: true,
      commandApproval: true,
      busyRefreshBlocked: true,
      safeRefresh: true,
      nativeResume: true,
      nativeIdentityRetained: true,
      noDuplicateTurns: true,
      stagedInstallation: source === "managed" ? true : undefined,
      ...maestroChecks,
    },
    nativeThreadSha256: createHash("sha256").update(nativeId).digest("hex"),
    turnsBefore: before.length,
    turnsAfter: after.length,
  };
  await writeFile(resolve(option("--output")!), JSON.stringify(evidence, null, 2) + "\n");
  console.log(
    JSON.stringify({
      passed: true,
      source,
      version: runtime.version,
      target: evidence.target,
      output: option("--output"),
    }),
  );
} finally {
  await provider.stopSession(binding);
  await rm(root, { recursive: true, force: true });
}
