import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowActionResult,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowResolvedActionExecutions } from "../db/schema-migrations";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import type {
  ResolvedWorkflowAgentEffect,
  WorkflowAgentExecutionRecord,
} from "./agent-runtime-contract";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { createWorkflowExecutionStore, WorkflowExecutionStoreError } from "./execution-store";
import { workflowControlRuntimeAdmission } from "./runtime-admission";
import { WORKFLOW_AGENT_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import {
  createWorkflowScheduler,
  WorkflowSchedulerError,
  type WorkflowActionRegistration,
} from "./scheduler";
import { createWorkflowStore } from "./store";
import { runV4Case, V4_CASES } from "../../../../scripts/verify-workflow-v4-compiled";

const T0 = "2026-09-09T02:00:00.000Z";
const ACTOR: WorkflowActor = { kind: "human", id: "founder" };
const STRING = { type: "string" } as const;
const temporaryDirectories: string[] = [];

describe("v4 production execution-store entry families", () => {
  for (const name of V4_CASES) {
    test(name, () => {
      const result = runV4Case(name, databaseFile(`v4-${name}`));
      expect(result.assertions).toBeGreaterThan(2);
    });
  }
});

function resultDigest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(name: string) {
  const directory = mkdtempSync(join(tmpdir(), `workflow-execution-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

function agentStep(id: string, objective: string) {
  return {
    id,
    title: id,
    kind: "agent" as const,
    objective,
    dependsOn: [] as string[],
    dependencyJoin: "all" as const,
    inputPorts: [] as Array<{ id: string; schema: Record<string, unknown>; required?: boolean }>,
    outputPorts: [] as Array<{ id: string; schema: Record<string, unknown>; required?: boolean }>,
    execution: {
      profileId: "default",
      context: { kind: "run_default" as const },
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" as const },
      limits: { timeoutMs: 60_000 },
      resultContract: { acceptance: "accept_valid_report" as const },
    },
  };
}

function summaryDocument(): WorkflowExecutableDocument {
  const summarize = agentStep("summarize", "Prepare a change summary for the commit range.");
  summarize.inputPorts = [{ id: "commitRange", schema: STRING, required: true }];
  summarize.outputPorts = [{ id: "summary", schema: STRING, required: true }];
  const finalize = agentStep("finalize", "Write the final audience-aware Markdown summary.");
  finalize.inputPorts = [
    { id: "summary", schema: STRING, required: true },
    { id: "audience", schema: STRING, required: true },
    { id: "tone", schema: STRING, required: true },
  ];
  finalize.outputPorts = [{ id: "markdown", schema: STRING, required: true }];
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Prepare a change summary",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "commitRange", schema: STRING, required: true }],
    outputs: [{ id: "markdown", schema: STRING, required: true }],
    steps: [
      summarize,
      {
        id: "audience",
        title: "Choose audience and tone",
        kind: "decision",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "summary", schema: STRING, required: true }],
        outputPorts: [
          { id: "audience", schema: STRING, required: true },
          { id: "tone", schema: STRING, required: true },
        ],
        question: "Who is this for, and how should it sound?",
        inputSchema: {
          type: "object",
          properties: { audience: STRING, tone: STRING },
          required: ["audience", "tone"],
          additionalProperties: false,
        },
        outcomes: [
          { id: "approve", label: "Continue", response: "approve", runOutcome: "continue" },
          { id: "deny", label: "Stop", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
      },
      finalize,
    ],
    dataBindings: [
      {
        id: "range-to-summary",
        source: { kind: "workflow_input", inputId: "commitRange" },
        target: { kind: "step_input", stepId: "summarize", inputId: "commitRange" },
      },
      {
        id: "summary-to-decision",
        source: { kind: "step_output", stepId: "summarize", outputId: "summary" },
        target: { kind: "step_input", stepId: "audience", inputId: "summary" },
      },
      {
        id: "summary-to-final",
        source: { kind: "step_output", stepId: "summarize", outputId: "summary" },
        target: { kind: "step_input", stepId: "finalize", inputId: "summary" },
      },
      {
        id: "audience-to-final",
        source: { kind: "step_output", stepId: "audience", outputId: "audience" },
        target: { kind: "step_input", stepId: "finalize", inputId: "audience" },
      },
      {
        id: "tone-to-final",
        source: { kind: "step_output", stepId: "audience", outputId: "tone" },
        target: { kind: "step_input", stepId: "finalize", inputId: "tone" },
      },
      {
        id: "final-output",
        source: { kind: "step_output", stepId: "finalize", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function branchDocument(): WorkflowExecutableDocument {
  const action = (id: string, capabilityId: string, condition?: "formal" | "casual") => ({
    id,
    title: id,
    kind: "action" as const,
    capability: { capabilityId, version: 1 },
    dependsOn: [] as string[],
    dependencyJoin: "all" as const,
    inputPorts: [],
    outputPorts: [{ id: "value", schema: STRING, required: true }],
    ...(condition
      ? {
          condition: {
            kind: "step_output_equals" as const,
            stepId: "route",
            outputId: "tone",
            value: condition,
          },
        }
      : {}),
  });
  const formal = action("formal", "format.formal", "formal");
  const casual = action("casual", "format.casual", "casual");
  const join = action("join", "format.join");
  join.dependsOn = ["formal", "casual"];
  join.outputPorts = [{ id: "final", schema: STRING, required: true }];
  return {
    documentSchemaVersion: 1,
    title: "Branch and join",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "final", schema: STRING, required: true }],
    steps: [
      {
        id: "route",
        title: "Select tone",
        kind: "decision",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "tone", schema: STRING, required: true }],
        question: "Which tone?",
        inputSchema: {
          type: "object",
          properties: { tone: { type: "string", enum: ["formal", "casual"] } },
          required: ["tone"],
          additionalProperties: false,
        },
        outcomes: [
          { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
          { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
      },
      formal,
      casual,
      join,
    ],
    dataBindings: [
      {
        id: "joined-output",
        source: { kind: "step_output", stepId: "join", outputId: "final" },
        target: { kind: "workflow_output", outputId: "final" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function open(
  file: string,
  prefix: string,
  document: WorkflowExecutableDocument,
  actionCalls: string[] = [],
  options: {
    now?: () => string;
    actionBehaviors?: Partial<
      Record<string, () => WorkflowActionResult | Promise<WorkflowActionResult>>
    >;
    effectClasses?: Partial<Record<string, "read" | "idempotent_write" | "non_idempotent_write">>;
    retrySafety?: Partial<Record<string, "automatic_safe" | "manual_only" | "never">>;
    reconciliation?: Partial<
      Record<
        string,
        { kind: "unsupported" } | { kind: "registered"; reconcilerId: string; version: number }
      >
    >;
    agentRequests?: ResolvedWorkflowAgentEffect[];
    dispatchAgent?: (request: ResolvedWorkflowAgentEffect) => Promise<WorkflowAgentExecutionRecord>;
    findAgentExecution?: (effectId: string) => WorkflowAgentExecutionRecord | undefined;
    providerTransport?: "claude-sdk" | "codex-app-server";
    cancelledExecutions?: Array<{ executionId: string; attemptFence: string }>;
  } = {},
) {
  const db = new Database(file);
  initializeDaemonDatabase(db);
  migrateWorkflowResolvedActionExecutions(db);
  migrateWorkflowRecovery0058(db);
  let sequence = 0;
  const newId = () => `${prefix}-${++sequence}`;
  const clock = options.now ?? (() => T0);
  const definitions = createWorkflowStore({ db, now: clock });
  if (!definitions.getWorkflow("workflow-1")) {
    definitions.createWorkflowDraft(
      { workflowId: "workflow-1", executable: document, actor: ACTOR },
      T0,
    );
    definitions.activateWorkflowDraft(
      {
        workflowId: "workflow-1",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: ACTOR,
        preflightIssues: [],
      },
      T0,
    );
  }
  const runs = createWorkflowExecutionStore({ db, now: clock, newId });
  const actionResult = (capabilityId: string): WorkflowActionRegistration => {
    const authored = document.steps.find(
      (step) => step.kind === "action" && step.capability.capabilityId === capabilityId,
    );
    const schema = (ports: WorkflowExecutableDocument["inputs"]) => ({
      type: "object",
      properties: Object.fromEntries(ports.map((port) => [port.id, port.schema])),
      required: ports.filter((port) => port.required).map((port) => port.id),
      additionalProperties: false,
    });
    const definition = {
      capabilityId,
      version: 1,
      title: capabilityId,
      handler: { id: capabilityId, version: 1 },
      effect:
        options.effectClasses?.[capabilityId] === "read"
          ? ("read" as const)
          : ("unknown_process_effect" as const),
      retry: { maxAttempts: document.policies.defaultRetry?.maxAttempts ?? 1 },
      recovery: {
        retrySafety: options.retrySafety?.[capabilityId] ?? "never",
        reconciliation: options.reconciliation?.[capabilityId] ?? {
          kind: "unsupported" as const,
        },
      },
      access: {
        runPurposes: ["manual", "evaluation"] as const,
        evaluationModes: ["real_provider"] as const,
        requiresTrustedContext: true,
      },
      profile: { requirement: "forbidden" as const },
      inputSources: (authored?.inputPorts ?? []).map((port) => ({
        inputId: port.id,
        source: { kind: "workflow_input" as const },
      })),
      inputSchema: schema(authored?.inputPorts ?? []),
      outputSchema: schema(authored?.outputPorts ?? []),
    };
    return {
      definition,
      resolve: async ({ request, runPurpose, evaluationMode }) => ({
        capability: { ...definition, digest: workflowCapabilityDigest(definition) },
        context: {
          hostId: "local",
          contextId: request.execution.contextId,
          contextRevisionId: request.execution.contextRevisionId,
        },
        runPurpose,
        evaluationMode,
      }),
      execute: async () => {
        actionCalls.push(capabilityId);
        const behavior = options.actionBehaviors?.[capabilityId];
        if (behavior) return await behavior();
        return {
          status: "succeeded" as const,
          summary: `${capabilityId} completed`,
          outputs: capabilityId === "format.join" ? { final: "joined" } : { value: capabilityId },
        };
      },
    };
  };
  const actionRegistrations = [
    actionResult("format.formal"),
    actionResult("format.casual"),
    actionResult("format.join"),
  ];
  const scheduler = createWorkflowScheduler({
    definitions,
    runs,
    outbox: definitions,
    actions: actionRegistrations,
    installedActionCapabilities: actionRegistrations.map((item) => item.definition),
    resolveAgentExecution: async ({ request, step }) => ({
      hostId: "local",
      contextId: request.execution.contextId,
      runtimeAdapter:
        request.execution.runtimeAdapter ??
        (options.providerTransport === "claude-sdk" ? "claude-code" : "codex-cli"),
      providerInstanceId: request.execution.providerInstanceId,
      providerTransport: options.providerTransport ?? "codex-app-server",
      providerConfigDigest: "provider-digest",
      runtimeMode: request.execution.runtimeMode,
      profileId: step.execution.profileId,
      ...(step.execution.profile
        ? {
            profile: step.execution.profile,
            profileDigest: "b".repeat(64),
            model: "gpt-6-astra",
          }
        : {}),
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
      ...([...step.execution.skillReferences, ...step.execution.mcpReferences].length
        ? {
            assets: [
              ...step.execution.skillReferences.map((reference) => ({
                kind: "skill" as const,
                id: reference.id,
                version: reference.version!,
                digest: "c".repeat(64),
              })),
              ...step.execution.mcpReferences.map((reference) => ({
                kind: "mcp" as const,
                id: reference.id,
                version: reference.version!,
                digest: "d".repeat(64),
              })),
            ],
          }
        : {}),
      authority: step.execution.authority,
      limits: step.execution.limits,
      contextRevisionId: request.execution.contextRevisionId,
    }),
    dispatchAgent: async (request) => {
      options.agentRequests?.push(request);
      if (options.dispatchAgent) return options.dispatchAgent(request);
      return {
        id: `execution-${request.effect.id}`,
        effectId: request.effect.id,
        runId: request.effect.runId,
        stepId: request.stepId,
        attempt: request.attempt,
        attemptFence: `fence-${request.effect.id}`,
        state: "running",
        request,
        execution: request.execution,
        createdAt: T0,
        updatedAt: T0,
      };
    },
    findAgentExecution: options.findAgentExecution,
    cancelAgentExecution: async (executionId, attemptFence) => {
      options.cancelledExecutions?.push({ executionId, attemptFence });
    },
    now: clock,
    newId,
    ownerId: `${prefix}-scheduler`,
  });
  return { db, definitions, runs, scheduler };
}

function retryingActionDocument(backoffMs = 1_000): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Retry a registered action",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "value", schema: STRING, required: true }],
    steps: [
      {
        id: "formal",
        title: "Perform action",
        kind: "action",
        capability: { capabilityId: "format.formal", version: 1 },
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "value", schema: STRING, required: true }],
      },
    ],
    dataBindings: [
      {
        id: "action-output",
        source: { kind: "step_output", stepId: "formal", outputId: "value" },
        target: { kind: "workflow_output", outputId: "value" },
      },
    ],
    policies: { failureMode: "fail_fast", defaultRetry: { maxAttempts: 2, backoffMs } },
  };
}

function recoverableAgentDocument(): WorkflowExecutableDocument {
  const agent = agentStep("agent", "Return a structured value without using tools.");
  agent.outputPorts = [{ id: "value", schema: STRING, required: true }];
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Reconcile an agent runtime result",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "value", schema: STRING, required: true }],
    steps: [agent],
    dataBindings: [
      {
        id: "agent-output",
        source: { kind: "step_output", stepId: "agent", outputId: "value" },
        target: { kind: "workflow_output", outputId: "value" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function independentRecoveryDocument(): WorkflowExecutableDocument {
  const action = (
    id: string,
    capabilityId: "format.formal" | "format.casual" | "format.join",
    dependsOn: string[] = [],
  ) => ({
    id,
    title: id,
    kind: "action" as const,
    capability: { capabilityId, version: 1 },
    dependsOn,
    dependencyJoin: "all" as const,
    inputPorts: [],
    outputPorts:
      capabilityId === "format.join"
        ? [{ id: "final", schema: STRING, required: true }]
        : [{ id: "value", schema: STRING, required: true }],
  });
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Continue work independent of a recovery pause",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      action("paused", "format.formal"),
      action("independent", "format.casual"),
      action("independent-downstream", "format.join", ["independent"]),
      action("paused-downstream", "format.join", ["paused"]),
    ],
    dataBindings: [],
    policies: { failureMode: "continue_independent" },
  };
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for workflow execution state.");
}

const START = {
  workflowId: "workflow-1",
  inputs: { commitRange: "HEAD~3..HEAD" },
  execution: {
    contextId: "context-1",
    contextRevisionId: "abc123",
    providerInstanceId: "codex-app-server",
    runtimeMode: "approval-required" as const,
    runtimeAdapter: "codex-cli" as const,
  },
};

function versionSnapshot(version: WorkflowVersion) {
  return {
    workflowId: version.workflowId,
    version: version.version,
    digest: version.digest,
    sourceDraftRevision: version.sourceDraftRevision,
    executableSnapshot: version.executableSnapshot,
    executable: version.executable,
  };
}

function unsupportedControlSnapshot(version: WorkflowVersion): WorkflowExecutionVersionSnapshot {
  const executable = {
    ...version.executable,
    documentSchemaVersion: 3,
    steps: [
      ...version.executable.steps,
      {
        id: "wait-for-external",
        title: "Wait for external event",
        kind: "external_wait",
        dependsOn: [version.executable.steps[0]!.id],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
  } as unknown as WorkflowExecutableDocument;
  return {
    workflowId: version.workflowId,
    version: version.version,
    digest: workflowExecutableDigest(executable),
    sourceDraftRevision: version.sourceDraftRevision,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  };
}

describe("generic standalone workflow execution", () => {
  test("pins an activated version, survives restart in a decision, and emits a Markdown artifact", async () => {
    const file = databaseFile("restart");
    const agentRequests: ResolvedWorkflowAgentEffect[] = [];
    const first = open(file, "first", summaryDocument(), [], { agentRequests });
    const started = await first.scheduler.start(START, ACTOR);
    expect(started.workflowVersion).toBe(1);
    expect(started.versionSnapshot.executableSnapshot).toBe(
      canonicalWorkflowJson(started.versionSnapshot.executable),
    );
    const summaryAttempt = started.attempts[0]!;
    expect(agentRequests[0]).toMatchObject({
      inputs: { commitRange: "HEAD~3..HEAD" },
      execution: {
        authority: { mode: "read_only" },
        limits: { timeoutMs: 60_000 },
        skillReferences: [],
        mcpReferences: [],
      },
    });
    expect(summaryAttempt.attemptFence).toStartWith("fence-");
    const summaryResult = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Summary prepared",
      outputs: { summary: "Three workflow commits." },
    };
    await first.scheduler.reportAgentOutcome({
      executionId: summaryAttempt.executorId!,
      runId: started.id,
      stepId: "summarize",
      attempt: 1,
      attemptFence: summaryAttempt.attemptFence!,
      effectId: summaryAttempt.effectId,
      resultDigest: resultDigest(summaryResult),
      outcome: "succeeded",
      result: summaryResult,
      observedAt: T0,
    });
    expect(first.runs.getRun(started.id)?.status).toBe("waiting_human");
    first.db.close();

    const second = open(file, "second", summaryDocument());
    const reopened = second.runs.getRun(started.id)!;
    expect(reopened.versionSnapshot.digest).toBe(workflowExecutableDigest(summaryDocument()));
    expect(reopened.decisions).toHaveLength(1);
    expect(reopened.decisions[0]?.status).toBe("open");
    const afterDecision = await second.scheduler.respondDecision({
      runId: started.id,
      decisionId: reopened.decisions[0]!.id,
      outcomeId: "approve",
      response: { audience: "engineers", tone: "concise" },
      actor: ACTOR,
    });
    const finalAttempt = afterDecision.attempts.find((item) => item.stepId === "finalize")!;
    expect(finalAttempt.execution?.contextRevisionId).toBe("abc123");
    const finalResult = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Final summary prepared",
      outputs: { markdown: "# Changes\n\nThree workflow commits." },
    };
    await second.scheduler.reportAgentOutcome({
      executionId: finalAttempt.executorId!,
      runId: started.id,
      stepId: "finalize",
      attempt: 1,
      attemptFence: finalAttempt.attemptFence!,
      effectId: finalAttempt.effectId,
      resultDigest: resultDigest(finalResult),
      outcome: "succeeded",
      result: finalResult,
      observedAt: T0,
    });
    const finished = second.runs.getRun(started.id)!;
    expect(finished.status).toBe("succeeded");
    expect(finished.outputs.markdown).toContain("# Changes");
    expect(finished.artifacts.some((item) => item.kind === "markdown")).toBe(true);
    expect(finished.evidence).toHaveLength(2);
    second.db.close();
  });

  test("durably folds a redelivered fenced outcome exactly once", async () => {
    const file = databaseFile("duplicate");
    const first = open(file, "first", summaryDocument());
    const run = await first.scheduler.start(START, ACTOR);
    const attempt = run.attempts[0]!;
    const durableResult = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "done",
      outputs: { summary: "summary" },
    };
    const outcome = {
      executionId: attempt.executorId!,
      runId: run.id,
      stepId: "summarize",
      attempt: 1,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      resultDigest: resultDigest(durableResult),
      outcome: "succeeded" as const,
      result: durableResult,
      observedAt: T0,
    };
    expect((await first.scheduler.reportAgentOutcome(outcome)).applied).toBe(true);
    first.db.close();
    const second = open(file, "second", summaryDocument());
    const replay = await second.scheduler.reportAgentOutcome(outcome);
    expect(replay).toMatchObject({ applied: false, reason: "duplicate" });
    expect(second.runs.getRun(run.id)?.evidence).toHaveLength(1);
    await expect(
      second.scheduler.reportAgentOutcome({ ...outcome, resultDigest: "different" }),
    ).rejects.toBeInstanceOf(WorkflowExecutionStoreError);
    second.db.close();
  });

  test("rejects a late result after cancellation", async () => {
    const file = databaseFile("cancel");
    const harness = open(file, "cancel", summaryDocument());
    const run = await harness.scheduler.start(START, ACTOR);
    const attempt = run.attempts[0]!;
    await harness.scheduler.cancel(run.id, "No longer needed.", ACTOR);
    const lateResult = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "late",
      outputs: { summary: "late" },
    };
    const late = await harness.scheduler.reportAgentOutcome({
      executionId: attempt.executorId!,
      runId: run.id,
      stepId: "summarize",
      attempt: 1,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      resultDigest: resultDigest(lateResult),
      outcome: "succeeded",
      result: lateResult,
      observedAt: T0,
    });
    expect(late).toMatchObject({ applied: false, reason: "cancelled" });
    expect(harness.runs.getRun(run.id)).toMatchObject({ status: "cancelled", cancelledBy: ACTOR });
    harness.db.close();
  });

  test("routes a structured decision through one conditional branch and completes an all-join", async () => {
    const calls: string[] = [];
    const harness = open(databaseFile("branch"), "branch", branchDocument(), calls);
    const run = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    expect(run.status).toBe("waiting_human");
    expect(Object.keys(run.resolvedActions).sort()).toEqual(["casual", "formal", "join"]);
    expect(harness.runs.getRun(run.id)?.resolvedActions.formal?.capability).toMatchObject({
      capabilityId: "format.formal",
      version: 1,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    const finished = await harness.scheduler.respondDecision({
      runId: run.id,
      decisionId: run.decisions[0]!.id,
      outcomeId: "continue",
      response: { tone: "formal" },
      actor: ACTOR,
    });
    expect(finished.status).toBe("succeeded");
    expect(finished.steps.find((item) => item.stepId === "formal")?.status).toBe("succeeded");
    expect(finished.steps.find((item) => item.stepId === "casual")?.status).toBe("skipped");
    expect(finished.steps.find((item) => item.stepId === "join")?.status).toBe("succeeded");
    expect(calls).toEqual(["format.formal", "format.join"]);
    expect(finished.outputs).toEqual({ final: "joined" });
    harness.db.close();
  });

  test("fails preflight for an unavailable registered action", async () => {
    const file = databaseFile("preflight");
    const harness = open(file, "preflight", branchDocument());
    const scheduler = createWorkflowScheduler({
      definitions: harness.definitions,
      runs: harness.runs,
      outbox: harness.definitions,
      actions: [],
      resolveAgentExecution: async () => {
        throw new Error("not used");
      },
      dispatchAgent: async () => {
        throw new Error("not used");
      },
      now: () => T0,
      newId: () => "unused",
      ownerId: "missing-actions",
    });
    await expect(scheduler.start({ ...START, inputs: {} }, ACTOR)).rejects.toBeInstanceOf(
      WorkflowSchedulerError,
    );
    expect(harness.runs.listRuns()).toEqual([]);
    harness.db.close();
  });

  test("rejects registered actions during isolated evaluation before creating a run", async () => {
    const harness = open(databaseFile("isolated-action"), "isolated-action", branchDocument());
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    await expect(
      harness.scheduler.startSnapshot(
        { ...START, inputs: {} },
        ACTOR,
        versionSnapshot(version),
        undefined,
        { runPurpose: "evaluation", evaluationMode: "isolated" },
      ),
    ).rejects.toThrow(/unavailable for isolated evaluation/u);
    expect(harness.runs.listRuns()).toEqual([]);
    harness.db.close();
  });

  test("prepares immutable resolution bytes without a run and starts only the bound snapshot", async () => {
    const harness = open(databaseFile("prepared-snapshot"), "prepared-snapshot", summaryDocument());
    const version = versionSnapshot(harness.definitions.getWorkflowVersion("workflow-1", 1)!);
    const launch = { runPurpose: "evaluation" as const, evaluationMode: "real_provider" as const };
    const prepared = await harness.scheduler.prepareSnapshot(START, version, launch);
    expect(harness.runs.listRuns()).toEqual([]);

    const altered = structuredClone(prepared);
    altered.resolvedExecutions.summarize!.providerConfigDigest = "different-provider-config";
    await expect(
      harness.scheduler.startPreparedSnapshot(
        START,
        ACTOR,
        version,
        altered,
        "altered-prepared-run",
        launch,
      ),
    ).rejects.toThrow(/does not match the exact request, version, purpose, or mode/u);
    expect(harness.runs.listRuns()).toEqual([]);

    const run = await harness.scheduler.startPreparedSnapshot(
      START,
      ACTOR,
      version,
      prepared,
      "prepared-run",
      launch,
    );
    expect(run.resolvedExecutions).toEqual(prepared.resolvedExecutions);
    expect(run.resolvedActions).toEqual(prepared.resolvedActions);
    harness.db.close();
  });

  test("rejects an unsupported restored control snapshot before action dispatch", async () => {
    const actionCalls: string[] = [];
    const harness = open(
      databaseFile("unsupported-control-scheduler"),
      "unsupported-control-scheduler",
      retryingActionDocument(),
      actionCalls,
    );
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    const unsupported = unsupportedControlSnapshot(version);

    await expect(
      harness.scheduler.prepareSnapshot({ ...START, inputs: {} }, unsupported),
    ).rejects.toThrow(/does not support document schema version 3/u);
    await expect(
      harness.scheduler.startPreparedSnapshot({ ...START, inputs: {} }, ACTOR, unsupported, {
        requestDigest: "untrusted",
        versionDigest: "untrusted",
        runPurpose: "manual",
        resolvedExecutions: {},
        resolvedActions: {},
        digest: "untrusted",
      }),
    ).rejects.toThrow(/does not support document schema version 3/u);

    await expect(
      harness.scheduler.startSnapshot({ ...START, inputs: {} }, ACTOR, unsupported),
    ).rejects.toThrow(/does not support document schema version 3/u);
    expect(actionCalls).toEqual([]);
    expect(harness.runs.listRuns()).toEqual([]);
    expect(
      harness.db.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get(),
    ).toEqual({ count: 0 });
    harness.db.close();
  });

  test("rejects an unsupported control snapshot at the direct persistence boundary", () => {
    const harness = open(
      databaseFile("unsupported-control-store"),
      "unsupported-control-store",
      retryingActionDocument(),
    );
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;

    expect(() =>
      harness.runs.createRun({
        runId: "unsupported-control-run",
        versionSnapshot: unsupportedControlSnapshot(version),
        resolvedExecutions: {},
        resolvedActions: {},
        inputs: {},
        startedBy: ACTOR,
        createdAt: T0,
      }),
    ).toThrow(/does not support document schema version 3/u);
    expect(harness.runs.listRuns()).toEqual([]);
    expect(
      harness.db.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get(),
    ).toEqual({ count: 0 });
    harness.db.close();
  });

  test("full control admission parks repeat and external wait without creating attempts", () => {
    const harness = open(
      databaseFile("control-parking"),
      "control-parking",
      retryingActionDocument(),
    );
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    const executable = {
      ...version.executable,
      documentSchemaVersion: 3,
      steps: [
        {
          id: "repeat",
          title: "Repeat",
          kind: "repeat",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
        },
        {
          id: "wait",
          title: "Wait",
          kind: "external_wait",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
        },
      ],
      dataBindings: [],
    } as unknown as WorkflowExecutableDocument;
    const snapshot = {
      ...versionSnapshot(version),
      digest: workflowExecutableDigest(executable),
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    const run = harness.runs.createRun({
      runId: "control-run",
      versionSnapshot: snapshot,
      resolvedExecutions: {},
      resolvedActions: {},
      inputs: {},
      startedBy: ACTOR,
      createdAt: T0,
      runtimeAdmission: workflowControlRuntimeAdmission(),
      triggerProvenance: { kind: "sealed-control-test" },
      transactionPrecondition: () => undefined,
      transactionPostcondition: () => undefined,
    });
    expect(run.steps).toEqual([
      expect.objectContaining({ stepId: "repeat", status: "waiting_child", attempt: 0 }),
      expect.objectContaining({ stepId: "wait", status: "waiting_external", attempt: 0 }),
    ]);
    expect(run.attempts).toEqual([]);
    expect(
      harness.db.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get(),
    ).toEqual({ count: 0 });
    harness.db.close();
  });

  test("reads only the newest run of each workflow for list rows", () => {
    const file = databaseFile("latest");
    const harness = open(file, "latest", summaryDocument());
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    for (const [runId, createdAt] of [
      ["older-run", "2026-01-01T00:00:00.000Z"],
      ["newer-run", "2026-01-02T00:00:00.000Z"],
    ])
      harness.runs.createRun({
        runId,
        versionSnapshot: versionSnapshot(version),
        resolvedExecutions: {},
        inputs: { commitRange: "HEAD~1..HEAD" },
        startedBy: ACTOR,
        createdAt,
      });
    expect(harness.runs.latestRunIds()).toEqual(["newer-run"]);
    harness.db.close();
  });

  test("stores an exact activated snapshot independent of later draft edits", () => {
    const file = databaseFile("snapshot");
    const harness = open(file, "snapshot", summaryDocument());
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    const run = harness.runs.createRun({
      runId: "pinned-run",
      versionSnapshot: versionSnapshot(version),
      resolvedExecutions: {},
      inputs: { commitRange: "HEAD~1..HEAD" },
      startedBy: ACTOR,
      createdAt: T0,
    });
    expect(run.versionSnapshot.executableSnapshot).toBe(version.executableSnapshot);
    expect(run.workflowDigest).toBe(version.digest);
    harness.db.close();
  });

  test("refuses to drop resolved action provenance when migration 0051 is absent", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.exec("ALTER TABLE workflow_execution_runs DROP COLUMN resolved_action_executions_json");
    const executable = summaryDocument();
    const runs = createWorkflowExecutionStore({
      db,
      now: () => T0,
      newId: () => "legacy-action-id",
    });
    expect(() =>
      runs.createRun({
        runId: "legacy-action-run",
        versionSnapshot: {
          workflowId: "workflow-1",
          version: 1,
          digest: workflowExecutableDigest(executable),
          sourceDraftRevision: 0,
          executableSnapshot: canonicalWorkflowJson(executable),
          executable,
        },
        resolvedExecutions: {},
        resolvedActions: { action: {} as never },
        inputs: { commitRange: "HEAD~1..HEAD" },
        startedBy: ACTOR,
        createdAt: T0,
      }),
    ).toThrow(/requires the resolved-action snapshot migration/u);
    expect(runs.listRuns()).toEqual([]);
    db.close();
  });

  test("honors bounded exponential retry eligibility before redispatch", async () => {
    let currentTime = T0;
    let calls = 0;
    const harness = open(databaseFile("retry"), "retry", retryingActionDocument(), [], {
      now: () => currentTime,
      actionBehaviors: {
        "format.formal": () => {
          calls += 1;
          return calls === 1
            ? {
                status: "failed",
                summary: "Transient failure",
                outputs: {},
                error: "try again",
                failure: {
                  class: "known_transient",
                  code: "provider_busy",
                  message: "Provider is temporarily busy.",
                  evidence: [],
                },
              }
            : { status: "succeeded", summary: "Recovered", outputs: { value: "done" } };
        },
      },
      retrySafety: { "format.formal": "automatic_safe" },
    });
    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    expect(calls).toBe(1);
    expect(started.status).toBe("running");
    expect(started.attempts.map((attempt) => attempt.status)).toEqual(["failed", "running"]);

    await harness.scheduler.reconcile(started.id);
    expect(calls).toBe(1);
    currentTime = "2026-09-09T02:00:01.001Z";
    const finished = await harness.scheduler.reconcile(started.id);
    expect(calls).toBe(2);
    expect(finished?.status).toBe("succeeded");
    expect(finished?.outputs).toEqual({ value: "done" });
    harness.db.close();
  });

  test("fences a lost non-idempotent action lease as unknown completion without retry", async () => {
    let currentTime = T0;
    const calls: string[] = [];
    const harness = open(
      databaseFile("unknown-completion"),
      "unknown",
      retryingActionDocument(),
      calls,
      {
        now: () => currentTime,
        effectClasses: { "format.formal": "non_idempotent_write" },
      },
    );
    const version = harness.definitions.getWorkflowVersion("workflow-1", 1)!;
    const created = harness.runs.createRun({
      runId: "lost-lease-run",
      versionSnapshot: versionSnapshot(version),
      resolvedExecutions: {},
      inputs: {},
      startedBy: ACTOR,
      createdAt: currentTime,
    });
    const attempt = created.attempts[0]!;
    expect(
      harness.definitions.claimEffect(attempt.effectId, {
        owner: "crashed-worker",
        leaseMs: 1_000,
      }),
    ).toBeDefined();

    currentTime = "2026-09-09T02:00:01.001Z";
    const reconciled = await harness.scheduler.reconcile(created.id);
    expect(calls).toEqual([]);
    expect(reconciled?.status).toBe("waiting_human");
    expect(reconciled?.attempts).toHaveLength(1);
    expect(reconciled?.attempts[0]?.status).toBe("unknown_completion");
    expect(reconciled?.attempts[0]?.failure?.class).toBe("unknown_completion");
    expect(reconciled?.steps[0]?.status).toBe("waiting_human");
    expect((await harness.scheduler.reconcile(created.id))?.status).toBe("waiting_human");
    expect(calls).toEqual([]);
    harness.db.close();
  });

  test("keeps a recovery pause dependency-scoped across restart", async () => {
    const file = databaseFile("independent-recovery");
    const calls: string[] = [];
    const first = open(file, "independent-recovery-first", independentRecoveryDocument(), calls, {
      actionBehaviors: {
        "format.formal": () => ({
          status: "failed",
          summary: "Required tool is unavailable",
          outputs: {},
          failure: {
            class: "missing_dependency",
            code: "tool_missing",
            message: "Required formatter tool is unavailable.",
            evidence: [],
            dependency: { kind: "capability", id: "formatter", version: "1" },
          },
        }),
      },
    });
    const started = await first.scheduler.start({ ...START, inputs: {} }, ACTOR);
    expect(started.status).toBe("waiting_human");
    expect(Object.fromEntries(started.steps.map((step) => [step.stepId, step.status]))).toEqual({
      paused: "waiting_human",
      independent: "succeeded",
      "independent-downstream": "succeeded",
      "paused-downstream": "pending",
    });
    expect(
      started.attempts.filter((attempt) => attempt.stepId === "independent-downstream"),
    ).toHaveLength(1);
    expect(started.attempts.filter((attempt) => attempt.stepId === "paused-downstream")).toEqual(
      [],
    );
    first.db.close();

    const second = open(file, "independent-recovery-second", independentRecoveryDocument(), calls);
    const reconciled = await second.scheduler.reconcile(started.id);
    expect(reconciled?.status).toBe("waiting_human");
    expect(reconciled?.steps.find((step) => step.stepId === "paused")?.status).toBe(
      "waiting_human",
    );
    expect(reconciled?.steps.find((step) => step.stepId === "paused-downstream")?.status).toBe(
      "pending",
    );
    expect(
      reconciled?.attempts.filter((attempt) => attempt.stepId === "paused-downstream"),
    ).toEqual([]);
    second.db.close();
  });

  test("pauses from an exact unknown agent receipt and reconciles its retained result once", async () => {
    const agentExecutionsRef: {
      current?: ReturnType<typeof createWorkflowAgentExecutionStore>;
    } = {};
    let dispatches = 0;
    const result = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Provider returned a valid structured result.",
      outputs: { value: "retained-result" },
    };
    const harness = open(
      databaseFile("agent-runtime-recovery"),
      "agent-runtime-recovery",
      recoverableAgentDocument(),
      [],
      {
        dispatchAgent: async (request) => {
          dispatches += 1;
          const execution = agentExecutionsRef.current!.prepare({
            id: "canonical-agent-execution",
            attemptFence: "canonical-agent-fence",
            request,
            createdAt: T0,
          }).execution;
          return agentExecutionsRef.current!.update(
            execution.id,
            execution.attemptFence,
            {
              state: "running",
            },
            T0,
          )!;
        },
        findAgentExecution: (effectId) => agentExecutionsRef.current!.getByEffect(effectId),
      },
    );
    agentExecutionsRef.current = createWorkflowAgentExecutionStore({ db: harness.db });
    const agentExecutions = agentExecutionsRef.current;

    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    expect(started.status).toBe("running");
    harness.db
      .prepare(
        `UPDATE workflow_effect_outbox
         SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(T0, T0, started.attempts[0]!.effectId);
    agentExecutions.update(
      "canonical-agent-execution",
      "canonical-agent-fence",
      {
        state: "unknown_completion",
        sessionId: "canonical-agent-session",
        boundaryEvent: { type: "turn_completed", timestamp: T0 },
        result,
        resultDigest: resultDigest(result),
        failureClass: "unknown_completion",
        error: "The provider completed after its local receipt was attached.",
        completedAt: T0,
      },
      T0,
    );
    const paused = (await harness.scheduler.reconcile(started.id))!;
    const attempt = paused.attempts[0]!;
    expect(paused.status).toBe("waiting_human");
    expect(attempt.status).toBe("unknown_completion");
    expect(attempt.failure?.class).toBe("unknown_completion");
    expect(dispatches).toBe(1);
    expect(agentExecutions.get("canonical-agent-execution")?.result).toEqual(result);
    harness.db.close();
  });

  test("folds a late reported agent failure without a second dispatch", async () => {
    const agentExecutionsRef: {
      current?: ReturnType<typeof createWorkflowAgentExecutionStore>;
    } = {};
    let dispatches = 0;
    const harness = open(
      databaseFile("late-reported-agent-failure"),
      "late-reported-agent-failure",
      recoverableAgentDocument(),
      [],
      {
        dispatchAgent: async (request) => {
          dispatches += 1;
          const execution = agentExecutionsRef.current!.prepare({
            id: "late-reported-execution",
            attemptFence: "late-reported-fence",
            request,
            createdAt: T0,
          }).execution;
          return agentExecutionsRef.current!.update(
            execution.id,
            execution.attemptFence,
            { state: "running" },
            T0,
          )!;
        },
        findAgentExecution: (effectId) => agentExecutionsRef.current!.getByEffect(effectId),
      },
    );
    agentExecutionsRef.current = createWorkflowAgentExecutionStore({ db: harness.db });
    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const result = {
      version: 1 as const,
      status: "failed" as const,
      summary: "Provider reported a terminal failure.",
      outputs: {},
      error: "provider failed",
    };
    agentExecutionsRef.current.update(
      "late-reported-execution",
      "late-reported-fence",
      {
        state: "reported",
        sessionId: "late-reported-session",
        boundaryEvent: { type: "session_status", timestamp: T0 },
        result,
        resultDigest: resultDigest(result),
        failureClass: "known_failure",
      },
      T0,
    );

    const finished = await harness.scheduler.reconcile(started.id);
    expect(finished?.status).toBe("failed");
    expect(finished?.attempts).toHaveLength(1);
    expect(finished?.attempts[0]?.status).toBe("failed");
    expect(dispatches).toBe(1);
    harness.db.close();
  });
  test("fails closed instead of retrying an unclassified failure", async () => {
    let calls = 0;
    const harness = open(
      databaseFile("unclassified-failure"),
      "unclassified",
      retryingActionDocument(),
      [],
      {
        actionBehaviors: {
          "format.formal": () => {
            calls += 1;
            return {
              status: "failed",
              summary: "Unclassified provider failure",
              outputs: {},
              error: "provider failed",
            };
          },
        },
        retrySafety: { "format.formal": "automatic_safe" },
      },
    );

    const run = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    expect(run.status).toBe("failed");
    expect(run.attempts).toHaveLength(1);
    expect(run.attempts[0]?.failure).toMatchObject({
      class: "known_terminal",
      code: "unclassified_failure",
    });
    expect(calls).toBe(1);
    expect((await harness.scheduler.reconcile(run.id))?.status).toBe("failed");
    expect(calls).toBe(1);
    expect(() =>
      harness.db
        .prepare("UPDATE workflow_execution_attempts SET status = 'running' WHERE id = ?")
        .run(run.attempts[0]!.id),
    ).toThrow(/terminal workflow execution attempts are immutable/u);
    expect(() =>
      harness.db
        .prepare("UPDATE workflow_execution_runs SET status = 'running' WHERE id = ?")
        .run(run.id),
    ).toThrow(/terminal workflow execution runs are immutable/u);
    harness.db.close();
  });

  test("requires authoritative reconciliation before retrying unknown completion", async () => {
    let calls = 0;
    const harness = open(
      databaseFile("reconciled-retry"),
      "reconciled-retry",
      retryingActionDocument(),
      [],
      {
        actionBehaviors: {
          "format.formal": () => {
            calls += 1;
            return calls === 1
              ? {
                  status: "unknown_completion",
                  summary: "Provider outcome is unknown",
                  outputs: {},
                  error: "connection closed after dispatch",
                }
              : { status: "succeeded", summary: "done", outputs: { value: "done" } };
          },
        },
        retrySafety: { "format.formal": "manual_only" },
        reconciliation: {
          "format.formal": {
            kind: "registered",
            reconcilerId: "format.formal.receipt",
            version: 1,
          },
        },
      },
    );
    const paused = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const unknownAttempt = paused.attempts[0]!;
    const target = {
      runId: paused.id,
      stepId: unknownAttempt.stepId,
      attempt: unknownAttempt.attempt,
      attemptFence: unknownAttempt.attemptFence!,
      effectId: unknownAttempt.effectId,
      idempotencyKey: "retry-before-reconcile",
      actor: ACTOR,
      reason: "Retry after checking provider receipt.",
      at: T0,
    };
    expect(() => harness.runs.retryPausedAttempt(target)).toThrow(
      /authoritatively confirmed not started/u,
    );
    expect(calls).toBe(1);

    const receipt = {
      kind: "reconciliation" as const,
      source: "format-provider",
      reference: "operation-123",
      digest: "e".repeat(64),
      observedAt: T0,
    };
    const reconciled = harness.runs.applyReconciliation({
      target: { ...target, idempotencyKey: "reconcile-operation-123" },
      reconciler: { id: "format.formal.receipt", version: 1 },
      receipt,
      resolution: { outcome: "confirmed_not_started" },
    });
    expect(reconciled.run.status).toBe("waiting_human");
    expect(reconciled.event).toMatchObject({
      action: "reconcile",
      outcome: "confirmed_not_started",
      receipt,
    });
    expect(
      harness.runs.applyReconciliation({
        target: { ...target, idempotencyKey: "reconcile-operation-123" },
        reconciler: { id: "format.formal.receipt", version: 1 },
        receipt,
        resolution: { outcome: "confirmed_not_started" },
      }).event.id,
    ).toBe(reconciled.event.id);
    expect(() =>
      harness.runs.applyReconciliation({
        target: {
          ...target,
          idempotencyKey: "reconcile-operation-123",
          reason: "A different command using the same key.",
        },
        reconciler: { id: "format.formal.receipt", version: 1 },
        receipt,
        resolution: { outcome: "confirmed_not_started" },
      }),
    ).toThrow(/idempotency key was already used/u);

    const retried = harness.runs.retryPausedAttempt({
      ...target,
      idempotencyKey: "retry-after-reconcile",
    });
    expect(retried.event.outcome).toBe("retry_enqueued");
    expect(retried.run.attempts).toHaveLength(2);
    expect(retried.run.attempts.map((attempt) => attempt.status)).toEqual([
      "unknown_completion",
      "running",
    ]);
    expect(retried.run.attempts[1]?.id).not.toBe(unknownAttempt.id);
    expect(retried.run.attempts[1]?.effectId).not.toBe(unknownAttempt.effectId);
    expect(retried.run.attempts[1]?.attemptFence).not.toBe(unknownAttempt.attemptFence);

    const finished = await harness.scheduler.reconcile(paused.id);
    expect(finished?.status).toBe("succeeded");
    expect(calls).toBe(2);
    expect(harness.runs.listRecoveryEvents(paused.id).map((event) => event.outcome)).toEqual([
      "confirmed_not_started",
      "retry_enqueued",
    ]);
    expect(() =>
      harness.db
        .prepare("UPDATE workflow_execution_recovery_events SET reason = 'tampered' WHERE id = ?")
        .run(reconciled.event.id),
    ).toThrow(/recovery events are immutable/u);
    harness.db.close();
  });

  test("requires a dependency recheck receipt before manual retry", async () => {
    const harness = open(
      databaseFile("dependency-recheck"),
      "dependency-recheck",
      retryingActionDocument(),
      [],
      {
        actionBehaviors: {
          "format.formal": () => ({
            status: "failed",
            summary: "Credential is unavailable",
            outputs: {},
            failure: {
              class: "missing_credential",
              code: "credential_missing",
              message: "Credential profile is unavailable.",
              evidence: [],
              dependency: { kind: "credential", id: "provider-token", scopes: ["read"] },
            },
          }),
        },
        retrySafety: { "format.formal": "manual_only" },
      },
    );
    const paused = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const attempt = paused.attempts[0]!;
    const target = {
      runId: paused.id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      idempotencyKey: "retry-after-credential-check",
      actor: ACTOR,
      reason: "Retry after restoring the exact credential binding.",
      at: T0,
    };
    expect(() => harness.runs.retryPausedAttempt(target)).toThrow(/must be rechecked/u);
    expect(() =>
      harness.runs.retryPausedAttempt(target, {
        kind: "reconciliation",
        source: "credential-store",
        reference: "provider-token",
        digest: "f".repeat(64),
        observedAt: T0,
      }),
    ).toThrow(/dependency_recheck receipt/u);
    const retried = harness.runs.retryPausedAttempt(target, {
      kind: "dependency_recheck",
      source: "credential-store",
      reference: "provider-token",
      digest: "f".repeat(64),
      observedAt: T0,
    });
    expect(retried.run.status).toBe("running");
    expect(retried.run.attempts).toHaveLength(2);
    expect(retried.event.receipt?.kind).toBe("dependency_recheck");
    harness.db.close();
  });

  test("folds an authoritative reconciler success without reopening the unknown attempt", async () => {
    const harness = open(
      databaseFile("reconciled-success"),
      "reconciled-success",
      retryingActionDocument(),
      [],
      {
        actionBehaviors: {
          "format.formal": () => ({
            status: "unknown_completion",
            summary: "Provider outcome is unknown",
            outputs: {},
          }),
        },
        reconciliation: {
          "format.formal": {
            kind: "registered",
            reconcilerId: "format.formal.receipt",
            version: 1,
          },
        },
      },
    );
    const paused = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const attempt = paused.attempts[0]!;
    const target = {
      runId: paused.id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      idempotencyKey: "reconcile-success",
      actor: ACTOR,
      reason: "Fold the authoritative provider result.",
      at: T0,
    };
    const receipt = {
      kind: "reconciliation" as const,
      source: "format-provider",
      reference: "operation-456",
      digest: "a".repeat(64),
      observedAt: T0,
    };
    const result = {
      status: "succeeded" as const,
      summary: "Recovered from provider receipt",
      outputs: { value: "from-receipt" },
    };
    expect(() =>
      harness.runs.applyReconciliation({
        target,
        reconciler: { id: "wrong-reconciler", version: 1 },
        receipt,
        resolution: { outcome: "confirmed_succeeded", result, resultDigest: resultDigest(result) },
      }),
    ).toThrow(/frozen capability snapshot/u);
    const applied = harness.runs.applyReconciliation({
      target,
      reconciler: { id: "format.formal.receipt", version: 1 },
      receipt,
      resolution: { outcome: "confirmed_succeeded", result, resultDigest: resultDigest(result) },
    });
    expect(applied.run.status).toBe("succeeded");
    expect(applied.run.outputs).toEqual({ value: "from-receipt" });
    expect(applied.run.attempts).toHaveLength(1);
    expect(applied.run.attempts[0]?.status).toBe("unknown_completion");
    expect(applied.event.outcome).toBe("confirmed_succeeded");
    harness.db.close();
  });

  test("fails a paused recovery without mutating its terminal attempt", async () => {
    const harness = open(
      databaseFile("human-failed-recovery"),
      "human-failed-recovery",
      retryingActionDocument(),
      [],
      {
        actionBehaviors: {
          "format.formal": () => ({
            status: "unknown_completion",
            summary: "Provider outcome is unknown",
            outputs: {},
          }),
        },
      },
    );
    const paused = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const attempt = paused.attempts[0]!;
    const applied = harness.runs.failPausedAttempt({
      runId: paused.id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence!,
      effectId: attempt.effectId,
      idempotencyKey: "fail-unknown-operation",
      actor: ACTOR,
      reason: "Operator chose to fail after investigation.",
      at: T0,
    });
    expect(applied.run.status).toBe("failed");
    expect(applied.run.attempts[0]?.status).toBe("unknown_completion");
    expect(applied.event.outcome).toBe("failed_by_human");
    expect(harness.runs.listRecoveryEvents(paused.id)).toHaveLength(1);
    harness.db.close();
  });

  test("a failed decision fences parallel work and rejects its late result", async () => {
    const decision = {
      id: "gate",
      title: "Gate",
      kind: "decision" as const,
      dependsOn: [] as string[],
      dependencyJoin: "all" as const,
      inputPorts: [],
      outputPorts: [],
      question: "Continue?",
      inputSchema: { type: "object", additionalProperties: false },
      outcomes: [
        {
          id: "approve",
          label: "Approve",
          response: "approve" as const,
          runOutcome: "continue" as const,
        },
        { id: "deny", label: "Deny", response: "deny" as const, runOutcome: "fail" as const },
        {
          id: "cancel",
          label: "Cancel",
          response: "cancel" as const,
          runOutcome: "cancel" as const,
        },
      ],
    };
    const document: WorkflowExecutableDocument = {
      documentSchemaVersion: 1,
      title: "Parallel denial",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [decision, agentStep("parallel", "Wait for a result.")],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    const cancelled: Array<{ executionId: string; attemptFence: string }> = [];
    const harness = open(databaseFile("decision-fail"), "decision-fail", document, [], {
      cancelledExecutions: cancelled,
    });
    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    const attempt = started.attempts[0]!;
    const failed = await harness.scheduler.respondDecision({
      runId: started.id,
      decisionId: started.decisions[0]!.id,
      outcomeId: "deny",
      response: {},
      actor: ACTOR,
    });
    expect(failed.status).toBe("failed");
    expect(failed.attempts[0]?.status).toBe("cancelled");
    expect(cancelled).toEqual([
      { executionId: attempt.executorId!, attemptFence: attempt.attemptFence! },
    ]);
    const result = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "late",
      outputs: {},
    };
    expect(
      await harness.scheduler.reportAgentOutcome({
        executionId: attempt.executorId!,
        runId: started.id,
        stepId: "parallel",
        attempt: 1,
        attemptFence: attempt.attemptFence!,
        effectId: attempt.effectId,
        resultDigest: resultDigest(result),
        outcome: "succeeded",
        result,
        observedAt: T0,
      }),
    ).toMatchObject({ applied: false, reason: "stale_attempt" });
    harness.db.close();
  });

  test("rejects a decision response that omits a declared required output", async () => {
    const document: WorkflowExecutableDocument = {
      documentSchemaVersion: 1,
      title: "Required decision output",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "gate",
          title: "Gate",
          kind: "decision",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [{ id: "route", schema: STRING, required: true }],
          question: "Continue?",
          inputSchema: { type: "object", additionalProperties: false },
          outcomes: [
            { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
            { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
            { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
          ],
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    const harness = open(databaseFile("decision-output"), "decision-output", document);
    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    await expect(
      harness.scheduler.respondDecision({
        runId: started.id,
        decisionId: started.decisions[0]!.id,
        outcomeId: "approve",
        response: {},
        actor: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "outcome_invalid" });
    expect(harness.runs.getRun(started.id)?.status).toBe("waiting_human");
    harness.db.close();
  });

  test("treats an undefined decision outcome value as a missing required output", async () => {
    const document: WorkflowExecutableDocument = {
      documentSchemaVersion: 1,
      title: "Required decision value",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "gate",
          title: "Gate",
          kind: "decision",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [{ id: "value", schema: {}, required: true }],
          question: "Continue?",
          inputSchema: { type: "object", additionalProperties: false },
          outcomes: [
            { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
            { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
            { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
          ],
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    const harness = open(databaseFile("decision-undefined"), "decision-undefined", document);
    const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
    await expect(
      harness.scheduler.respondDecision({
        runId: started.id,
        decisionId: started.decisions[0]!.id,
        outcomeId: "approve",
        response: {},
        actor: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "outcome_invalid" });
    expect(harness.runs.getRun(started.id)?.status).toBe("waiting_human");
    harness.db.close();
  });

  test("a skipped producer cannot satisfy a required workflow output", async () => {
    const action = {
      id: "formal",
      title: "Conditional output",
      kind: "action" as const,
      capability: { capabilityId: "format.formal", version: 1 },
      dependsOn: [] as string[],
      dependencyJoin: "all" as const,
      inputPorts: [],
      outputPorts: [{ id: "value", schema: STRING, required: true }],
      condition: { kind: "input_equals" as const, inputId: "route", value: "formal" },
    };
    const document: WorkflowExecutableDocument = {
      documentSchemaVersion: 1,
      title: "Required skipped output",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [{ id: "route", schema: STRING, required: true }],
      outputs: [{ id: "value", schema: STRING, required: true }],
      steps: [action],
      dataBindings: [
        {
          id: "result",
          source: { kind: "step_output", stepId: "formal", outputId: "value" },
          target: { kind: "workflow_output", outputId: "value" },
        },
      ],
      policies: { failureMode: "fail_fast" },
    };
    const harness = open(databaseFile("skipped-output"), "skipped-output", document);
    const run = await harness.scheduler.start({ ...START, inputs: { route: "casual" } }, ACTOR);
    expect(run.steps[0]?.status).toBe("skipped");
    expect(run.status).toBe("failed");
    expect(run.outputs).toEqual({});
    harness.db.close();
  });

  test("cancels a receipt returned after cancellation won the dispatch race", async () => {
    let release!: (record: WorkflowAgentExecutionRecord) => void;
    const dispatched = new Promise<WorkflowAgentExecutionRecord>((resolve) => {
      release = resolve;
    });
    let request: ResolvedWorkflowAgentEffect | undefined;
    const cancelled: Array<{ executionId: string; attemptFence: string }> = [];
    const harness = open(databaseFile("dispatch-race"), "dispatch-race", summaryDocument(), [], {
      dispatchAgent: async (value) => {
        request = value;
        return dispatched;
      },
      cancelledExecutions: cancelled,
    });
    const starting = harness.scheduler.start(START, ACTOR);
    await waitFor(() => request);
    const runId = harness.runs.listRuns()[0]!.id;
    await harness.scheduler.cancel(runId, "Cancel during dispatch.", ACTOR);
    release({
      id: "late-executor",
      effectId: request!.effect.id,
      runId,
      stepId: request!.stepId,
      attempt: request!.attempt,
      attemptFence: "late-fence",
      state: "running",
      request: request!,
      execution: request!.execution,
      createdAt: T0,
      updatedAt: T0,
    });
    const run = await starting;
    expect(run.status).toBe("cancelled");
    expect(cancelled).toEqual([{ executionId: "late-executor", attemptFence: "late-fence" }]);
    harness.db.close();
  });

  test("folds an immediate runtime launch failure after the receipt attachment handshake", async () => {
    const earlyApplications: Array<{ applied: boolean; reason?: string }> = [];
    const harness = open(databaseFile("launch-failure"), "launch-failure", summaryDocument(), [], {
      dispatchAgent: async (request) => {
        const result = {
          version: 1 as const,
          status: "failed" as const,
          summary: "Session launch was rejected.",
          outputs: {},
          error: "A session Library overlay must include an asset.",
        };
        const receipt: WorkflowAgentExecutionRecord = {
          id: "failed-executor",
          effectId: request.effect.id,
          runId: request.effect.runId,
          stepId: request.stepId,
          attempt: request.attempt,
          attemptFence: "failed-fence",
          state: "failed",
          request,
          execution: request.execution,
          result,
          resultDigest: resultDigest(result),
          failureClass: "known_failure",
          error: result.error,
          createdAt: T0,
          updatedAt: T0,
          completedAt: T0,
        };
        earlyApplications.push(
          await schedulerRef!.reportAgentOutcome({
            executionId: receipt.id,
            runId: receipt.runId,
            stepId: receipt.stepId,
            attempt: receipt.attempt,
            attemptFence: receipt.attemptFence,
            effectId: receipt.effectId,
            resultDigest: receipt.resultDigest!,
            outcome: "failed",
            result,
            observedAt: T0,
          }),
        );
        return receipt;
      },
    });
    const schedulerRef = harness.scheduler;

    const finished = await harness.scheduler.start(START, ACTOR);

    expect(earlyApplications).toMatchObject([{ applied: false, reason: "stale_attempt" }]);
    expect(finished.status).toBe("failed");
    expect(finished.attempts[0]).toMatchObject({
      executorId: "failed-executor",
      attemptFence: "failed-fence",
      status: "failed",
    });
    expect(finished.evidence).toHaveLength(1);
    harness.db.close();
  });

  test("accepts an exact profile, registered read capability, and pinned skill snapshot", async () => {
    const document = summaryDocument();
    const summarize = document.steps.find((step) => step.id === "summarize");
    if (!summarize || summarize.kind !== "agent") throw new Error("Missing summarize step.");
    summarize.execution.profileId = "codex-readonly";
    summarize.execution.profile = { id: "codex-readonly", version: 3 };
    summarize.execution.capabilityReferences = [{ capabilityId: "workspace.read", version: 1 }];
    summarize.execution.skillReferences = [{ id: "managed-summary", version: "revision-7" }];
    const requests: ResolvedWorkflowAgentEffect[] = [];
    const harness = open(
      databaseFile("resolved-dependencies"),
      "resolved-dependencies",
      document,
      [],
      {
        agentRequests: requests,
      },
    );

    const run = await harness.scheduler.start(START, ACTOR);

    expect(run.resolvedExecutions.summarize).toMatchObject({
      profile: { id: "codex-readonly", version: 3 },
      profileDigest: "b".repeat(64),
      model: "gpt-6-astra",
      capabilities: [
        {
          capabilityId: "workspace.read",
          version: 1,
          effect: "read",
          digest: expect.any(String),
        },
      ],
      assets: [
        {
          kind: "skill",
          id: "managed-summary",
          version: "revision-7",
          digest: "c".repeat(64),
        },
      ],
    });
    expect(requests[0]?.execution).toEqual(run.resolvedExecutions.summarize);
    harness.db.close();
  });

  test("wraps resolver failures and refuses a runtime mode above authored authority", async () => {
    const harness = open(databaseFile("authority"), "authority", summaryDocument());
    await expect(
      harness.scheduler.start(
        { ...START, execution: { ...START.execution, runtimeMode: "auto" } },
        ACTOR,
      ),
    ).rejects.toMatchObject({ code: "preflight_failed" });
    const failing = createWorkflowScheduler({
      definitions: harness.definitions,
      runs: harness.runs,
      outbox: harness.definitions,
      actions: [],
      resolveAgentExecution: async () => {
        throw new Error("provider unavailable");
      },
      dispatchAgent: async () => {
        throw new Error("not used");
      },
      now: () => T0,
      newId: () => "resolver-failure",
      ownerId: "resolver-failure",
    });
    await expect(failing.start(START, ACTOR)).rejects.toMatchObject({
      code: "preflight_failed",
      message: expect.stringContaining("provider unavailable"),
    });
    harness.db.close();

    const claude = open(
      databaseFile("claude-read-only"),
      "claude-read-only",
      summaryDocument(),
      [],
      {
        providerTransport: "claude-sdk",
      },
    );
    await expect(claude.scheduler.start(START, ACTOR)).rejects.toMatchObject({
      code: "preflight_failed",
      message: expect.stringContaining("read-only sandbox"),
    });
    claude.db.close();

    const profiled = summaryDocument();
    const profiledStep = profiled.steps.find((step) => step.id === "summarize");
    if (!profiledStep || profiledStep.kind !== "agent") throw new Error("Missing summarize step.");
    profiledStep.execution.profileId = "founder";
    const unsupportedProfile = open(
      databaseFile("unsupported-profile"),
      "unsupported-profile",
      profiled,
    );
    await expect(unsupportedProfile.scheduler.start(START, ACTOR)).rejects.toMatchObject({
      code: "preflight_failed",
      message: expect.stringContaining("unsupported execution profile"),
    });
    unsupportedProfile.db.close();

    const capable = summaryDocument();
    const capableStep = capable.steps.find((step) => step.id === "summarize");
    if (!capableStep || capableStep.kind !== "agent") throw new Error("Missing summarize step.");
    capableStep.execution.capabilityReferences = [{ capabilityId: "filesystem.read", version: 1 }];
    const unsupportedCapability = open(
      databaseFile("unsupported-capability"),
      "unsupported-capability",
      capable,
    );
    await expect(unsupportedCapability.scheduler.start(START, ACTOR)).rejects.toMatchObject({
      code: "preflight_failed",
      message: expect.stringContaining("unregistered capability"),
    });
    unsupportedCapability.db.close();
  });

  test("repairs a persisted receipt before expiring and cancelling its attempt after restart", async () => {
    const file = databaseFile("receipt-restart-deadline");
    const document = summaryDocument();
    const summarize = document.steps.find((step) => step.id === "summarize");
    if (!summarize || summarize.kind !== "agent") throw new Error("Missing summarize step.");
    summarize.execution.limits.timeoutMs = 25;
    let currentTime = T0;
    const requests: ResolvedWorkflowAgentEffect[] = [];
    const first = open(file, "receipt-before-crash", document, [], {
      now: () => currentTime,
      agentRequests: requests,
    });
    const started = await first.scheduler.start(START, ACTOR);
    const attempt = started.attempts[0]!;
    const request = requests[0]!;
    const receipt: WorkflowAgentExecutionRecord = {
      id: attempt.executorId!,
      effectId: attempt.effectId,
      runId: started.id,
      stepId: attempt.stepId,
      attempt: attempt.attempt,
      attemptFence: attempt.attemptFence!,
      state: "running",
      request,
      execution: request.execution,
      createdAt: T0,
      updatedAt: T0,
    };
    first.db
      .prepare(
        `UPDATE workflow_execution_attempts
         SET executor_id = NULL, attempt_fence = NULL
         WHERE run_id = ? AND step_id = ? AND attempt = ?`,
      )
      .run(started.id, attempt.stepId, attempt.attempt);
    first.db.close();

    currentTime = "2026-09-09T02:00:00.026Z";
    const cancelled: Array<{ executionId: string; attemptFence: string }> = [];
    const second = open(file, "receipt-after-crash", document, [], {
      now: () => currentTime,
      findAgentExecution: (effectId) => (effectId === receipt.effectId ? receipt : undefined),
      cancelledExecutions: cancelled,
    });
    const reconciled = await second.scheduler.reconcile(started.id);
    expect(reconciled?.status).toBe("failed");
    expect(reconciled?.attempts[0]).toMatchObject({
      executorId: receipt.id,
      attemptFence: receipt.attemptFence,
      status: "failed",
    });
    expect(cancelled).toEqual([{ executionId: receipt.id, attemptFence: receipt.attemptFence }]);
    second.db.close();
  });

  test("background wakeups dispatch due retries without unrelated activity", async () => {
    let calls = 0;
    const harness = open(
      databaseFile("retry-wakeup"),
      "retry-wakeup",
      retryingActionDocument(25),
      [],
      {
        now: () => new Date().toISOString(),
        actionBehaviors: {
          "format.formal": () => {
            calls += 1;
            return calls === 1
              ? {
                  status: "failed",
                  summary: "retry",
                  outputs: {},
                  error: "transient",
                  failure: {
                    class: "known_transient",
                    code: "provider_busy",
                    message: "Provider is temporarily busy.",
                    evidence: [],
                  },
                }
              : { status: "succeeded", summary: "done", outputs: { value: "done" } };
          },
        },
        retrySafety: { "format.formal": "automatic_safe" },
      },
    );
    harness.scheduler.startReconciliationLoop();
    try {
      const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
      const finished = await waitFor(() => {
        const run = harness.runs.getRun(started.id);
        return run?.status === "succeeded" ? run : undefined;
      });
      expect(calls).toBe(2);
      expect(finished.attempts).toHaveLength(2);
    } finally {
      harness.scheduler.stopReconciliationLoop();
      harness.db.close();
    }
  });

  test("background deadlines fail and cancel an over-time agent attempt", async () => {
    const document = summaryDocument();
    const summarize = document.steps.find((step) => step.id === "summarize");
    if (!summarize || summarize.kind !== "agent") throw new Error("Missing summarize step.");
    summarize.execution.limits.timeoutMs = 25;
    const cancelled: Array<{ executionId: string; attemptFence: string }> = [];
    const harness = open(databaseFile("deadline"), "deadline", document, [], {
      now: () => new Date().toISOString(),
      cancelledExecutions: cancelled,
    });
    harness.scheduler.startReconciliationLoop();
    try {
      const started = await harness.scheduler.start(START, ACTOR);
      const finished = await waitFor(() => {
        const run = harness.runs.getRun(started.id);
        return run?.status === "failed" ? run : undefined;
      });
      expect(finished.attempts[0]?.status).toBe("failed");
      expect(cancelled).toEqual([
        {
          executionId: started.attempts[0]!.executorId!,
          attemptFence: started.attempts[0]!.attemptFence!,
        },
      ]);
    } finally {
      harness.scheduler.stopReconciliationLoop();
      harness.db.close();
    }
  });

  test("background deadlines terminalize a run waiting on a human", async () => {
    const document: WorkflowExecutableDocument = {
      documentSchemaVersion: 1,
      title: "Run deadline",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "gate",
          title: "Gate",
          kind: "decision",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          question: "Continue?",
          inputSchema: { type: "object", additionalProperties: false },
          outcomes: [
            { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
            { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
            { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
          ],
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast", maxRunDurationMs: 25 },
    };
    const harness = open(databaseFile("run-deadline"), "run-deadline", document, [], {
      now: () => new Date().toISOString(),
    });
    harness.scheduler.startReconciliationLoop();
    try {
      const started = await harness.scheduler.start({ ...START, inputs: {} }, ACTOR);
      const finished = await waitFor(() => {
        const run = harness.runs.getRun(started.id);
        return run?.status === "failed" ? run : undefined;
      });
      expect(finished.decisions[0]?.status).toBe("cancelled");
      expect(finished.steps[0]?.status).toBe("cancelled");
    } finally {
      harness.scheduler.stopReconciliationLoop();
      harness.db.close();
    }
  });
});
