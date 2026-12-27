import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TURN_TIMEOUT_MS = 180_000;
const DAEMON_TIMEOUT_MS = 20_000;
const MARKER_A = "PINNED_WORK_REVISION_A_7F2A";
const MARKER_B = "CURRENT_WORK_REVISION_B_91BC";
const DECISION_MARKER = "PROMOTED_DECISION_CONTEXT_C_4D8E";
const AGENT_OUTPUT_MARKER = "AGENT_CAPTURED_OUTPUT_D_3C9F";
const AGENT_CAPTURE_ACK = "AGENT_OUTPUT_CAPTURED_OK_6B1E";

const codexLookup = spawnSync("which", ["codex"], { encoding: "utf8" });
if (codexLookup.status !== 0 || !codexLookup.stdout.trim()) {
  throw new Error("Live context-work acceptance requires the real `codex` harness on PATH.");
}
const codexPath = realpathSync(codexLookup.stdout.trim());
const codexVersionResult = spawnSync(codexPath, ["--version"], { encoding: "utf8" });
if (codexVersionResult.status !== 0 || !codexVersionResult.stdout.trim()) {
  throw new Error("Live context-work acceptance could not identify the Codex harness version.");
}
const codexVersion = codexVersionResult.stdout.trim().slice(0, 256);
const codexExecutableSha256 = createHash("sha256").update(readFileSync(codexPath)).digest("hex");

const cwd = resolve(".");
const daemonBinary = join(cwd, "dist", "agent-canvas-daemon");
if (!existsSync(daemonBinary)) {
  throw new Error("Build the compiled daemon before running live context-work acceptance.");
}

const model = process.env.AGENT_CANVAS_CONTEXT_WORK_LIVE_MODEL?.trim() || configuredCodexModel();
if (!model) {
  throw new Error(
    "Set AGENT_CANVAS_CONTEXT_WORK_LIVE_MODEL or configure an explicit model in ~/.codex/config.toml.",
  );
}

const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-context-work-live-")));
const dataDir = join(root, "state");
const sourcePath = join(root, "provider-context.txt");
const sessions = new Set();
let daemonOutput = "";

const daemon = spawn(daemonBinary, [], {
  cwd,
  // Give the verifier a process group so cleanup also reaps provider
  // subprocesses (for example `codex app-server`) spawned by the daemon.
  detached: process.platform !== "win32",
  env: {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: `${cwd}:${root}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
for (const stream of [daemon.stdout, daemon.stderr]) {
  stream.on("data", (chunk) => {
    daemonOutput = `${daemonOutput}${chunk.toString()}`.slice(-20_000);
  });
}

try {
  await waitForDaemon();
  const canvases = await jsonRequest("/api/canvases");
  const canvasId = canvases[0]?.id;
  assert(canvasId, "Live verifier could not initialize the default canvas.");
  const snapshot = await jsonRequest("/api/snapshot?scope=local");
  const context =
    snapshot.contexts.find(
      (candidate) => candidate.hostId === snapshot.host.id && candidate.path === cwd,
    ) ?? snapshot.contexts[0];
  assert(context?.id, "Live verifier could not resolve a local runtime context.");

  await jsonRequest("/api/provider-instances/codex-app-server", {
    method: "PATCH",
    body: JSON.stringify({
      config: { model, approvalPolicy: "never", sandbox: "danger-full-access" },
      enabled: true,
    }),
  });

  const connection = await jsonRequest("/api/data-connections", {
    method: "POST",
    body: JSON.stringify({ kind: "local-files", label: "V7/V8 live acceptance" }),
  });
  writeFileSync(sourcePath, `${MARKER_A}\n`, { mode: 0o600 });
  const firstCapture = await jsonRequest("/api/data-sources/capture-file", {
    method: "POST",
    body: JSON.stringify({
      connectionId: connection.id,
      path: sourcePath,
      mode: "managed_copy",
      canvasId,
      sensitivity: "internal",
    }),
  });
  assert(firstCapture.objectId, "Initial capture did not create a selectable source object.");

  const template = await jsonRequest("/api/work/templates", {
    method: "POST",
    body: JSON.stringify({
      title: "V7/V8 live context verifier",
      objective: "Prove pinned, updated, rerun, and reproduced context values",
      prompt: markerPrompt("Read the pinned provider context"),
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      runtimeHostId: context.hostId,
      filesystemContextId: context.id,
      contextMode: "pinned",
      contextSelection: {
        selectedObjectIds: [firstCapture.objectId],
        canvasId,
        scopeKind: "selected_object",
      },
      liveCapabilities: [],
    }),
  });

  const original = trackSession(
    await jsonRequest("/api/work/runs", {
      method: "POST",
      body: JSON.stringify({ templateId: template.id }),
    }),
  );
  const originalTurn = await waitForTurn(original.session.id);
  assertMarker(originalTurn.text, MARKER_A, MARKER_B, "original pinned run");
  const originalRuntime = await assertRuntimeEvidence(original.run.id, original.session.id);

  writeFileSync(sourcePath, `${MARKER_B}\n`, { mode: 0o600 });
  const refreshed = await jsonRequest(
    `/api/data-sources/${encodeURIComponent(firstCapture.item.id)}/refresh`,
    { method: "POST", body: "{}" },
  );
  assert(
    refreshed.revision.id !== firstCapture.revision.id,
    "Source refresh did not create a new immutable revision.",
  );

  const rerun = trackSession(
    await jsonRequest(`/api/work/runs/${encodeURIComponent(original.run.id)}/rerun`, {
      method: "POST",
      body: "{}",
    }),
  );
  const rerunTurn = await waitForTurn(rerun.session.id);
  assertMarker(rerunTurn.text, MARKER_B, MARKER_A, "current-context rerun");
  const rerunRuntime = await assertRuntimeEvidence(rerun.run.id, rerun.session.id);

  const reproduction = trackSession(
    await jsonRequest(`/api/work/runs/${encodeURIComponent(original.run.id)}/reproduce`, {
      method: "POST",
      body: "{}",
    }),
  );
  const reproductionTurn = await waitForTurn(reproduction.session.id);
  assertMarker(reproductionTurn.text, MARKER_A, MARKER_B, "exact reproduction");
  const reproductionRuntime = await assertRuntimeEvidence(
    reproduction.run.id,
    reproduction.session.id,
  );
  assert(
    original.run.contextPackageId !== rerun.run.contextPackageId,
    "Rerun did not rebuild the current context selection.",
  );
  assert(
    reproduction.run.contextPackageId === original.run.contextPackageId,
    "Exact reproduction did not retain the original context package.",
  );
  assert(
    reproduction.run.reproductionOfRunId === original.run.id,
    "Exact reproduction lineage does not identify the original run.",
  );

  const beforeFollowUp = await eventCursor(original.session.id);
  await jsonRequest(`/api/work/runs/${encodeURIComponent(original.run.id)}/continue`, {
    method: "POST",
    body: JSON.stringify({ text: markerPrompt("Read the same pinned context again") }),
  });
  const sameContextTurn = await waitForTurn(original.session.id, beforeFollowUp);
  assertMarker(sameContextTurn.text, MARKER_A, MARKER_B, "same-context continuation");

  const updatedContinuation = trackSession(
    await jsonRequest(`/api/work/runs/${encodeURIComponent(original.run.id)}/continue`, {
      method: "POST",
      body: JSON.stringify({
        text: markerPrompt("Read the explicitly updated context"),
        contextMode: "pinned",
        contextPackageId: rerun.run.contextPackageId,
      }),
    }),
  );
  const updatedTurn = await waitForTurn(updatedContinuation.session.id);
  assertMarker(updatedTurn.text, MARKER_B, MARKER_A, "explicit context update");
  assert(
    updatedContinuation.continuation.previousContextPackageId === original.run.contextPackageId,
    "Context-update lineage did not retain the previous package.",
  );
  assert(
    updatedContinuation.continuation.nextContextPackageId === rerun.run.contextPackageId,
    "Context-update lineage did not retain the next package.",
  );

  const agentActorSessionId = updatedContinuation.session.id;
  const beforeAgentCapture = await eventCursor(agentActorSessionId);
  await jsonRequest(`/api/work/runs/${encodeURIComponent(original.run.id)}/continue`, {
    method: "POST",
    body: JSON.stringify({
      text: agentOutputCapturePrompt(canvasId),
    }),
  });
  const agentCaptureTurn = await waitForTurn(agentActorSessionId, beforeAgentCapture);
  assert(
    agentCaptureTurn.text.includes(AGENT_CAPTURE_ACK),
    `actual Codex did not acknowledge agent output capture; received ${agentCaptureTurn.text}.`,
  );
  const delegatedRuns = (await jsonRequest("/api/work/runs")).filter(
    (candidate) =>
      candidate.createdBy === `agent-session:${agentActorSessionId}` &&
      candidate.objective === "Live agent-output capture acceptance",
  );
  assert(delegatedRuns.length === 1, "Actual Codex did not create exactly one bounded child run.");
  for (const sessionId of delegatedRuns[0].sessionIds) sessions.add(sessionId);
  const agentOutputs = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(delegatedRuns[0].id)}/outputs`,
  );
  assert(agentOutputs.length === 1, "Actual Codex did not capture exactly one child-run output.");
  const agentOutput = agentOutputs[0];
  assert(
    agentOutput.kind === "report" && agentOutput.title === "Live agent-captured report",
    "Actual Codex captured the wrong output shape.",
  );
  assert(
    agentOutput.metadata?.capturedByAgentSessionId === agentActorSessionId &&
      agentOutput.metadata?.mediaType === "text/plain" &&
      agentOutput.metadata?.acceptanceScenario === "V7-agent-output",
    "Agent-captured output did not retain daemon-owned actor and media provenance.",
  );
  assert(
    agentOutput.promotedSourceItemId,
    "Actual Codex did not promote its captured output to reusable context.",
  );
  const agentOutputBytes = Buffer.from(`${AGENT_OUTPUT_MARKER}\n`, "utf8");
  assert(
    agentOutput.contentSha256 === createHash("sha256").update(agentOutputBytes).digest("hex"),
    "Agent-captured output did not retain the expected content hash.",
  );

  const decisionBytes = Buffer.from(`${DECISION_MARKER}\n`, "utf8");
  const decisionSha256 = createHash("sha256").update(decisionBytes).digest("hex");
  await blobRequest(decisionSha256, decisionBytes);
  const output = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(original.run.id)}/outputs`,
    {
      method: "POST",
      body: JSON.stringify({
        sessionId: original.session.id,
        kind: "conversation_decision",
        title: "Promoted V7 decision",
        contentRef: `agent-canvas://blobs/${decisionSha256}`,
        contentSha256: decisionSha256,
        metadata: { acceptanceScenario: "V7" },
      }),
    },
  );
  const promoted = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(original.run.id)}/outputs/${encodeURIComponent(output.id)}/promote`,
    {
      method: "POST",
      body: JSON.stringify({ sensitivity: "internal" }),
    },
  );
  assert(promoted.promotedSourceItemId, "Conversation decision was not promoted to a source.");
  const placed = await jsonRequest(
    `/api/data-sources/${encodeURIComponent(promoted.promotedSourceItemId)}/place`,
    { method: "POST", body: JSON.stringify({ canvasId }) },
  );
  const reuse = trackSession(
    await jsonRequest("/api/work/runs", {
      method: "POST",
      body: JSON.stringify({
        objective: "Reuse the promoted conversation decision",
        prompt: markerPrompt("Read the promoted decision context"),
        runtimeAdapter: "codex-cli",
        providerInstanceId: "codex-app-server",
        runtimeHostId: context.hostId,
        filesystemContextId: context.id,
        contextMode: "pinned",
        contextSelection: {
          selectedObjectIds: [placed.objectId],
          canvasId,
          scopeKind: "selected_object",
        },
      }),
    }),
  );
  const reuseTurn = await waitForTurn(reuse.session.id);
  assertMarker(reuseTurn.text, DECISION_MARKER, MARKER_A, "promoted-output reuse");

  console.log(
    JSON.stringify(
      {
        ok: true,
        daemon: "compiled agent-canvas-daemon",
        harness: "codex app-server",
        harnessVersion: codexVersion,
        harnessExecutableSha256: codexExecutableSha256,
        model,
        V7: {
          sameContextSessionId: original.session.id,
          updatedContextSessionId: updatedContinuation.session.id,
          previousContextPackageId: updatedContinuation.continuation.previousContextPackageId,
          nextContextPackageId: updatedContinuation.continuation.nextContextPackageId,
          promotedSourceItemId: promoted.promotedSourceItemId,
          agentCapturedOutputId: agentOutput.id,
          agentCapturedSourceItemId: agentOutput.promotedSourceItemId,
          agentCapturedChildRunId: delegatedRuns[0].id,
          reuseRunId: reuse.run.id,
          observed: [MARKER_A, MARKER_B, DECISION_MARKER, AGENT_OUTPUT_MARKER],
        },
        V8: {
          originalRunId: original.run.id,
          rerunId: rerun.run.id,
          reproductionId: reproduction.run.id,
          originalContextPackageId: original.run.contextPackageId,
          rerunContextPackageId: rerun.run.contextPackageId,
          reproductionContextPackageId: reproduction.run.contextPackageId,
          observed: { original: MARKER_A, rerun: MARKER_B, reproduction: MARKER_A },
          runtime: {
            original: originalRuntime,
            rerun: rerunRuntime,
            reproduction: reproductionRuntime,
          },
        },
      },
      null,
      2,
    ),
  );
} catch (error) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  const diagnostics = await collectFailureDiagnostics().catch((diagnosticError) => ({
    diagnosticError:
      diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
  }));
  console.error(
    `${message}\nSafe runtime diagnostics:\n${redact(JSON.stringify(diagnostics, null, 2))}\nDaemon output:\n${redact(daemonOutput)}`,
  );
  process.exitCode = 1;
} finally {
  // Provider shutdown can wait on harness I/O. Bound all graceful stops in
  // parallel, then terminate the isolated daemon process group unconditionally.
  await Promise.all(
    [...sessions].map((sessionId) =>
      fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined),
    ),
  );
  await terminate(daemon);
  rmSync(root, { recursive: true, force: true });
}

// Bun can retain idle HTTP/provider handles after the isolated process tree is
// gone. This executable has completed all cleanup at this point, so terminate
// deterministically with the recorded verification result.
process.exit(process.exitCode ?? 0);

function markerPrompt(action) {
  return `${action}. Inspect the Agent Canvas external-context manifest and materialized files. Reply with only the exact all-caps marker found in the relevant content, with no formatting or commentary.`;
}

function agentOutputCapturePrompt(canvasId) {
  return `Use the private agent-canvas MCP tools to perform these steps in order:
1. Call start_context_work exactly once with objective "Live agent-output capture acceptance", prompt "Reply with CHILD_OUTPUT_RUN_READY_824A only.", runtimeAdapter "codex-cli", and contextMode "pinned".
2. From that tool result, take the returned child run id. Call capture_context_work_output exactly once for that run with kind "report", title "Live agent-captured report", content exactly "${AGENT_OUTPUT_MARKER}\\n", mediaType "text/plain", metadata {"acceptanceScenario":"V7-agent-output"}, and promote {"canvasId":"${canvasId}","sensitivity":"internal"}.
3. Only after both tools succeed, reply with exactly ${AGENT_CAPTURE_ACK}. Do not describe the steps and do not include any other text.`;
}

function trackSession(response) {
  assert(response?.session?.id, "Work launch did not return a session id.");
  sessions.add(response.session.id);
  return response;
}

async function waitForDaemon() {
  const deadline = Date.now() + DAEMON_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) })).ok) return;
    } catch {
      // The daemon is still starting.
    }
    await delay(200);
  }
  throw new Error("Compiled live-verification daemon did not become healthy.");
}

async function waitForTurn(sessionId, afterSequence = 0) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = afterSequence;
  let text = "";
  let sawTurn = false;
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "approval_request" || event.type === "user_input_request") {
        throw new Error(`Real harness unexpectedly requested interaction: ${event.type}.`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Real harness failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") return { text: text.trim(), cursor };
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for real harness turn in session ${sessionId}.`);
}

async function eventCursor(sessionId) {
  const response = await jsonRequest(
    `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events`,
  );
  return response.lastSequence ?? 0;
}

async function assertRuntimeEvidence(runId, sessionId) {
  const run = await jsonRequest(`/api/work/runs/${encodeURIComponent(runId)}`);
  const runtime = run.runtimeSnapshot.find((candidate) => candidate.sessionId === sessionId);
  assert(runtime, `Work run ${runId} did not retain runtime evidence for ${sessionId}.`);
  assert(
    runtime.reportedModel === model,
    `Work run ${runId} reported model ${String(runtime.reportedModel)} instead of ${model}.`,
  );
  assert(runtime.modelProvider, `Work run ${runId} did not retain its model provider.`);
  return {
    providerInstanceId: runtime.providerInstanceId,
    transport: runtime.transport,
    configuredModel: runtime.configuredModel,
    reportedModel: runtime.reportedModel,
    modelProvider: runtime.modelProvider,
  };
}

function assertMarker(text, expected, forbidden, label) {
  assert(text.includes(expected), `${label} did not observe ${expected}; received ${text}.`);
  assert(
    !text.includes(forbidden),
    `${label} incorrectly observed ${forbidden}; received ${text}.`,
  );
}

async function jsonRequest(path, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} returned ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

async function blobRequest(sha256, bytes) {
  const response = await fetch(`${baseUrl}/api/content/blobs/${sha256}`, {
    method: "PUT",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(bytes.byteLength),
    },
    body: bytes,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Managed decision upload failed: ${await response.text()}`);
}

async function collectFailureDiagnostics() {
  const runs = await jsonRequest("/api/work/runs");
  const activeSessions = await jsonRequest("/api/sessions?scope=local");
  const runtimeEvents = {};
  for (const session of activeSessions) {
    runtimeEvents[session.id] = await jsonRequest(
      `/api/sessions/${encodeURIComponent(session.id)}/runtime-events`,
    );
  }
  return { runs, sessions: activeSessions, runtimeEvents };
}

function configuredCodexModel() {
  const configPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (!existsSync(configPath)) return undefined;
  const match = readFileSync(configPath, "utf8").match(/^model\s*=\s*"([^"]+)"/m);
  return match?.[1]?.trim();
}

function availablePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a live-verification port."));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

async function terminate(child) {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const signalTree = (signal) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The process group may already be gone; fall back to the direct child.
      }
    }
    if (!exited()) child.kill(signal);
  };
  if (!exited()) {
    signalTree("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2_000)]);
  }
  if (!exited()) {
    signalTree("SIGKILL");
    await Promise.race([once(child, "exit"), delay(2_000)]).catch(() => undefined);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function redact(value) {
  return value
    .replace(/Bearer [A-Za-z0-9_-]+/g, "Bearer [redacted]")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/g, "$1[redacted]@");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
