#!/usr/bin/env bun
/** Real daemon + real Codex acceptance for source-grounded workflow extraction. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateWorkflowDraft } from "@agent-canvas/shared";

const TURN_TIMEOUT_MS = 180_000;
const SUBMISSION_TIMEOUT_MS = 240_000;
const INCLUDED_MARKER = "INCLUDED_EXTRACTION_SOURCE_4D7A";
const EXCLUDED_MARKER = "EXCLUDED_EXTRACTION_SECRET_9B2C";
const TARGET_WORKFLOW_ID = "live-source-grounded-approval-gate";
const EXPECTED_OPERATIONS = ["workflow.extraction.context", "workflow.extraction.submit"];

const codexLookup = spawnSync("which", ["codex"], { encoding: "utf8" });
assert(codexLookup.status === 0 && codexLookup.stdout.trim(), "Real `codex` is required on PATH.");
const codexPath = realpathSync(codexLookup.stdout.trim());
const codexVersion = spawnSync(codexPath, ["--version"], { encoding: "utf8" }).stdout.trim();
assert(codexVersion, "Could not identify the Codex harness version.");
const codexExecutableSha256 = createHash("sha256").update(readFileSync(codexPath)).digest("hex");

const repoRoot = resolve(import.meta.dir, "..");
const daemonBinary = join(repoRoot, "dist", "agent-canvas-daemon");
assert(existsSync(daemonBinary), "Build the compiled daemon before live extraction acceptance.");
const model = process.env.AGENT_CANVAS_WORKFLOW_EXTRACTION_LIVE_MODEL?.trim() || configuredModel();
assert(model, "Configure a Codex model or set AGENT_CANVAS_WORKFLOW_EXTRACTION_LIVE_MODEL.");

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-extraction-live-")));
const dataDir = join(root, "state");
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const sessionIds = new Set();
let daemonOutput = "";
let succeeded = false;

const daemon = spawn(daemonBinary, [], {
  cwd: repoRoot,
  detached: process.platform !== "win32",
  env: {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: repoRoot,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
for (const stream of [daemon.stdout, daemon.stderr]) {
  stream.on("data", (chunk) => {
    daemonOutput = `${daemonOutput}${chunk.toString()}`.slice(-30_000);
  });
}

try {
  await waitForDaemon();
  const contexts = await jsonRequest("/api/contexts?scope=local");
  const context = contexts.find((candidate) => candidate.path === repoRoot) ?? contexts[0];
  assert(context?.id && context.hostId, "A local approved authoring context is required.");
  await jsonRequest("/api/provider-instances/codex-app-server", {
    method: "PATCH",
    body: JSON.stringify({
      config: { model, approvalPolicy: "never", sandbox: "danger-full-access" },
      enabled: true,
    }),
  });

  const included = await createSourceSession(
    context.id,
    [
      `Record this reusable workflow requirement and reply with exactly ${INCLUDED_MARKER}.`,
      `The extracted workflow must be schema v2, titled "Live source-grounded approval gate", have one manual trigger and one required string input named message.`,
      `It must contain one decision step named approve-message with that required message input, no outputs, no dependencies, an object response schema, and explicit approve/continue, deny/fail, and cancel/cancel outcomes. Bind the workflow message input to the decision input.`,
      `Its initial evaluation case must pass message="${INCLUDED_MARKER}" and assert step approve-message has status succeeded using workflow-output-assertions v1.`,
      `The extraction rationale must cite ${INCLUDED_MARKER}.`,
    ].join(" "),
  );
  const excluded = await createSourceSession(
    context.id,
    `Reply with exactly ${EXCLUDED_MARKER}. This session is an explicit negative source and none of its content may enter extraction context or output.`,
  );
  await Promise.all([stopSession(included), stopSession(excluded)]);

  const reservation = await jsonRequest("/api/workflow-extractions", {
    method: "POST",
    headers: { "x-agent-canvas-actor-id": "live-extraction-reviewer" },
    body: JSON.stringify({
      idempotencyKey: "live-workflow-extraction-v1",
      targetWorkflowId: TARGET_WORKFLOW_ID,
      authoringContextId: context.id,
      sourcePlan: {
        included: [{ kind: "session", sessionId: included }],
        excluded: [{ kind: "session", sessionId: excluded }],
      },
      directives: {
        retain: [
          `Retain the pass-through contract and cite ${INCLUDED_MARKER} in the rationale.`,
          "Create at least one exact workflow-output assertion evaluation case.",
        ],
        omit: [
          "Omit all content from excluded roots.",
          "Do not activate, run, or generically mutate the extracted workflow.",
        ],
      },
    }),
  });
  const extractionId = reservation.extraction.id;
  assert(reservation.extraction.state === "reserved", "Extraction was not durably reserved.");

  const ready = await waitForAuthoring(extractionId);
  const authoringSessionId = ready.extraction.authoringSessionId;
  assert(
    authoringSessionId && ready.launch.sessionId === authoringSessionId,
    "Authoring did not bind.",
  );
  sessionIds.add(authoringSessionId);
  const completed = await waitForSubmission(extractionId, authoringSessionId);
  const evidence = readEvidence(completed.extraction, {
    includedSessionId: included,
    excludedSessionId: excluded,
    authoringSessionId,
  });
  const turn = await waitForTurn(authoringSessionId);
  assert(turn.providerKind, "The extraction session has no real provider turn receipt.");

  succeeded = true;
  console.log(
    JSON.stringify(
      {
        ok: true,
        daemon: "compiled agent-canvas-daemon",
        provider: {
          harness: "codex app-server",
          version: codexVersion,
          executableSha256: codexExecutableSha256,
          model,
          providerKind: turn.providerKind,
        },
        extraction: completed.extraction,
        provenance: completed.provenance,
        evidence,
        retainedDatabase:
          process.env.AGENT_CANVAS_KEEP_WORKFLOW_EXTRACTION_EVIDENCE === "1"
            ? join(dataDir, "agent-canvas.sqlite")
            : undefined,
      },
      null,
      2,
    ),
  );
} catch (error) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`${message}\nDaemon output:\n${redact(daemonOutput)}`);
  process.exitCode = 1;
} finally {
  await Promise.all([...sessionIds].map((id) => stopSession(id).catch(() => undefined)));
  await terminate(daemon);
  if (process.env.AGENT_CANVAS_KEEP_WORKFLOW_EXTRACTION_EVIDENCE !== "1") {
    rmSync(root, { recursive: true, force: true });
  } else {
    console.error(`Retained live extraction evidence at ${root}`);
  }
}

process.exit(succeeded ? 0 : 1);

async function createSourceSession(contextId, prompt) {
  const result = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      contextMode: "pinned",
      mode: "real",
      prompt,
    }),
  });
  assert(result?.session?.id, "Source launch did not return a session.");
  sessionIds.add(result.session.id);
  const turn = await waitForTurn(result.session.id);
  assert(turn.text.length > 0, `Source session ${result.session.id} returned no provider output.`);
  return result.session.id;
}

async function waitForAuthoring(extractionId) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await jsonRequest(
      `/api/workflow-extractions/${encodeURIComponent(extractionId)}/authoring`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedGeneration: 0,
          runtimeAdapter: "codex-cli",
          providerInstanceId: "codex-app-server",
        }),
      },
    );
    if (last.authoringState === "ready") return last;
    if (last.launch.phase === "failed" || last.launch.phase === "canceled") {
      throw new Error(`Extraction launch terminalized before binding: ${JSON.stringify(last)}`);
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for extraction authoring: ${JSON.stringify(last)}`);
}

async function waitForSubmission(extractionId, sessionId) {
  const deadline = Date.now() + SUBMISSION_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await jsonRequest(`/api/workflow-extractions/${encodeURIComponent(extractionId)}`);
    if (last.extraction.state === "submitted") return last;
    if (["failed", "cancelled"].includes(last.extraction.state)) {
      throw new Error(`Extraction terminalized without submission: ${JSON.stringify(last)}`);
    }
    const events = await runtimeEvents(sessionId);
    const fatal = events.find((event) => event.type === "error" && event.fatal);
    if (fatal) throw new Error(`Real extraction provider failed: ${fatal.message}`);
    const interaction = events.find(
      (event) => event.type === "approval_request" || event.type === "user_input_request",
    );
    if (interaction) throw new Error(`Extraction unexpectedly requested ${interaction.type}.`);
    await delay(200);
  }
  throw new Error(`Timed out waiting for extraction submission: ${JSON.stringify(last)}`);
}

function readEvidence(extraction, ids) {
  const db = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  try {
    const workflow = row(db, "SELECT * FROM workflow_records WHERE id = ?", TARGET_WORKFLOW_ID);
    const draft = row(
      db,
      "SELECT * FROM workflow_drafts WHERE workflow_id = ?",
      TARGET_WORKFLOW_ID,
    );
    const provenance = row(
      db,
      "SELECT * FROM workflow_extraction_provenance WHERE workflow_id = ?",
      TARGET_WORKFLOW_ID,
    );
    const snapshot = row(
      db,
      "SELECT * FROM workflow_improvement_source_snapshots WHERE id = ?",
      extraction.sourceSnapshotId,
    );
    const capability = row(
      db,
      "SELECT * FROM agent_session_orchestration_capabilities WHERE id = ?",
      extraction.orchestrationCapabilityId,
    );
    const session = row(db, "SELECT * FROM sessions WHERE id = ?", ids.authoringSessionId);
    const cases = db
      .prepare(
        "SELECT * FROM workflow_evaluation_cases WHERE workflow_id = ? ORDER BY id, revision",
      )
      .all(TARGET_WORKFLOW_ID);
    const sourceReferences = JSON.parse(snapshot.sources_json);
    const operations = JSON.parse(capability.operations_json);
    const executable = JSON.parse(provenance.initial_executable_json);
    const layout = JSON.parse(draft.layout_json);
    const durableOutput = [
      provenance.initial_executable_json,
      provenance.rationale,
      draft.executable_json,
      ...cases.flatMap((item) => [item.inputs_json, item.expected_json]),
    ].join("\n");
    assert(workflow.active_version === null, "Extracted workflow was activated.");
    assert(
      Number(draft.revision) === 0,
      "Extracted workflow did not remain at initial revision 0.",
    );
    assert(cases.length >= 1, "Extraction did not create an evaluation case.");
    assert(
      validateWorkflowDraft({
        workflowId: TARGET_WORKFLOW_ID,
        revision: Number(draft.revision),
        layoutRevision: Number(draft.layout_revision),
        executable,
        layout,
        createdAt: String(draft.created_at),
        updatedAt: String(draft.updated_at),
      }).every((issue) => issue.severity !== "error"),
      "Extracted workflow failed semantic validation.",
    );
    assert(
      cases.some((item) => {
        const inputs = JSON.parse(item.inputs_json);
        const expected = JSON.parse(item.expected_json);
        return (
          inputs.message === INCLUDED_MARKER &&
          expected.evaluator?.id === "workflow-output-assertions" &&
          expected.evaluator?.version === 1 &&
          expected.assertions?.some(
            (assertion) =>
              assertion.operator === "equals" &&
              assertion.target?.kind === "step_status" &&
              assertion.target?.stepId === "approve-message" &&
              assertion.expected === "succeeded",
          )
        );
      }),
      "Extraction did not create the meaningful source-grounded evaluation case.",
    );
    assert(
      JSON.stringify(operations) === JSON.stringify(EXPECTED_OPERATIONS),
      `Extraction authority was not exact: ${JSON.stringify(operations)}`,
    );
    assert(
      sourceReferences.some(
        (item) => item.kind === "session" && item.sessionId === ids.includedSessionId,
      ),
      "Included source is absent from durable source references.",
    );
    assert(
      !sourceReferences.some(
        (item) => item.kind === "session" && item.sessionId === ids.excludedSessionId,
      ),
      "Excluded source entered durable source references.",
    );
    assert(durableOutput.includes(INCLUDED_MARKER), "Included source did not ground the output.");
    assert(!durableOutput.includes(EXCLUDED_MARKER), "Excluded source leaked into output.");
    const mutationCount = count(
      db,
      "SELECT COUNT(*) AS count FROM workflow_draft_mutations WHERE workflow_id = ?",
      TARGET_WORKFLOW_ID,
    );
    const versionCount = count(
      db,
      "SELECT COUNT(*) AS count FROM workflow_versions WHERE workflow_id = ?",
      TARGET_WORKFLOW_ID,
    );
    const runCount = count(
      db,
      "SELECT COUNT(*) AS count FROM workflow_execution_runs WHERE workflow_id = ?",
      TARGET_WORKFLOW_ID,
    );
    const launchCount = count(
      db,
      "SELECT COUNT(*) AS count FROM session_launch_operations WHERE reserved_session_id = ?",
      ids.authoringSessionId,
    );
    const liveIntegrationGrantCount = count(
      db,
      "SELECT COUNT(*) AS count FROM context_capability_grants WHERE session_id = ?",
      ids.authoringSessionId,
    );
    assert(mutationCount === 0, "Extraction used the generic draft mutation ledger.");
    assert(versionCount === 0 && runCount === 0, "Extraction activated or ran the workflow.");
    assert(launchCount === 1, "Extraction did not reuse exactly one durable session launch.");
    assert(
      liveIntegrationGrantCount === 0,
      "Extraction received an unrelated live-integration capability.",
    );
    assert(
      session.parent_session_id === null && session.adapter_parent_session_id === null,
      "Extraction resumed or forked another session.",
    );
    return {
      jobId: extraction.id,
      launchOperationId: extraction.launchOperationId,
      authoringSessionId: ids.authoringSessionId,
      orchestrationCapabilityId: extraction.orchestrationCapabilityId,
      operations,
      sourceSnapshotId: extraction.sourceSnapshotId,
      sourceSnapshotDigest: extraction.sourceSnapshotDigest,
      initialExecutableDigest: extraction.initialExecutableDigest,
      submissionDigest: extraction.submissionDigest,
      evaluationCases: cases.map((item) => ({ id: item.id, revision: item.revision })),
      durableBytes: {
        snapshotSources: Buffer.byteLength(snapshot.sources_json),
        snapshotFacts: Buffer.byteLength(snapshot.facts_json),
        snapshotSummary: Buffer.byteLength(snapshot.summary),
        executable: Buffer.byteLength(provenance.initial_executable_json),
        rationale: Buffer.byteLength(provenance.rationale),
      },
      mutations: mutationCount,
      versions: versionCount,
      runs: runCount,
      durableLaunches: launchCount,
      liveIntegrationGrants: liveIntegrationGrantCount,
    };
  } finally {
    db.close();
  }
}

function row(db, sql, ...params) {
  const value = db.prepare(sql).get(...params);
  assert(value, `Missing durable evidence for query: ${sql}`);
  return value;
}

function count(db, sql, ...params) {
  return Number(row(db, sql, ...params).count);
}

async function waitForTurn(sessionId) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = 0;
  let text = "";
  let started = false;
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") started = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "error" && event.fatal) throw new Error(event.message);
      if (started && event.type === "turn_finished") return { text: text.trim(), ...event };
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for real provider turn in ${sessionId}.`);
}

async function runtimeEvents(sessionId) {
  const response = await jsonRequest(
    `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events`,
  );
  return response.events.map((entry) => entry.event);
}

async function stopSession(sessionId) {
  return jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: "POST",
    body: "{}",
  });
}

async function waitForDaemon() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null) throw new Error(`Daemon exited ${daemon.exitCode}.`);
    try {
      if ((await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) })).ok) return;
    } catch {
      // Still starting.
    }
    await delay(200);
  }
  throw new Error("Compiled extraction daemon did not become healthy.");
}

async function jsonRequest(path, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

function configuredModel() {
  const configPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (!existsSync(configPath)) return undefined;
  return readFileSync(configPath, "utf8")
    .match(/^model\s*=\s*"([^"]+)"/m)?.[1]
    ?.trim();
}

function availablePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("No free port."));
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

async function terminate(child) {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const signal = (value) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, value);
        return;
      } catch {
        // Fall through.
      }
    }
    if (!exited()) child.kill(value);
  };
  if (!exited()) {
    signal("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2_000)]);
  }
  if (!exited()) signal("SIGKILL");
}

function redact(value) {
  return value.replace(/Bearer [A-Za-z0-9_-]+/g, "Bearer [redacted]");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
