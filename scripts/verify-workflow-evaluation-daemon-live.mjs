#!/usr/bin/env bun
/** Real daemon + proposal evaluator + real Codex app-server acceptance. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalWorkflowJson } from "../packages/shared/src/workflow-domain";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";
const model = process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_MODEL ?? "gpt-6-astra";
const evidencePath =
  process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_EVIDENCE_PATH ??
  join(tmpdir(), "agent-canvas-workflow-evaluation-live-evidence.json");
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

async function waitForStartupReconciliation(daemon) {
  await waitFor(
    () => (daemon.log.join("").includes("Startup reconciliation completed") ? true : undefined),
    30_000,
  );
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      origin,
      "x-agent-canvas-actor-id": "workflow-evaluation-live",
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

function evaluationExpectation(expected) {
  return {
    evaluator: { id: "workflow-output-assertions", version: 1 },
    assertions: [
      {
        id: "exact-markdown",
        operator: "equals",
        target: { kind: "run_output", path: ["markdown"] },
        expected,
      },
      {
        id: "agent-step-succeeded",
        operator: "equals",
        target: { kind: "step_status", stepId: "produce" },
        expected: "succeeded",
      },
      {
        id: "preparation-step-succeeded",
        operator: "equals",
        target: { kind: "step_status", stepId: "prepare" },
        expected: "succeeded",
      },
    ],
  };
}

function baseExecutable() {
  const stringSchema = { type: "string" };
  return {
    documentSchemaVersion: 1,
    title: "Workflow evaluation live acceptance",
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
          {
            id: "continue",
            label: "Continue",
            response: "approve",
            runOutcome: "continue",
          },
          {
            id: "deny",
            label: "Deny",
            response: "deny",
            runOutcome: "fail",
          },
          {
            id: "cancel",
            label: "Cancel",
            response: "cancel",
            runOutcome: "cancel",
          },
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

function agentStep(profileId, dependsOn = []) {
  const stringSchema = { type: "string" };
  return {
    id: "produce",
    title: "Produce evaluated output",
    kind: "agent",
    objective:
      "Do not use tools or modify files. Return a successful workflow result whose outputs.markdown is exactly '# Workflow evaluation accepted'.",
    dependsOn,
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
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
          properties: { markdown: stringSchema },
          required: ["markdown"],
          additionalProperties: false,
        },
      },
    },
  };
}

function preparationStep(profileId, dependsOn = []) {
  const stringSchema = { type: "string" };
  return {
    id: "prepare",
    title: "Prepare evaluated output",
    kind: "agent",
    objective:
      "Do not use tools or modify files. Return a successful workflow result whose outputs.note is exactly 'prepared'.",
    dependsOn,
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [{ id: "note", schema: stringSchema, required: true }],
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
          properties: { note: stringSchema },
          required: ["note"],
          additionalProperties: false,
        },
      },
    },
  };
}

function decisionStep() {
  return {
    id: "gate",
    title: "Human evaluation gate",
    kind: "decision",
    question: "Approve running the proposed provider step?",
    inputSchema: { type: "object" },
    outcomes: [
      {
        id: "continue",
        label: "Continue",
        response: "approve",
        runOutcome: "continue",
      },
      {
        id: "deny",
        label: "Deny",
        response: "deny",
        runOutcome: "fail",
      },
      {
        id: "cancel",
        label: "Cancel",
        response: "cancel",
        runOutcome: "cancel",
      },
    ],
    dependsOn: [],
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [],
  };
}

function proposalBody({ draft, activeVersion, sourceSnapshotId, profileId, cases, gated = false }) {
  const mutations = gated
    ? [
        { type: "add_step", step: decisionStep() },
        { type: "add_step", step: preparationStep(profileId, ["gate"]) },
        { type: "replace_step", stepId: "produce", step: agentStep(profileId, ["prepare"]) },
      ]
    : [
        { type: "add_step", step: preparationStep(profileId) },
        { type: "replace_step", stepId: "produce", step: agentStep(profileId, ["prepare"]) },
      ];
  return {
    baseDraftRevision: draft.revision,
    baseLayoutRevision: draft.layoutRevision,
    baseVersion: activeVersion.version,
    baseExecutableDigest: activeVersion.digest,
    sourceSnapshotIds: [sourceSnapshotId],
    mutations,
    rationale: gated
      ? "Verify durable human waiting without executing or accepting the candidate."
      : "Verify the proposed snapshot through the canonical evaluator before activation.",
    evaluationCases: cases.map((item) => ({
      id: item.id,
      revision: 1,
      title: item.title,
      inputs: {},
      expected: evaluationExpectation(item.expected),
      sourceSnapshotIds: [sourceSnapshotId],
    })),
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

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-evaluation-live-repo-")));
const repository = join(workRoot, "subject");
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-evaluation-live-data-"));
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
const workflowId = `evaluation-live-${Date.now()}`;
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "evaluation@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Evaluation Acceptance"]);
  writeFileSync(join(repository, "README.md"), "# Workflow evaluation acceptance\n");
  execFileSync("git", ["-C", repository, "add", "README.md"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const contextRevisionId = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  console.log("[1] start the production daemon and create bounded execution resources");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  await waitForStartupReconciliation(daemon);
  const project = await api(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "workflow-evaluation-live",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "clean repository registered through the product API", project);
  const contexts = (await api(base, "/api/contexts?scope=local")).body;
  const context = contexts.find((candidate) => candidate.path === repository);
  check(Boolean(context), "filesystem context resolved", contexts);
  const providers = (await api(base, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (candidate) =>
      candidate.id === "codex-app-server" && candidate.transport === "codex-app-server",
  );
  check(Boolean(provider), "real Codex app-server provider is enabled", providers);
  const profileResponse = await api(base, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: `workflow-evaluation-${Date.now()}`,
      version: 1,
      title: "Workflow evaluation real-provider acceptance",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "approval-required",
      model,
    }),
  });
  check(profileResponse.status === 201, "immutable execution profile created", profileResponse);
  const profile = profileResponse.body.profile;

  console.log("[2] create an activated baseline and capture a terminal authorized source run");
  const createdWorkflow = await api(base, "/api/workflows", {
    method: "POST",
    body: JSON.stringify({ workflowId, executable: baseExecutable() }),
  });
  check(createdWorkflow.status === 201, "standalone workflow draft created", createdWorkflow);
  const activated = await api(base, `/api/workflows/${workflowId}/activate`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision: 0, expectedLayoutRevision: 0 }),
  });
  check(activated.status === 200, "baseline version activated", activated);
  const activeVersion = activated.body.version;
  const baselineStart = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({
      workflowId,
      inputs: {},
      execution: {
        contextId: context.id,
        contextRevisionId,
        providerInstanceId: provider.id,
        runtimeMode: "approval-required",
      },
    }),
  });
  check(
    baselineStart.status === 201 && baselineStart.body.run.status === "waiting_human",
    "baseline run durably requested a human decision",
    baselineStart,
  );
  const baselineRunId = baselineStart.body.run.id;
  const baselineDecisions = (await api(base, `/api/workflow-runs/${baselineRunId}/decisions`)).body
    .decisions;
  check(baselineDecisions.length === 1, "baseline decision is explicit", baselineDecisions);
  const baselineResponse = await api(
    base,
    `/api/workflow-runs/${baselineRunId}/decisions/${baselineDecisions[0].id}/respond`,
    {
      method: "POST",
      body: JSON.stringify({
        outcomeId: "continue",
        response: { markdown: "# Baseline source" },
        reason: "Create a bounded source run for proposal acceptance.",
      }),
    },
  );
  check(
    baselineResponse.status === 200 && baselineResponse.body.run.status === "succeeded",
    "baseline source run completed without a provider invocation",
    baselineResponse,
  );
  const sourceResponse = await api(base, `/api/workflows/${workflowId}/improvement-sources`, {
    method: "POST",
    body: JSON.stringify({ selections: [{ kind: "workflow_run", runId: baselineRunId }] }),
  });
  check(sourceResponse.status === 201, "authorized source snapshot captured", sourceResponse);
  const baselineSnapshotId = sourceResponse.body.snapshot.id;
  const before = await api(base, `/api/workflows/${workflowId}`);
  const beforeDraftJson = canonicalWorkflowJson(before.body.draft);
  const beforeSelectionJson = canonicalWorkflowJson(before.body.selections);

  console.log("[3] evaluate the immutable proposed snapshot through the real harness");
  const proposalResponse = await api(base, `/api/workflows/${workflowId}/improvement-proposals`, {
    method: "POST",
    body: JSON.stringify(
      proposalBody({
        draft: before.body.draft,
        activeVersion,
        sourceSnapshotId: baselineSnapshotId,
        profileId: profile.id,
        cases: [
          {
            id: "real-provider-accepted",
            title: "Real provider output passes the canonical assertion set",
            expected: "# Workflow evaluation accepted",
          },
        ],
      }),
    ),
  });
  check(proposalResponse.status === 201, "review-only proposal created", proposalResponse);
  const proposal = proposalResponse.body.proposal;
  const realStart = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${proposal.id}/evaluations`,
    {
      method: "POST",
      body: JSON.stringify({
        mode: "real_provider",
        caseId: "real-provider-accepted",
        caseRevision: 1,
        idempotencyKey: `real-provider-${Date.now()}`,
        execution: {
          contextId: context.id,
          contextRevisionId,
          providerInstanceId: provider.id,
          runtimeMode: "approval-required",
        },
      }),
    },
  );
  check(realStart.status === 201, "real-provider evaluation started", realStart);
  const realJob = await waitForEvaluation(base, workflowId, proposal.id, realStart.body.job.id);
  diagnostic.realEvaluationId = realJob.id;
  diagnostic.realRunId = realJob.runId;
  check(realJob.state === "completed", "real-provider evaluation completed", realJob);
  check(realJob.evaluatorResult?.accepted === true, "canonical assertions accepted", realJob);
  check(
    realJob.evaluatorResult?.proposalId === proposal.id &&
      realJob.evaluatorResult?.caseId === "real-provider-accepted" &&
      realJob.evaluatorResult?.caseRevision === 1 &&
      realJob.evaluatorResult?.executableDigest === proposal.proposedExecutableDigest &&
      realJob.evaluatorResult?.runId === realJob.runId &&
      realJob.evaluatorResult?.observationDigest === realJob.observationDigest &&
      realJob.evaluator.id === "workflow-output-assertions" &&
      realJob.evaluator.version === 1,
    "canonical receipt pins proposal, case, candidate, run, observation, and evaluator version",
    realJob,
  );
  check(
    sha256(realJob.evaluatorResult) === realJob.evaluatorResultDigest,
    "canonical evaluator result digest verifies",
    realJob,
  );
  const realRunResponse = await api(base, `/api/workflow-runs/${realJob.runId}`);
  const realRun = realRunResponse.body.run;
  check(
    realRun.status === "succeeded" &&
      realRun.outputs.markdown === "# Workflow evaluation accepted" &&
      realRun.workflowDigest === proposal.proposedExecutableDigest,
    "actual generic run used the exact proposed digest and projected typed output",
    realRun,
  );
  check(
    sha256(observationFor(realRun)) === realJob.observationDigest,
    "observation digest reconstructs from durable generic run output",
    realRun,
  );

  const evidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const realAttempt = evidenceDb
    .query(
      `SELECT status, outcome_json, metrics_json, missing_evidence_json, evaluator_id,
              evaluator_version, observation_digest, evaluator_result_digest,
              provider_instance_id, harness
       FROM workflow_evaluation_attempts WHERE id = ?`,
    )
    .get(realJob.evaluationAttemptId);
  const providerAttempts = realRun.attempts.filter((attempt) =>
    ["prepare", "produce"].includes(attempt.stepId),
  );
  const runtimeReceipts = providerAttempts.map((attempt) => {
    const receipt = evidenceDb
      .query(
        `SELECT id, effect_id, run_id, step_id, attempt, attempt_fence, session_id, state,
                result_digest
         FROM workflow_agent_executions WHERE id = ?`,
      )
      .get(attempt.executorId);
    const binding = receipt?.session_id
      ? evidenceDb
          .query("SELECT provider_instance_id FROM provider_session_bindings WHERE session_id = ?")
          .get(receipt.session_id)
      : undefined;
    return { attempt, receipt, binding };
  });
  check(
    runtimeReceipts.length === 2 &&
      runtimeReceipts.every(
        ({ attempt, receipt, binding }) =>
          receipt?.id === attempt.executorId &&
          receipt.effect_id === attempt.effectId &&
          receipt.run_id === realRun.id &&
          receipt.step_id === attempt.stepId &&
          receipt.attempt === attempt.attempt &&
          receipt.attempt_fence === attempt.attemptFence &&
          receipt.state === "succeeded" &&
          receipt.result_digest === attempt.resultDigest &&
          Boolean(receipt.session_id) &&
          binding?.provider_instance_id === provider.id &&
          attempt.execution?.profile?.id === profile.id &&
          attempt.execution?.profile?.version === profile.version &&
          attempt.execution?.profileDigest === profile.digest &&
          attempt.execution?.providerInstanceId === provider.id,
      ),
    "every succeeded agent step is backed by its exact provider session/runtime receipt",
    runtimeReceipts,
  );
  const realMetrics = JSON.parse(realAttempt.metrics_json);
  const realMissing = JSON.parse(realAttempt.missing_evidence_json);
  check(
    realAttempt.status === "completed" &&
      realAttempt.provider_instance_id === provider.id &&
      realAttempt.harness === "workflow_agent_runtime" &&
      realAttempt.evaluator_id === "workflow-output-assertions" &&
      realAttempt.evaluator_version === 1 &&
      realAttempt.observation_digest === realJob.observationDigest &&
      realAttempt.evaluator_result_digest === realJob.evaluatorResultDigest,
    "evaluation attempt retains provider and canonical evaluator provenance",
    realAttempt,
  );
  check(
    typeof realMetrics.durationMs === "number" &&
      realMetrics.durationMs >= 0 &&
      !realMissing.includes("duration_ms") &&
      realMissing.includes("cost_usd") &&
      realMissing.includes("intervention_count"),
    "duration is measured while unavailable cost and intervention metrics remain explicit",
    { realMetrics, realMissing },
  );
  evidenceDb.close();

  console.log("[4] prove exact replay, assertion failure, and unavailable-mode semantics");
  const exactSourceResponse = await api(base, `/api/workflows/${workflowId}/improvement-sources`, {
    method: "POST",
    body: JSON.stringify({ selections: [{ kind: "workflow_run", runId: realJob.runId }] }),
  });
  check(
    exactSourceResponse.status === 201,
    "evaluated run captured as authorized source",
    exactSourceResponse,
  );
  const replaySnapshotId = exactSourceResponse.body.snapshot.id;
  const replayProposalResponse = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals`,
    {
      method: "POST",
      body: JSON.stringify(
        proposalBody({
          draft: before.body.draft,
          activeVersion,
          sourceSnapshotId: replaySnapshotId,
          profileId: profile.id,
          cases: [
            {
              id: "replay-accepted",
              title: "Exact replay passes the canonical assertions",
              expected: "# Workflow evaluation accepted",
            },
            {
              id: "replay-rejected",
              title: "Exact replay fails an intentionally different expected output",
              expected: "# Deliberately different output",
            },
          ],
        }),
      ),
    },
  );
  check(
    replayProposalResponse.status === 201,
    "exact-replay proposal created",
    replayProposalResponse,
  );
  const replayProposal = replayProposalResponse.body.proposal;
  check(
    replayProposal.proposedExecutableDigest === proposal.proposedExecutableDigest,
    "second proposal reconstructs byte-identical candidate executable",
    { proposal, replayProposal },
  );
  const startReplay = async (caseId) =>
    api(
      base,
      `/api/workflows/${workflowId}/improvement-proposals/${replayProposal.id}/evaluations`,
      {
        method: "POST",
        body: JSON.stringify({
          mode: "recorded_replay",
          caseId,
          caseRevision: 1,
          idempotencyKey: `${caseId}-${Date.now()}`,
          sourceRunId: realJob.runId,
        }),
      },
    );
  const acceptedReplay = await startReplay("replay-accepted");
  const rejectedReplay = await startReplay("replay-rejected");
  check(
    acceptedReplay.status === 201 &&
      acceptedReplay.body.job.state === "completed" &&
      acceptedReplay.body.job.evaluatorResult.accepted === true,
    "exact recorded replay accepts matching assertions",
    acceptedReplay,
  );
  check(
    rejectedReplay.status === 201 &&
      rejectedReplay.body.job.state === "completed" &&
      rejectedReplay.body.job.evaluatorResult.accepted === false &&
      rejectedReplay.body.job.evaluatorResult.assertions.some((item) => item.passed === false),
    "failed assertion is a canonical rejection result, not an unavailable mode",
    rejectedReplay,
  );
  check(
    acceptedReplay.body.job.runId === realJob.runId &&
      rejectedReplay.body.job.runId === realJob.runId &&
      acceptedReplay.body.job.limitations.some((item) =>
        item.includes("does not execute or claim a provider"),
      ),
    "recorded replay remains pinned to one prior run and makes no provider claim",
    { acceptedReplay: acceptedReplay.body.job, rejectedReplay: rejectedReplay.body.job },
  );
  const unavailableReplay = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${proposal.id}/evaluations`,
    {
      method: "POST",
      body: JSON.stringify({
        mode: "recorded_replay",
        caseId: "real-provider-accepted",
        caseRevision: 1,
        idempotencyKey: `unavailable-${Date.now()}`,
        sourceRunId: baselineRunId,
      }),
    },
  );
  check(
    unavailableReplay.status === 409 &&
      JSON.stringify(unavailableReplay.body).includes("recorded replay is unavailable, not failed"),
    "authorized but digest-mismatched replay is unavailable rather than rejected",
    unavailableReplay,
  );

  console.log("[5] persist a human wait across daemon replacement without synthesizing a decision");
  const gatedProposalResponse = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals`,
    {
      method: "POST",
      body: JSON.stringify(
        proposalBody({
          draft: before.body.draft,
          activeVersion,
          sourceSnapshotId: baselineSnapshotId,
          profileId: profile.id,
          gated: true,
          cases: [
            {
              id: "waiting-human",
              title: "Candidate waits durably for a real human decision",
              expected: "# Workflow evaluation accepted",
            },
          ],
        }),
      ),
    },
  );
  check(gatedProposalResponse.status === 201, "gated proposal created", gatedProposalResponse);
  const gatedProposal = gatedProposalResponse.body.proposal;
  const gatedStart = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${gatedProposal.id}/evaluations`,
    {
      method: "POST",
      body: JSON.stringify({
        mode: "real_provider",
        caseId: "waiting-human",
        caseRevision: 1,
        idempotencyKey: `waiting-human-${Date.now()}`,
        execution: {
          contextId: context.id,
          contextRevisionId,
          providerInstanceId: provider.id,
          runtimeMode: "approval-required",
        },
      }),
    },
  );
  check(
    gatedStart.status === 201 && gatedStart.body.job.state === "waiting_human",
    "evaluation job exposes durable waiting_human",
    gatedStart,
  );
  const waitingJob = gatedStart.body.job;
  const waitingDecisions = (await api(base, `/api/workflow-runs/${waitingJob.runId}/decisions`))
    .body.decisions;
  check(
    waitingDecisions.length === 1 &&
      waitingDecisions[0].status === "open" &&
      waitingJob.evaluationAttemptId === undefined &&
      waitingJob.evaluatorResult === undefined,
    "no human response or evaluator acceptance was synthesized",
    { waitingJob, waitingDecisions },
  );
  await stopDaemon(daemon);
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  await waitForStartupReconciliation(daemon);
  const waitingAfterRestart = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${gatedProposal.id}/evaluations/${waitingJob.id}`,
  );
  const decisionsAfterRestart = (
    await api(base, `/api/workflow-runs/${waitingJob.runId}/decisions`)
  ).body.decisions;
  check(
    waitingAfterRestart.status === 200 &&
      waitingAfterRestart.body.job.state === "waiting_human" &&
      waitingAfterRestart.body.job.evaluationAttemptId === undefined &&
      decisionsAfterRestart.length === 1 &&
      decisionsAfterRestart[0].status === "open",
    "waiting job and open decision survived daemon replacement unchanged",
    { waitingAfterRestart, decisionsAfterRestart },
  );

  console.log("[6] prove evaluation never activated or mutated the authored workflow");
  const after = await api(base, `/api/workflows/${workflowId}`);
  check(
    after.status === 200 &&
      after.body.workflow.activeVersion === before.body.workflow.activeVersion &&
      canonicalWorkflowJson(after.body.draft) === beforeDraftJson &&
      canonicalWorkflowJson(after.body.selections) === beforeSelectionJson,
    "all evaluations preserved the active selection and draft bytes",
    { before: before.body, after: after.body },
  );

  const completedAt = new Date().toISOString();
  const evidence = {
    schemaVersion: 1,
    acceptance: "workflow-evaluation-daemon-live",
    harness: "codex-app-server",
    gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    startedAt,
    completedAt,
    endpoint: base,
    workflow: {
      id: workflowId,
      activeVersion: activeVersion.version,
      activeDigest: activeVersion.digest,
      draftRevision: before.body.draft.revision,
      layoutRevision: before.body.draft.layoutRevision,
    },
    proposal: { id: proposal.id, executableDigest: proposal.proposedExecutableDigest },
    case: { id: "real-provider-accepted", revision: 1 },
    evaluator: realJob.evaluator,
    evaluation: {
      id: realJob.id,
      runId: realJob.runId,
      attemptId: realJob.evaluationAttemptId,
      observationDigest: realJob.observationDigest,
      resultDigest: realJob.evaluatorResultDigest,
      accepted: realJob.evaluatorResult.accepted,
    },
    provider: { id: provider.id, kind: provider.kind, transport: provider.transport },
    profile: { id: profile.id, version: profile.version, digest: profile.digest, model },
    runtime: runtimeReceipts.map(({ attempt, receipt }) => ({
      stepId: attempt.stepId,
      executionId: attempt.executorId,
      sessionId: receipt.session_id,
      attemptFence: attempt.attemptFence,
      resultDigest: receipt.result_digest,
      resolvedExecution: attempt.execution,
    })),
    replay: {
      sourceSnapshotId: replaySnapshotId,
      sourceRunId: realJob.runId,
      acceptedEvaluationId: acceptedReplay.body.job.id,
      rejectedEvaluationId: rejectedReplay.body.job.id,
      acceptedResultDigest: acceptedReplay.body.job.evaluatorResultDigest,
      rejectedResultDigest: rejectedReplay.body.job.evaluatorResultDigest,
      unavailableStatus: unavailableReplay.status,
    },
    waitingHuman: {
      proposalId: gatedProposal.id,
      evaluationId: waitingJob.id,
      runId: waitingJob.runId,
      decisionId: waitingDecisions[0].id,
      persistedAcrossRestart: true,
    },
    metrics: { values: realMetrics, unavailable: realMissing },
    assertions: {
      proposedSnapshotRanThroughGenericScheduler: true,
      realProviderSessionReceipt: true,
      canonicalEvaluatorReceiptPinned: true,
      acceptedAssertionMeaningVerified: true,
      rejectedAssertionMeaningVerified: true,
      exactRecordedReplayVerified: true,
      unavailableIsNotRejection: true,
      waitingHumanDurableWithoutDecision: true,
      activeVersionUnchanged: true,
      draftUnchanged: true,
    },
  };
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(
    `[workflow evaluation daemon live] harness=codex-app-server evaluation=${realJob.id} run=${realJob.runId} sessions=${runtimeReceipts.map(({ receipt }) => receipt.session_id).join(",")} accepted=true persisted=true`,
  );
  console.log(`[workflow evaluation daemon live] evidence=${evidencePath}`);
  succeeded = true;
} catch (error) {
  if (daemon?.log.length) console.error(daemon.log.join(""));
  writeFileSync(
    `${evidencePath}.failed.json`,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        acceptance: "workflow-evaluation-daemon-live",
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
    console.error(`[workflow evaluation daemon live] retained data=${dataDir} repo=${workRoot}`);
  }
}
