#!/usr/bin/env bun
/** Real daemon + internal durable reservation + real Codex paired evaluation acceptance. */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalWorkflowJson } from "../packages/shared/src/workflow-domain";
import { getProviderInstance } from "../packages/daemon/src/sessions/store";
import { readWorkspaceProbe } from "../packages/daemon/src/workflow/agent-runtime";
import {
  resolveWorkflowAssets,
  resolveWorkflowCapabilities,
} from "../packages/daemon/src/workflow/execution-dependencies";
import { createWorkflowExecutionProfileStore } from "../packages/daemon/src/workflow/execution-profile-store";
import { resolveWorkflowExecutionProfile } from "../packages/daemon/src/workflow/execution-profile-resolution";
import { createWorkflowExecutionStore } from "../packages/daemon/src/workflow/execution-store";
import { createWorkflowEvaluationComparisonService } from "../packages/daemon/src/workflow/evaluation-comparison-service";
import { createWorkflowEvaluationService } from "../packages/daemon/src/workflow/evaluation-service";
import { createWorkflowImprovementSourceAccess } from "../packages/daemon/src/workflow/improvement-actions";
import { createWorkflowImprovementStore } from "../packages/daemon/src/workflow/improvement-store";
import { createWorkflowScheduler } from "../packages/daemon/src/workflow/scheduler";
import { createWorkflowStore } from "../packages/daemon/src/workflow/store";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";
const actor = { kind: "human", id: "workflow-evaluation-comparison-live" };
const model = process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_MODEL ?? "gpt-6-astra";
const evidencePath =
  process.env.AGENT_CANVAS_WORKFLOW_EVALUATION_COMPARISON_EVIDENCE_PATH ??
  join(tmpdir(), "agent-canvas-workflow-evaluation-comparison-live-evidence.json");
const preserveWorkdirs =
  process.env.AGENT_CANVAS_PRESERVE_WORKFLOW_EVALUATION_COMPARISON === "1" ||
  process.env.AGENT_CANVAS_PRESERVE_FAILED_WORKFLOW_EVALUATION_COMPARISON === "1";
const startedAt = new Date().toISOString();
const diagnostics = {};

function check(condition, message, detail) {
  if (condition) {
    console.log(`  ok: ${message}`);
    return;
  }
  throw new Error(`${message}\n${JSON.stringify(detail, null, 2)}`);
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

async function waitFor(read, timeoutMs = 240_000) {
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
  await waitFor(async () => {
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
      "x-agent-canvas-actor-id": actor.id,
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

function decisionExecutable() {
  return {
    documentSchemaVersion: 1,
    title: "Paired evaluation source",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "markdown", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "produce",
        title: "Create source evidence",
        kind: "decision",
        question: "Record deterministic source evidence?",
        inputSchema: {
          type: "object",
          properties: { markdown: { type: "string" } },
          required: ["markdown"],
          additionalProperties: false,
        },
        outcomes: [
          {
            id: "continue",
            label: "Continue",
            response: "approve",
            runOutcome: "continue",
            value: { markdown: "# Paired evaluation accepted" },
          },
          { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "markdown", schema: { type: "string" }, required: true }],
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

function agentStep(profileId) {
  return {
    id: "produce",
    title: "Produce paired acceptance output",
    kind: "agent",
    objective:
      "Do not use tools or modify files. Return a successful workflow result whose outputs.markdown is exactly '# Paired evaluation accepted'.",
    dependsOn: [],
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [{ id: "markdown", schema: { type: "string" }, required: true }],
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
          properties: { markdown: { type: "string" } },
          required: ["markdown"],
          additionalProperties: false,
        },
      },
    },
  };
}

function expectation() {
  return {
    evaluator: { id: "workflow-output-assertions", version: 1 },
    assertions: [
      {
        id: "exact-markdown",
        operator: "equals",
        target: { kind: "run_output", path: ["markdown"] },
        expected: "# Paired evaluation accepted",
      },
      {
        id: "agent-succeeded",
        operator: "equals",
        target: { kind: "step_status", stepId: "produce" },
        expected: "succeeded",
      },
    ],
  };
}

async function reserveWithProductionServices({
  dataDir,
  context,
  proposalId,
  caseId,
  contextRevisionId,
  providerId,
}) {
  const db = new Database(join(dataDir, "agent-canvas.sqlite"));
  const now = () => new Date().toISOString();
  const workflow = createWorkflowStore({ db, now });
  const runs = createWorkflowExecutionStore({ db, now, newId: randomUUID });
  const profiles = createWorkflowExecutionProfileStore({ db, now });
  const improvements = createWorkflowImprovementStore({
    db,
    now,
    newId: (prefix) => `${prefix}-${randomUUID()}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions: workflow,
    runs,
    outbox: workflow,
    actions: [],
    resolveAgentExecution: async ({ request, step }) => {
      const selectedContextId =
        step.execution.context.kind === "filesystem_context"
          ? step.execution.context.contextId
          : request.execution.contextId;
      if (selectedContextId !== context.id) throw new Error("Selected context drifted.");
      const resolvedProfile = resolveWorkflowExecutionProfile({
        reference: step.execution.profile,
        profileId: step.execution.profileId,
        execution: request.execution,
        profiles,
        getProviderInstance: (id) => getProviderInstance(db, id),
      });
      const workspace = await readWorkspaceProbe(context.path);
      const probedRevision =
        workspace.checkout.kind === "git" ? workspace.checkout.headSha : undefined;
      const declaredRevision =
        step.execution.context.kind === "filesystem_context"
          ? step.execution.context.revisionId
          : request.execution.contextRevisionId;
      if (declaredRevision !== probedRevision) throw new Error("Selected revision drifted.");
      const capabilities = resolveWorkflowCapabilities({
        references: step.execution.capabilityReferences,
        authority: step.execution.authority,
        providerTransport: resolvedProfile.provider.transport,
        runtimeMode: resolvedProfile.runtimeMode,
      });
      const assets = resolveWorkflowAssets({
        db,
        dataDir,
        hostId: context.hostId,
        skills: step.execution.skillReferences,
        mcps: step.execution.mcpReferences,
      });
      return {
        hostId: context.hostId,
        contextId: context.id,
        contextRevisionId: declaredRevision,
        runtimeAdapter: resolvedProfile.runtimeAdapter,
        providerInstanceId: resolvedProfile.provider.id,
        providerTransport: resolvedProfile.provider.transport,
        providerConfigDigest: resolvedProfile.providerConfigDigest,
        runtimeMode: resolvedProfile.runtimeMode,
        profileId: step.execution.profileId,
        profile: {
          id: resolvedProfile.profile.id,
          version: resolvedProfile.profile.version,
        },
        profileDigest: resolvedProfile.profile.digest,
        model: resolvedProfile.profile.model,
        capabilityReferences: step.execution.capabilityReferences,
        ...(capabilities.length ? { capabilities } : {}),
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        ...(assets.length ? { assets } : {}),
        authority: step.execution.authority,
        limits: step.execution.limits,
      };
    },
    dispatchAgent: async () => {
      throw new Error("Reservation must not dispatch a provider.");
    },
    now,
    newId: randomUUID,
    ownerId: `paired-reservation:${randomUUID()}`,
  });
  const sourceAccess = createWorkflowImprovementSourceAccess({ db });
  const evaluations = createWorkflowEvaluationService({
    db,
    improvements,
    runs,
    scheduler,
    getContext: (id) => (id === context.id ? context : undefined),
    assertSourceAccess: sourceAccess,
    now,
    newId: (prefix) => `${prefix}-${randomUUID()}`,
  });
  const comparisons = createWorkflowEvaluationComparisonService({
    db,
    improvements,
    runs,
    evaluations,
    getContext: (id) => (id === context.id ? context : undefined),
    assertSourceAccess: sourceAccess,
    now,
    newId: (prefix) => `${prefix}-${randomUUID()}`,
  });
  try {
    const reserved = await comparisons.reserve(
      proposalId,
      {
        mode: "real_provider",
        caseId,
        caseRevision: 1,
        idempotencyKey: `paired-live-${Date.now()}`,
        execution: {
          contextId: context.id,
          contextRevisionId,
          providerInstanceId: providerId,
          runtimeMode: "approval-required",
        },
      },
      actor,
    );
    const row = db
      .query(
        `SELECT baseline_prepared_snapshot_json, candidate_prepared_snapshot_json
         FROM workflow_evaluation_comparisons WHERE id = ?`,
      )
      .get(reserved.comparison.id);
    const runCount = db
      .query("SELECT COUNT(*) AS count FROM workflow_execution_runs WHERE id IN (?, ?)")
      .get(reserved.baselineJob.runId, reserved.candidateJob.runId).count;
    check(runCount === 0, "both subjects were reserved without creating or dispatching runs", {
      reserved,
      runCount,
    });
    return {
      reserved,
      baselinePrepared: JSON.parse(row.baseline_prepared_snapshot_json),
      candidatePrepared: JSON.parse(row.candidate_prepared_snapshot_json),
    };
  } finally {
    scheduler.stopReconciliationLoop();
    db.close();
  }
}

function publicResolution(snapshot) {
  return Object.fromEntries(
    Object.entries(snapshot.resolvedExecutions).map(([stepId, value]) => [
      stepId,
      {
        hostId: value.hostId,
        contextId: value.contextId,
        contextRevisionId: value.contextRevisionId,
        runtimeAdapter: value.runtimeAdapter,
        runtimeMode: value.runtimeMode,
        providerInstanceId: value.providerInstanceId,
        providerTransport: value.providerTransport,
        providerConfigDigest: value.providerConfigDigest,
        profileId: value.profileId,
        profile: value.profile,
        profileDigest: value.profileDigest,
        model: value.model,
        capabilityReferences: value.capabilityReferences,
        skillReferences: value.skillReferences,
        mcpReferences: value.mcpReferences,
        authority: value.authority,
        limits: value.limits,
      },
    ]),
  );
}

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-paired-live-repo-")));
const repository = join(workRoot, "subject");
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-paired-live-data-"));
const restoreDataDir = mkdtempSync(join(tmpdir(), "agent-canvas-paired-live-restore-"));
const archivePath = join(workRoot, "paired-evaluation-acceptance.acb");
const archivePassphrase = "paired-evaluation-acceptance-ephemeral";
const sourcePort = await unusedPort();
const restorePort = await unusedPort();
const sourceBase = `http://127.0.0.1:${sourcePort}`;
const restoreBase = `http://127.0.0.1:${restorePort}`;
const workflowId = `paired-evaluation-live-${Date.now()}`;
const caseId = "paired-provider-mechanics";
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "paired@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Paired Acceptance"]);
  writeFileSync(join(repository, "README.md"), "# Paired evaluation acceptance\n");
  execFileSync("git", ["-C", repository, "add", "README.md"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const contextRevisionId = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  console.log("[1] Create source, proposal, and case through the actual daemon HTTP boundary");
  daemon = startDaemon({ port: sourcePort, dataDir, allowedRoot: workRoot });
  await waitForDaemon(sourceBase, daemon);
  const project = await api(sourceBase, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "paired-workflow-evaluation-live",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "repository registered", project);
  const contexts = (await api(sourceBase, "/api/contexts?scope=local")).body;
  const context = contexts.find((item) => item.path === repository);
  check(Boolean(context), "exact filesystem context selected", contexts);
  const providers = (await api(sourceBase, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (item) => item.id === "codex-app-server" && item.transport === "codex-app-server",
  );
  check(Boolean(provider), "real Codex app-server provider selected", providers);
  const profileResponse = await api(sourceBase, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: `paired-evaluation-${Date.now()}`,
      version: 1,
      title: "Paired real-provider mechanics",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "approval-required",
      model,
    }),
  });
  check(profileResponse.status === 201, "immutable provider profile created", profileResponse);
  const profile = profileResponse.body.profile;
  const created = await api(sourceBase, "/api/workflows", {
    method: "POST",
    body: JSON.stringify({ workflowId, executable: decisionExecutable() }),
  });
  check(created.status === 201, "deterministic source workflow created", created);
  const activated = await api(sourceBase, `/api/workflows/${workflowId}/activate`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision: 0, expectedLayoutRevision: 0 }),
  });
  check(activated.status === 200, "source version activated", activated);
  const activeVersion = activated.body.version;
  const sourceStart = await api(sourceBase, "/api/workflow-runs", {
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
  const sourceRunId = sourceStart.body.run.id;
  const decisions = (await api(sourceBase, `/api/workflow-runs/${sourceRunId}/decisions`)).body
    .decisions;
  const sourceResult = await api(
    sourceBase,
    `/api/workflow-runs/${sourceRunId}/decisions/${decisions[0].id}/respond`,
    {
      method: "POST",
      body: JSON.stringify({
        outcomeId: "continue",
        response: { markdown: "# Paired evaluation accepted" },
      }),
    },
  );
  check(sourceResult.status === 200, "source decision response accepted", sourceResult);
  check(sourceResult.body.run.status === "succeeded", "source evidence is terminal", sourceResult);
  const sourceSnapshot = await api(sourceBase, `/api/workflows/${workflowId}/improvement-sources`, {
    method: "POST",
    body: JSON.stringify({ selections: [{ kind: "workflow_run", runId: sourceRunId }] }),
  });
  check(sourceSnapshot.status === 201, "authorized source snapshot captured", sourceSnapshot);
  const draftMutation = await api(sourceBase, `/api/workflows/${workflowId}/draft/mutations`, {
    method: "POST",
    body: JSON.stringify({
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      clientMutationId: "paired-agent-baseline",
      mutations: [{ type: "replace_step", stepId: "produce", step: agentStep(profile.id) }],
    }),
  });
  check(draftMutation.status === 200, "pre-proposal agent draft created", draftMutation);
  const before = await api(sourceBase, `/api/workflows/${workflowId}`);
  check(
    canonicalWorkflowJson(before.body.draft.executable) !== activeVersion.executableSnapshot,
    "exact pre-proposal draft baseline differs from the active version",
    { activeVersion, draft: before.body.draft },
  );
  const proposalResponse = await api(
    sourceBase,
    `/api/workflows/${workflowId}/improvement-proposals`,
    {
      method: "POST",
      body: JSON.stringify({
        baseDraftRevision: before.body.draft.revision,
        baseLayoutRevision: before.body.draft.layoutRevision,
        baseVersion: activeVersion.version,
        baseExecutableDigest: activeVersion.digest,
        sourceSnapshotIds: [sourceSnapshot.body.snapshot.id],
        mutations: [
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        rationale:
          "Behavior-neutral for this single-step fixture; prove paired mechanics, not optimization benefit.",
        evaluationCases: [
          {
            id: caseId,
            revision: 1,
            title: "Both exact subjects produce the same bounded output",
            inputs: {},
            expected: expectation(),
            sourceSnapshotIds: [sourceSnapshot.body.snapshot.id],
          },
        ],
      }),
    },
  );
  check(proposalResponse.status === 201, "proposal and pinned case created", proposalResponse);
  const proposal = proposalResponse.body.proposal;
  check(
    proposal.baseDraftExecutableDigest !== activeVersion.digest &&
      proposal.baseDraftExecutableDigest !== proposal.proposedExecutableDigest,
    "proposal pins distinct active, exact draft baseline, and behavior-neutral candidate bytes",
    { activeVersion, proposal },
  );

  console.log("[2] Stop daemon, reserve both prepared subjects, and prove no run exists");
  await stopDaemon(daemon);
  const sealed = await reserveWithProductionServices({
    dataDir,
    context,
    proposalId: proposal.id,
    caseId,
    contextRevisionId,
    providerId: provider.id,
  });
  diagnostics.comparisonId = sealed.reserved.comparison.id;
  diagnostics.baselineRunId = sealed.reserved.baselineJob.runId;
  diagnostics.candidateRunId = sealed.reserved.candidateJob.runId;

  console.log("[3] Restart production daemon and reconcile the sealed pair to terminal receipts");
  daemon = startDaemon({ port: sourcePort, dataDir, allowedRoot: workRoot });
  await waitForDaemon(sourceBase, daemon);
  const paired = await waitFor(async () => {
    const response = await api(
      sourceBase,
      `/api/workflows/${workflowId}/improvement-proposals/${proposal.id}/evaluation-comparisons/${sealed.reserved.comparison.id}/reconcile`,
      { method: "POST" },
    );
    if (response.status !== 200) throw new Error(JSON.stringify(response));
    return ["completed", "failed", "inconclusive"].includes(response.body.comparison.state)
      ? response.body
      : undefined;
  });
  check(
    paired.comparison.state === "completed" &&
      paired.baselineJob.state === "completed" &&
      paired.candidateJob.state === "completed",
    "both actual subjects completed",
    paired,
  );
  check(
    paired.baselineJob.evaluatorResult.accepted === true &&
      paired.candidateJob.evaluatorResult.accepted === true,
    "canonical evaluator accepted both behavior-equivalent subjects",
    paired,
  );
  const baselineRun = (await api(sourceBase, `/api/workflow-runs/${paired.baselineJob.runId}`)).body
    .run;
  const candidateRun = (await api(sourceBase, `/api/workflow-runs/${paired.candidateJob.runId}`))
    .body.run;
  check(
    canonicalWorkflowJson(baselineRun.resolvedExecutions) ===
      canonicalWorkflowJson(sealed.baselinePrepared.resolvedExecutions) &&
      canonicalWorkflowJson(candidateRun.resolvedExecutions) ===
        canonicalWorkflowJson(sealed.candidatePrepared.resolvedExecutions),
    "recovered runs used each subject's frozen prepared maps without re-resolution",
    { baselineRun, candidateRun },
  );
  const evidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const receipts = [paired.baselineJob, paired.candidateJob].map((job) => {
    const run = job === paired.baselineJob ? baselineRun : candidateRun;
    const attempt = run.attempts[0];
    const runtime = evidenceDb
      .query(
        `SELECT id, effect_id, run_id, step_id, attempt, attempt_fence, session_id, state,
                result_digest FROM workflow_agent_executions WHERE id = ?`,
      )
      .get(attempt.executorId);
    const binding = evidenceDb
      .query("SELECT provider_instance_id FROM provider_session_bindings WHERE session_id = ?")
      .get(runtime.session_id);
    const evaluation = evidenceDb
      .query(
        `SELECT status, provider_instance_id, harness, metrics_json, missing_evidence_json,
                observation_digest, evaluator_result_digest
         FROM workflow_evaluation_attempts WHERE id = ?`,
      )
      .get(job.evaluationAttemptId);
    return { job, attempt, runtime, binding, evaluation };
  });
  check(
    receipts.every(
      ({ job, attempt, runtime, binding, evaluation }) =>
        runtime.id === attempt.executorId &&
        runtime.run_id === job.runId &&
        runtime.effect_id === attempt.effectId &&
        runtime.attempt_fence === attempt.attemptFence &&
        runtime.state === "succeeded" &&
        binding.provider_instance_id === provider.id &&
        evaluation.status === "completed" &&
        evaluation.provider_instance_id === provider.id &&
        evaluation.harness === "workflow_agent_runtime" &&
        evaluation.observation_digest === job.observationDigest &&
        evaluation.evaluator_result_digest === job.evaluatorResultDigest,
    ),
    "both subjects have exact Codex runtime and canonical evaluator receipts",
    receipts,
  );
  evidenceDb.close();
  const after = await api(sourceBase, `/api/workflows/${workflowId}`);
  check(
    after.body.workflow.activeVersion === before.body.workflow.activeVersion &&
      canonicalWorkflowJson(after.body.draft) === canonicalWorkflowJson(before.body.draft),
    "paired evaluation did not activate or mutate the workflow",
    { before: before.body, after: after.body },
  );

  console.log("[4] Restore terminal pair history and prove it cannot resurrect execution");
  const backup = await api(sourceBase, "/api/backups/content/export", {
    method: "POST",
    body: JSON.stringify({ archivePath, passphrase: archivePassphrase }),
  });
  check(backup.status === 201, "portable terminal comparison exported", backup);
  await stopDaemon(daemon);
  daemon = startDaemon({ port: restorePort, dataDir: restoreDataDir, allowedRoot: workRoot });
  await waitForDaemon(restoreBase, daemon);
  const imported = await api(restoreBase, "/api/backups/content/restore", {
    method: "POST",
    body: JSON.stringify({
      archivePath,
      passphrase: archivePassphrase,
      mode: "clean",
      confirmClean: "DELETE_EXISTING_PORTABLE_STATE",
    }),
  });
  check(
    imported.status === 200 && imported.body.metadata.ok,
    "portable comparison restored",
    imported,
  );
  const restored = await api(
    restoreBase,
    `/api/workflows/${workflowId}/improvement-proposals/${proposal.id}/evaluation-comparisons/${paired.comparison.id}/reconcile`,
    { method: "POST" },
  );
  const restoredDb = new Database(join(restoreDataDir, "agent-canvas.sqlite"), { readonly: true });
  const restoredRuns = restoredDb
    .query("SELECT id, status FROM workflow_execution_runs WHERE id IN (?, ?) ORDER BY id")
    .all(paired.baselineJob.runId, paired.candidateJob.runId);
  const restoredExecutionCount = restoredDb
    .query("SELECT COUNT(*) AS count FROM workflow_agent_executions WHERE run_id IN (?, ?)")
    .get(paired.baselineJob.runId, paired.candidateJob.runId).count;
  const restoredEffectCount = restoredDb
    .query("SELECT COUNT(*) AS count FROM workflow_effect_outbox WHERE run_id IN (?, ?)")
    .get(paired.baselineJob.runId, paired.candidateJob.runId).count;
  const restoredProvenance = restoredDb
    .query("SELECT provenance_state FROM workflow_evaluation_comparisons WHERE id = ?")
    .get(paired.comparison.id);
  restoredDb.close();
  check(
    restored.status === 200 &&
      restored.body.comparison.state === "completed" &&
      restoredProvenance.provenance_state === "restored" &&
      restoredRuns.length === 2 &&
      restoredRuns.every((run) => run.status === "succeeded") &&
      restoredExecutionCount === 0 &&
      restoredEffectCount === 0,
    "restored terminal run history remained inert without executable work",
    {
      restored,
      restoredProvenance,
      restoredRuns,
      restoredExecutionCount,
      restoredEffectCount,
    },
  );

  const evidence = {
    schemaVersion: 1,
    acceptance: "workflow-evaluation-comparison-daemon-live",
    claim: "paired execution and recovery mechanics only; no optimization benefit demonstrated",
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
      baselineDigest: proposal.baseDraftExecutableDigest,
      candidateDigest: proposal.proposedExecutableDigest,
      activeUnchanged: true,
      draftUnchanged: true,
    },
    source: { snapshotId: sourceSnapshot.body.snapshot.id, runId: sourceRunId },
    proposal: { id: proposal.id, behaviorNeutralSingleStepPolicyChange: true },
    case: { id: caseId, revision: 1 },
    comparison: paired.comparison,
    subjects: {
      baseline: {
        job: paired.baselineJob,
        resolution: publicResolution(sealed.baselinePrepared),
      },
      candidate: {
        job: paired.candidateJob,
        resolution: publicResolution(sealed.candidatePrepared),
      },
    },
    receipts: receipts.map(({ job, runtime, evaluation }) => ({
      subject: job.comparisonSubject,
      runId: job.runId,
      executionId: runtime.id,
      sessionId: runtime.session_id,
      attemptFence: runtime.attempt_fence,
      resultDigest: runtime.result_digest,
      evaluation,
    })),
    recovery: { restartedAfterReservationBeforeRuns: true, mutableResolutionReused: false },
    restore: {
      terminalHistoryRestored: true,
      runCount: restoredRuns.length,
      executableRuntimeCount: restoredExecutionCount,
      executableEffectCount: restoredEffectCount,
    },
    ...(preserveWorkdirs
      ? {
          retainedDataDir: dataDir,
          retainedRestoreDataDir: restoreDataDir,
          retainedWorkRoot: workRoot,
        }
      : {}),
  };
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(
    `[paired workflow evaluation live] comparison=${paired.comparison.id} baseline=${paired.baselineJob.runId} candidate=${paired.candidateJob.runId} accepted=true`,
  );
  console.log(`[paired workflow evaluation live] evidence=${evidencePath}`);
} catch (error) {
  if (daemon?.log.length) console.error(daemon.log.join(""));
  writeFileSync(
    `${evidencePath}.failed.json`,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        acceptance: "workflow-evaluation-comparison-daemon-live",
        outcome: "failed",
        startedAt,
        failedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
        diagnostics,
        daemonLogTail: daemon?.log.join("").slice(-16_384),
        retainedDataDir: preserveWorkdirs ? dataDir : undefined,
        retainedRestoreDataDir: preserveWorkdirs ? restoreDataDir : undefined,
      },
      null,
      2,
    )}\n`,
  );
  throw error;
} finally {
  await stopDaemon(daemon);
  if (!preserveWorkdirs) {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(restoreDataDir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  }
}
