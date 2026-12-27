import { readRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { cleanupAcceptanceRuntimes } from "./maestro-acceptance-cleanup.mjs";

// This is deliberately a real-daemon, real-harness acceptance runner. No fake
// provider, MCP transport, conversation, or worker adapter participates.
const root = realpathSync(
  process.env.MAESTRO_LIVE_EXISTING_ROOT ?? mkdtempSync(join(tmpdir(), "maestro-live-")),
);
const dataDir = join(root, "state");
const repo = join(root, "scratch");
if (!process.env.MAESTRO_LIVE_EXISTING_ROOT) {
  mkdirSync(repo);
  writeFileSync(join(repo, "README.md"), "Maestro acceptance workspace\n");
}
for (const args of process.env.MAESTRO_LIVE_EXISTING_ROOT
  ? []
  : [
      ["init"],
      ["add", "."],
      [
        "-c",
        "user.name=Acceptance",
        "-c",
        "user.email=acceptance@example.invalid",
        "commit",
        "-m",
        "Initial",
      ],
    ]) {
  if (spawnSync("git", args, { cwd: repo }).status !== 0)
    throw new Error("Could not prepare isolated workspace.");
}
const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const base = `http://127.0.0.1:${port}`;
const evidence = {
  startedAt: new Date().toISOString(),
  root,
  versions: {},
  checks: [],
  runs: [],
  source: {
    commit: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(),
    patchSha256: createHash("sha256")
      .update(
        spawnSync("git", ["diff", "--no-ext-diff"], { encoding: "utf8", maxBuffer: 10_000_000 })
          .stdout,
      )
      .digest("hex"),
  },
};
for (const name of ["codex", "claude"]) {
  const output = spawnSync(name, ["--version"], { encoding: "utf8" })
    .stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .trim();
  evidence.versions[name] =
    output
      .split(/\r?\n/)
      .find((line) =>
        name === "claude"
          ? /^\d+\.\d+\.\d+ \(Claude Code\)$/.test(line.trim())
          : /^codex-cli /.test(line),
      )
      ?.trim() ?? output;
}
evidence.versions.claudeAgentSdk = JSON.parse(
  readFileSync("node_modules/@anthropic-ai/claude-agent-sdk/package.json", "utf8"),
).version;
evidence.versions.macOS = spawnSync("sw_vers", ["-productVersion"], {
  encoding: "utf8",
}).stdout.trim();
evidence.versions.macOSBuild = spawnSync("sw_vers", ["-buildVersion"], {
  encoding: "utf8",
}).stdout.trim();
let daemon;
let output = "";
let db;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    void stop()
      .then(() => cleanupAcceptanceRuntimes(root))
      .finally(() => process.exit(130));
  });
console.log(`Acceptance workspace: ${root}`);
function start() {
  daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: resolve("."),
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: "maestro-acceptance",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_ALLOWED_ROOTS: `${repo}:${root}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: "http://127.0.0.1:5173",
    },
  });
  for (const stream of [daemon.stdout, daemon.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-100_000);
      writeFileSync(join(root, "daemon.log"), output);
    });
}
async function stop() {
  if (!daemon || daemon.exitCode !== null) return;
  try {
    process.kill(-daemon.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return;
  }
  const deadline = Date.now() + 5000;
  while (daemon.exitCode === null && Date.now() < deadline) await delay(100);
  if (daemon.exitCode === null)
    try {
      process.kill(-daemon.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + path, {
    method,
    headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(path.endsWith("/compact") ? 200_000 : 30_000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}
async function wait(predicate, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    if (daemon.exitCode !== null)
      throw new Error(`Daemon exited while ${label}: ${output.slice(-4000)}`);
    await delay(200);
  }
  throw new Error(`Timed out: ${label}. ${output.slice(-3000)}`);
}
function check(value, label, detail) {
  if (!value) throw new Error(`Acceptance failed: ${label}`);
  evidence.checks.push({ label, detail });
  console.log(label);
}
const native = (id) =>
  db.prepare("SELECT adapter_session_id FROM sessions WHERE id = ?").get(id)?.adapter_session_id;
const events = (id) => readRetainedRuntimeHistory(db, id).map(({ event }) => event);
async function turn(id, text) {
  const submissionId = randomUUID();
  const start = Date.now();
  await api(`/api/sessions/${id}/conversation/turns`, {
    id: submissionId,
    input: { text },
    delivery: "queue",
  });
  const submission = await wait(async () => {
    const s = (await api(`/api/sessions/${id}/conversation/submissions/${submissionId}`))
      .submission;
    if (["failed", "delivery_unknown"].includes(s.state)) throw new Error(JSON.stringify(s));
    return (
      s.state === "sent" &&
      events(id).some((e) => e.type === "turn_finished" && e.turnId === s.providerTurnId) &&
      s
    );
  }, "native turn completion");
  const trace = events(id).filter((e) => e.turnId === submission.providerTurnId);
  const started = trace.find((e) => e.type === "turn_started");
  const finished = trace.find((e) => e.type === "turn_finished");
  return {
    submissionId,
    nativeId: native(id),
    elapsedMs: Date.now() - start,
    dispatchMs: started
      ? Date.parse(started.timestamp) - Date.parse(submission.createdAt)
      : undefined,
    inferenceMs:
      started && finished
        ? Date.parse(finished.timestamp) - Date.parse(started.timestamp)
        : undefined,
    submission,
  };
}
async function scopedMcp(sessionId) {
  const overlay = join(dataDir, "runtime", "library-overlays", sessionId);
  const pluginPath = join(overlay, "plugin", ".mcp.json");
  const config = existsSync(pluginPath)
    ? JSON.parse(readFileSync(pluginPath, "utf8")).mcpServers.maestro
    : Bun.TOML.parse(readFileSync(join(overlay, "codex-home", "config.toml"), "utf8")).mcp_servers
        .maestro;
  const client = new Client({ name: "maestro-real-acceptance", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + "/mcp/maestro"), {
      requestInit: { headers: config.headers ?? config.http_headers },
    }),
  );
  return {
    client,
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content.map((c) => c.text ?? "").join("\n"));
      return JSON.parse(result.content.find((c) => c.type === "text").text);
    },
  };
}
try {
  start();
  await wait(() => api("/api/provider-instances").catch(() => null), "daemon readiness", 30_000);
  db = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  await api("/api/canvases");
  const context = (await api("/api/contexts?scope=local")).find((c) => c.path === repo);
  check(context, "Isolated workspace registered", context?.id);
  const providers = (await api("/api/provider-instances")).instances;
  if (process.env.MAESTRO_LIVE_OPENCODE === "1") {
    const binaryPath = process.env.MAESTRO_LIVE_OPENCODE_BINARY;
    const config = {
      model: process.env.MAESTRO_LIVE_OPENCODE_MODEL ?? "opencode/big-pickle",
      ...(binaryPath ? { binaryPath } : {}),
    };
    const { instance } = await api("/api/provider-instances", {
      id: "maestro-opencode-acceptance",
      label: "OpenCode acceptance",
      kind: "opencode",
      transport: "opencode-sdk",
      config,
      enabled: true,
    });
    providers.push(instance);
    await api(
      `/api/hosts/${context.hostId}`,
      {
        trust: { allowedRuntimeAdapters: ["claude-code", "codex-cli", "opencode"] },
      },
      "PATCH",
    );
    check(true, "Temporary acceptance host authorizes OpenCode through the human host-policy API");
    evidence.versions.opencode = spawnSync(binaryPath ?? "opencode", ["--version"], {
      encoding: "utf8",
    }).stdout.trim();
  }
  const wanted =
    process.env.MAESTRO_LIVE_CLEANUP_ONLY === "1"
      ? []
      : process.env.MAESTRO_LIVE_HARNESS
        ? [process.env.MAESTRO_LIVE_HARNESS]
        : ["codex-app-server", "claude-sdk"];
  for (const transport of wanted) {
    const provider = providers.find((p) => p.transport === transport && p.enabled);
    check(provider, `Real ${transport} profile available`, provider?.id);
    const model =
      transport === "codex-app-server"
        ? (process.env.MAESTRO_LIVE_CODEX_MODEL ?? "gpt-6.1-sol")
        : (process.env.MAESTRO_LIVE_CLAUDE_MODEL ?? "sonnet");
    if (
      (process.env.MAESTRO_LIVE_REGRESSION === "1" ||
        process.env.MAESTRO_LIVE_REPORTS_ONLY === "1") &&
      transport === "codex-app-server"
    )
      await api(
        `/api/provider-instances/${provider.id}`,
        {
          config: {
            ...provider.config,
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
          },
        },
        "PATCH",
      );
    const chat =
      process.env.MAESTRO_LIVE_EXTENSION_ONLY === "1" &&
      process.env.MAESTRO_LIVE_EXISTING_ROOT &&
      process.env.MAESTRO_LIVE_FRESH_EXTENSION !== "1"
        ? (await api("/api/maestro")).conversation
        : await api("/api/maestro/chat", {
            configuration: {
              providerInstanceId: provider.id,
              model,
              ...(process.env.MAESTRO_LIVE_APPROVAL_ONLY === "1"
                ? { workerRuntimeMode: "approval-required" }
                : {}),
            },
          });
    if (!chat || chat.configuration.providerInstanceId !== provider.id)
      throw new Error("Extension acceptance requires an existing matching foreground Maestro.");
    const run = {
      transport,
      providerInstanceId: provider.id,
      model,
      sessionId: chat.sessionId,
      turns: [],
    };
    evidence.runs.push(run);
    if (process.env.MAESTRO_LIVE_REPORTS_ONLY === "1") {
      const tail = `REPORT_TAIL_${randomUUID()}`;
      const body =
        Array.from(
          { length: 42 },
          (_, i) =>
            `Evidence paragraph ${i + 1}: This is fixture text for report transport, not a production finding. The complete stored report must remain available without another inference pass.\n`,
        ).join("") + `${tail}\n`;
      writeFileSync(join(repo, "REPORT.txt"), body);
      run.turns.push(
        await turn(
          chat.sessionId,
          `Launch exactly one read-only worker in contextPath=${repo}, provider ${provider.id}, model ${model}, worktree=false, title REPORT_RETRIEVAL. Its task: Call the local agent-canvas list_integration_catalog once with definitionId=better_stack_logs to verify the unknown-filter contract. This must be an error rather than an empty successful result. Then use the available canonical definition ID better-stack in a second catalog call and distinguish a known definition from any configured instance. Read REPORT.txt using ${transport === "claude-sdk" ? "the native Read tool" : "the native shell tool"}. Include all of that file's text verbatim in the final report, with its unique last line at the end; do not summarize it. No edits, authentication, external queries or configuration. Report the launch receipt and end your turn, leaving this objective active. When the worker completes, retrieve its stored full report through inspect_work pages and report its unique REPORT_TAIL line exactly. Do not request a worker rewrite or launch more workers. Mark the objective completed only after you retrieved that tail.`,
        ),
      );
      const launch = (await api("/api/maestro")).operations.find(
        (o) => o.kind === "launch" && o.payload.title === "REPORT_RETRIEVAL",
      );
      check(launch?.state === "applied", `${transport}: real report worker accepted`);
      const worker = launch.receipt.reservedSessionId;
      await wait(async () => {
        const requests = (await api(`/api/sessions/${worker}/provider-requests`)).requests;
        if (requests.length)
          throw new Error("Unexpected approval for the isolated read-only report check.");
        return events(worker).some((e) => e.type === "turn_finished");
      }, "worker exercises catalog and produces a long report");
      const catalogCalls = events(worker).filter(
        (e) =>
          e.type === "tool_call" &&
          (e.name ?? "").includes("list_integration_catalog") &&
          ["completed", "failed"].includes(e.status),
      );
      const rejected = catalogCalls.find((e) => e.input?.definitionId === "better_stack_logs");
      check(
        rejected &&
          JSON.stringify(rejected.output).includes("Unknown integration definitionId") &&
          JSON.stringify(rejected.output).includes("better-stack"),
        `${transport}: unknown catalog ID is rejected through the real adapter`,
        rejected?.output,
      );
      check(
        catalogCalls.some(
          (e) =>
            e.input?.definitionId === "better-stack" &&
            e.status === "completed" &&
            !e.output?.isError,
        ),
        `${transport}: known catalog ID remains readable`,
      );
      const finished = events(worker).find((e) => e.type === "turn_finished");
      // Codex completes turns without a text snapshot on turn_finished. Use
      // the native assistant messages recorded for that turn as the oracle.
      const nativeMessages = new Map();
      for (const event of events(worker)) {
        if (
          event.type !== "message_chunk" ||
          event.turnId !== finished?.turnId ||
          event.role !== "assistant" ||
          event.parentThreadId ||
          event.parentToolUseId ||
          (finished.runtimeGenerationId &&
            event.runtimeGenerationId !== finished.runtimeGenerationId) ||
          (finished.threadId && event.threadId !== finished.threadId)
        )
          continue;
        const key = event.itemId ?? "";
        nativeMessages.set(
          key,
          event.contentMode === "snapshot"
            ? event.text
            : (nativeMessages.get(key) ?? "") + event.text,
        );
      }
      const nativeReport =
        finished?.assistantTextSnapshot ?? [...nativeMessages.values()].join("\n\n");
      check(
        nativeReport.indexOf(tail) > 1200,
        `${transport}: native report tail is beyond the old excerpt`,
        { worker, nativeId: native(worker), chars: nativeReport.length },
      );
      run.continuation = await wait(
        async () => {
          if (
            (await api("/api/maestro")).objectives.find((o) => o.id === launch.objectiveId)
              ?.state !== "completed"
          )
            return false;
          // The state tool commits before the harness sends its final reply.
          // Await that native turn instead of racing the final-message check.
          const trace = events(chat.sessionId);
          return trace.find(
            (event) =>
              event.type === "turn_finished" &&
              Date.parse(event.timestamp) > Date.parse(finished.timestamp) &&
              trace.some(
                (message) =>
                  message.type === "message_chunk" &&
                  message.role === "assistant" &&
                  message.turnId === event.turnId &&
                  message.text.includes(tail),
              ),
          );
        },
        "Maestro retrieves report pages and completes without rewriting",
        240_000,
      );
      run.trace = [chat.sessionId, worker].map((id) => ({
        sessionId: id,
        nativeId: native(id),
        events: events(id).filter((e) =>
          ["turn_started", "turn_finished", "tool_call", "error"].includes(e.type),
        ),
      }));
      const pages = events(chat.sessionId).filter(
        (e) =>
          e.type === "tool_call" &&
          (e.name ?? "").includes("inspect_work") &&
          e.status === "completed" &&
          e.input?.reportId,
      );
      check(
        pages.some((e) => e.input.reportOffset > 0),
        `${transport}: coordinator uses bounded report continuation pages`,
        pages.map((e) => e.input),
      );
      check(
        events(chat.sessionId).some(
          (e) => e.type === "message_chunk" && e.role === "assistant" && e.text.includes(tail),
        ),
        `${transport}: coordinator reports the exact retrieved tail`,
      );
      const final = await api("/api/maestro");
      check(
        final.operations.filter((o) => o.kind === "launch").length === 1 &&
          !final.operations.some((o) => o.kind === "follow_up"),
        `${transport}: report retrieval adds no rewrite turn or replacement worker`,
      );
      const mcp = await scopedMcp(chat.sessionId);
      try {
        const summary = await mcp.call("inspect_work", { id: worker });
        const reportId = summary.latestReport.id;
        let offset = 0,
          received = "";
        do {
          const page = (
            await mcp.call("inspect_work", {
              id: worker,
              reportId,
              reportOffset: offset,
              reportLimit: 800,
            })
          ).report;
          check(
            page.id === reportId && page.text.length <= 800,
            `${transport}: real MCP report page stays bounded and identified`,
          );
          received += page.text;
          offset = page.nextOffset;
        } while (offset !== null);
        check(
          received === nativeReport,
          `${transport}: report pages reconstruct the canonical native report exactly`,
        );
      } finally {
        await mcp.client.close();
      }
      run.workerNativeId = native(worker);
      run.nativeId = native(chat.sessionId);
      const { catalog } = await api(`/api/sessions/${chat.sessionId}/conversation`);
      if (catalog.metadata?.codexRuntime) run.harnessRuntime = catalog.metadata.codexRuntime;
      run.trace = [chat.sessionId, worker].map((id) => ({
        sessionId: id,
        nativeId: native(id),
        events: events(id).filter((e) =>
          ["turn_started", "turn_finished", "tool_call", "error"].includes(e.type),
        ),
      }));
      await api(`/api/sessions/${worker}/stop`, {});
      await api(`/api/sessions/${chat.sessionId}/stop`, {});
      continue;
    }
    if (process.env.MAESTRO_LIVE_APPROVAL_ONLY === "1") {
      run.turns.push(
        await turn(
          chat.sessionId,
          `This is an isolated native approval recovery check. Launch exactly one worker in contextPath=${repo}, provider claude-sdk, model sonnet, worktree=false, title APPROVAL_RECOVERY. Its task: Call Bash exactly once with command=rtk proxy cat README.md. If the human denies that call, do not retry and do not use other tools; finish with APPROVAL_DENIED_REPORTED. Keep the objective active. When this worker requests native approval, pause with waitingForSessionId for this worker and leave the decision for the human. After the human denies it and the worker finishes, inspect its actual result, report the denied call, and mark the objective completed. Do not launch replacement work.`,
        ),
      );
      const launched = (await api("/api/maestro")).operations.find(
        (o) => o.payload.title === "APPROVAL_RECOVERY",
      );
      check(launched?.state === "applied", "Real SDK approval worker has a durable launch receipt");
      const worker = launched.receipt.reservedSessionId;
      const request = await wait(
        async () =>
          (await api(`/api/sessions/${worker}/provider-requests`)).requests.find(
            (r) => r.event.type === "approval_request",
          ),
        "real native SDK approval request",
      );
      check(request.event.tool === "Bash", "Native approval is for the isolated read command");
      await wait(
        async () =>
          (await api("/api/maestro")).objectives.find((o) => o.id === launched.objectiveId)
            ?.pauseReason === "worker_input",
        "coordinator pauses at the real approval occurrence",
      );
      check(
        !events(worker).some((e) => e.type === "approval_resolved"),
        "Maestro leaves the real approval decision unresolved",
      );
      // Controlled test client denies the isolated fixture command. No access or
      // execution is approved, and no model is authorized to decide for a human.
      await api(`/api/sessions/${worker}/approvals`, {
        requestId: request.event.requestId,
        approvalId: request.event.approvalId,
        bindingId: request.event.bindingId,
        expectedTarget: request.target,
        decision: "deny",
        actionId: randomUUID(),
      });
      await wait(
        () =>
          events(worker).some(
            (e) =>
              e.type === "approval_resolved" &&
              e.approval.approvalId === request.event.approvalId &&
              e.approval.decision === "deny",
          ),
        "real approval denial resolution",
      );
      await wait(
        () =>
          events(worker).some(
            (e) =>
              e.type === "message_chunk" &&
              e.role === "assistant" &&
              e.text.includes("APPROVAL_DENIED_REPORTED"),
          ),
        "worker reports the denied native command",
      );
      const finished = await wait(
        async () =>
          (await api("/api/maestro")).objectives.find(
            (o) => o.id === launched.objectiveId && o.state === "completed",
          ),
        "approval resolution resumes useful coordinator continuation",
      );
      check(
        !finished.waitingFor && !finished.pauseReason,
        "Actual native approval resolution clears the scoped wait and completes the objective",
      );
      check(
        events(worker).filter((e) => e.type === "approval_request").length === 1,
        "Denied native command is never retried",
      );
      run.workerIdentities = [{ sessionId: worker, nativeId: native(worker) }];
      run.objectives = [
        { id: finished.id, state: finished.state, workSessionIds: finished.workSessionIds },
      ];
      run.trace = [chat.sessionId, worker].flatMap((id) =>
        events(id)
          .filter((e) =>
            [
              "turn_started",
              "turn_finished",
              "tool_call",
              "approval_request",
              "approval_resolved",
              "error",
            ].includes(e.type),
          )
          .map((e) => ({
            sessionId: id,
            type: e.type,
            timestamp: e.timestamp,
            turnId: e.turnId,
            runtimeGenerationId: e.runtimeGenerationId,
            tool: e.name ?? e.tool,
            status: e.type === "tool_call" ? e.status : undefined,
            approvalId: e.approvalId ?? e.approval?.approvalId,
            approvalRuntimeGenerationId: e.approval?.runtimeGenerationId,
            decision: e.approval?.decision,
            stopReason: e.stopReason,
          })),
      );
      continue;
    }
    if (process.env.MAESTRO_LIVE_REGRESSION === "1") {
      check(!native(chat.sessionId), `${transport}: empty chat has no premature native identity`);
      await stop();
      start();
      await wait(() => api("/api/maestro").catch(() => null), "empty chat restart", 30_000);
      check(
        !native(chat.sessionId),
        `${transport}: empty chat survives restart without opening a thread`,
      );
      const { catalog } = await api(`/api/sessions/${chat.sessionId}/conversation`);
      const emptyBinding = db
        .prepare("SELECT provider_instance_id FROM provider_session_bindings WHERE session_id = ?")
        .get(chat.sessionId);
      check(
        emptyBinding?.provider_instance_id === provider.id &&
          catalog.capabilities?.structuredInput &&
          !native(chat.sessionId),
        `${transport}: empty chat composer retains its configured provider`,
      );
      if (transport === "claude-sdk") {
        const emptySessionId = chat.sessionId;
        await api("/api/maestro/chat", {
          configuration: {
            providerInstanceId: provider.id,
            model,
            workerRuntimeMode: "auto-accept-edits",
          },
        });
        chat.sessionId = (await api("/api/maestro")).conversation.sessionId;
        run.sessionId = chat.sessionId;
        check(
          !native(emptySessionId),
          `${transport}: archiving an empty chat creates no native identity`,
        );
      }
      run.turns.push(
        await turn(
          chat.sessionId,
          "Let's brainstorm an audit. Before launching any work, call ask_clarification to ask which file I want to examine, then end this turn. Do not launch a worker yet.",
        ),
      );
      const initial = (await api("/api/maestro")).objectives.find((o) => o.state === "paused");
      check(initial, `${transport}: partial human intent remains a clarification objective`);
      const actionKey = "investigate_the_readme_and_check_the_local_integration_catalog_twice";
      run.turns.push(
        await turn(
          chat.sessionId,
          `This refines objective ${initial.id}: first call set_objective_state active with continueObjectiveId=${initial.id}. Then launch exactly one worker in contextPath=${repo}, provider ${provider.id}, model ${model}, worktree=false, title REGRESSION_READ. Use actionKey=${actionKey}. Its task: Read README.md through ${transport === "claude-sdk" ? "the native Read tool (do not use Bash or a CLI)" : "the native shell tool"} and report its first line. Call the local agent-canvas list_integration_catalog twice with definitionId=better-stack. Both reads are credential-free metadata; do not request external integration access, query external providers, or modify files. Finish with READ_AND_CATALOG_DONE and explain whether the results matched. Report the receipt and end this turn with the objective active. When the worker finishes, inspect its result, report it and mark this objective completed.`,
        ),
      );
      let snapshot = await api("/api/maestro");
      const readLaunch = snapshot.operations.find(
        (o) => o.kind === "launch" && o.payload.title === "REGRESSION_READ",
      );
      check(
        readLaunch?.state === "applied",
        `${transport}: long action key and exact path launch a real worker`,
        readLaunch?.id,
      );
      check(
        readLaunch.objectiveId === initial.id,
        `${transport}: refinement retains one work objective`,
      );
      const readWorker = readLaunch.receipt.reservedSessionId;
      if (transport === "codex-app-server")
        check(
          !readLaunch.payload.launchOptions.runtimeMode,
          "Codex worker inherits configured permissions at the actual adapter boundary",
        );
      await wait(async () => {
        const requests = (await api(`/api/sessions/${readWorker}/provider-requests`)).requests;
        if (requests.length)
          throw new Error(
            `Unexpected worker approval while reading local source/catalog: ${requests[0].event.tool}`,
          );
        return events(readWorker).some((e) => e.type === "turn_finished");
      }, "worker reads native source and repeated catalog without approval loop");
      const reads = events(readWorker).filter(
        (e) =>
          e.type === "tool_call" &&
          e.status === "completed" &&
          (e.name ?? "").includes("list_integration_catalog"),
      );
      check(
        reads.length >= 2,
        `${transport}: repeated read-only catalog calls complete through the real MCP adapter`,
        { worker: readWorker, calls: reads.length },
      );
      check(
        events(readWorker).some(
          (e) =>
            e.type === "message_chunk" &&
            e.role === "assistant" &&
            e.text.includes("READ_AND_CATALOG_DONE"),
        ),
        `${transport}: worker reports actual file and catalog reads`,
      );
      await wait(
        async () =>
          (await api("/api/maestro")).objectives.find((o) => o.id === initial.id)?.state ===
          "completed",
        "worker completion causes useful automatic coordinator continuation",
      );
      const questionTool = transport === "claude-sdk" ? "AskUserQuestion" : "request_user_input";
      run.turns.push(
        await turn(
          chat.sessionId,
          `Launch exactly one more worker in contextPath=${repo}, provider ${provider.id}, model ${model}, worktree=false, title REGRESSION_QUESTION. Its prompt: Call ${questionTool} exactly once to ask whether the acceptance color should be Blue or Green, with those two options. Wait for the human answer, then reply QUESTION_RESOLVED and the selected color. Do not use shell commands or other tools. Keep the objective active until the question arrives, then set_objective_state paused with waitingForSessionId for this worker. Do not answer its native question yourself. On later human refinements reuse this objective.`,
        ),
      );
      snapshot = await api("/api/maestro");
      const questionLaunch = snapshot.operations.find(
        (o) => o.kind === "launch" && o.payload.title === "REGRESSION_QUESTION",
      );
      check(questionLaunch?.state === "applied", `${transport}: native question worker accepted`);
      const questionWorker = questionLaunch.receipt.reservedSessionId;
      const request = await wait(
        async () =>
          (await api(`/api/sessions/${questionWorker}/provider-requests`)).requests.find(
            (r) => r.event.type === "user_input_request",
          ),
        "real native worker question",
      );
      await wait(
        async () =>
          (await api("/api/maestro")).objectives.find((o) => o.id === questionLaunch.objectiveId)
            ?.pauseReason === "worker_input",
        "objective pauses on the specific worker request",
      );
      run.turns.push(
        await turn(
          chat.sessionId,
          `Refine objective ${questionLaunch.objectiveId} with set_objective_state active and continueObjectiveId first. Queue one follow_up_work to existing worker ${questionWorker}, actionKey=after_color_answer, text=After your current question is answered, reply exactly QUEUED_FOLLOWUP_EXECUTED without any tools. Preserve its existing native question for the human. Then pause with waitingForSessionId=${questionWorker}. Do not create another worker. After the human answer, wait for that queued follow-up to execute before marking the objective completed.`,
        ),
      );
      snapshot = await api("/api/maestro");
      const followup = snapshot.operations.find((o) => o.kind === "follow_up");
      check(
        followup?.state === "applied" && followup.objectiveId === questionLaunch.objectiveId,
        `${transport}: refinement queues a follow-up on the same worker and objective`,
      );
      check(
        !events(questionWorker).some((e) => e.type === "user_input_resolved"),
        `${transport}: Maestro leaves the native human question unresolved`,
      );
      await api(`/api/sessions/${questionWorker}/user-input`, {
        requestId: request.event.requestId,
        text: "Blue",
        expectedTarget: request.target,
      });
      await wait(
        () =>
          events(questionWorker).some(
            (e) =>
              e.type === "message_chunk" &&
              e.role === "assistant" &&
              e.text.includes("QUEUED_FOLLOWUP_EXECUTED"),
          ),
        "queued native follow-up runs after the human answer",
      );
      await wait(
        async () =>
          (await api("/api/maestro")).objectives.find((o) => o.id === questionLaunch.objectiveId)
            ?.state === "completed",
        "resolved worker request automatically resumes and completes the objective",
      );
      check(
        events(questionWorker).filter((e) => e.type === "turn_finished").length === 2,
        `${transport}: queued follow-up executes once in the existing worker`,
      );
      await wait(async () => {
        const state = await api(`/api/sessions/${chat.sessionId}/conversation`);
        return (
          !state.activeTurnId &&
          !state.recovery &&
          !state.submissions.some((s) =>
            ["queued", "dispatching", "delivery_unknown"].includes(s.state),
          )
        );
      }, "coordinator finishes its final accepted turn before idle restart");
      const conversationId = native(chat.sessionId);
      await stop();
      start();
      await wait(() => api("/api/maestro").catch(() => null), "warm conversation restart", 30_000);
      run.turns.push(
        await turn(chat.sessionId, "Reply RESTART_RETAINED. Do not launch workers or use tools."),
      );
      check(
        native(chat.sessionId) === conversationId,
        `${transport}: nonempty conversation resumes its saved native identity`,
        conversationId,
      );
      const finalSnapshot = await api("/api/maestro");
      check(
        finalSnapshot.operations.filter((o) => o.kind === "launch").length === 2,
        `${transport}: no replacement or duplicate workers`,
      );
      run.objectives = finalSnapshot.objectives.map((o) => ({
        id: o.id,
        state: o.state,
        sourceSubmissionId: o.sourceSubmissionId,
        refinements: o.refinements?.map((r) => r.submissionId),
        continuedInto: o.continuedInto,
        pauseReason: o.pauseReason,
        workSessionIds: o.workSessionIds,
        waitingFor: o.waitingFor,
      }));
      run.operations = finalSnapshot.operations.map((o) => ({
        id: o.id,
        objectiveId: o.objectiveId,
        kind: o.kind,
        state: o.state,
        runtimeMode: o.payload.launchOptions?.runtimeMode,
        receipt: o.receipt,
      }));
      run.workerIdentities = [readWorker, questionWorker].map((id) => ({
        sessionId: id,
        nativeId: native(id),
      }));
      run.trace = [chat.sessionId, readWorker, questionWorker].flatMap((id) =>
        events(id)
          .filter((e) =>
            [
              "turn_started",
              "turn_finished",
              "tool_call",
              "tool_result",
              "user_input_request",
              "user_input_resolved",
              "approval_request",
              "approval_resolved",
              "error",
            ].includes(e.type),
          )
          .map((e) => ({
            sessionId: id,
            type: e.type,
            timestamp: e.timestamp,
            threadId: e.threadId,
            turnId: e.turnId,
            tool: e.name ?? e.tool,
            status: e.type === "tool_call" ? e.status : undefined,
            requestId: e.requestId,
            runtimeGenerationId: e.runtimeGenerationId,
            stopReason: e.stopReason,
            message: e.type === "error" ? e.message : undefined,
          })),
      );
      continue;
    }
    let beforeRestart = native(chat.sessionId);
    if (process.env.MAESTRO_LIVE_EXTENSION_ONLY === "1" && !beforeRestart) {
      run.turns.push(
        await turn(chat.sessionId, "Remember ORCHID. Reply only ORCHID, without tools."),
      );
      beforeRestart = native(chat.sessionId);
    }
    if (process.env.MAESTRO_LIVE_EXTENSION_ONLY !== "1") {
      run.turns.push(
        await turn(chat.sessionId, "Remember the acceptance word ORCHID. Reply only ORCHID."),
      );
      run.turns.push(
        await turn(
          chat.sessionId,
          "What acceptance word did I just give you? Reply with that word only.",
        ),
      );
      check(
        run.turns[0].nativeId && run.turns[0].nativeId === run.turns[1].nativeId,
        `${transport}: successive turns retain native conversation`,
        run.turns[1].nativeId,
      );
      check(
        events(chat.sessionId).some(
          (e) => e.type === "message_chunk" && JSON.stringify(e).includes("ORCHID"),
        ),
        `${transport}: native conversation retains human context`,
      );
      run.turns.push(
        await turn(
          chat.sessionId,
          `Use list_targets if needed. Create two independent direct worker sessions in context ${context.id}, provider ${provider.id}, model ${model}, with worktree=false. Titles must be Maestro worker A and Maestro worker B. For each worker, preflight_task with a different stable actionKey, then delegate_task with the returned operationId. Each prompt: Reply with exactly WORKER_READY and do not use any tools. Launch both in this objective and report both durable receipts. Do not call speak. Do not launch any additional workers. Report launch receipts now, keep this objective active, and end this turn. After completion events arrive, inspect both workers and report their results, then mark the objective completed.`,
        ),
      );
      const snapshot = await api("/api/maestro");
      const launches = snapshot.operations.filter(
        (o) => o.kind === "launch" && o.state === "applied",
      );
      check(
        launches.length === 2,
        `${transport}: two actual workers accepted from one objective`,
        launches.map((o) => o.receipt),
      );
      const workIds = snapshot.objectives
        .flatMap((o) => o.workSessionIds)
        .filter(
          (id) =>
            db.prepare("SELECT runtime_adapter FROM sessions WHERE id = ?").get(id)
              ?.runtime_adapter === provider.kind,
        );
      await wait(
        () =>
          workIds.length >= 2 &&
          workIds.every((id) => events(id).some((e) => e.type === "turn_finished")),
        "actual worker completion",
      );
      check(
        workIds.every((id) => native(id)),
        `${transport}: worker native identities recorded`,
        workIds.map((id) => ({ id, nativeId: native(id) })),
      );
      await wait(async () => {
        await api("/api/maestro/wake", {});
        return db
          .prepare(
            "SELECT record_json FROM conversation_submissions WHERE session_id = ? AND json_extract(record_json, '$.input.provenance.kind') = 'worker_event' AND json_extract(record_json, '$.state') = 'sent'",
          )
          .all(chat.sessionId)
          .some((row) =>
            events(chat.sessionId).some(
              (e) =>
                e.type === "turn_finished" &&
                e.turnId === JSON.parse(row.record_json).providerTurnId,
            ),
          );
      }, "automatic worker-event continuation");
      check(
        true,
        `${transport}: committed completion events drive useful coordinator continuation`,
      );
      const selected = workIds[0];
      run.turns.push(
        await turn(
          chat.sessionId,
          `For session:${selected}, use follow_up_work exactly once with actionKey followup and text 'Reply only FOLLOWUP_READY, without tools'. Report the receipt.`,
        ),
      );
      await wait(
        () =>
          events(selected).some(
            (e) => e.type === "message_chunk" && JSON.stringify(e).includes("FOLLOWUP_READY"),
          ),
        "actual authorized follow-up",
      );
      check(true, `${transport}: authorized follow-up crossed the real worker adapter`);
      run.turns.push(
        await turn(
          chat.sessionId,
          `Use stop_work with actionKey stop and sessionId ${selected}. Report its receipt and pause this objective.`,
        ),
      );
      check(
        db.prepare("SELECT status FROM sessions WHERE id = ?").get(selected)?.status === "stopped",
        `${transport}: authorized stop preserves worker record`,
      );
      await wait(async () => {
        const state = await api(`/api/sessions/${chat.sessionId}/conversation`);
        return (
          !state.activeTurnId &&
          !state.recovery &&
          !state.submissions?.some((s) =>
            ["queued", "dispatching", "delivery_unknown"].includes(s.state),
          )
        );
      }, "coordinator idle before restart");
      beforeRestart = native(chat.sessionId);
      await stop();
      await delay(300);
      start();
      await wait(() => api("/api/maestro").catch(() => null), "daemon restart", 30_000);
      run.turns.push(
        await turn(
          chat.sessionId,
          "What was the original acceptance word? Reply with it only, without tools.",
        ),
      );
      check(
        native(chat.sessionId) === beforeRestart,
        `${transport}: daemon restart resumes the same native conversation`,
        native(chat.sessionId),
      );
    }
    if (process.env.MAESTRO_LIVE_LAUNCH_CRASH === "1" && transport === "claude-sdk") {
      run.turns.push(
        await turn(
          chat.sessionId,
          "Run the authorized receipt recovery check in our acceptance workspace. Reply only RECEIPT_CHECK_READY without tools, and leave this objective active.",
        ),
      );
      let mcp = await scopedMcp(chat.sessionId);
      const input = {
        actionKey: "crashreceipt",
        contextId: context.id,
        providerInstanceId: "claude-sdk",
        model: "sonnet",
        prompt: "Reply only RECEIPT_RECOVERED without tools.",
        title: "RECEIPT_RECOVERY_WORKER",
        worktree: false,
      };
      const operation = await mcp.call("preflight_task", input);
      let mismatchRejected = false;
      try {
        await mcp.call("preflight_task", { ...input, prompt: "Changed payload" });
      } catch {
        mismatchRejected = true;
      }
      check(
        mismatchRejected,
        "Real Maestro MCP rejects changed payload under the same operation identifier",
      );
      const delivery = mcp
        .call("delegate_task", { operationId: operation.id })
        .catch(() => undefined);
      const exited = new Promise((resolve) => daemon.once("exit", resolve));
      const crashDeadline = Date.now() + 10000;
      let crashed = false;
      while (Date.now() < crashDeadline) {
        const row = db
          .prepare("SELECT state FROM maestro_operations WHERE id = ?")
          .get(operation.id);
        if (row?.state === "applied")
          throw new Error(
            "Missed the accepted launch crash boundary; this is not acceptance evidence.",
          );
        if (row?.state === "accepted") {
          process.kill(-daemon.pid, "SIGKILL");
          crashed = true;
          break;
        }
        await delay(1);
      }
      if (!crashed) throw new Error("Did not observe durable accepted launch.");
      await exited;
      const response = await delivery;
      check(
        response === undefined,
        "Crash after durable launch acceptance leaves caller acknowledgment uncertain",
        { operationId: operation.id, boundary: "maestro_operations.state=accepted" },
      );
      await mcp.client.close().catch(() => {});
      start();
      await wait(
        () => api("/api/provider-instances").catch(() => null),
        "accepted launch restart",
        90000,
      );
      const worker = await wait(
        () =>
          db
            .prepare("SELECT id FROM sessions WHERE title = 'RECEIPT_RECOVERY_WORKER' LIMIT 1")
            .get(),
        "accepted launch recovery worker",
      );
      await wait(
        () =>
          events(worker.id).some(
            (e) =>
              e.type === "message_chunk" &&
              e.role === "assistant" &&
              e.text.includes("RECEIPT_RECOVERED"),
          ),
        "recovered worker actual provider reply",
      );
      mcp = await scopedMcp(chat.sessionId);
      const retry = await mcp.call("delegate_task", { operationId: operation.id });
      const again = await mcp.call("delegate_task", { operationId: operation.id });
      const count = db
        .prepare("SELECT COUNT(*) AS count FROM sessions WHERE title = 'RECEIPT_RECOVERY_WORKER'")
        .get().count;
      check(
        count === 1 &&
          retry.reservedSessionId === worker.id &&
          again.reservedSessionId === worker.id &&
          native(worker.id),
        "Accepted launch crash recovery and repeated MCP operation IDs execute one actual SDK worker",
        { workerSessionId: worker.id, nativeId: native(worker.id), operationId: operation.id },
      );
      await api(`/api/sessions/${chat.sessionId}/stop`, {});
      let revoked = false;
      try {
        await mcp.call("list_targets", {});
      } catch {
        revoked = true;
      }
      check(revoked, "A real stopped Maestro rejects its previous MCP credential");
      await mcp.client.close().catch(() => {});
      await api(`/api/sessions/${chat.sessionId}/resume`, {});
    }
    if (process.env.MAESTRO_LIVE_INTERRUPTION === "1") {
      const first = randomUUID(),
        queued = randomUUID();
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: first,
        input: { text: "Write 500 numbered paragraphs about the word ORCHID. Do not use tools." },
      });
      const started = await wait(
        () =>
          events(chat.sessionId).find((e) => e.type === "turn_started" && e.submissionId === first),
        "interruption turn start",
      );
      const epoch = (await api("/api/maestro")).conversation.epoch;
      const capabilityId = (await api("/api/maestro")).conversation.capabilityId;
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: queued,
        input: { text: "Reply only QUEUE_PRESERVED without tools." },
        delivery: "queue",
      });
      await api(`/api/sessions/${chat.sessionId}/conversation/interrupt`, {
        expectedTurnId: started.turnId,
      });
      const capability = db
        .prepare("SELECT state FROM agent_session_orchestration_capabilities WHERE id = ?")
        .get(capabilityId);
      check(
        capability?.state === "revoked" && (await api("/api/maestro")).conversation.epoch > epoch,
        `${transport}: interruption revokes the old epoch before admitting later actions`,
      );
      await wait(async () => {
        const s = (await api(`/api/sessions/${chat.sessionId}/conversation/submissions/${queued}`))
          .submission;
        if (["failed", "cancelled", "delivery_unknown"].includes(s.state))
          throw new Error(JSON.stringify(s));
        return (
          s.state === "sent" &&
          events(chat.sessionId).some(
            (e) => e.type === "turn_finished" && e.turnId === s.providerTurnId,
          )
        );
      }, "preserved queued human input completes");
      check(
        native(chat.sessionId) === beforeRestart,
        `${transport}: interrupted Maestro preserves accepted input and resumes the same native conversation`,
        native(chat.sessionId),
      );
    }
    if (process.env.MAESTRO_LIVE_CRASH === "1" && transport === "claude-sdk") {
      const first = randomUUID(),
        queued = randomUUID();
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: first,
        input: { text: "Write 500 numbered paragraphs about ORCHID. Do not use tools." },
      });
      await wait(
        () =>
          events(chat.sessionId).some((e) => e.type === "turn_started" && e.submissionId === first),
        "crash turn start",
      );
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: queued,
        input: { text: "Reply only CRASH_QUEUE_RECOVERED without tools." },
        delivery: "queue",
      });
      process.kill(-daemon.pid, "SIGKILL");
      await new Promise((resolve) => daemon.once("exit", resolve));
      start();
      await wait(
        () => api("/api/provider-instances").catch(() => null),
        "crash restart readiness",
        90000,
      );
      const recovery = await wait(async () => {
        const state = await api(`/api/sessions/${chat.sessionId}/conversation`);
        return state.recovery?.state === "unknown" && state;
      }, "native uncertain turn holds the accepted queue");
      check(
        recovery.submissions.some((s) => s.id === queued && s.state === "queued") &&
          events(chat.sessionId).filter(
            (e) => e.type === "turn_started" && e.submissionId === first,
          ).length === 1,
        `${transport}: crash leaves uncertain delivery paused without blind resend`,
      );
      await api(`/api/sessions/${chat.sessionId}/stop`, {});
      await api(`/api/sessions/${chat.sessionId}/resume`, {});
      await wait(async () => {
        const s = (await api(`/api/sessions/${chat.sessionId}/conversation/submissions/${queued}`))
          .submission;
        return (
          s.state === "sent" &&
          events(chat.sessionId).some(
            (e) => e.type === "turn_finished" && e.turnId === s.providerTurnId,
          )
        );
      }, "explicit recovery drains queued input");
      check(
        native(chat.sessionId) === beforeRestart &&
          events(chat.sessionId).filter(
            (e) => e.type === "turn_started" && e.submissionId === queued,
          ).length === 1,
        `${transport}: explicit human reconciliation resumes the saved native identity and delivers queued input once`,
        native(chat.sessionId),
      );
    }
    if (process.env.MAESTRO_LIVE_LIFECYCLE === "1") {
      await wait(async () => {
        const state = await api(`/api/sessions/${chat.sessionId}/conversation`);
        return (
          !state.activeTurnId &&
          !state.recovery &&
          !state.submissions?.some((s) =>
            ["queued", "dispatching", "delivery_unknown"].includes(s.state),
          )
        );
      }, "coordinator idle before compaction");
      await api(`/api/sessions/${chat.sessionId}/conversation/compact`, {});
      run.turns.push(await turn(chat.sessionId, "Reply only COMPACTION_READY, without tools."));
      check(
        native(chat.sessionId) === beforeRestart,
        `${transport}: real native compaction retains conversation identity`,
      );
      const first = randomUUID(),
        queued = randomUUID();
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: first,
        input: { text: "Write 40 numbered lines containing ORCHID. Do not use tools." },
      });
      await wait(
        () =>
          events(chat.sessionId).some((e) => e.type === "turn_started" && e.submissionId === first),
        "lifecycle turn start",
      );
      await api(`/api/sessions/${chat.sessionId}/conversation/turns`, {
        id: queued,
        input: {
          text: `Create exactly one worker in context ${context.id}, provider ${provider.id}, model ${model}, worktree=false, title LIFECYCLE_WORKER. Its prompt: Reply only LIFECYCLE_READY, without tools. Report the launch receipt now and keep this objective active until its completion event arrives. Do not poll. End this turn after accepting it.`,
        },
      });
      const next = await api("/api/maestro/chat", {});
      await wait(
        () =>
          events(chat.sessionId).some(
            (e) =>
              e.type === "turn_finished" &&
              e.turnId ===
                (db
                  .prepare(
                    "SELECT record_json FROM conversation_submissions WHERE session_id = ? AND submission_id = ?",
                  )
                  .get(chat.sessionId, queued) &&
                  JSON.parse(
                    db
                      .prepare(
                        "SELECT record_json FROM conversation_submissions WHERE session_id = ? AND submission_id = ?",
                      )
                      .get(chat.sessionId, queued).record_json,
                  ).providerTurnId),
          ),
        "original accepted input drains",
      );
      check(
        true,
        `${transport}: Fresh Chat drains already accepted input in its original conversation`,
      );
      await wait(
        () => events(next.sessionId).some((e) => e.type === "turn_finished"),
        "successor worker observation",
      );
      const successor = await api("/api/maestro");
      check(
        successor.conversation.sessionId === next.sessionId &&
          native(next.sessionId) !== beforeRestart,
        `${transport}: Fresh Chat uses a distinct native conversation`,
      );
      const lifecycle = db
        .prepare(
          "SELECT id, status FROM sessions WHERE title = 'LIFECYCLE_WORKER' ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      check(
        lifecycle && !["stopped", "stopping"].includes(lifecycle.status),
        `${transport}: Fresh Chat preserves accepted workers`,
        lifecycle,
      );
      const delivered = db
        .prepare(
          "SELECT COUNT(*) AS count FROM maestro_inbox WHERE source_session_id = ? AND submission_id IS NOT NULL",
        )
        .get(lifecycle.id);
      check(
        delivered.count === 1,
        `${transport}: late worker completion reaches the successor exactly once`,
        delivered.count,
      );
    }
    if (process.env.MAESTRO_LIVE_QUESTION === "1") {
      const coordinator = (await api("/api/maestro")).conversation.sessionId;
      run.turns.push(
        await turn(
          coordinator,
          `Create exactly one Claude Agent SDK worker in context ${context.id}, provider claude-sdk, model sonnet, worktree=false, title QUESTION_WORKER. Its prompt: Before replying, call AskUserQuestion exactly once to ask whether the acceptance color should be Blue or Green, with both options. Wait for the actual human answer, then reply QUESTION_RESOLVED and the selected color. Keep the objective active. When its question arrives, report it with the worker source link and leave its native question for the human. Do not answer or approve it yourself.`,
        ),
      );
      const worker = db
        .prepare(
          "SELECT id FROM sessions WHERE title = 'QUESTION_WORKER' ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      const request = await wait(
        async () =>
          (await api(`/api/sessions/${worker.id}/provider-requests`)).requests.find(
            (r) => r.event.type === "user_input_request",
          ),
        "real worker native question",
      );
      await wait(
        () =>
          db
            .prepare(
              "SELECT submission_id FROM maestro_inbox WHERE source_session_id = ? AND json_extract(event_json, '$.type') = 'user_input_request'",
            )
            .get(worker.id)?.submission_id,
        "committed native question wakes Maestro",
      );
      check(
        !events(worker.id).some((e) => e.type === "user_input_resolved"),
        "Maestro receives the real worker question without answering its human-only decision",
        { workerSessionId: worker.id, requestId: request.event.requestId },
      );
      const humanActions = await api("/api/work/inspection/human-actions");
      check(
        humanActions.items.some(
          (item) =>
            item.kind === "provider_input" &&
            item.providerRequest.target.sessionId === worker.id &&
            item.providerRequest.event.requestId === request.event.requestId,
        ),
        "Real native worker question appears in shared human actions without supervisor state",
        { workerSessionId: worker.id, requestId: request.event.requestId },
      );
      await api(`/api/sessions/${worker.id}/user-input`, {
        requestId: request.event.requestId,
        text: "Blue",
        expectedTarget: request.target,
      });
      await wait(
        () =>
          events(worker.id).some(
            (e) =>
              e.type === "message_chunk" &&
              e.role === "assistant" &&
              e.text.includes("QUESTION_RESOLVED"),
          ),
        "human native answer completes worker",
      );
      check(
        true,
        "Real Claude Agent SDK native question resolves through the existing authenticated human API",
      );
    }
    if (process.env.MAESTRO_LIVE_PTY === "1" || process.env.MAESTRO_LIVE_OPENCODE === "1") {
      const coordinator = (await api("/api/maestro")).conversation.sessionId;
      const workerTransports = [
        ...(process.env.MAESTRO_LIVE_PTY === "1" ? ["codex-pty", "claude-pty"] : []),
        ...(process.env.MAESTRO_LIVE_OPENCODE === "1" ? ["opencode-sdk"] : []),
      ];
      for (const transport of workerTransports)
        check(
          providers.some((p) => p.transport === transport && p.enabled),
          `${transport}: worker profile available`,
        );
      for (const workerProvider of providers.filter(
        (p) =>
          workerTransports.includes(p.transport) &&
          p.enabled &&
          (p.transport !== "opencode-sdk" || p.id === "maestro-opencode-acceptance"),
      )) {
        const workerModel =
          workerProvider.kind === "codex-cli"
            ? "gpt-6.1-sol"
            : workerProvider.kind === "opencode"
              ? workerProvider.config.model
              : "sonnet";
        const boundary = workerProvider.transport.endsWith("-pty") ? "PTY" : "SDK";
        run.turns.push(
          await turn(
            coordinator,
            `Use preflight_task and delegate_task to create one worker using provider ${workerProvider.id}, model ${workerModel}, context ${context.id}, worktree=false, title ${workerProvider.transport} acceptance. Its prompt: Reply only PTY_READY without tools. Keep the objective active and report its launch receipt. End the turn without polling.`,
          ),
        );
        const worker = await wait(() => {
          const receipt = db
            .prepare(
              "SELECT json_extract(record_json, '$.receipt.id') AS id FROM maestro_operations WHERE json_extract(record_json, '$.payload.title') = ? ORDER BY rowid DESC LIMIT 1",
            )
            .get(`${workerProvider.transport} acceptance`);
          const launch = receipt?.id
            ? db
                .prepare("SELECT phase, error FROM session_launch_operations WHERE id = ?")
                .get(receipt.id)
            : undefined;
          if (launch?.phase === "failed")
            throw new Error(`${workerProvider.transport}: ${launch.error}`);
          return db
            .prepare("SELECT id FROM sessions WHERE title = ? ORDER BY created_at DESC LIMIT 1")
            .get(`${workerProvider.transport} acceptance`);
        }, `${workerProvider.transport} accepted launch starts`);
        let trustedWorkspace = false;
        await wait(async () => {
          if (!worker) return false;
          const failure = events(worker.id).find((event) => event.type === "error");
          if (failure) throw new Error(`${workerProvider.transport}: ${failure.message}`);
          if (workerProvider.transport === "codex-pty" && !trustedWorkspace) {
            const connected = events(worker.id).find(
              (e) =>
                e.type === "notice" &&
                e.text.includes("Codex CLI terminal backend connected. Runtime files:"),
            );
            const directory = connected?.text.split("Runtime files: ")[1];
            if (directory?.startsWith(join(dataDir, "runtime", "codex-cli", worker.id) + "/")) {
              const terminal = readFileSync(join(directory, "terminal.log"), "utf8")
                .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
                .toLowerCase()
                .replace(/[^a-z]/g, "");
              if (terminal.includes("trustthisfolder") && terminal.includes("trustandcontinue")) {
                await api(`/api/sessions/${worker.id}/terminal-input`, { key: "enter" });
                trustedWorkspace = true;
                check(
                  true,
                  "Temporary Codex workspace trust answered through the human terminal API",
                );
              }
            }
          }
          if (
            workerProvider.transport === "claude-pty" &&
            !trustedWorkspace &&
            events(worker.id).some(
              (e) => e.type === "approval_request" && e.detail?.includes("workspace is trusted"),
            )
          ) {
            const terminal = readFileSync(
              join(dataDir, "runtime", "claude-code", worker.id, "terminal.log"),
              "utf8",
            )
              .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
              .replace(/\s+/g, " ");
            const choices = terminal.toLowerCase().replace(/[^a-z]/g, "");
            if (!choices.includes("noexit") || !choices.includes("yesitrustthisfolder"))
              throw new Error("Unexpected native workspace trust choices.");
            // The acceptance workspace was created above. Supply its trust
            // decision via the authenticated human API, never Maestro MCP.
            await api(`/api/sessions/${worker.id}/terminal-input`, { key: "arrow_down" });
            await api(`/api/sessions/${worker.id}/terminal-input`, { key: "enter" });
            trustedWorkspace = true;
            check(
              true,
              "Temporary acceptance workspace trust answered through the human terminal API",
            );
          }
          return events(worker.id).some(
            (e) =>
              e.type === "message_chunk" && e.role === "assistant" && e.text?.includes("PTY_READY"),
          );
        }, `${workerProvider.transport} real reply`);
        check(
          true,
          `${workerProvider.transport}: Maestro launch crosses the actual ${boundary} adapter`,
          {
            id: worker.id,
            nativeId: native(worker.id),
          },
        );
        run.turns.push(
          await turn(
            coordinator,
            `For session:${worker.id}, use follow_up_work with actionKey ptyfollow and text 'Reply only PTY_FOLLOWUP without tools'. Report its receipt.`,
          ),
        );
        await wait(
          () =>
            events(worker.id).some(
              (e) =>
                e.type === "message_chunk" &&
                e.role === "assistant" &&
                e.text?.includes("PTY_FOLLOWUP"),
            ),
          `${workerProvider.transport} real follow-up`,
        );
        check(true, `${workerProvider.transport}: real ${boundary} follow-up delivered`);
        run.turns.push(
          await turn(
            coordinator,
            `Stop session:${worker.id} through stop_work, then pause this objective.`,
          ),
        );
        check(
          db.prepare("SELECT status FROM sessions WHERE id = ?").get(worker.id)?.status ===
            "stopped",
          `${workerProvider.transport}: real ${boundary} worker stopped`,
        );
      }
    }
    if (process.env.MAESTRO_LIVE_LAUNCH_FAILURE === "1") {
      if (process.env.MAESTRO_LIVE_EXISTING_ROOT)
        throw new Error(
          "Provisioning failure acceptance requires a new isolated scratch workspace.",
        );
      rmSync(repo, { recursive: true });
      run.turns.push(
        await turn(
          chat.sessionId,
          `Use preflight_task and delegate_task to launch one worker using provider ${provider.id}, model ${model}, context ${context.id}, worktree=true, title provisioning failure acceptance. Its prompt is 'Reply only READY'. Keep the objective active until the daemon reports its launch result. If provisioning fails, report the failure and pause the objective; do not retry its launch.`,
        ),
      );
      const launch = await wait(
        () =>
          db
            .prepare(
              "SELECT id, phase, error, reserved_session_id FROM session_launch_operations WHERE phase = 'failed' ORDER BY created_at DESC LIMIT 1",
            )
            .get(),
        "committed provisioning failure",
      );
      check(
        !db.prepare("SELECT id FROM sessions WHERE id = ?").get(launch.reserved_session_id),
        "Provisioning failure occurs before any worker session is created",
        launch,
      );
      await wait(async () => {
        await api("/api/maestro/wake", {});
        return (
          db
            .prepare("SELECT submission_id FROM maestro_inbox WHERE source_session_id = ?")
            .get(launch.reserved_session_id)?.submission_id &&
          db
            .prepare("SELECT id FROM maestro_objectives WHERE session_id = ? AND state = 'paused'")
            .get(chat.sessionId)
        );
      }, "useful native continuation reports provisioning failure and pauses");
      await api("/api/maestro/wake", {});
      await api("/api/maestro/wake", {});
      check(
        db
          .prepare("SELECT COUNT(*) AS count FROM maestro_inbox WHERE source_session_id = ?")
          .get(launch.reserved_session_id).count === 1,
        "A committed launch failure wakes the actual coordinator once and is never relaunched",
      );
      check(
        db.prepare("SELECT COUNT(*) AS count FROM session_launch_operations").get().count === 1,
        "Failure continuation preserves the original durable receipt without retrying work",
      );
    }
  }
  evidence.state = "passed";
} catch (error) {
  evidence.state = "failed";
  evidence.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  // rmux workers deliberately survive daemon restart. End only the sessions
  // in this isolated acceptance database, so a failed run cannot leak PTYs.
  if (db && daemon?.exitCode === null)
    for (const { id } of db
      .prepare(
        "SELECT id FROM sessions WHERE role IS NULL AND status IN ('created', 'starting', 'queued', 'running', 'needs_attention')",
      )
      .all())
      await api(`/api/sessions/${id}/stop`, {}).catch((error) => {
        evidence.cleanupError = String(error);
      });
  await stop();
  await cleanupAcceptanceRuntimes(root).then(
    (result) => {
      evidence.runtimeCleanup = result;
    },
    (error) => {
      evidence.cleanupError = String(error);
      evidence.state = "failed";
      process.exitCode = 1;
    },
  );
  db?.close();
  evidence.finishedAt = new Date().toISOString();
  const name = process.env.MAESTRO_LIVE_CLEANUP_ONLY === "1" ? "cleanup.json" : "evidence.json";
  writeFileSync(join(root, name), JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${join(root, name)}`);
}
