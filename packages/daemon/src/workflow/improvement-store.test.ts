import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  applyWorkflowDraftMutations,
  canonicalWorkflowJson,
  evaluateWorkflowOutputAssertions,
  isWorkflowExecutionDraft,
  workflowExecutableDigest,
  workflowEvaluationApplicability,
  type WorkflowActor,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { AGENT_CANVAS_BACKUP_POLICY, BACKUP_INCLUDED_DATABASE_TABLES } from "../backup/policy";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowEvaluationOrchestration,
  migrateWorkflowEvaluationReceiptHardening,
} from "../db/schema-migrations";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createWorkflowImprovementStore, WorkflowImprovementStoreError } from "./improvement-store";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowStore } from "./store";

const ACTOR: WorkflowActor = { kind: "human", id: "founder" };
const T0 = "2026-09-09T04:00:00.000Z";
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function open(name: string) {
  const directory = mkdtempSync(join(tmpdir(), `workflow-improvement-${name}-`));
  temporaryDirectories.push(directory);
  const db = new Database(join(directory, "daemon.sqlite"));
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationReceiptHardening(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowRecovery0058(db);
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "source-session",
    "host-1",
    "context-1",
    "claude-code",
    "stopped",
    "Prior authoring run",
    'Summarize changes PASSWORD="correct horse battery staple" -----BEGIN ENCRYPTED PRIVATE KEY-----\nsecret-value',
    T0,
    T0,
  );
  db.prepare(
    `INSERT INTO events (id, session_id, type, level, summary, body, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "event-1",
    "source-session",
    "message",
    "info",
    "Draft completed",
    "note arbitrary_credential=secret-value -----BEGIN DSA PRIVATE KEY-----\nsecret-value",
    T0,
  );
  let sequence = 0;
  const now = () => T0;
  return {
    db,
    workflow: createWorkflowStore({ db, now }),
    improvement: createWorkflowImprovementStore({
      db,
      now,
      newId: (prefix) => `${prefix}-${++sequence}`,
    }),
  };
}

function executable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Summarize changes",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "summarize",
        title: "Summarize",
        kind: "action",
        capability: { capabilityId: "summarize", version: 1 },
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function agentExecutable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Summarize changes with an agent",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "summarize",
        title: "Summarize",
        kind: "agent",
        objective: "Summarize the selected workflow evidence.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: { timeoutMs: 60_000 },
          resultContract: { acceptance: "accept_valid_report" },
        },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function source(improvement: ReturnType<typeof createWorkflowImprovementStore>) {
  return improvement.resolveSourceSnapshot(
    "summary",
    [{ kind: "session", sessionId: "source-session" }],
    ACTOR,
  );
}

describe("workflow improvement record store", () => {
  test("resolves sanitized extraction sources before the target workflow exists", () => {
    const { improvement } = open("unbound-source");

    expect(() =>
      improvement.resolveSourceMaterial(
        "not-created-yet",
        [{ kind: "session", sessionId: "source-session" }],
        ACTOR,
      ),
    ).toThrow(WorkflowImprovementStoreError);

    const material = improvement.resolveUnboundSourceMaterial(
      [{ kind: "session", sessionId: "source-session" }],
      ACTOR,
    );

    expect(material.snapshot.provenanceState).toBe("resolved");
    expect(material.snapshot.sources).toEqual([
      expect.objectContaining({ kind: "session", sessionId: "source-session" }),
      expect.objectContaining({ kind: "event", sessionId: "source-session" }),
    ]);
    expect(JSON.stringify(material)).not.toContain("secret-value");
    expect(JSON.stringify(material)).not.toContain("correct horse battery staple");
    expect(material.context.ephemeral).toBe(true);
  });

  test("stores a digest-addressed sanitized source snapshot and enforces DB immutability", () => {
    const { db, workflow, improvement } = open("source");
    workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
    const material = improvement.resolveSourceMaterial(
      "summary",
      [{ kind: "session", sessionId: "source-session" }],
      ACTOR,
    );
    const snapshot = material.snapshot;

    expect(snapshot.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(improvement.getSourceSnapshot(snapshot.id)).toEqual(snapshot);
    expect(snapshot.provenanceState).toBe("resolved");
    expect(snapshot.facts.map((fact) => fact.value).join(" ")).not.toContain("secret-value");
    const transient = JSON.stringify(material.context);
    expect(transient).not.toContain("secret-value");
    expect(transient).not.toContain("correct horse battery staple");
    expect(transient).not.toContain("BEGIN ENCRYPTED PRIVATE KEY");
    expect(transient).not.toContain("BEGIN DSA PRIVATE KEY");
    expect(transient).toContain("Summarize changes");
    expect(transient).toContain("Draft completed");
    expect(material.context.ephemeral).toBe(true);
    expect(material.context.sources[0]?.redactions).toContain("common_credential_pattern_redacted");
    expect(snapshot.sources.find((item) => item.kind === "session")?.digest).toBe(
      material.context.sources[0]?.contentDigest,
    );
    expect(() =>
      improvement.resolveSourceSnapshot(
        "summary",
        [{ kind: "workflow_run", runId: "forged" }],
        ACTOR,
      ),
    ).toThrow(WorkflowImprovementStoreError);
    expect(() =>
      db.prepare("UPDATE workflow_improvement_source_snapshots SET summary = 'changed'").run(),
    ).toThrow(/immutable/u);
    expect(() => db.prepare("DELETE FROM workflow_improvement_source_snapshots").run()).toThrow(
      /portable restore/u,
    );
  });

  test("keeps concurrent proposals pinned to their base and reports drift without applying", () => {
    const { workflow, improvement } = open("proposals");
    workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
    const snapshot = source(improvement);
    const input = {
      workflowId: "summary",
      baseDraftRevision: 0,
      baseLayoutRevision: 0,
      sourceSnapshotIds: [snapshot.id],
      mutations: [
        {
          type: "replace_policies" as const,
          policies: { failureMode: "continue_independent" as const },
        },
      ],
      rationale: "Continue independent work after a non-critical failure.",
      createdBy: ACTOR,
    };
    const first = improvement.createProposal(input);
    const second = improvement.createProposal({
      ...input,
      mutations: [{ type: "move_step", stepId: "summarize", x: 10, y: 20 }],
    });

    expect(first.id).not.toBe(second.id);
    expect(first.structuralDiff.policiesChanged).toBe(true);
    expect(second.structuralDiff.addedLayoutStepIds).toEqual(["summarize"]);
    expect(workflow.getWorkflowDraft("summary")?.revision).toBe(0);

    workflow.mutateWorkflowDraft({
      workflowId: "summary",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "human-change",
      mutations: [
        {
          type: "replace_policies",
          policies: { failureMode: "fail_fast", maxRunDurationMs: 60_000 },
        },
      ],
      actor: ACTOR,
    });
    expect(improvement.proposalApplicability(first.id)).toEqual({
      applicable: false,
      reason: "draft_changed",
    });
    expect(() => improvement.createProposal(input)).toThrow(
      /not the current persisted workflow state/u,
    );
  });

  test("captures the exact pre-mutation draft as the comparison baseline", () => {
    const { workflow, improvement } = open("comparison-baseline");
    workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
    const activated = workflow.activateWorkflowDraft({
      workflowId: "summary",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: ACTOR,
      preflightIssues: [],
    });
    workflow.mutateWorkflowDraft({
      workflowId: "summary",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "draft-after-activation",
      mutations: [
        {
          type: "replace_policies",
          policies: { failureMode: "fail_fast", maxRunDurationMs: 45_000 },
        },
      ],
      actor: ACTOR,
    });
    const draft = workflow.getWorkflowDraft("summary");
    if (!draft) throw new Error("workflow draft missing");
    if (!isWorkflowExecutionDraft(draft)) throw new Error("expected execution-ready draft");
    expect(workflowExecutableDigest(draft.executable)).not.toBe(activated.version.digest);
    const snapshot = source(improvement);
    const proposal = improvement.createProposal({
      workflowId: "summary",
      baseDraftRevision: draft.revision,
      baseLayoutRevision: draft.layoutRevision,
      baseVersion: activated.version.version,
      baseExecutableDigest: activated.version.digest,
      sourceSnapshotIds: [snapshot.id],
      mutations: [
        {
          type: "replace_policies",
          policies: { failureMode: "continue_independent", maxRunDurationMs: 45_000 },
        },
      ],
      rationale: "Compare against the current draft, not the older active version.",
      createdBy: ACTOR,
    });

    expect(proposal.baseDraftExecutableDigest).toBe(workflowExecutableDigest(draft.executable));
    expect(improvement.getProposalBaseExecutable(proposal.id)).toEqual(draft.executable);
    expect(improvement.getProposalBaseExecutable(proposal.id)).not.toEqual(
      activated.version.executable,
    );
  });

  test("keeps exact comparison baselines unavailable for legacy proposal rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-improvement-legacy-baseline-"));
    temporaryDirectories.push(directory);
    const db = new Database(join(directory, "daemon.sqlite"));
    initializeDaemonDatabase(db);
    migrateWorkflowEvaluationOrchestration(db);
    migrateWorkflowEvaluationReceiptHardening(db);
    db.exec("ALTER TABLE workflow_improvement_proposals DROP COLUMN base_draft_executable_json");
    db.exec("ALTER TABLE workflow_improvement_proposals DROP COLUMN base_draft_executable_digest");
    db.prepare(
      `INSERT INTO sessions
       (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy-source-session",
      "host-1",
      "context-1",
      "claude-code",
      "stopped",
      "Legacy proposal source",
      "Summarize prior work",
      T0,
      T0,
    );
    const workflow = createWorkflowStore({ db, now: () => T0 });
    let sequence = 0;
    const improvement = createWorkflowImprovementStore({
      db,
      now: () => T0,
      newId: (prefix) => `${prefix}-${++sequence}`,
    });
    workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
    const snapshot = improvement.resolveSourceSnapshot(
      "summary",
      [{ kind: "session", sessionId: "legacy-source-session" }],
      ACTOR,
    );
    const proposal = improvement.createProposal({
      workflowId: "summary",
      baseDraftRevision: 0,
      baseLayoutRevision: 0,
      sourceSnapshotIds: [snapshot.id],
      mutations: [{ type: "replace_policies", policies: { failureMode: "continue_independent" } }],
      rationale: "A proposal written before exact baseline snapshots existed.",
      createdBy: ACTOR,
    });

    expect(proposal.baseDraftExecutableDigest).toBeUndefined();
    expect(improvement.getProposalBaseExecutable(proposal.id)).toBeUndefined();
  });

  test("pins attempts to case revisions and executable digests while preserving missing versus zero", () => {
    const { db, workflow, improvement } = open("evaluation");
    workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
    const snapshot = source(improvement);
    const proposal = improvement.createProposal({
      workflowId: "summary",
      baseDraftRevision: 0,
      baseLayoutRevision: 0,
      sourceSnapshotIds: [snapshot.id],
      mutations: [{ type: "replace_policies", policies: { failureMode: "continue_independent" } }],
      rationale: "Evaluate a more tolerant policy.",
      createdBy: ACTOR,
    });
    for (const revision of [1, 2]) {
      improvement.createEvaluationCase({
        id: "case-summary",
        workflowId: "summary",
        revision,
        title: `Summary quality v${revision}`,
        inputs: { changeCount: 4 },
        expected: { needsRewrite: false },
        sourceSnapshotIds: [snapshot.id],
        createdBy: ACTOR,
      });
    }
    const proposedDigest = proposal.proposedExecutableDigest;
    if (!proposedDigest) throw new Error("proposal digest missing");
    const draft = workflow.getWorkflowDraft("summary");
    if (!draft) throw new Error("workflow draft missing");
    if (!isWorkflowExecutionDraft(draft)) throw new Error("expected execution-ready draft");
    const proposedExecutable = applyWorkflowDraftMutations(draft, proposal.mutations).executable;
    let executionSequence = 0;
    const executionStore = createWorkflowExecutionStore({
      db,
      now: () => T0,
      newId: () => `execution-record-${++executionSequence}`,
    });
    for (const id of ["evaluation-run-1", "evaluation-run-2"]) {
      const run = executionStore.createRun({
        runId: id,
        versionSnapshot: {
          workflowId: "summary",
          version: 1,
          digest: proposedDigest,
          sourceDraftRevision: 0,
          executableSnapshot: canonicalWorkflowJson(proposedExecutable),
          executable: proposedExecutable,
        },
        resolvedExecutions: {},
        inputs: {},
        startedBy: ACTOR,
        createdAt: T0,
      });
      const attempt = run.attempts[0];
      if (!attempt?.attemptFence) throw new Error("action attempt fence missing");
      const result = { status: "succeeded" as const, summary: "accepted", outputs: {} };
      executionStore.applyActionOutcome({
        runId: id,
        stepId: attempt.stepId,
        attempt: attempt.attempt,
        attemptFence: attempt.attemptFence,
        effectId: attempt.effectId,
        result,
        resultDigest: createHash("sha256").update(canonicalWorkflowJson(result)).digest("hex"),
        observedAt: T0,
      });
    }
    const zero = improvement.recordEvaluationAttempt({
      proposalId: proposal.id,
      executableDigest: proposedDigest,
      caseId: "case-summary",
      caseRevision: 1,
      mode: "recorded_replay",
      attemptIdentity: "evaluation-run-1",
      status: "inconclusive",
      outcome: {},
      metrics: { durationMs: 0, costUsd: 0, interventionCount: 0 },
      artifactIds: [],
      missingEvidence: ["outcome_acceptance"],
    });
    const missing = improvement.recordEvaluationAttempt({
      proposalId: proposal.id,
      executableDigest: proposedDigest,
      caseId: "case-summary",
      caseRevision: 2,
      mode: "isolated",
      attemptIdentity: "evaluation-run-2",
      status: "inconclusive",
      outcome: {},
      metrics: {},
      artifactIds: [],
      missingEvidence: ["duration_ms", "cost_usd", "intervention_count", "outcome_acceptance"],
    });

    expect(() =>
      improvement.recordEvaluationAttempt({
        proposalId: proposal.id,
        executableDigest: proposedDigest,
        caseId: "case-summary",
        caseRevision: 1,
        mode: "isolated",
        attemptIdentity: "evaluation-run-1",
        status: "completed",
        outcome: { accepted: true },
        metrics: { durationMs: 0, costUsd: 0, interventionCount: 0 },
        artifactIds: [],
        missingEvidence: ["cost_usd"],
      }),
    ).toThrow(/mutually exclusive/u);
    expect(() =>
      improvement.recordEvaluationAttempt({
        proposalId: proposal.id,
        executableDigest: proposedDigest,
        caseId: "case-summary",
        caseRevision: 1,
        mode: "real_provider",
        attemptIdentity: "evaluation-run-1",
        status: "completed",
        outcome: { accepted: true },
        metrics: { durationMs: 0, costUsd: 0, interventionCount: 0 },
        artifactIds: [],
        missingEvidence: ["provider_instance_id"],
      }),
    ).toThrow(/must be inconclusive/u);

    expect(improvement.getEvaluationAttempt(zero.id)?.metrics).toEqual({
      costUsd: 0,
      durationMs: 0,
      interventionCount: 0,
    });
    expect(improvement.getEvaluationAttempt(missing.id)?.metrics).toEqual({});
    expect(
      workflowEvaluationApplicability(zero, {
        executableDigest: zero.executableDigest,
        caseRevision: 2,
      }),
    ).toEqual({ applicable: false, reason: "case_changed" });
    expect(
      workflowEvaluationApplicability(zero, {
        executableDigest: "fnv1a64:cccccccccccccccc",
        caseRevision: 1,
      }),
    ).toEqual({ applicable: false, reason: "executable_changed" });
  });

  test("binds real-provider evidence to a verified runtime result without claiming acceptance", () => {
    const { db, workflow, improvement } = open("real-provider-evaluation");
    workflow.createWorkflowDraft({
      workflowId: "agent-summary",
      executable: agentExecutable(),
      actor: ACTOR,
    });
    const snapshot = improvement.resolveSourceSnapshot(
      "agent-summary",
      [{ kind: "session", sessionId: "source-session" }],
      ACTOR,
    );
    const proposal = improvement.createProposal({
      workflowId: "agent-summary",
      baseDraftRevision: 0,
      baseLayoutRevision: 0,
      sourceSnapshotIds: [snapshot.id],
      mutations: [{ type: "replace_policies", policies: { failureMode: "continue_independent" } }],
      rationale: "Evaluate the agent-backed summary path.",
      createdBy: ACTOR,
    });
    improvement.createEvaluationCase({
      id: "case-agent-summary",
      workflowId: "agent-summary",
      revision: 1,
      title: "Agent summary quality",
      inputs: {},
      expected: { accepted: true },
      sourceSnapshotIds: [snapshot.id],
      createdBy: ACTOR,
    });
    improvement.createEvaluationCase({
      id: "case-agent-summary",
      workflowId: "agent-summary",
      revision: 2,
      title: "Agent summary canonical evaluator",
      inputs: {},
      expected: {
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        assertions: [
          {
            id: "summary",
            operator: "equals",
            target: { kind: "step_output", stepId: "summarize", path: ["summary"] },
            expected: "Candidate summary",
          },
        ],
      },
      sourceSnapshotIds: [snapshot.id],
      createdBy: ACTOR,
    });
    const proposedDigest = proposal.proposedExecutableDigest;
    const draft = workflow.getWorkflowDraft("agent-summary");
    if (!proposedDigest || !draft) throw new Error("proposed agent workflow missing");
    if (!isWorkflowExecutionDraft(draft)) throw new Error("expected execution-ready draft");
    const proposedExecutable = applyWorkflowDraftMutations(draft, proposal.mutations).executable;
    const resolvedExecution = {
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "claude-code" as const,
      providerInstanceId: "provider-1",
      providerTransport: "claude-sdk",
      providerConfigDigest: "sha256:provider-config",
      runtimeMode: "auto" as const,
      profileId: "default",
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" as const },
      limits: {},
    };
    let executionSequence = 0;
    const executionStore = createWorkflowExecutionStore({
      db,
      now: () => T0,
      newId: () => `agent-execution-record-${++executionSequence}`,
    });
    const run = executionStore.createRun({
      runId: "real-provider-run",
      versionSnapshot: {
        workflowId: "agent-summary",
        version: 1,
        digest: proposedDigest,
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(proposedExecutable),
        executable: proposedExecutable,
      },
      resolvedExecutions: { summarize: resolvedExecution },
      inputs: {},
      startedBy: ACTOR,
      createdAt: T0,
    });
    const executionAttempt = run.attempts[0];
    if (!executionAttempt) throw new Error("agent attempt missing");
    executionStore.attachAgentExecution({
      runId: run.id,
      stepId: executionAttempt.stepId,
      attempt: executionAttempt.attempt,
      effectId: executionAttempt.effectId,
      executorId: "agent-receipt-1",
      attemptFence: "agent-fence-1",
      at: T0,
    });
    const runtimeResult = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Agent execution completed.",
      outputs: { summary: "Candidate summary" },
    };
    const runtimeResultDigest = createHash("sha256")
      .update(canonicalWorkflowJson(runtimeResult))
      .digest("hex");
    executionStore.applyAgentOutcome({
      executionId: "agent-receipt-1",
      runId: run.id,
      stepId: executionAttempt.stepId,
      attempt: executionAttempt.attempt,
      attemptFence: "agent-fence-1",
      effectId: executionAttempt.effectId,
      resultDigest: runtimeResultDigest,
      outcome: "succeeded",
      result: runtimeResult,
      observedAt: T0,
    });
    db.prepare(
      `INSERT INTO provider_instances
       (id, kind, host_id, label, transport, config, enabled, created_at, updated_at)
       VALUES ('provider-1', 'claude-code', 'host-1', 'Provider', 'claude-sdk', '{}', 1, ?, ?)`,
    ).run(T0, T0);
    db.prepare(
      `INSERT INTO provider_session_bindings
       (session_id, provider_instance_id, adapter_session_id, resume_cursor, runtime_payload, status)
       VALUES ('source-session', 'provider-1', NULL, NULL, NULL, 'stopped')`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_agent_executions
       (id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
        resolved_execution_json, launch_id, session_id, boundary_event_json, result_json,
        result_digest, created_at, updated_at, completed_at)
       VALUES ('agent-receipt-1', ?, ?, ?, ?, 'agent-fence-1', 'succeeded', '{}', ?, NULL,
               'source-session', ?, ?, ?, ?, ?, ?)`,
    ).run(
      executionAttempt.effectId,
      run.id,
      executionAttempt.stepId,
      executionAttempt.attempt,
      canonicalWorkflowJson(resolvedExecution),
      canonicalWorkflowJson({ type: "session_status", timestamp: T0 }),
      canonicalWorkflowJson(runtimeResult),
      runtimeResultDigest,
      T0,
      T0,
      T0,
    );
    expect(improvement.getVerifiedProviderEvidence(run.id)).toEqual(
      expect.objectContaining({
        providerInstanceId: "provider-1",
        requiredReceiptCount: 1,
        verifiedReceiptCount: 1,
        complete: true,
      }),
    );
    db.prepare(
      `INSERT INTO workflow_execution_steps
       (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json,
        started_at, completed_at, updated_at)
       VALUES (?, 'second-agent', 1, 'agent', 'succeeded', 1, '{}', ?, ?, ?, ?)`,
    ).run(run.id, canonicalWorkflowJson(runtimeResult.outputs), T0, T0, T0);
    db.prepare(
      `INSERT INTO workflow_execution_attempts
       (id, run_id, step_id, attempt, attempt_fence, effect_id, status, execution_json,
        executor_id, result_digest, result_json, started_at, updated_at, completed_at)
       VALUES ('second-generic-attempt', ?, 'second-agent', 1, 'agent-fence-2', 'effect-2',
               'succeeded', ?, 'agent-receipt-2', ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      canonicalWorkflowJson(resolvedExecution),
      runtimeResultDigest,
      canonicalWorkflowJson(runtimeResult),
      T0,
      T0,
      T0,
    );
    expect(improvement.getVerifiedProviderEvidence(run.id)).toEqual(
      expect.objectContaining({
        requiredReceiptCount: 2,
        verifiedReceiptCount: 1,
        complete: false,
      }),
    );
    db.prepare(
      `INSERT INTO workflow_agent_executions
       (id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
        resolved_execution_json, launch_id, session_id, boundary_event_json, result_json,
        result_digest, created_at, updated_at, completed_at)
       VALUES ('agent-receipt-2', 'effect-2', ?, 'second-agent', 1, 'wrong-fence', 'succeeded',
               '{}', ?, NULL, 'source-session', ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      canonicalWorkflowJson(resolvedExecution),
      canonicalWorkflowJson({ type: "session_status", timestamp: T0 }),
      canonicalWorkflowJson(runtimeResult),
      runtimeResultDigest,
      T0,
      T0,
      T0,
    );
    expect(improvement.getVerifiedProviderEvidence(run.id)).toEqual(
      expect.objectContaining({
        requiredReceiptCount: 2,
        verifiedReceiptCount: 1,
        complete: false,
      }),
    );
    db.prepare(
      "UPDATE workflow_agent_executions SET attempt_fence = 'agent-fence-2' WHERE id = 'agent-receipt-2'",
    ).run();
    expect(improvement.getVerifiedProviderEvidence(run.id)).toEqual(
      expect.objectContaining({
        providerInstanceId: "provider-1",
        requiredReceiptCount: 2,
        verifiedReceiptCount: 2,
        complete: true,
      }),
    );

    const common = {
      proposalId: proposal.id,
      executableDigest: proposedDigest,
      caseId: "case-agent-summary",
      caseRevision: 1,
      mode: "real_provider" as const,
      attemptIdentity: run.id,
      status: "inconclusive" as const,
      metrics: { durationMs: 0, costUsd: 0, interventionCount: 0 },
      artifactIds: [],
      missingEvidence: ["outcome_acceptance"],
    };
    expect(() =>
      improvement.recordEvaluationAttempt({ ...common, outcome: { accepted: true } }),
    ).toThrow(/cannot record a supplied overall outcome/u);
    const groundedExecution = improvement.recordEvaluationAttempt({
      ...common,
      outcome: {},
    });
    expect(groundedExecution).toEqual(
      expect.objectContaining({
        providerInstanceId: "provider-1",
        harness: "workflow_agent_runtime",
        status: "inconclusive",
        outcome: {},
        missingEvidence: ["outcome_acceptance"],
      }),
    );
    const completedRun = executionStore.getRun(run.id)!;
    const observation = {
      runId: completedRun.id,
      executableDigest: completedRun.workflowDigest,
      outputs: completedRun.outputs,
      steps: completedRun.steps.map((step) => ({
        stepId: step.stepId,
        status: step.status,
        outputs: step.outputs,
      })),
      artifacts: completedRun.artifacts.map((artifact) => ({
        id: artifact.id,
        stepId: artifact.stepId,
        kind: artifact.kind,
        ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}),
        digest: artifact.digest,
      })),
    };
    const observationDigest = `sha256:${createHash("sha256")
      .update(canonicalWorkflowJson(observation))
      .digest("hex")}`;
    const expectation = improvement.getEvaluationCase("case-agent-summary", 2)!.expected as {
      evaluator: typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR;
      assertions: [
        {
          id: string;
          operator: "equals";
          target: { kind: "step_output"; stepId: string; path: string[] };
          expected: string;
        },
      ];
    };
    const evaluatorOutcome = evaluateWorkflowOutputAssertions({
      expectation,
      observation,
      observationDigest,
      proposalId: proposal.id,
      caseId: "case-agent-summary",
      caseRevision: 2,
    });
    const evaluationJobId = "canonical-evaluation-job";
    db.prepare(
      `INSERT INTO workflow_evaluation_jobs
       (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
        case_revision, mode, state, evaluator_id, evaluator_version, run_id,
        execution_selection_json, candidate_executable_json, candidate_executable_digest,
        inputs_digest, limitations_json, created_by_json, created_at, updated_at)
       VALUES (?, 'canonical-key', 'sha256:request', ?, ?, 'case-agent-summary', 2,
               'real_provider', 'running', ?, 1, ?, '{}', ?, ?, ?, '[]', '{}', ?, ?)`,
    ).run(
      evaluationJobId,
      proposal.id,
      proposedDigest,
      WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      run.id,
      canonicalWorkflowJson(proposedExecutable),
      proposedDigest,
      `sha256:${createHash("sha256").update(canonicalWorkflowJson({})).digest("hex")}`,
      T0,
      T0,
    );
    const forgedOutcome = { ...evaluatorOutcome, accepted: false };
    expect(() =>
      improvement.recordEvaluationAttempt({
        ...common,
        evaluationJobId,
        caseRevision: 2,
        status: "completed",
        outcome: forgedOutcome,
        missingEvidence: [],
        evaluatorId: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
        evaluatorVersion: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
        observationDigest,
        evaluatorResultDigest: `sha256:${createHash("sha256")
          .update(canonicalWorkflowJson(forgedOutcome))
          .digest("hex")}`,
      }),
    ).toThrow(/store-recomputed canonical evaluator receipt/u);
    const accepted = improvement.recordEvaluationAttempt({
      ...common,
      evaluationJobId,
      caseRevision: 2,
      status: "completed",
      outcome: evaluatorOutcome,
      missingEvidence: [],
      evaluatorId: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      evaluatorVersion: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
      observationDigest,
      evaluatorResultDigest: `sha256:${createHash("sha256")
        .update(canonicalWorkflowJson(evaluatorOutcome))
        .digest("hex")}`,
    });
    expect(accepted).toEqual(
      expect.objectContaining({
        status: "completed",
        evaluationJobId,
        providerInstanceId: "provider-1",
        evaluatorId: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
        outcome: expect.objectContaining({ accepted: true }),
        provenanceState: "grounded",
      }),
    );

    db.prepare(
      "UPDATE workflow_agent_executions SET result_digest = 'forged' WHERE run_id = ?",
    ).run(run.id);
    expect(() => improvement.recordEvaluationAttempt({ ...common, outcome: {} })).toThrow(
      /provider identity must be inconclusive and declare it missing/u,
    );
  });

  test("classifies every improvement record as portable durable workflow state", () => {
    const tables = [
      "workflow_improvement_source_snapshots",
      "workflow_improvement_proposals",
      "workflow_evaluation_cases",
      "workflow_evaluation_attempts",
    ] as const;
    const durableWorkflow = AGENT_CANVAS_BACKUP_POLICY.included.find(
      (entry) => entry.id === "durable-workflow",
    );
    for (const table of tables) {
      expect(BACKUP_INCLUDED_DATABASE_TABLES).toContain(table);
      expect(durableWorkflow?.recordTypes).toContain(table);
    }
  });
});
