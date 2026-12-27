import { Database } from "bun:sqlite";
import { createServer } from "node:net";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type {
  CodexRuntimeState,
  ConversationState,
  RuntimeEventsResponse,
  SessionRecord,
  StartSessionResponse,
} from "@agent-canvas/shared";

const args = process.argv.slice(2);
if (!args.includes("--output"))
  throw new Error(
    "Use --output evidence.json. Requires real desktop and external CLI runtimes, existing Codex credentials and a compiled daemon.",
  );
const root = await realpath(await mkdtemp(join(tmpdir(), "canvas-runtime-daemon-")));
const data = join(root, "data"),
  home = join(root, "codex"),
  workspace = join(root, "workspace");
await mkdir(data);
await mkdir(home);
await mkdir(workspace);
await copyFile(
  join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  join(home, "auth.json"),
);
await writeFile(join(home, "config.toml"), "");
const repository = Bun.spawn(["git", "init", "-q", workspace], {
  stdout: "ignore",
  stderr: "ignore",
});
if (await repository.exited) throw new Error("Acceptance workspace could not initialize.");
const socket = createServer();
await new Promise<void>((done) => socket.listen(0, "127.0.0.1", done));
const address = socket.address();
if (!address || typeof address === "string") throw new Error("No acceptance port.");
await new Promise<void>((done) => socket.close(() => done()));
const base = `http://127.0.0.1:${address.port}`;
const daemon = Bun.spawn([resolve("dist/agent-canvas-daemon")], {
  env: {
    ...process.env,
    AGENT_CANVAS_DATA_DIR: data,
    AGENT_CANVAS_DAEMON_PORT: String(address.port),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: base,
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: home,
  },
  stdout: "ignore",
  stderr: "pipe",
});
const diagnostics = new Response(daemon.stderr).text();
let db: Database | undefined;
let sessionId: string | undefined;
async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Real daemon rejected ${method} ${path} (${response.status}).`);
  return response.json();
}
async function until<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  description: string,
  timeout = 100000,
) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (typeof daemon.exitCode === "number") {
      const message = (await diagnostics)
        .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]")
        .slice(-1200);
      throw new Error(`Real daemon exited during ${description}: ${message}`);
    }
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(150);
  }
  throw new Error(`Real daemon timed out during ${description}.`);
}
try {
  await until(
    () =>
      fetch(`${base}/health`)
        .then((response) => response.ok)
        .catch(() => false),
    Boolean,
    "startup",
    60000,
  );
  const initial = await api<CodexRuntimeState>("/api/codex-runtime");
  if (initial.selected?.source !== "desktop")
    throw new Error("The real daemon did not initially select its desktop runtime.");
  const candidate = initial.installations.find(
    (item) => item.source === "external" && item.usable && item.version === "0.160.0",
  );
  if (!candidate && !args.includes("--setup"))
    throw new Error("This acceptance requires the real external CLI 0.160.0.");
  const contexts = await api<Array<{ id: string; path: string }>>("/api/contexts?scope=local");
  const context = contexts.find((item) => item.path === workspace);
  if (!context)
    throw new Error("The compiled daemon did not discover the approved acceptance workspace.");
  await api("/api/provider-instances", "POST", {
    id: "runtime-daemon-acceptance",
    kind: "codex-cli",
    transport: "codex-app-server",
    label: "Runtime acceptance",
    config: {
      approvalPolicy: "never",
      sandbox: "read-only",
      launchArgs: "--strict-config -c project_doc_max_bytes=0",
    },
  });
  const created = await api<StartSessionResponse>("/api/sessions", "POST", {
    contextId: context.id,
    providerInstanceId: "runtime-daemon-acceptance",
    runtimeAdapter: "codex-cli",
    title: "Runtime refresh acceptance",
    prompt: "Reply with exactly runtime-daemon-ok. Do not use tools.",
  });
  sessionId = created.session.id;
  await until(
    () => api<RuntimeEventsResponse>(`/api/sessions/${sessionId}/runtime-events`),
    (value) => value.events.some((item) => item.event.type === "turn_finished"),
    "first real turn",
  );
  await until(
    () => api<ConversationState>(`/api/sessions/${sessionId}/conversation`),
    (state) => !state.activeTurnId,
    "conversation idle",
  );
  db = new Database(join(data, "agent-canvas.sqlite"), { readonly: true });
  const binding = () =>
    db!
      .prepare(
        "SELECT adapter_session_id, runtime_payload FROM provider_session_bindings WHERE session_id = ?",
      )
      .get(sessionId!) as { adapter_session_id: string; runtime_payload: string };
  const before = binding();
  const eventsBefore = await api<RuntimeEventsResponse>(
    `/api/sessions/${sessionId}/runtime-events`,
  );
  const runtimeBefore = JSON.parse(before.runtime_payload).codexRuntime;
  if (runtimeBefore.generation !== initial.selected.generation)
    throw new Error("The first process did not record the selected generation.");
  await api(
    "/api/codex-runtime",
    "POST",
    args.includes("--setup")
      ? { action: "setup" }
      : { action: "configure", selectedId: candidate!.id },
  );
  const refreshed = await until(
    () => api<CodexRuntimeState>("/api/codex-runtime"),
    (state) =>
      state.jobs.some((job) => job.action === "refresh" && job.state === "completed") &&
      (args.includes("--setup")
        ? state.selected?.source === "managed"
        : state.selected?.id === candidate!.id) &&
      state.running.some(
        (lease) =>
          lease.sessionId === sessionId && lease.runtime.generation === state.selected?.generation,
      ),
    "owned idle runtime refresh",
  );
  const after = binding();
  const runtimeAfter = JSON.parse(after.runtime_payload).codexRuntime;
  const eventsAfter = await api<RuntimeEventsResponse>(`/api/sessions/${sessionId}/runtime-events`);
  const count = (events: RuntimeEventsResponse) =>
    events.events.filter((item) => item.event.type === "turn_started").length;
  if (
    before.adapter_session_id !== after.adapter_session_id ||
    runtimeAfter.generation !== refreshed.selected?.generation ||
    count(eventsBefore) !== count(eventsAfter) ||
    count(eventsBefore) !== 1
  )
    throw new Error(
      "Daemon refresh changed native identity, selected the wrong generation or duplicated a turn.",
    );
  const session = (await api<SessionRecord[]>("/api/sessions?scope=local")).find(
    (item) => item.id === sessionId,
  );
  if (session?.adapterSessionId !== before.adapter_session_id)
    throw new Error("The durable chat lost its native identity.");
  await writeFile(
    resolve(args[args.indexOf("--output") + 1]!),
    JSON.stringify(
      {
        schema: 1,
        harness: "actual-compiled-daemon-and-codex-app-server",
        platform: process.platform,
        arch: process.arch,
        passedAt: new Date().toISOString(),
        initialVersion: runtimeBefore.version,
        refreshedVersion: runtimeAfter.version,
        selectedSource: runtimeAfter.source,
        nativeThreadSha256: createHash("sha256").update(after.adapter_session_id).digest("hex"),
        checks: {
          initialDesktopSelection: true,
          authenticatedRuntimeApi: true,
          ownedIdleRefresh: true,
          conversationAdmission: true,
          selectedProcessGeneration: true,
          installedAndRunningVersions: true,
          durableNativeThread: true,
          noPromptReplay: true,
          noDuplicateTurns: true,
          managedSetupFromPublishedFeed: args.includes("--setup"),
        },
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    JSON.stringify({
      passed: true,
      initialVersion: runtimeBefore.version,
      refreshedVersion: runtimeAfter.version,
    }),
  );
} finally {
  if (sessionId) await api(`/api/sessions/${sessionId}/stop`, "POST").catch(() => {});
  db?.close();
  daemon.kill("SIGTERM");
  await Promise.race([daemon.exited, Bun.sleep(3000)]);
  if (typeof daemon.exitCode !== "number") {
    daemon.kill("SIGKILL");
    await daemon.exited;
  }
  await rm(root, { recursive: true, force: true });
}
