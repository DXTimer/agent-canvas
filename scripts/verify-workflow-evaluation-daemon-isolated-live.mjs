#!/usr/bin/env bun
import { readRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
/** Real daemon + Agent Canvas-managed checkout + real Codex isolated evaluation acceptance. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalWorkflowJson } from "../packages/shared/src/workflow-domain";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";
const model = process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_MODEL ?? "gpt-6-astra";
const evidencePath =
  process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_ISOLATED_EVIDENCE_PATH ??
  join(tmpdir(), "agent-canvas-workflow-evaluation-isolated-live-evidence.json");
const preserveFailed = process.env.AGENT_CANVAS_PRESERVE_FAILED_WORKFLOW_EVALUATION === "1";
const startedAt = new Date().toISOString();
const diagnostic = {};
let succeeded = false;

function check(condition, message, detail) {
  if (condition) {
    console.log(`  ok: ${message}`);
    return;
  }
  throw new Error(
    `${message}${detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2)}`}`,
  );
}

function sha256(value) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /(authorization|cookie|credential|password|secret|token|api.?key|env)/iu.test(key)
        ? "[REDACTED]"
        : redactSecrets(item),
    ]),
  );
}

async function unusedPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(read, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(250);
  }
  throw new Error(`Timed out after ${timeoutMs}ms. Last observation: ${String(last)}`);
}

function startDaemon({ port, dataDir, allowedRoot }) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: `${repoRoot}:${allowedRoot}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function stopDaemon(daemon) {
  if (!daemon || daemon.child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => daemon.child.once("exit", resolveExit));
  daemon.child.kill("SIGTERM");
  const timer = setTimeout(() => daemon.child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

async function waitForDaemon(base, daemon) {
  return waitFor(async () => {
    if (daemon.child.exitCode !== null) {
      throw new Error(`Daemon exited ${daemon.child.exitCode}.\n${daemon.log.join("")}`);
    }
    const response = await fetch(`${base}/health`);
    return response.ok ? true : undefined;
  }, 30_000);
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      origin,
      "x-agent-canvas-actor-id": "workflow-evaluation-isolated-live",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

function baseExecutable() {
  const stringSchema = { type: "string" };
  return {
    documentSchemaVersion: 1,
    title: "Isolated workflow evaluation acceptance",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "markdown", schema: stringSchema, required: true }],
    steps: [
      {
        id: "produce",
        title: "Produce baseline",
        kind: "decision",
        question: "Confirm the baseline source run.",
        inputSchema: { type: "object" },
        outcomes: [
          { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
          { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
      },
    ],
    dataBindings: [
      {
        id: "markdown-output",
        source: { kind: "step_output", stepId: "produce", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function agentStep(id, profileId, dependsOn, outputId, expected) {
  const stringSchema = { type: "string" };
  return {
    id,
    title: `Isolated ${id}`,
    kind: "agent",
    objective: `Do not use tools or modify files. Return a successful workflow result whose outputs.${outputId} is exactly '${expected}'.`,
    dependsOn,
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [{ id: outputId, schema: stringSchema, required: true }],
    execution: {
      profileId,
      profile: { id: profileId, version: 1 },
      context: { kind: "run_default" },
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" },
      limits: { timeoutMs: 120_000 },
      resultContract: {
        acceptance: "accept_valid_report",
        outputSchema: {
          type: "object",
          properties: { [outputId]: stringSchema },
          required: [outputId],
          additionalProperties: false,
        },
      },
    },
  };
}

function proposalBody({ draft, activeVersion, sourceSnapshotId, profileId }) {
  const expected = "# Isolated workflow evaluation accepted";
  return {
    baseDraftRevision: draft.revision,
    baseLayoutRevision: draft.layoutRevision,
    baseVersion: activeVersion.version,
    baseExecutableDigest: activeVersion.digest,
    sourceSnapshotIds: [sourceSnapshotId],
    mutations: [
      {
        type: "add_step",
        step: agentStep("prepare", profileId, [], "note", "prepared in managed checkout"),
      },
      {
        type: "replace_step",
        stepId: "produce",
        step: agentStep("produce", profileId, ["prepare"], "markdown", expected),
      },
    ],
    rationale: "Verify a two-agent candidate inside an Agent Canvas-managed checkout.",
    evaluationCases: [
      {
        id: "isolated-provider-accepted",
        revision: 1,
        title: "Managed-checkout provider output passes canonical assertions",
        inputs: {},
        expected: {
          evaluator: { id: "workflow-output-assertions", version: 1 },
          assertions: [
            {
              id: "exact-markdown",
              operator: "equals",
              target: { kind: "run_output", path: ["markdown"] },
              expected,
            },
            {
              id: "prepare-succeeded",
              operator: "equals",
              target: { kind: "step_status", stepId: "prepare" },
              expected: "succeeded",
            },
            {
              id: "produce-succeeded",
              operator: "equals",
              target: { kind: "step_status", stepId: "produce" },
              expected: "succeeded",
            },
          ],
        },
        sourceSnapshotIds: [sourceSnapshotId],
      },
    ],
  };
}

async function waitForEvaluation(base, workflowId, proposalId, evaluationId) {
  return waitFor(async () => {
    const response = await api(
      base,
      `/api/workflows/${workflowId}/improvement-proposals/${proposalId}/evaluations/${evaluationId}/reconcile`,
      { method: "POST" },
    );
    if (response.status !== 200) throw new Error(JSON.stringify(response));
    const job = response.body.job;
    if (["completed", "failed", "inconclusive", "waiting_human"].includes(job.state)) return job;
    return undefined;
  });
}

function observationFor(run) {
  return {
    runId: run.id,
    executableDigest: run.workflowDigest,
    outputs: run.outputs,
    steps: run.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status,
      outputs: step.outputs,
    })),
    artifacts: run.artifacts.map((artifact) => ({
      id: artifact.id,
      stepId: artifact.stepId,
      kind: artifact.kind,
      ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}),
      digest: artifact.digest,
    })),
  };
}

function isolatedReceiptsMatch({
  receiptRecords,
  runAttemptRecords,
  providerBindings,
  providerEvents,
  runId,
  managedContextId,
  managedRevisionId,
  profile,
  provider,
}) {
  const stepIds = new Set(receiptRecords.map((receipt) => receipt.step_id));
  return (
    receiptRecords.length === 2 &&
    runAttemptRecords.length === 2 &&
    stepIds.size === 2 &&
    stepIds.has("prepare") &&
    stepIds.has("produce") &&
    receiptRecords.every((receipt) => {
      const runAttempt = runAttemptRecords.find(
        (candidate) => candidate.executor_id === receipt.id,
      );
      const binding = providerBindings.find(
        (candidate) => candidate?.session_id === receipt.session_id,
      );
      const events = providerEvents.find((candidate) => candidate.sessionId === receipt.session_id);
      const resolved = JSON.parse(receipt.resolved_execution_json);
      return (
        runAttempt?.executor_id === receipt.id &&
        runAttempt?.run_id === receipt.run_id &&
        receipt.run_id === runId &&
        runAttempt?.step_id === receipt.step_id &&
        runAttempt?.attempt === receipt.attempt &&
        runAttempt?.attempt_fence === receipt.attempt_fence &&
        runAttempt?.effect_id === receipt.effect_id &&
        runAttempt?.status === "succeeded" &&
        runAttempt?.result_digest === receipt.result_digest &&
        receipt.state === "succeeded" &&
        Boolean(receipt.session_id) &&
        binding?.provider_instance_id === provider.id &&
        events?.events.some(({ event }) => event.type === "turn_finished") === true &&
        resolved.contextId === managedContextId &&
        resolved.contextRevisionId === managedRevisionId &&
        resolved.profile?.id === profile.id &&
        resolved.profile?.version === profile.version &&
        resolved.profileDigest === profile.digest &&
        resolved.providerInstanceId === provider.id &&
        resolved.runtimeAdapter === provider.kind &&
        resolved.providerTransport === provider.transport &&
        /^[a-f0-9]{64}$/u.test(resolved.providerConfigDigest) &&
        resolved.runtimeMode === "approval-required" &&
        resolved.authority?.mode === "read_only" &&
        resolved.capabilityReferences?.length === 0 &&
        resolved.skillReferences?.length === 0 &&
        resolved.mcpReferences?.length === 0
      );
    })
  );
}

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-isolated-live-repo-")));
const repository = join(workRoot, "subject");
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-isolated-live-data-"));
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
const workflowId = `evaluation-isolated-live-${Date.now()}`;
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "evaluation@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Evaluation Acceptance"]);
  mkdirSync(join(repository, ".wt"), { recursive: true });
  writeFileSync(join(repository, ".wt", "worktrees.json"), "{}\n");
  writeFileSync(join(repository, "README.md"), "# Isolated workflow evaluation acceptance\n");
  execFileSync("git", ["-C", repository, "add", "README.md", ".wt/worktrees.json"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const contextRevisionId = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  console.log("[1] start production daemon and configure bounded real-provider resources");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  const project = await api(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "workflow-evaluation-isolated-live",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "fixture repository registered through product API", project);
  const contexts = (await api(base, "/api/contexts?scope=local")).body;
  const baseContext = contexts.find((candidate) => candidate.path === repository);
  check(Boolean(baseContext), "base filesystem context resolved", contexts);
  const providers = (await api(base, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (candidate) =>
      candidate.id === "codex-app-server" && candidate.transport === "codex-app-server",
  );
  check(Boolean(provider), "real Codex app-server provider is enabled", providers);
  const profileResponse = await api(base, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: `workflow-evaluation-isolated-${Date.now()}`,
      version: 1,
      title: "Isolated evaluation live acceptance",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "approval-required",
      model,
    }),
  });
  check(profileResponse.status === 201, "immutable execution profile created", profileResponse);
  const profile = profileResponse.body.profile;

  console.log("[2] provision and retain an Agent Canvas-managed checkout boundary");
  const provisioned = await api(base, "/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: baseContext.id,
      runtimeAdapter: provider.kind,
      providerInstanceId: provider.id,
      mode: "real",
      title: "Isolated evaluation checkout provisioner",
      prompt: "Reply exactly ready. Do not use tools or modify files.",
      launchOptions: { runtimeMode: "approval-required" },
      worktree: {
        create: true,
        branch: `isolated-evaluation-${Date.now()}`,
      },
    }),
  });
  check(
    provisioned.status === 201,
    "managed checkout provisioned through session API",
    provisioned,
  );
  const provisioner = provisioned.body.session;
  const managedContexts = (await api(base, "/api/contexts?scope=local")).body;
  const managedContext = managedContexts.find(
    (candidate) => candidate.id === provisioner.contextId,
  );
  const managedRevisionId = managedContext
    ? execFileSync("git", ["-C", managedContext.path, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim()
    : undefined;
  check(
    managedContext?.type === "repo_worktree" &&
      managedContext.managedBy === "agent-canvas" &&
      managedContext.ownerSessionId === provisioner.id &&
      realpathSync(managedContext.path) !== repository &&
      managedRevisionId === contextRevisionId,
    "managed context pins the fixture checkout revision",
    { provisioner, managedContext, managedRevisionId, contextRevisionId },
  );
  const managedStatusBefore = execFileSync(
    "git",
    ["-C", managedContext.path, "status", "--porcelain"],
    { encoding: "utf8" },
  );
  check(managedStatusBefore === "", "managed checkout starts clean", managedStatusBefore);
  const stopped = await api(base, `/api/sessions/${provisioner.id}/stop`, { method: "POST" });
  check(
    stopped.status === 200,
    "provisioner stopped while managed context remained retained",
    stopped,
  );

  console.log("[3] create baseline, activate it, and capture an authorized source snapshot");
  const created = await api(base, "/api/workflows", {
    method: "POST",
    body: JSON.stringify({ workflowId, executable: baseExecutable() }),
  });
  check(created.status === 201, "standalone workflow created", created);
  const activated = await api(base, `/api/workflows/${workflowId}/activate`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision: 0, expectedLayoutRevision: 0 }),
  });
  check(activated.status === 200, "baseline activated", activated);
  const activeVersion = activated.body.version;
  const baselineStart = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({
      workflowId,
      inputs: {},
      execution: {
        contextId: baseContext.id,
        contextRevisionId,
        providerInstanceId: provider.id,
        runtimeMode: "approval-required",
      },
    }),
  });
  check(
    baselineStart.status === 201 && baselineStart.body.run.status === "waiting_human",
    "baseline requested explicit human decision",
    baselineStart,
  );
  const baselineRunId = baselineStart.body.run.id;
  const decisions = (await api(base, `/api/workflow-runs/${baselineRunId}/decisions`)).body
    .decisions;
  const responded = await api(
    base,
    `/api/workflow-runs/${baselineRunId}/decisions/${decisions[0].id}/respond`,
    {
      method: "POST",
      body: JSON.stringify({
        outcomeId: "continue",
        response: { markdown: "# Isolated baseline" },
        reason: "Create bounded proposal source evidence.",
      }),
    },
  );
  check(
    responded.status === 200 && responded.body.run.status === "succeeded",
    "baseline source run completed without provider execution",
    responded,
  );
  const sourceResponse = await api(base, `/api/workflows/${workflowId}/improvement-sources`, {
    method: "POST",
    body: JSON.stringify({ selections: [{ kind: "workflow_run", runId: baselineRunId }] }),
  });
  check(sourceResponse.status === 201, "authorized source snapshot captured", sourceResponse);
  const before = await api(base, `/api/workflows/${workflowId}`);
  const beforeDraft = canonicalWorkflowJson(before.body.draft);
  const beforeSelections = canonicalWorkflowJson(before.body.selections);

  console.log("[4] evaluate the immutable two-agent candidate in isolated mode");
  const proposalResponse = await api(base, `/api/workflows/${workflowId}/improvement-proposals`, {
    method: "POST",
    body: JSON.stringify(
      proposalBody({
        draft: before.body.draft,
        activeVersion,
        sourceSnapshotId: sourceResponse.body.snapshot.id,
        profileId: profile.id,
      }),
    ),
  });
  check(
    proposalResponse.status === 201,
    "review-only two-agent proposal created",
    proposalResponse,
  );
  const proposal = proposalResponse.body.proposal;
  const started = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${proposal.id}/evaluations`,
    {
      method: "POST",
      body: JSON.stringify({
        mode: "isolated",
        caseId: "isolated-provider-accepted",
        caseRevision: 1,
        idempotencyKey: `isolated-provider-${Date.now()}`,
        execution: {
          contextId: managedContext.id,
          contextRevisionId: managedRevisionId,
          providerInstanceId: provider.id,
          runtimeMode: "approval-required",
        },
      }),
    },
  );
  check(started.status === 201, "isolated evaluation started", started);
  const job = await waitForEvaluation(base, workflowId, proposal.id, started.body.job.id);
  diagnostic.evaluationId = job.id;
  diagnostic.runId = job.runId;
  check(
    job.state === "completed" && job.evaluatorResult?.accepted === true,
    "isolated evaluation completed with canonical acceptance",
    job,
  );
  check(
    job.mode === "isolated" &&
      job.isolationContextId === managedContext.id &&
      job.execution?.contextId === managedContext.id &&
      job.execution?.contextRevisionId === managedRevisionId &&
      job.execution?.providerInstanceId === provider.id &&
      job.execution?.runtimeMode === "approval-required" &&
      job.limitations.some((item) =>
        item.includes("network and operating-system process isolation are not claimed"),
      ),
    "job pins managed checkout and states the exact confinement limitation",
    job,
  );
  check(
    job.evaluatorResult.proposalId === proposal.id &&
      job.evaluatorResult.caseId === "isolated-provider-accepted" &&
      job.evaluatorResult.caseRevision === 1 &&
      job.evaluatorResult.executableDigest === proposal.proposedExecutableDigest &&
      job.evaluatorResult.runId === job.runId &&
      job.evaluatorResult.observationDigest === job.observationDigest &&
      sha256(job.evaluatorResult) === job.evaluatorResultDigest,
    "canonical result pins proposal, case, candidate, run, observation, and evaluator",
    job,
  );
  const runResponse = await api(base, `/api/workflow-runs/${job.runId}`);
  const run = runResponse.body.run;
  check(
    run.status === "succeeded" &&
      run.outputs.markdown === "# Isolated workflow evaluation accepted" &&
      run.workflowDigest === proposal.proposedExecutableDigest &&
      sha256(observationFor(run)) === job.observationDigest,
    "generic run used exact candidate and reconstructs observation digest",
    run,
  );

  console.log("[5] verify every effective context/revision and retain canonical raw evidence");
  const db = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const jobRecord = db
    .query(
      `SELECT id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
              case_revision, mode, state, evaluator_id, evaluator_version, source_run_id, run_id,
              execution_selection_json, isolation_context_id, candidate_executable_json,
              candidate_executable_digest, inputs_digest, observation_digest, evaluator_result_json,
              evaluator_result_digest, evaluation_attempt_id, limitations_json, created_at,
              updated_at, completed_at
       FROM workflow_evaluation_jobs WHERE id = ?`,
    )
    .get(job.id);
  const caseRecord = db
    .query(
      `SELECT id, workflow_id, revision, title, inputs_json, expected_json,
              source_snapshot_ids_json, created_at
       FROM workflow_evaluation_cases WHERE id = ? AND revision = ?`,
    )
    .get("isolated-provider-accepted", 1);
  const attemptRecord = db
    .query(
      `SELECT id, evaluation_job_id, proposal_id, executable_digest, case_id, case_revision, mode,
              attempt_identity, provider_instance_id, harness, status, outcome_json, metrics_json,
              artifact_ids_json, missing_evidence_json, evaluator_id, evaluator_version,
              observation_digest, evaluator_result_digest, observed_at
       FROM workflow_evaluation_attempts WHERE id = ?`,
    )
    .get(job.evaluationAttemptId);
  const runRecord = db
    .query(
      `SELECT id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
              resolved_executions_json, inputs_json, outputs_json, created_at, updated_at,
              completed_at, cancelled_at, cancellation_reason
       FROM workflow_execution_runs WHERE id = ?`,
    )
    .get(run.id);
  const stepRecords = db
    .query(
      `SELECT run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, summary,
              error, started_at, completed_at, updated_at
       FROM workflow_execution_steps WHERE run_id = ? ORDER BY ordinal`,
    )
    .all(run.id);
  const runAttemptRecords = db
    .query(
      `SELECT id, run_id, step_id, attempt, attempt_fence, effect_id, status, execution_json,
              executor_id, result_digest, result_json, error, started_at, updated_at, completed_at
       FROM workflow_execution_attempts WHERE run_id = ? ORDER BY step_id, attempt`,
    )
    .all(run.id);
  const evidenceRecords = db
    .query(
      `SELECT id, run_id, step_id, attempt, kind, state, value_json, applicability_json,
              observed_at, invalidated_at, invalidation_reason
       FROM workflow_execution_evidence WHERE run_id = ? ORDER BY observed_at, id`,
    )
    .all(run.id);
  const artifactRecords = db
    .query(
      `SELECT id, run_id, step_id, attempt, kind, name, media_type, uri, content, digest,
              applicability_json, created_at
       FROM workflow_execution_artifacts WHERE run_id = ? ORDER BY created_at, id`,
    )
    .all(run.id);
  const receiptRecords = db
    .query(
      `SELECT id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
              resolved_execution_json, launch_id, session_id, boundary_event_json, result_json,
              result_digest, failure_class, error, created_at, updated_at, completed_at
       FROM workflow_agent_executions WHERE run_id = ? ORDER BY created_at, id`,
    )
    .all(run.id);
  const providerBindings = receiptRecords.map((receipt) =>
    db
      .query(
        `SELECT session_id, provider_instance_id, adapter_session_id, status
         FROM provider_session_bindings WHERE session_id = ?`,
      )
      .get(receipt.session_id),
  );
  const providerEvents = receiptRecords.map((receipt) => ({
    sessionId: receipt.session_id,
    events: readRetainedRuntimeHistory(db, receipt.session_id).map((row) => ({
      seq: row.seq,
      timestamp: row.timestamp,
      event: redactSecrets(row.event),
      eventDigest: sha256(row.event),
    })),
  }));
  const selection = JSON.parse(jobRecord.execution_selection_json);
  check(
    jobRecord.candidate_executable_digest === proposal.proposedExecutableDigest &&
      jobRecord.isolation_context_id === managedContext.id &&
      selection.contextId === managedContext.id &&
      selection.contextRevisionId === managedRevisionId &&
      selection.providerInstanceId === provider.id &&
      selection.runtimeMode === "approval-required",
    "durable job pins candidate and isolated execution selection",
    { jobRecord, selection },
  );
  check(
    attemptRecord.status === "completed" &&
      attemptRecord.evaluation_job_id === job.id &&
      attemptRecord.evaluator_id === "workflow-output-assertions" &&
      attemptRecord.evaluator_version === 1 &&
      attemptRecord.observation_digest === job.observationDigest &&
      attemptRecord.evaluator_result_digest === job.evaluatorResultDigest,
    "durable evaluation attempt pins canonical evaluator provenance",
    attemptRecord,
  );
  check(
    isolatedReceiptsMatch({
      receiptRecords,
      runAttemptRecords,
      providerBindings,
      providerEvents,
      runId: run.id,
      managedContextId: managedContext.id,
      managedRevisionId,
      profile,
      provider,
    }),
    "two real provider receipts pin exact context, revision, profile, fence, result, and session",
    { receiptRecords, runAttemptRecords, providerBindings, providerEvents },
  );
  const crossedReceipts = structuredClone(receiptRecords);
  [crossedReceipts[0].step_id, crossedReceipts[1].step_id] = [
    crossedReceipts[1].step_id,
    crossedReceipts[0].step_id,
  ];
  const duplicateStepReceipts = structuredClone(receiptRecords);
  duplicateStepReceipts[1].step_id = duplicateStepReceipts[0].step_id;
  const receiptCheckInput = {
    runAttemptRecords,
    providerBindings,
    providerEvents,
    runId: run.id,
    managedContextId: managedContext.id,
    managedRevisionId,
    profile,
    provider,
  };
  check(
    !isolatedReceiptsMatch({ ...receiptCheckInput, receiptRecords: crossedReceipts }) &&
      !isolatedReceiptsMatch({ ...receiptCheckInput, receiptRecords: duplicateStepReceipts }),
    "receipt verification rejects crossed identities and duplicate expected steps",
  );

  console.log("[6] prove isolated evaluation did not mutate or activate the workflow");
  const managedHeadAfter = execFileSync("git", ["-C", managedContext.path, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const managedStatusAfter = execFileSync(
    "git",
    ["-C", managedContext.path, "status", "--porcelain"],
    { encoding: "utf8" },
  );
  check(
    managedHeadAfter === managedRevisionId &&
      managedStatusBefore === "" &&
      managedStatusAfter === managedStatusBefore,
    "managed checkout HEAD and clean status stayed unchanged",
    { managedRevisionId, managedHeadAfter, managedStatusBefore, managedStatusAfter },
  );
  const after = await api(base, `/api/workflows/${workflowId}`);
  check(
    after.status === 200 &&
      after.body.workflow.activeVersion === before.body.workflow.activeVersion &&
      canonicalWorkflowJson(after.body.draft) === beforeDraft &&
      canonicalWorkflowJson(after.body.selections) === beforeSelections,
    "active selection and draft/layout bytes stayed unchanged",
    { before: before.body, after: after.body },
  );

  const evidence = {
    schemaVersion: 1,
    acceptance: "workflow-evaluation-daemon-isolated-live",
    outcome: "passed",
    harness: "codex-app-server",
    gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    startedAt,
    completedAt: new Date().toISOString(),
    workflow: {
      id: workflowId,
      activeVersion: activeVersion.version,
      activeDigest: activeVersion.digest,
      draftRevision: before.body.draft.revision,
      layoutRevision: before.body.draft.layoutRevision,
    },
    proposal: { id: proposal.id, executableDigest: proposal.proposedExecutableDigest },
    evaluation: {
      id: job.id,
      runId: job.runId,
      attemptId: job.evaluationAttemptId,
      observationDigest: job.observationDigest,
      resultDigest: job.evaluatorResultDigest,
      accepted: job.evaluatorResult.accepted,
    },
    provider: { id: provider.id, kind: provider.kind, transport: provider.transport },
    profile: { id: profile.id, version: profile.version, digest: profile.digest, model },
    managedContext: {
      id: managedContext.id,
      type: managedContext.type,
      managedBy: managedContext.managedBy,
      ownerSessionId: managedContext.ownerSessionId,
      path: managedContext.path,
      revisionId: managedRevisionId,
      statusBefore: managedStatusBefore,
      headAfter: managedHeadAfter,
      statusAfter: managedStatusAfter,
    },
    limitation: job.limitations.find((item) =>
      item.includes("network and operating-system process isolation are not claimed"),
    ),
    assertions: {
      twoAgentCandidate: true,
      managedCheckoutBoundary: true,
      everyEffectiveContextAndRevisionPinned: true,
      everyProviderReceiptPinned: true,
      canonicalEvaluatorReceiptPinned: true,
      activeVersionUnchanged: true,
      draftUnchanged: true,
      managedCheckoutUnchanged: true,
      noOsProcessOrNetworkConfinementClaim: true,
    },
    canonicalRecords: {
      evaluationJob: jobRecord,
      evaluationCase: caseRecord,
      evaluationAttempt: attemptRecord,
      run: runRecord,
      steps: stepRecords,
      runAttempts: runAttemptRecords,
      evidence: evidenceRecords,
      artifacts: artifactRecords,
      agentExecutionReceipts: receiptRecords,
      providerBindings,
      providerEvents,
      evaluatorResult: job.evaluatorResult,
      apiRun: run,
    },
  };
  db.close();
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(
    `[workflow evaluation isolated live] harness=codex-app-server evaluation=${job.id} run=${job.runId} sessions=${receiptRecords.map((receipt) => receipt.session_id).join(",")} accepted=true`,
  );
  console.log(`[workflow evaluation isolated live] evidence=${evidencePath}`);
  succeeded = true;
} catch (error) {
  if (daemon?.log.length) console.error(daemon.log.join(""));
  writeFileSync(
    `${evidencePath}.failed.json`,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        acceptance: "workflow-evaluation-daemon-isolated-live",
        outcome: "failed",
        gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim(),
        startedAt,
        failedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
        diagnostic,
        daemonLogTail: daemon?.log.join("").slice(-16_384),
        retainedDataDir: preserveFailed ? dataDir : undefined,
      },
      null,
      2,
    )}\n`,
  );
  throw error;
} finally {
  await stopDaemon(daemon);
  if (succeeded || !preserveFailed) {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  } else {
    console.error(`[workflow evaluation isolated live] retained data=${dataDir} repo=${workRoot}`);
  }
}
