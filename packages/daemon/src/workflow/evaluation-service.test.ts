import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowActionCapabilityDefinition,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateWorkflowEvaluationOrchestration,
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowEvaluationEnvironmentSeals,
  migrateWorkflowEvaluationReceiptHardening,
  migrateWorkflowResolvedActionExecutions,
} from "../db/schema-migrations";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createWorkflowExecutionStore } from "./execution-store";
import {
  createWorkflowEvaluationService,
  WorkflowEvaluationServiceError,
} from "./evaluation-service";
import {
  createWorkflowEvaluationComparisonService,
  preparedEnvironmentSeal,
  workflowEvaluationSemanticDiff,
  WorkflowEvaluationComparisonServiceError,
} from "./evaluation-comparison-service";
import { createWorkflowImprovementStore } from "./improvement-store";
import { createWorkflowScheduler, type WorkflowPreparedSnapshot } from "./scheduler";
import { createWorkflowStore } from "./store";
import { WORKFLOW_AGENT_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";

const ACTOR: WorkflowActor = { kind: "human", id: "founder" };
const T0 = "2026-09-09T04:00:00.000Z";
const T1 = "2026-09-09T04:00:01.000Z";
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function executable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Summarize",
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

function agentExecutable(
  context:
    | { kind: "run_default" }
    | { kind: "filesystem_context"; contextId: string; revisionId?: string } = {
    kind: "run_default",
  },
): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Agent summary",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "agent-summary",
        title: "Agent summary",
        kind: "agent",
        objective: "Write a summary without tools.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        execution: {
          profileId: "profile-1",
          profile: { id: "profile-1", version: 1 },
          context,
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

function decisionExecutable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Human decision",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "approve",
        title: "Approve",
        kind: "decision",
        question: "Proceed?",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        inputSchema: { type: "object", additionalProperties: false },
        outcomes: [
          { id: "yes", label: "Yes", response: "approve", runOutcome: "continue" },
          { id: "no", label: "No", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

const DIFF_SOURCE = {
  baselineExecutableDigest: "baseline-digest",
  candidateExecutableDigest: "candidate-digest",
} as const;

describe("workflow evaluation semantic diff", () => {
  test("reports top-level description and document schema changes", () => {
    const baseline = executable();
    const withDescription = { ...baseline, description: "Explain the result." };
    expect(workflowEvaluationSemanticDiff(baseline, withDescription, DIFF_SOURCE)).toEqual({
      truncated: false,
      source: DIFF_SOURCE,
      entries: [
        {
          subject: "workflow",
          id: "workflow",
          field: "description",
          after: "Explain the result.",
        },
      ],
    });

    const previousSchema = { ...baseline, documentSchemaVersion: 1 as const };
    expect(workflowEvaluationSemanticDiff(previousSchema, baseline, DIFF_SOURCE).entries).toEqual([
      {
        subject: "workflow",
        id: "workflow",
        field: "documentSchemaVersion",
        before: 1,
        after: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
      },
    ]);
  });

  test("sets truncation only when semantic changes exceed the 200-entry boundary", () => {
    const baseline = executable();
    const changedSteps = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...baseline.steps[0]!,
        id: `step-${String(index).padStart(3, "0")}`,
        title: `Before ${index}`,
      }));
    const candidateSteps = (count: number) =>
      changedSteps(count).map((step, index) => ({ ...step, title: `After ${index}` }));

    const atLimit = workflowEvaluationSemanticDiff(
      { ...baseline, steps: changedSteps(200) },
      { ...baseline, steps: candidateSteps(200) },
      DIFF_SOURCE,
    );
    expect(atLimit.entries).toHaveLength(200);
    expect(atLimit.truncated).toBe(false);

    const overLimit = workflowEvaluationSemanticDiff(
      { ...baseline, steps: changedSteps(201) },
      { ...baseline, steps: candidateSteps(201) },
      DIFF_SOURCE,
    );
    expect(overLimit.entries).toHaveLength(200);
    expect(overLimit.truncated).toBe(true);
  });
});

function harness() {
  const directory = mkdtempSync(join(tmpdir(), "workflow-evaluator-"));
  temporaryDirectories.push(directory);
  const db = new Database(join(directory, "daemon.sqlite"));
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationReceiptHardening(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowEvaluationEnvironmentSeals(db);
  migrateWorkflowResolvedActionExecutions(db);
  migrateWorkflowRecovery0058(db);
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES ('source-session', 'host-1', 'context-1', 'claude-code', 'stopped',
             'Prior run', 'Summarize', ?, ?)`,
  ).run(T0, T0);
  const workflow = createWorkflowStore({ db, now: () => T0 });
  const runs = createWorkflowExecutionStore({
    db,
    now: () => T1,
    newId: (() => {
      let sequence = 0;
      return () => `execution-${++sequence}`;
    })(),
  });
  const improvements = createWorkflowImprovementStore({
    db,
    now: () => T1,
    newId: (() => {
      let sequence = 0;
      return (prefix) => `${prefix}-${++sequence}`;
    })(),
  });
  workflow.createWorkflowDraft({ workflowId: "summary", executable: executable(), actor: ACTOR });
  const source = improvements.resolveSourceSnapshot(
    "summary",
    [{ kind: "session", sessionId: "source-session" }],
    ACTOR,
  );
  const proposal = improvements.createProposal({
    workflowId: "summary",
    baseDraftRevision: 0,
    baseLayoutRevision: 0,
    sourceSnapshotIds: [source.id],
    mutations: [{ type: "replace_policies", policies: { failureMode: "continue_independent" } }],
    rationale: "Evaluate a tolerant policy.",
    createdBy: ACTOR,
  });
  const candidate = improvements.getProposalExecutable(proposal.id);
  if (!candidate || !proposal.proposedExecutableDigest) throw new Error("candidate missing");
  const createTerminalRun = (id: string, document: WorkflowExecutableDocument, digest: string) => {
    const run = runs.createRun({
      runId: id,
      versionSnapshot: {
        workflowId: "summary",
        version: 1,
        digest,
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(document),
        executable: document,
      },
      resolvedExecutions: {},
      inputs: {},
      startedBy: ACTOR,
      createdAt: T0,
    });
    const attempt = run.attempts[0];
    if (!attempt?.attemptFence) throw new Error("action attempt fence missing");
    const result = { status: "succeeded" as const, summary: "Done", outputs: {} };
    runs.applyActionOutcome({
      runId: id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence,
      effectId: attempt.effectId,
      result,
      resultDigest: createHash("sha256").update(canonicalWorkflowJson(result)).digest("hex"),
      observedAt: T1,
    });
  };
  createTerminalRun("baseline-run", executable(), workflowExecutableDigest(executable()));
  createTerminalRun("matching-run", candidate, proposal.proposedExecutableDigest);
  createTerminalRun("wrong-run", executable(), workflowExecutableDigest(executable()));
  const runSource = improvements.resolveSourceSnapshot(
    "summary",
    [
      { kind: "workflow_run", runId: "matching-run" },
      { kind: "workflow_run", runId: "baseline-run" },
      { kind: "workflow_run", runId: "wrong-run" },
    ],
    ACTOR,
  );
  const evaluationCase = improvements.createEvaluationCase({
    id: "summary-case",
    workflowId: "summary",
    revision: 1,
    title: "Summary succeeds",
    inputs: {},
    expected: {
      evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
      assertions: [
        {
          id: "summarize-succeeded",
          operator: "equals",
          target: { kind: "step_status", stepId: "summarize" },
          expected: "succeeded",
        },
      ],
    },
    sourceSnapshotIds: [runSource.id],
    createdBy: ACTOR,
  });
  const summarizeDefinition = {
    capabilityId: "summarize",
    version: 1,
    title: "Summarize",
    handler: { id: "summarize", version: 1 },
    effect: "read",
    retry: { maxAttempts: 1 },
    access: {
      runPurposes: ["evaluation"],
      evaluationModes: ["real_provider"],
      requiresTrustedContext: true,
    },
    profile: { requirement: "forbidden" },
    inputSources: [],
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    outputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  } satisfies WorkflowActionCapabilityDefinition;
  const scheduler = createWorkflowScheduler({
    definitions: workflow,
    runs,
    outbox: workflow,
    actions: [
      {
        definition: summarizeDefinition,
        resolve: async ({ request, runPurpose, evaluationMode }) => {
          return {
            capability: {
              ...summarizeDefinition,
              digest: workflowCapabilityDigest(summarizeDefinition),
            },
            context: { hostId: "local", contextId: request.execution.contextId },
            runPurpose,
            evaluationMode,
          };
        },
        execute: async () => ({ status: "succeeded", summary: "Done", outputs: {} }),
      },
    ],
    installedActionCapabilities: [summarizeDefinition],
    resolveAgentExecution: async () => {
      throw new Error("agent execution is not used in this fixture");
    },
    dispatchAgent: async () => {
      throw new Error("agent dispatch is not used in this fixture");
    },
    now: () => T1,
    newId: () => "scheduler-run",
    ownerId: "evaluator-test",
  });
  let serviceSequence = 0;
  const getContext = (id: string) =>
    id === "managed-worktree"
      ? {
          id,
          hostId: "host-1",
          path: "/work/evaluation",
          type: "repo_worktree" as const,
          label: "evaluation",
          managedBy: "agent-canvas" as const,
          createdAt: T0,
          lastUsedAt: T0,
        }
      : undefined;
  const evaluations = createWorkflowEvaluationService({
    db,
    improvements,
    runs,
    scheduler,
    getContext,
    assertSourceAccess: () => undefined,
    now: () => T1,
    newId: (prefix) => `${prefix}-${++serviceSequence}`,
  });
  let comparisonSequence = 0;
  const comparisons = createWorkflowEvaluationComparisonService({
    db,
    improvements,
    runs,
    evaluations,
    getContext,
    assertSourceAccess: () => undefined,
    now: () => T1,
    newId: (prefix) => `${prefix}-pair-${++comparisonSequence}`,
  });
  return { db, workflow, runs, improvements, evaluations, comparisons, proposal, evaluationCase };
}

function agentHarness(
  stepContext?: {
    kind: "filesystem_context";
    contextId: string;
    revisionId?: string;
  },
  options?: {
    candidateProfile?: { id: string; version: number };
    candidateCapability?: { capabilityId: string; version: number };
  },
) {
  const directory = mkdtempSync(join(tmpdir(), "workflow-agent-evaluator-"));
  temporaryDirectories.push(directory);
  const db = new Database(join(directory, "daemon.sqlite"));
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationReceiptHardening(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowEvaluationEnvironmentSeals(db);
  migrateWorkflowResolvedActionExecutions(db);
  migrateWorkflowRecovery0058(db);
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES ('source-session', 'host-1', 'managed-worktree', 'claude-code', 'stopped',
             'Prior run', 'Summarize', ?, ?)`,
  ).run(T0, T0);
  const workflow = createWorkflowStore({ db, now: () => T0 });
  const runs = createWorkflowExecutionStore({
    db,
    now: () => T1,
    newId: (() => {
      let sequence = 0;
      return () => `agent-execution-${++sequence}`;
    })(),
  });
  const improvements = createWorkflowImprovementStore({
    db,
    now: () => T1,
    newId: (() => {
      let sequence = 0;
      return (prefix) => `${prefix}-${++sequence}`;
    })(),
  });
  const baselineExecutable = agentExecutable(stepContext);
  workflow.createWorkflowDraft({
    workflowId: "agent-summary",
    executable: baselineExecutable,
    actor: ACTOR,
  });
  const source = improvements.resolveSourceSnapshot(
    "agent-summary",
    [{ kind: "session", sessionId: "source-session" }],
    ACTOR,
  );
  const candidateStep = baselineExecutable.steps[0];
  if (!candidateStep || candidateStep.kind !== "agent") throw new Error("agent step missing");
  const proposal = improvements.createProposal({
    workflowId: "agent-summary",
    baseDraftRevision: 0,
    baseLayoutRevision: 0,
    sourceSnapshotIds: [source.id],
    mutations: options?.candidateProfile
      ? [
          {
            type: "replace_step",
            stepId: "agent-summary",
            step: {
              ...candidateStep,
              execution: {
                ...candidateStep.execution,
                profileId: options.candidateProfile.id,
                profile: options.candidateProfile,
                capabilityReferences: options.candidateCapability
                  ? [options.candidateCapability]
                  : candidateStep.execution.capabilityReferences,
              },
            },
          },
        ]
      : [{ type: "move_step", stepId: "agent-summary", x: 10, y: 20 }],
    rationale: "Evaluate the candidate agent layout without activation.",
    createdBy: ACTOR,
  });
  const evaluationCase = improvements.createEvaluationCase({
    id: "agent-case",
    workflowId: "agent-summary",
    revision: 1,
    title: "Agent execution",
    inputs: {},
    expected: {
      evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
      assertions: [
        {
          id: "agent-succeeded",
          operator: "equals",
          target: { kind: "step_status", stepId: "agent-summary" },
          expected: "succeeded",
        },
      ],
    },
    sourceSnapshotIds: [source.id],
    createdBy: ACTOR,
  });
  const resolutionState = {
    calls: 0,
    providerConfigDigest: (_call: number) => "sha256:provider-config",
    contextRevisionId: (_call: number, requested: string | undefined) => requested,
    model: (_call: number, profileId: string): string =>
      profileId === "profile-2" ? "claude-opus-4-1" : "claude-sonnet-4-5",
  };
  const scheduler = createWorkflowScheduler({
    definitions: workflow,
    runs,
    outbox: workflow,
    actions: [],
    resolveAgentExecution: async ({ request, step }) => {
      resolutionState.calls += 1;
      const requestedRevision =
        step.execution.context.kind === "filesystem_context"
          ? step.execution.context.revisionId
          : request.execution.contextRevisionId;
      const contextRevisionId = resolutionState.contextRevisionId(
        resolutionState.calls,
        requestedRevision,
      );
      return {
        hostId: "host-1",
        contextId:
          step.execution.context.kind === "filesystem_context"
            ? step.execution.context.contextId
            : request.execution.contextId,
        runtimeAdapter: "codex-cli",
        providerInstanceId: request.execution.providerInstanceId,
        providerTransport: "codex-app-server",
        providerConfigDigest: resolutionState.providerConfigDigest(resolutionState.calls),
        runtimeMode: request.execution.runtimeMode,
        profileId: step.execution.profileId,
        profile: step.execution.profile,
        profileDigest: createHash("sha256")
          .update(canonicalWorkflowJson(step.execution.profile))
          .digest("hex"),
        model: resolutionState.model(resolutionState.calls, step.execution.profileId),
        capabilityReferences: step.execution.capabilityReferences,
        ...(step.execution.capabilityReferences.length
          ? {
              capabilities: step.execution.capabilityReferences.map((reference) => {
                const definition = WORKFLOW_AGENT_CAPABILITIES.find(
                  (candidate) =>
                    candidate.capabilityId === reference.capabilityId &&
                    candidate.version === reference.version,
                );
                if (!definition) throw new Error("capability unavailable");
                return { ...definition, digest: workflowCapabilityDigest(definition) };
              }),
            }
          : {}),
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        authority: step.execution.authority,
        limits: step.execution.limits,
        ...(contextRevisionId ? { contextRevisionId } : {}),
      };
    },
    dispatchAgent: async (request) => ({
      id: `receipt-${request.effect.runId}`,
      effectId: request.effect.id,
      runId: request.effect.runId,
      stepId: request.stepId,
      attempt: request.attempt,
      attemptFence: `fence-${request.effect.runId}`,
      state: "running",
      request,
      execution: request.execution,
      createdAt: T1,
      updatedAt: T1,
    }),
    now: () => T1,
    newId: () => "unused-reserved-run",
    ownerId: "agent-evaluator-test",
  });
  let serviceSequence = 0;
  const getContext = (id: string) =>
    id === "managed-worktree"
      ? {
          id,
          hostId: "host-1",
          path: "/work/evaluation",
          type: "repo_worktree" as const,
          label: "evaluation",
          managedBy: "agent-canvas" as const,
          createdFromContextId: "context-main",
          createdAt: T0,
          lastUsedAt: T0,
        }
      : undefined;
  const evaluations = createWorkflowEvaluationService({
    db,
    improvements,
    runs,
    scheduler,
    getContext,
    assertSourceAccess: () => undefined,
    now: () => T1,
    newId: (prefix) => `${prefix}-${++serviceSequence}`,
  });
  let comparisonSequence = 0;
  const comparisons = createWorkflowEvaluationComparisonService({
    db,
    improvements,
    runs,
    evaluations,
    getContext,
    assertSourceAccess: () => undefined,
    now: () => T1,
    newId: (prefix) => `${prefix}-pair-${++comparisonSequence}`,
  });
  return {
    db,
    workflow,
    runs,
    improvements,
    scheduler,
    evaluations,
    comparisons,
    getContext,
    resolutionState,
    proposal,
    evaluationCase,
  };
}

describe("workflow evaluation service", () => {
  test("evaluates an exact terminal recorded run without changing workflow activation", async () => {
    const { db, workflow, improvements, evaluations, proposal, evaluationCase } = harness();
    const job = await evaluations.start(
      proposal.id,
      {
        mode: "recorded_replay",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        sourceRunId: "matching-run",
        idempotencyKey: "recorded-evaluation",
      },
      ACTOR,
    );

    expect(job.state).toBe("completed");
    expect(job.evaluatorResult?.accepted).toBe(true);
    expect(job.evaluatorResult).toEqual(
      expect.objectContaining({
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        executableDigest: proposal.proposedExecutableDigest,
        runId: "matching-run",
      }),
    );
    const attempt = improvements.getEvaluationAttempt(job.evaluationAttemptId!);
    expect(attempt).toEqual(
      expect.objectContaining({
        status: "completed",
        mode: "recorded_replay",
        evaluationJobId: job.id,
        evaluatorId: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
        evaluatorVersion: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
        evaluatorResultDigest: job.evaluatorResultDigest,
        observationDigest: job.observationDigest,
      }),
    );
    expect(workflow.getWorkflow("summary")?.activeVersion).toBeUndefined();
    expect(workflow.getWorkflowDraft("summary")?.revision).toBe(0);
    expect(() =>
      db.prepare("UPDATE workflow_evaluation_jobs SET state = 'failed' WHERE id = ?").run(job.id),
    ).toThrow(/terminal workflow evaluation jobs are immutable/u);
  });

  test("reports unavailable replay and isolation/provider boundaries without acceptance failure", async () => {
    const { evaluations, proposal, evaluationCase } = harness();
    await expect(
      evaluations.start(
        proposal.id,
        {
          mode: "recorded_replay",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          sourceRunId: "wrong-run",
          idempotencyKey: "wrong-replay",
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({
      code: "mode_unavailable",
    } satisfies Partial<WorkflowEvaluationServiceError>);
    await expect(
      evaluations.start(
        proposal.id,
        {
          mode: "isolated",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "isolated-action",
          execution: {
            contextId: "managed-worktree",
            contextRevisionId: "revision-1",
            providerInstanceId: "provider-1",
            runtimeMode: "auto",
          },
        },
        ACTOR,
      ),
    ).rejects.toThrow(/does not yet support registered action capabilities/u);
    await expect(
      evaluations.start(
        proposal.id,
        {
          mode: "real_provider",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "provider-action",
          execution: {
            contextId: "managed-worktree",
            providerInstanceId: "provider-1",
            runtimeMode: "auto",
          },
        },
        ACTOR,
      ),
    ).rejects.toThrow(/requires at least one agent step/u);
  });

  test("starts proposed agent snapshots through the generic scheduler for provider and bounded isolation modes", async () => {
    const { workflow, runs, evaluations, proposal, evaluationCase } = agentHarness();
    const execution = {
      contextId: "managed-worktree",
      providerInstanceId: "provider-1",
      runtimeMode: "approval-required" as const,
    };
    const providerJob = await evaluations.start(
      proposal.id,
      {
        mode: "real_provider",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "provider-evaluation",
        execution,
      },
      ACTOR,
    );
    const isolatedJob = await evaluations.start(
      proposal.id,
      {
        mode: "isolated",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "isolated-evaluation",
        execution,
      },
      ACTOR,
    );

    expect(providerJob.state).toBe("running");
    expect(providerJob.limitations.join(" ")).toContain("separate");
    expect(isolatedJob.state).toBe("running");
    expect(isolatedJob.isolationContextId).toBe("managed-worktree");
    expect(isolatedJob.limitations.join(" ")).toContain("not claimed");
    for (const job of [providerJob, isolatedJob]) {
      const run = runs.getRun(job.runId!);
      expect(run).toEqual(
        expect.objectContaining({
          workflowId: "agent-summary",
          workflowDigest: proposal.proposedExecutableDigest,
          status: "running",
        }),
      );
      expect(run?.attempts[0]).toEqual(
        expect.objectContaining({
          executorId: `receipt-${job.runId}`,
          attemptFence: `fence-${job.runId}`,
        }),
      );
    }
    expect(workflow.getWorkflow("agent-summary")?.activeVersion).toBeUndefined();
    expect(workflow.getWorkflowDraft("agent-summary")?.revision).toBe(0);
  });

  test("resumes the durable pre-run crash window with the exact reserved run id", async () => {
    const { db, runs, improvements, evaluations, proposal, evaluationCase } = agentHarness({
      kind: "filesystem_context",
      contextId: "pinned-provider-context",
      revisionId: "pinned-provider-revision",
    });
    const execution = {
      contextId: "managed-worktree",
      providerInstanceId: "provider-1",
      runtimeMode: "approval-required" as const,
    };
    const request = {
      mode: "real_provider" as const,
      caseId: evaluationCase.id,
      caseRevision: evaluationCase.revision,
      idempotencyKey: "crash-window",
      execution,
    };
    const executable = improvements.getProposalExecutable(proposal.id)!;
    const proposedDigest = proposal.proposedExecutableDigest;
    if (!proposedDigest) throw new Error("proposal digest missing");
    const requestDigest = `sha256:${createHash("sha256")
      .update(canonicalWorkflowJson({ proposalId: proposal.id, request, actor: ACTOR }))
      .digest("hex")}`;
    const inputsDigest = `sha256:${createHash("sha256")
      .update(canonicalWorkflowJson(evaluationCase.inputs))
      .digest("hex")}`;
    db.prepare(
      `INSERT INTO workflow_evaluation_jobs
       (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
        case_revision, mode, state, evaluator_id, evaluator_version, run_id,
        execution_selection_json, candidate_executable_json, candidate_executable_digest,
        inputs_digest, limitations_json, created_by_json, created_at, updated_at)
       VALUES ('crash-job', ?, ?, ?, ?, ?, ?, 'real_provider', 'created',
               'workflow-output-assertions', 1, 'reserved-crash-run', ?, ?, ?, ?, '[]', ?, ?, ?)`,
    ).run(
      request.idempotencyKey,
      requestDigest,
      proposal.id,
      proposedDigest,
      evaluationCase.id,
      evaluationCase.revision,
      canonicalWorkflowJson(execution),
      canonicalWorkflowJson(executable),
      proposedDigest,
      inputsDigest,
      canonicalWorkflowJson(ACTOR),
      T1,
      T1,
    );

    const resumed = await evaluations.start(proposal.id, request, ACTOR);
    expect(resumed).toEqual(
      expect.objectContaining({ id: "crash-job", runId: "reserved-crash-run", state: "running" }),
    );
    expect(runs.getRun("reserved-crash-run")).toEqual(
      expect.objectContaining({ workflowDigest: proposedDigest }),
    );
    expect(runs.getRun("reserved-crash-run")?.resolvedExecutions["agent-summary"]).toEqual(
      expect.objectContaining({
        contextId: "pinned-provider-context",
        contextRevisionId: "pinned-provider-revision",
      }),
    );
    const repeated = await evaluations.start(proposal.id, request, ACTOR);
    expect(repeated.id).toBe(resumed.id);
    expect(runs.listRuns().filter((run) => run.id === "reserved-crash-run")).toHaveLength(1);
  });

  test("rejects an isolated candidate whose effective agent context escapes the selected boundary", async () => {
    const { evaluations, proposal, evaluationCase } = agentHarness({
      kind: "filesystem_context",
      contextId: "different-managed-context",
    });
    await expect(
      evaluations.start(
        proposal.id,
        {
          mode: "isolated",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "isolated-context-escape",
          execution: {
            contextId: "managed-worktree",
            providerInstanceId: "provider-1",
            runtimeMode: "auto",
          },
        },
        ACTOR,
      ),
    ).rejects.toThrow(/pins a different filesystem context/u);
  });

  test("terminalizes a failed run without erasing an earlier verified provider receipt", async () => {
    const { db, runs, improvements, scheduler, evaluations, proposal, evaluationCase } =
      agentHarness();
    const job = await evaluations.start(
      proposal.id,
      {
        mode: "real_provider",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "partial-provider-failure",
        execution: {
          contextId: "managed-worktree",
          providerInstanceId: "provider-1",
          runtimeMode: "approval-required",
        },
      },
      ACTOR,
    );
    const run = runs.getRun(job.runId!)!;
    const resolved = run.resolvedExecutions["agent-summary"];
    const genericAttempt = run.attempts[0];
    if (!genericAttempt.executorId || !genericAttempt.attemptFence) {
      throw new Error("provider attempt correlation missing");
    }
    const runtimeResult = {
      version: 1,
      status: "succeeded",
      summary: "Provider completed before the overall run failed.",
      outputs: { summary: "partial" },
    };
    const runtimeDigest = createHash("sha256")
      .update(canonicalWorkflowJson(runtimeResult))
      .digest("hex");
    db.prepare(
      `INSERT INTO provider_instances
       (id, kind, host_id, label, transport, config, enabled, created_at, updated_at)
       VALUES ('provider-1', 'claude-code', 'host-1', 'Provider', 'claude-sdk', '{}', 1, ?, ?)`,
    ).run(T0, T0);
    db.prepare(
      `INSERT INTO provider_session_bindings
       (session_id, provider_instance_id, adapter_session_id, resume_cursor, runtime_payload, status)
       VALUES ('partial-session', 'provider-1', NULL, NULL, NULL, 'stopped')`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_agent_executions
       (id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
        resolved_execution_json, launch_id, session_id, boundary_event_json, result_json,
        result_digest, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, 'agent-summary', 1, ?, 'succeeded', '{}',
               ?, NULL, 'partial-session', ?, ?, ?, ?, ?, ?)`,
    ).run(
      genericAttempt.executorId,
      genericAttempt.effectId,
      run.id,
      genericAttempt.attemptFence,
      canonicalWorkflowJson(resolved),
      canonicalWorkflowJson({ type: "turn_finished", timestamp: T1 }),
      canonicalWorkflowJson(runtimeResult),
      runtimeDigest,
      T0,
      T1,
      T1,
    );
    db.prepare(
      `UPDATE workflow_execution_attempts
       SET status = 'succeeded', executor_id = ?, result_json = ?, result_digest = ?,
           completed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(
      genericAttempt.executorId,
      canonicalWorkflowJson(runtimeResult),
      runtimeDigest,
      T1,
      T1,
      genericAttempt.id,
    );
    db.prepare(
      `UPDATE workflow_execution_steps
       SET status = 'succeeded', outputs_json = ?, completed_at = ?, updated_at = ?
       WHERE run_id = ? AND step_id = 'agent-summary'`,
    ).run(canonicalWorkflowJson(runtimeResult.outputs), T1, T1, run.id);
    db.prepare(
      `UPDATE workflow_execution_runs
       SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(T1, T1, run.id);
    scheduler.reconcile = async () => runs.getRun(run.id)!;

    const terminal = await evaluations.reconcile(job.id);
    expect(terminal.state).toBe("failed");
    const attempt = improvements.getEvaluationAttempt(terminal.evaluationAttemptId!);
    expect(attempt).toEqual(
      expect.objectContaining({
        status: "inconclusive",
        providerInstanceId: "provider-1",
        harness: "workflow_agent_runtime",
        outcome: {},
      }),
    );
    expect(attempt?.missingEvidence).toContain("outcome_acceptance");
    expect(attempt?.missingEvidence).not.toContain("provider_instance_id");
  });

  test("keeps a succeeded generic run inconclusive when its provider receipt is missing", async () => {
    const { runs, improvements, evaluations, proposal, evaluationCase } = agentHarness();
    const job = await evaluations.start(
      proposal.id,
      {
        mode: "real_provider",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "missing-provider-receipt",
        execution: {
          contextId: "managed-worktree",
          providerInstanceId: "provider-1",
          runtimeMode: "approval-required",
        },
      },
      ACTOR,
    );
    const run = runs.getRun(job.runId!)!;
    const attempt = run.attempts[0];
    const result = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Injected generic outcome without a runtime receipt.",
      outputs: {},
    };
    runs.applyAgentOutcome({
      executionId: attempt.executorId!,
      runId: run.id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      resultDigest: createHash("sha256").update(canonicalWorkflowJson(result)).digest("hex"),
      outcome: "succeeded",
      result,
      observedAt: T1,
    });

    const terminal = await evaluations.reconcile(job.id);
    expect(terminal.state).toBe("inconclusive");
    expect(terminal.evaluatorResult).toBeUndefined();
    const recorded = improvements.getEvaluationAttempt(terminal.evaluationAttemptId!);
    expect(recorded).toEqual(
      expect.objectContaining({
        status: "inconclusive",
        outcome: {},
        missingEvidence: expect.arrayContaining(["provider_instance_id", "outcome_acceptance"]),
      }),
    );
  });

  test("persists human-wait evaluations without fabricating a decision", async () => {
    const { db, workflow, improvements, evaluations } = harness();
    workflow.createWorkflowDraft({
      workflowId: "decision-workflow",
      executable: decisionExecutable(),
      actor: ACTOR,
    });
    const source = improvements.resolveSourceSnapshot(
      "decision-workflow",
      [{ kind: "session", sessionId: "source-session" }],
      ACTOR,
    );
    const proposal = improvements.createProposal({
      workflowId: "decision-workflow",
      baseDraftRevision: 0,
      baseLayoutRevision: 0,
      sourceSnapshotIds: [source.id],
      mutations: [{ type: "move_step", stepId: "approve", x: 10, y: 20 }],
      rationale: "Exercise the durable decision boundary.",
      createdBy: ACTOR,
    });
    const evaluationCase = improvements.createEvaluationCase({
      id: "decision-case",
      workflowId: "decision-workflow",
      revision: 1,
      title: "Human decision remains human",
      inputs: {},
      expected: {
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        assertions: [
          {
            id: "decision-finished",
            operator: "equals",
            target: { kind: "step_status", stepId: "approve" },
            expected: "succeeded",
          },
        ],
      },
      sourceSnapshotIds: [source.id],
      createdBy: ACTOR,
    });
    const job = await evaluations.start(
      proposal.id,
      {
        mode: "isolated",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "decision-evaluation",
        execution: {
          contextId: "managed-worktree",
          providerInstanceId: "provider-1",
          runtimeMode: "auto",
        },
      },
      ACTOR,
    );

    expect(job.state).toBe("waiting_human");
    expect(job.evaluationAttemptId).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT status, selected_outcome_id FROM workflow_execution_decisions WHERE run_id = ?",
        )
        .get(job.runId!),
    ).toEqual({ status: "open", selected_outcome_id: null });
    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_attempts WHERE proposal_id = ?")
        .get(proposal.id),
    ).toEqual({ count: 0 });
  });
});

describe("workflow evaluation comparison service", () => {
  test("allows authored action-profile changes but rejects drift for one authored profile", () => {
    const definition = {
      capabilityId: "repository.verification",
      version: 1,
      title: "Verify",
      handler: { id: "repository.verification", version: 1 },
      effect: "unknown_process_effect" as const,
      retry: { maxAttempts: 1 },
      access: {
        runPurposes: ["evaluation" as const],
        evaluationModes: ["real_provider" as const],
        requiresTrustedContext: true,
      },
      profile: { requirement: "required" as const, kind: "repository_verification" as const },
      inputSources: [],
      inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      outputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    };
    const subject = (
      profileId: string,
      resolvedProfileId = profileId,
    ): { version: WorkflowExecutionVersionSnapshot; prepared: WorkflowPreparedSnapshot } => {
      const document: WorkflowExecutableDocument = {
        ...executable(),
        steps: [
          {
            id: "summarize",
            title: "Summarize",
            kind: "action",
            capability: { capabilityId: definition.capabilityId, version: definition.version },
            profile: { id: profileId, version: 1 },
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [],
          },
        ],
      };
      const version = {
        workflowId: "summary",
        version: profileId === "profile-a" ? 1 : 2,
        digest: workflowExecutableDigest(document),
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(document),
        executable: document,
      };
      return {
        version,
        prepared: {
          requestDigest: "request",
          versionDigest: "version",
          runPurpose: "evaluation" as const,
          evaluationMode: "real_provider" as const,
          resolvedExecutions: {},
          resolvedActions: {
            summarize: {
              capability: { ...definition, digest: workflowCapabilityDigest(definition) },
              context: {
                hostId: "host-1",
                contextId: "context-1",
                contextRevisionId: "revision-1",
              },
              runPurpose: "evaluation" as const,
              evaluationMode: "real_provider" as const,
              profile: {
                reference: { id: resolvedProfileId, version: 1 },
                digest: `${resolvedProfileId}-digest`,
                profile: {
                  kind: "repository_verification" as const,
                  id: resolvedProfileId,
                  version: 1,
                  title: resolvedProfileId,
                  repositoryIdentity: "repository-1",
                  commandName: "true",
                  commandVersion: "1",
                  toolchain: {
                    kind: "native_archive" as const,
                    platform: "darwin-arm64",
                    sourceUrl: "https://example.test/tool.tar.gz",
                    archiveSha256: "archive",
                    executableSha256: "executable",
                  },
                  sandbox: {
                    kind: "macos_sandbox_exec" as const,
                    version: 1,
                    network: "deny" as const,
                    userFiles: "deny_except_worktree" as const,
                    writes: "ephemeral_home_only" as const,
                  },
                  argv: [],
                  timeoutMs: 60_000,
                  maxStdoutBytes: 1_000,
                  maxStderrBytes: 1_000,
                },
                executablePath: "/usr/bin/true",
                executableDigest: "executable",
                observedCommandVersion: "1",
                argvDigest: "argv",
                sandboxDigest: "sandbox",
              },
            },
          },
          digest: "prepared",
        },
      };
    };
    const execution = {
      contextId: "context-1",
      contextRevisionId: "revision-1",
      providerInstanceId: "provider-1",
      runtimeMode: "approval-required" as const,
    };
    expect(
      preparedEnvironmentSeal(execution, [subject("profile-a"), subject("profile-b")]),
    ).toEqual(expect.objectContaining({ declaredDifferences: ["action_profile"] }));
    expect(() =>
      preparedEnvironmentSeal(execution, [
        subject("profile-a"),
        subject("profile-a", "profile-drift"),
      ]),
    ).toThrow(/same authored action profile resolved to different immutable bytes/u);

    const capabilityChangedWithProfileDrift = structuredClone(subject("profile-a"));
    const authoredCapabilityStep = capabilityChangedWithProfileDrift.version.executable.steps[0];
    if (!authoredCapabilityStep || authoredCapabilityStep.kind !== "action") {
      throw new Error("action step missing");
    }
    authoredCapabilityStep.capability = { capabilityId: "other-capability", version: 1 };
    capabilityChangedWithProfileDrift.prepared.resolvedActions.summarize!.capability = {
      ...capabilityChangedWithProfileDrift.prepared.resolvedActions.summarize!.capability,
      capabilityId: "other-capability",
    };
    capabilityChangedWithProfileDrift.prepared.resolvedActions.summarize!.profile = {
      ...capabilityChangedWithProfileDrift.prepared.resolvedActions.summarize!.profile!,
      digest: "profile-drift",
    };
    expect(() =>
      preparedEnvironmentSeal(execution, [subject("profile-a"), capabilityChangedWithProfileDrift]),
    ).toThrow(/same authored action profile resolved to different immutable bytes/u);

    const profileChangedWithCapabilityDrift = structuredClone(subject("profile-b"));
    profileChangedWithCapabilityDrift.prepared.resolvedActions.summarize!.capability = {
      ...profileChangedWithCapabilityDrift.prepared.resolvedActions.summarize!.capability,
      title: "Drifted installed capability",
    };
    expect(() =>
      preparedEnvironmentSeal(execution, [subject("profile-a"), profileChangedWithCapabilityDrift]),
    ).toThrow(/same authored action capability resolved to different immutable bytes/u);
  });

  test("evaluates exact baseline and candidate runs under one pinned replay envelope", async () => {
    const { comparisons, proposal, evaluationCase } = harness();
    const request = {
      mode: "recorded_replay" as const,
      caseId: evaluationCase.id,
      caseRevision: evaluationCase.revision,
      idempotencyKey: "paired-recorded-evaluation",
      baselineSourceRunId: "baseline-run",
      candidateSourceRunId: "matching-run",
    };
    const paired = await comparisons.start(proposal.id, request, ACTOR);

    expect(paired.comparison.state).toBe("completed");
    expect(paired.baselineJob).toEqual(
      expect.objectContaining({
        comparisonId: paired.comparison.id,
        comparisonSubject: "baseline",
        executableDigest: proposal.baseDraftExecutableDigest,
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        inputsDigest: paired.comparison.inputsDigest,
        state: "completed",
      }),
    );
    expect(paired.candidateJob).toEqual(
      expect.objectContaining({
        comparisonId: paired.comparison.id,
        comparisonSubject: "candidate",
        executableDigest: proposal.proposedExecutableDigest,
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        inputsDigest: paired.comparison.inputsDigest,
        state: "completed",
      }),
    );
    expect(paired.baselineJob.evaluator).toEqual(paired.candidateJob.evaluator);
    expect(paired.baselineAttempt).toEqual(
      expect.objectContaining({ evaluationJobId: paired.baselineJob.id, status: "completed" }),
    );
    expect(paired.candidateAttempt).toEqual(
      expect.objectContaining({ evaluationJobId: paired.candidateJob.id, status: "completed" }),
    );
    expect(paired.subjects.baseline.resolvedConfig).toBeUndefined();
    expect(paired.subjects.baseline.sourceReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ snapshotId: expect.any(String), digest: expect.any(String) }),
      ]),
    );
    expect(paired.semanticDiff).toEqual(
      expect.objectContaining({
        truncated: false,
        source: {
          baselineExecutableDigest: proposal.baseDraftExecutableDigest,
          candidateExecutableDigest: proposal.proposedExecutableDigest,
        },
        entries: [expect.objectContaining({ subject: "policy", field: "policies" })],
      }),
    );
    expect(comparisons.listComparisons(proposal.id)).toEqual([paired.comparison]);
    expect((await comparisons.start(proposal.id, request, ACTOR)).comparison.id).toBe(
      paired.comparison.id,
    );
    await expect(
      comparisons.start(proposal.id, { ...request, candidateSourceRunId: "baseline-run" }, ACTOR),
    ).rejects.toMatchObject({
      code: "comparison_conflict",
    } satisfies Partial<WorkflowEvaluationComparisonServiceError>);
  });

  test("rejects crossed replay subjects, stale case pins, and case-insensitive id assumptions", async () => {
    const { db, comparisons, proposal, evaluationCase } = harness();
    await expect(
      comparisons.start(
        proposal.id,
        {
          mode: "recorded_replay",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "crossed-subjects",
          baselineSourceRunId: "matching-run",
          candidateSourceRunId: "baseline-run",
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({
      code: "mode_unavailable",
    } satisfies Partial<WorkflowEvaluationComparisonServiceError>);
    await expect(
      comparisons.start(
        proposal.id,
        {
          mode: "recorded_replay",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision + 1,
          idempotencyKey: "stale-case",
          baselineSourceRunId: "baseline-run",
          candidateSourceRunId: "matching-run",
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({
      code: "case_unknown",
    } satisfies Partial<WorkflowEvaluationComparisonServiceError>);
    await expect(
      comparisons.start(
        proposal.id,
        {
          mode: "recorded_replay",
          caseId: evaluationCase.id.toUpperCase(),
          caseRevision: evaluationCase.revision,
          idempotencyKey: "case-mismatch",
          baselineSourceRunId: "baseline-run",
          candidateSourceRunId: "matching-run",
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({
      code: "case_unknown",
    } satisfies Partial<WorkflowEvaluationComparisonServiceError>);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
    ).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_jobs").get()).toEqual({
      count: 0,
    });
    await expect(
      comparisons.start(
        proposal.id,
        {
          mode: "isolated",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "isolated-pair-boundary",
          execution: {
            contextId: "managed-worktree",
            providerInstanceId: "provider-1",
            runtimeMode: "auto",
          },
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({
      code: "mode_unavailable",
    } satisfies Partial<WorkflowEvaluationComparisonServiceError>);
  });

  test("recovers a durable paired reservation after a partial pre-launch crash", async () => {
    const {
      db,
      runs,
      improvements,
      scheduler,
      evaluations,
      comparisons,
      getContext,
      resolutionState,
      proposal,
      evaluationCase,
    } = agentHarness();
    const request = {
      mode: "real_provider" as const,
      caseId: evaluationCase.id,
      caseRevision: evaluationCase.revision,
      idempotencyKey: "paired-crash-window",
      execution: {
        contextId: "managed-worktree",
        contextRevisionId: "revision-1",
        providerInstanceId: "provider-1",
        runtimeMode: "approval-required" as const,
      },
    };
    const reserved = await comparisons.reserve(proposal.id, request, ACTOR);

    expect(reserved.comparison.state).toBe("created");
    expect(reserved.baselineJob.state).toBe("created");
    expect(reserved.candidateJob.state).toBe("created");
    expect(reserved.baselineAttempt).toBeUndefined();
    expect(reserved.candidateAttempt).toBeUndefined();
    expect(reserved.subjects.baseline.resolvedConfig?.steps).toEqual([
      expect.objectContaining({
        stepId: "agent-summary",
        providerInstanceId: "provider-1",
        contextRevisionId: "revision-1",
        profileId: "profile-1",
        model: "claude-sonnet-4-5",
      }),
    ]);
    expect(
      reserved.baselineJob.comparisonId === reserved.candidateJob.comparisonId &&
        reserved.baselineJob.comparisonId === reserved.comparison.id,
    ).toBe(true);
    expect(runs.getRun(reserved.baselineJob.runId!)).toBeUndefined();
    expect(runs.getRun(reserved.candidateJob.runId!)).toBeUndefined();
    expect(resolutionState.calls).toBe(2);

    const baseline = await evaluations.reconcile(reserved.baselineJob.id);
    expect(baseline.state).toBe("running");
    expect(runs.getRun(reserved.candidateJob.runId!)).toBeUndefined();
    expect(resolutionState.calls).toBe(2);

    resolutionState.providerConfigDigest = () => "sha256:changed-after-restart";
    const restartedEvaluations = createWorkflowEvaluationService({
      db,
      improvements,
      runs,
      scheduler,
      getContext,
      assertSourceAccess: () => undefined,
      now: () => T1,
      newId: (prefix) => `${prefix}-restart`,
    });
    const restartedComparisons = createWorkflowEvaluationComparisonService({
      db,
      improvements,
      runs,
      evaluations: restartedEvaluations,
      getContext,
      assertSourceAccess: () => undefined,
      now: () => T1,
      newId: (prefix) => `${prefix}-restart`,
    });

    const recovered = await restartedComparisons.reconcile(reserved.comparison.id);
    expect(recovered.comparison.state).toBe("running");
    expect(recovered.baselineJob.state).toBe("running");
    expect(recovered.candidateJob.state).toBe("running");
    expect(runs.getRun(recovered.baselineJob.runId!)).toEqual(
      expect.objectContaining({ workflowDigest: proposal.baseDraftExecutableDigest }),
    );
    expect(runs.getRun(recovered.candidateJob.runId!)).toEqual(
      expect.objectContaining({ workflowDigest: proposal.proposedExecutableDigest }),
    );
    expect(resolutionState.calls).toBe(2);
    const candidateSeal = JSON.parse(
      String(
        (
          db
            .prepare(
              "SELECT candidate_prepared_snapshot_json FROM workflow_evaluation_comparisons WHERE id = ?",
            )
            .get(reserved.comparison.id) as { candidate_prepared_snapshot_json: string }
        ).candidate_prepared_snapshot_json,
      ),
    );
    expect(runs.getRun(recovered.candidateJob.runId!)?.resolvedExecutions).toEqual(
      candidateSeal.resolvedExecutions,
    );
  });

  test("requires an exact context revision before reserving either subject", async () => {
    const { db, runs, comparisons, proposal, evaluationCase } = agentHarness();
    await expect(
      comparisons.reserve(
        proposal.id,
        {
          mode: "real_provider",
          caseId: evaluationCase.id,
          caseRevision: evaluationCase.revision,
          idempotencyKey: "missing-context-revision",
          execution: {
            contextId: "managed-worktree",
            providerInstanceId: "provider-1",
            runtimeMode: "approval-required",
          },
        },
        ACTOR,
      ),
    ).rejects.toThrow(/requires an exact filesystem context revision/u);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
    ).toEqual({ count: 0 });
    expect(runs.listRuns()).toHaveLength(0);
  });

  test("rejects provider, context, or shared-profile drift before reservation", async () => {
    for (const drift of ["provider", "context", "profile"] as const) {
      const { db, runs, comparisons, resolutionState, proposal, evaluationCase } = agentHarness();
      if (drift === "provider") {
        resolutionState.providerConfigDigest = (call) =>
          call === 1 ? "sha256:provider-a" : "sha256:provider-b";
      } else if (drift === "context") {
        resolutionState.contextRevisionId = (call, requested) =>
          call === 1 ? requested : "revision-drift";
      } else {
        resolutionState.model = (call) => (call === 1 ? "model-a" : "model-b");
      }
      await expect(
        comparisons.reserve(
          proposal.id,
          {
            mode: "real_provider",
            caseId: evaluationCase.id,
            caseRevision: evaluationCase.revision,
            idempotencyKey: `drift-${drift}`,
            execution: {
              contextId: "managed-worktree",
              contextRevisionId: "revision-1",
              providerInstanceId: "provider-1",
              runtimeMode: "approval-required",
            },
          },
          ACTOR,
        ),
      ).rejects.toMatchObject({ code: "mode_unavailable" });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
      ).toEqual({ count: 0 });
      expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_jobs").get()).toEqual({
        count: 0,
      });
      expect(runs.listRuns()).toHaveLength(0);
    }
  });

  test("allows declared profile and model differences under one sealed infrastructure", async () => {
    const { comparisons, proposal, evaluationCase } = agentHarness(undefined, {
      candidateProfile: { id: "profile-2", version: 1 },
      candidateCapability: { capabilityId: "workspace.read", version: 1 },
    });
    const reserved = await comparisons.reserve(
      proposal.id,
      {
        mode: "real_provider",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "declared-profile-model-difference",
        execution: {
          contextId: "managed-worktree",
          contextRevisionId: "revision-1",
          providerInstanceId: "provider-1",
          runtimeMode: "approval-required",
        },
      },
      ACTOR,
    );
    expect(reserved.comparison.environmentSeal).toEqual(
      expect.objectContaining({ declaredDifferences: ["capabilities", "profile_model"] }),
    );
  });

  test("terminalizes an occupied reserved run id as inconclusive without fabricating a run", async () => {
    const { db, runs, improvements, comparisons, proposal, evaluationCase } = agentHarness();
    const reserved = await comparisons.reserve(
      proposal.id,
      {
        mode: "real_provider",
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        idempotencyKey: "occupied-run-id",
        execution: {
          contextId: "managed-worktree",
          contextRevisionId: "revision-1",
          providerInstanceId: "provider-1",
          runtimeMode: "approval-required",
        },
      },
      ACTOR,
    );
    const occupiedRunId = reserved.candidateJob.runId!;
    const candidateExecutable = improvements.getProposalExecutable(proposal.id)!;
    const storedPrepared = JSON.parse(
      (
        db
          .prepare(
            "SELECT candidate_prepared_snapshot_json FROM workflow_evaluation_comparisons WHERE id = ?",
          )
          .get(reserved.comparison.id) as { candidate_prepared_snapshot_json: string }
      ).candidate_prepared_snapshot_json,
    );
    storedPrepared.resolvedExecutions["agent-summary"].providerConfigDigest =
      "sha256:occupied-mismatch";
    runs.createRun({
      runId: occupiedRunId,
      versionSnapshot: {
        workflowId: "agent-summary",
        version: 2,
        digest: proposal.proposedExecutableDigest!,
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(candidateExecutable),
        executable: candidateExecutable,
      },
      resolvedExecutions: storedPrepared.resolvedExecutions,
      resolvedActions: storedPrepared.resolvedActions,
      inputs: {},
      startedBy: ACTOR,
      createdAt: T0,
    });

    const reconciled = await comparisons.reconcile(reserved.comparison.id);
    expect(reconciled.comparison.state).toBe("inconclusive");
    expect(reconciled.candidateJob.state).toBe("inconclusive");
    expect(runs.getRun(occupiedRunId)?.workflowDigest).toBe(proposal.proposedExecutableDigest);
    expect(runs.listRuns().filter((run) => run.id === occupiedRunId)).toHaveLength(1);
  });
});
