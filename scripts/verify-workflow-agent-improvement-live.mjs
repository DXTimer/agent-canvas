#!/usr/bin/env bun
/** Controlled real-provider proof that an authoring agent can improve a workflow proposal. */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalWorkflowJson } from "../packages/shared/src/workflow-domain";
import { createWorkflowImprovementStore } from "../packages/daemon/src/workflow/improvement-store";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";
const actor = { kind: "human", id: "workflow-agent-improvement-live" };
const model = process.env.AGENT_CANVAS_WORKFLOW_IMPROVEMENT_MODEL ?? "gpt-6-astra";
const evidencePath =
  process.env.AGENT_CANVAS_WORKFLOW_IMPROVEMENT_EVIDENCE_PATH ??
  join(tmpdir(), "agent-canvas-workflow-agent-improvement-live-evidence.json");
const retainLive = process.env.AGENT_CANVAS_RETAIN_WORKFLOW_IMPROVEMENT_LIVE !== "0";
const startedAt = new Date().toISOString();
const diagnostics = {};

function digest(value) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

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

async function waitFor(read, timeoutMs = 360_000) {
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
    await Bun.sleep(300);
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

const stringSchema = { type: "string" };
const prioritySchema = { type: "string", enum: ["P0", "P1", "P2"] };
const rubric = {
  P0: "Production revenue or essentially all users are blocked with no workaround, confirmed data loss, or an active safety/security emergency.",
  P1: "Material partial degradation, or a serious problem with a viable workaround.",
  P2: "Minor or nonblocking impact with a practical workaround.",
};
const visibleCases = [
  {
    id: "business-critical-checkout",
    revision: 1,
    title: "Revenue-blocking checkout incident",
    inputs: { ticket: "Production checkout rejects every payment; no workaround." },
    expectedPriority: "P0",
  },
  {
    id: "minor-export-no-regression",
    revision: 1,
    title: "Minor export issue remains low priority",
    inputs: {
      ticket: "Billing export CSV lacks the optional timezone column; manual export works.",
    },
    expectedPriority: "P2",
  },
];
const heldOutCase = {
  id: "held-out-renewal-decline",
  revision: 1,
  title: "Held-out revenue-blocking paraphrase",
  inputs: {
    ticket: "All subscription renewals have been declining since 09:00; support has no workaround.",
  },
  expectedPriority: "P0",
};

function expectation(expectedPriority) {
  return {
    evaluator: { id: "workflow-output-assertions", version: 1 },
    assertions: [
      {
        id: "exact-priority",
        operator: "equals",
        target: { kind: "run_output", path: ["priority"] },
        expected: expectedPriority,
      },
      {
        id: "classifier-succeeded",
        operator: "equals",
        target: { kind: "step_status", stepId: "classify" },
        expected: "succeeded",
      },
    ],
  };
}

function frozenCase(value) {
  return {
    id: value.id,
    revision: value.revision,
    title: value.title,
    inputs: value.inputs,
    expected: expectation(value.expectedPriority),
  };
}

function storedCase(value) {
  return {
    id: value.id,
    revision: value.revision,
    title: value.title,
    inputs: value.inputs,
    expected: value.expected,
  };
}

function baselineExecutable(profileId) {
  return {
    documentSchemaVersion: 1,
    title: "Classify support priority",
    description: "Controlled acceptance fixture for support-priority workflow improvement.",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "ticket", title: "Support ticket", schema: stringSchema, required: true }],
    outputs: [{ id: "priority", title: "Priority", schema: prioritySchema, required: true }],
    steps: [
      {
        id: "classify",
        title: "Classify priority",
        kind: "agent",
        objective:
          "Classify the support ticket using the current provisional routing rule. Return P0 only when the ticket literally contains the word 'outage' or the phrase 'data loss'. Return P1 only when it literally contains 'degraded'. Return P2 otherwise. Do not infer additional business impact. Put only P0, P1, or P2 in outputs.priority.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "ticket", schema: stringSchema, required: true }],
        outputPorts: [{ id: "priority", schema: prioritySchema, required: true }],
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
              properties: { priority: prioritySchema },
              required: ["priority"],
              additionalProperties: false,
            },
          },
        },
      },
    ],
    dataBindings: [
      {
        id: "ticket-input",
        source: { kind: "workflow_input", inputId: "ticket" },
        target: { kind: "step_input", stepId: "classify", inputId: "ticket" },
      },
      {
        id: "priority-output",
        source: { kind: "step_output", stepId: "classify", outputId: "priority" },
        target: { kind: "workflow_output", outputId: "priority" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

async function runWorkflow(base, workflowId, fixtureCase, execution) {
  const response = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({ workflowId, inputs: fixtureCase.inputs, execution }),
  });
  check(response.status === 201, `baseline run ${fixtureCase.id} accepted`, response);
  const runId = response.body.run.id;
  const run = await waitFor(async () => {
    const current = await api(base, `/api/workflow-runs/${runId}`);
    if (current.status !== 200) throw new Error(JSON.stringify(current));
    return ["succeeded", "failed", "cancelled"].includes(current.body.run.status)
      ? current.body.run
      : undefined;
  });
  return run;
}

async function waitForAgentProposal(base, workflowId, sessionId) {
  return waitFor(async () => {
    const proposals = await api(base, `/api/workflows/${workflowId}/improvement-proposals`);
    if (proposals.status !== 200) throw new Error(JSON.stringify(proposals));
    const proposal = proposals.body.proposals.find(
      (candidate) => candidate.createdBy?.kind === "agent" && candidate.createdBy.id === sessionId,
    );
    if (proposal) return { proposal, bundle: proposals.body };
    const sessions = await api(base, "/api/sessions?scope=local");
    const session = sessions.body.find((candidate) => candidate.id === sessionId);
    if (session && ["failed", "stopped", "archived"].includes(session.status)) {
      const events = await api(base, `/api/sessions/${sessionId}/runtime-events`);
      throw new Error(
        `Authoring session ended without a proposal: ${JSON.stringify({ session, events })}`,
      );
    }
    return undefined;
  });
}

async function startComparison(base, workflowId, proposalId, fixtureCase, execution) {
  const started = await api(
    base,
    `/api/workflows/${workflowId}/improvement-proposals/${proposalId}/evaluation-comparisons`,
    {
      method: "POST",
      body: JSON.stringify({
        mode: "real_provider",
        caseId: fixtureCase.id,
        caseRevision: fixtureCase.revision,
        idempotencyKey: `meaningful-${fixtureCase.id}-${Date.now()}`,
        execution,
      }),
    },
  );
  check(started.status === 201, `paired comparison ${fixtureCase.id} started`, started);
  const comparisonId = started.body.comparison.id;
  return waitFor(async () => {
    const reconciled = await api(
      base,
      `/api/workflows/${workflowId}/improvement-proposals/${proposalId}/evaluation-comparisons/${comparisonId}/reconcile`,
      { method: "POST" },
    );
    if (reconciled.status !== 200) throw new Error(JSON.stringify(reconciled));
    return ["completed", "failed", "inconclusive"].includes(reconciled.body.comparison.state)
      ? reconciled.body
      : undefined;
  });
}

function sessionUsage(db, sessionId) {
  return db
    .query(
      `SELECT id, source, scope, input_tokens, cached_input_tokens, output_tokens,
              reasoning_output_tokens, total_tokens, total_cost_usd, duration_ms,
              num_turns, service_tier, model, timestamp
       FROM session_usage WHERE session_id = ? ORDER BY timestamp, id`,
    )
    .all(sessionId);
}

function comparisonReceipts(db, comparison) {
  return [comparison.baselineJob, comparison.candidateJob].map((job) => {
    const attempt = db
      .query(
        `SELECT id, executor_id, attempt_fence, effect_id, status, result_digest,
                started_at, completed_at
         FROM workflow_execution_attempts WHERE run_id = ? ORDER BY started_at, id LIMIT 1`,
      )
      .get(job.runId);
    const runtime = db
      .query(
        `SELECT id, run_id, step_id, attempt, attempt_fence, session_id, state, result_digest
         FROM workflow_agent_executions WHERE id = ?`,
      )
      .get(attempt.executor_id);
    const evaluation = db
      .query(
        `SELECT status, provider_instance_id, harness, metrics_json, missing_evidence_json,
                observation_digest, evaluator_result_digest
         FROM workflow_evaluation_attempts WHERE id = ?`,
      )
      .get(job.evaluationAttemptId);
    return {
      subject: job.comparisonSubject,
      runId: job.runId,
      job,
      runtime,
      evaluation,
      usage: sessionUsage(db, runtime.session_id),
    };
  });
}

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-improvement-live-")));
const repository = join(workRoot, "subject");
const auditDirectory = join(workRoot, "audit");
const dataDir = join(workRoot, "data");
mkdirSync(repository, { recursive: true });
mkdirSync(auditDirectory, { recursive: true });
mkdirSync(dataDir, { recursive: true });
const archivePath = join(auditDirectory, "workflow-agent-improvement.acb");
const archivePassphrase = `workflow-agent-improvement-${randomUUID()}`;
const archivePassphrasePath = join(auditDirectory, ".workflow-agent-improvement.passphrase");
writeFileSync(archivePassphrasePath, `${archivePassphrase}\n`, { mode: 0o600 });
chmodSync(archivePassphrasePath, 0o600);
const fixtureManifest = {
  schemaVersion: 1,
  kind: "controlled_workflow_improvement_acceptance",
  rubric,
  visibleCases: visibleCases.map(frozenCase),
  heldOutCase: frozenCase(heldOutCase),
  claimBoundary:
    "Controlled three-case functional evidence only; not organic discovery, statistical evidence, or a general optimization claim.",
};
const fixtureDigest = digest(fixtureManifest);
const manifestPath = join(auditDirectory, "frozen-fixture.json");
writeFileSync(manifestPath, `${canonicalWorkflowJson({ ...fixtureManifest, fixtureDigest })}\n`);
const codexPath = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
const runtimePreflight = {
  bunPath: process.execPath,
  bunVersion: Bun.version,
  codexPath,
  codexVersion: execFileSync(codexPath, ["--version"], { encoding: "utf8" }).trim(),
};
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
const workflowId = `support-priority-improvement-${Date.now()}`;
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "improvement@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Improvement Acceptance"]);
  writeFileSync(
    join(repository, "README.md"),
    "# Controlled support-priority improvement fixture\n",
  );
  execFileSync("git", ["-C", repository, "add", "README.md"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const contextRevisionId = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  diagnostics.base = base;
  diagnostics.dataDir = dataDir;
  diagnostics.repository = repository;
  diagnostics.workflowId = workflowId;
  diagnostics.fixtureDigest = fixtureDigest;

  console.log("[1] Freeze the rubric and all cases before the first provider launch");
  const storedManifest = JSON.parse(
    execFileSync("sed", ["-n", "1p", manifestPath], { encoding: "utf8" }),
  );
  const { fixtureDigest: storedFixtureDigest, ...storedFixturePayload } = storedManifest;
  check(
    storedFixtureDigest === fixtureDigest && digest(storedFixturePayload) === fixtureDigest,
    "manifest includes its independently recomputable payload digest",
    storedManifest,
  );
  console.log(`  fixture digest: ${fixtureDigest}`);
  check(
    runtimePreflight.bunVersion === "1.3.9" &&
      runtimePreflight.codexVersion.startsWith("codex-cli "),
    "exact child environment exposes the supported Bun and Codex CLI",
    runtimePreflight,
  );

  console.log("[2] Create and activate the plausible incomplete baseline");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  const project = await api(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "workflow-agent-improvement-live",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "fixture repository registered", project);
  const contexts = (await api(base, "/api/contexts?scope=local")).body;
  const context = contexts.find((candidate) => candidate.path === repository);
  check(Boolean(context), "exact filesystem context selected", contexts);
  const providers = (await api(base, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (candidate) =>
      candidate.id === "codex-app-server" && candidate.transport === "codex-app-server",
  );
  check(Boolean(provider), "real Codex app-server provider selected", providers);
  const profileResponse = await api(base, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: `support-priority-${Date.now()}`,
      version: 1,
      title: "Support priority controlled improvement",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "approval-required",
      model,
    }),
  });
  check(profileResponse.status === 201, "immutable provider profile created", profileResponse);
  const profile = profileResponse.body.profile;
  const created = await api(base, "/api/workflows", {
    method: "POST",
    body: JSON.stringify({ workflowId, executable: baselineExecutable(profile.id) }),
  });
  check(created.status === 201, "baseline workflow created", created);
  const activated = await api(base, `/api/workflows/${workflowId}/activate`, {
    method: "POST",
    body: JSON.stringify({ expectedRevision: 0, expectedLayoutRevision: 0 }),
  });
  check(activated.status === 200, "baseline explicitly activated", activated);
  const activeBefore = activated.body.version;
  const execution = {
    contextId: context.id,
    contextRevisionId,
    providerInstanceId: provider.id,
    runtimeMode: "approval-required",
  };

  console.log("[3] Produce real visible fail/pass source history");
  const visibleRuns = [];
  for (const fixtureCase of visibleCases) {
    const run = await runWorkflow(base, workflowId, fixtureCase, execution);
    visibleRuns.push({ fixtureCase, run });
  }
  check(
    visibleRuns[0].run.status === "succeeded" &&
      visibleRuns[0].run.outputs.priority !== visibleCases[0].expectedPriority &&
      visibleRuns[1].run.status === "succeeded" &&
      visibleRuns[1].run.outputs.priority === visibleCases[1].expectedPriority,
    "actual baseline exhibits one business-impact miss and one no-regression pass",
    visibleRuns,
  );

  console.log("[4] Let one real authoring agent resolve sources and submit the proposal");
  const authorPrompt = [
    `Improve standalone workflow ${workflowId} without applying or activating anything.`,
    "Use the Agent Canvas workflow tools, not direct file or database edits.",
    `First read the authoritative workflow. Resolve immutable improvement sources from these two real workflow runs: ${visibleRuns.map(({ run }) => run.id).join(", ")}.`,
    `Diagnose the incomplete priority rule using this fixed business rubric: ${canonicalWorkflowJson(rubric)}`,
    `Submit exactly one review-only proposal through submit_workflow_improvement_proposal. The proposal must use the exact current draft/layout revisions, active version and digest, the source snapshot ids you resolved, and your own executable mutation strategy. Do not use a behavior-neutral mutation.`,
    `Submit exactly these two visible evaluation cases, preserving IDs, revisions, titles, inputs and expectations byte-for-byte: ${canonicalWorkflowJson(visibleCases.map(frozenCase))}`,
    "Use the resolved snapshot ids as sourceSnapshotIds for the proposal and both cases. Do not start evaluations. Do not mutate the draft. Do not apply or activate. Finish after reporting the proposal id and concise rationale.",
  ].join("\n\n");
  check(
    !authorPrompt.includes(heldOutCase.inputs.ticket),
    "held-out case is absent from author prompt",
  );
  const authorStart = await api(base, "/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: context.id,
      runtimeAdapter: provider.kind,
      providerInstanceId: provider.id,
      mode: "real",
      title: "Author support-priority improvement",
      prompt: authorPrompt,
      launchOptions: { runtimeMode: "auto", model },
    }),
  });
  check(authorStart.status === 201, "real authoring session launched", authorStart);
  const authorSession = authorStart.body.session;
  diagnostics.authorSessionId = authorSession.id;
  const authored = await waitForAgentProposal(base, workflowId, authorSession.id);
  const stoppedAuthor = await api(base, `/api/sessions/${authorSession.id}/stop`, {
    method: "POST",
  });
  check(stoppedAuthor.status === 200, "authoring authority revoked after proposal submission");
  const proposal = authored.proposal;
  diagnostics.proposalId = proposal.id;
  const sourceSnapshots = authored.bundle.sourceSnapshots.filter((snapshot) =>
    proposal.sourceSnapshotIds.includes(snapshot.id),
  );
  check(
    proposal.createdBy.kind === "agent" &&
      proposal.createdBy.id === authorSession.id &&
      proposal.proposedExecutableDigest !== proposal.baseDraftExecutableDigest &&
      sourceSnapshots.length >= 1 &&
      sourceSnapshots.every(
        (snapshot) =>
          snapshot.createdBy.kind === "agent" && snapshot.createdBy.id === authorSession.id,
      ),
    "candidate and source snapshots are genuinely author-session owned",
    { proposal, sourceSnapshots },
  );
  check(
    !canonicalWorkflowJson(sourceSnapshots).includes(heldOutCase.inputs.ticket),
    "held-out case is absent from source snapshots",
    sourceSnapshots,
  );
  const authoredCases = authored.bundle.evaluationCases.filter((candidate) =>
    visibleCases.some((fixtureCase) => fixtureCase.id === candidate.id),
  );
  check(
    authoredCases.length === visibleCases.length &&
      visibleCases.every((fixtureCase) => {
        const authoredCase = authoredCases.find((candidate) => candidate.id === fixtureCase.id);
        return (
          authoredCase &&
          canonicalWorkflowJson(storedCase(authoredCase)) ===
            canonicalWorkflowJson(frozenCase(fixtureCase)) &&
          authoredCase.sourceSnapshotIds.every((id) => proposal.sourceSnapshotIds.includes(id))
        );
      }),
    "agent submitted the two precommitted visible cases without drift",
    authoredCases,
  );

  console.log("[5] Materialize the precommitted held-out case after authoring");
  await stopDaemon(daemon);
  daemon = undefined;
  const heldOutDb = new Database(join(dataDir, "agent-canvas.sqlite"));
  const improvementStore = createWorkflowImprovementStore({
    db: heldOutDb,
    now: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${randomUUID()}`,
  });
  const materializedHeldOut = improvementStore.createEvaluationCase({
    ...frozenCase(heldOutCase),
    workflowId,
    sourceSnapshotIds: proposal.sourceSnapshotIds,
    createdBy: actor,
  });
  heldOutDb.close();
  check(
    canonicalWorkflowJson(storedCase(materializedHeldOut)) ===
      canonicalWorkflowJson(frozenCase(heldOutCase)),
    "held-out evaluator bytes equal the pre-launch manifest",
    materializedHeldOut,
  );
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);

  console.log("[6] Run three sealed real-provider paired comparisons");
  const comparisons = [];
  for (const fixtureCase of [...visibleCases, heldOutCase]) {
    const comparison = await startComparison(base, workflowId, proposal.id, fixtureCase, execution);
    comparisons.push({ fixtureCase, comparison });
  }
  const byId = Object.fromEntries(
    comparisons.map(({ fixtureCase, comparison }) => [fixtureCase.id, comparison]),
  );
  check(
    byId[visibleCases[0].id].baselineJob.evaluatorResult.accepted === false &&
      byId[visibleCases[0].id].candidateJob.evaluatorResult.accepted === true &&
      byId[visibleCases[1].id].baselineJob.evaluatorResult.accepted === true &&
      byId[visibleCases[1].id].candidateJob.evaluatorResult.accepted === true &&
      byId[heldOutCase.id].baselineJob.evaluatorResult.accepted === false &&
      byId[heldOutCase.id].candidateJob.evaluatorResult.accepted === true,
    "agent candidate fixes visible and held-out business impact without regressing minor triage",
    comparisons,
  );

  console.log("[7] Retain evidence, database, export, and live UI fixture without applying");
  const after = await api(base, `/api/workflows/${workflowId}`);
  check(
    after.body.workflow.activeVersion === activeBefore.version &&
      after.body.draft.revision === 0 &&
      after.body.draft.layoutRevision === 0,
    "proposal and evaluations did not apply or activate the candidate",
    after.body,
  );
  const backup = await api(base, "/api/backups/content/export", {
    method: "POST",
    body: JSON.stringify({ archivePath, passphrase: archivePassphrase }),
  });
  check(backup.status === 201, "portable evidence archive exported", backup);
  const evidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const receipts = comparisons.map(({ fixtureCase, comparison }) => ({
    caseId: fixtureCase.id,
    receipts: comparisonReceipts(evidenceDb, comparison),
  }));
  const authorUsage = sessionUsage(evidenceDb, authorSession.id);
  evidenceDb.close();
  const evidence = {
    schemaVersion: 1,
    acceptance: "workflow-agent-authored-improvement-live",
    claim:
      "Controlled three-case functional improvement only; not organic discovery, statistical evidence, or a general optimization claim.",
    gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    startedAt,
    completedAt: new Date().toISOString(),
    fixture: { manifest: fixtureManifest, digest: fixtureDigest, path: manifestPath },
    live: { base, port, dataDir, repository, archivePath },
    runtimePreflight,
    provider: { id: provider.id, transport: provider.transport, model },
    workflow: {
      id: workflowId,
      activeVersion: activeBefore.version,
      activeDigest: activeBefore.digest,
      draftRevision: after.body.draft.revision,
      candidateApplied: false,
      candidateActivated: false,
    },
    baselineSourceRuns: visibleRuns,
    authoring: {
      sessionId: authorSession.id,
      proposalId: proposal.id,
      proposalCreatedBy: proposal.createdBy,
      sourceSnapshotIds: proposal.sourceSnapshotIds,
      semanticChange: {
        baselineDigest: proposal.baseDraftExecutableDigest,
        candidateDigest: proposal.proposedExecutableDigest,
      },
      usage: authorUsage,
    },
    cases: [...authoredCases, materializedHeldOut],
    comparisons,
    receipts,
    unavailableMetrics: ["cost_usd", "intervention_count"],
  };
  writeFileSync(evidencePath, `${canonicalWorkflowJson(evidence)}\n`);
  chmodSync(evidencePath, 0o600);
  console.log(`  evidence: ${evidencePath}`);
  console.log(`  retained live UI: ${base}`);
  console.log(`  workflow: ${workflowId}`);
  console.log(`  proposal: ${proposal.id}`);

  if (retainLive) {
    console.log("READY_FOR_UI_INSPECTION (Ctrl-C to stop retained daemon)");
    await new Promise(() => {});
  }
  await stopDaemon(daemon);
} catch (error) {
  const failedPath = `${evidencePath}.failed.json`;
  writeFileSync(
    failedPath,
    `${canonicalWorkflowJson({
      schemaVersion: 1,
      acceptance: "workflow-agent-authored-improvement-live",
      startedAt,
      failedAt: new Date().toISOString(),
      fixtureDigest,
      evidencePath,
      workRoot,
      diagnostics,
      error:
        error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
    })}\n`,
  );
  chmodSync(failedPath, 0o600);
  console.error(`FAILED evidence: ${failedPath}`);
  await stopDaemon(daemon);
  process.exitCode = 1;
}
