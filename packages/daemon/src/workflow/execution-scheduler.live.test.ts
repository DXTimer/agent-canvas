import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type CanvasNodeRecord,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type ProviderSessionBinding,
  type RuntimeEvent,
  type SessionRecord,
  type StartSessionResponse,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { createWorkflowActions } from "./actions";
import { createWorkflowAgentRuntime, type WorkflowAgentRuntime } from "./agent-runtime";
import { createWorkflowAgentRuntimeRecoveryCoordinator } from "./agent-runtime-recovery";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { WORKFLOW_AGENT_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowScheduler, type WorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const liveTest = process.env.AGENT_CANVAS_LIVE_WORKFLOW_EXECUTION === "1" ? test : test.skip;
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-execution-scheduler-live-"));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 80_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  const value = read();
  if (value !== undefined) return value;
  throw new Error(`Live generic workflow execution did not settle within ${timeoutMs}ms.`);
}

function acceptanceDocument(): WorkflowExecutableDocument {
  const stringSchema = { type: "string" } as const;
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Generic scheduler live acceptance",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "markdown", schema: stringSchema, required: true }],
    steps: [
      {
        id: "summarize",
        title: "Produce acceptance output",
        kind: "agent",
        objective:
          "Do not use tools or modify files. Return a successful workflow result whose outputs.markdown is exactly '# Claude scheduler accepted'.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [{ capabilityId: "workspace.execute", version: 1 }],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "workspace_write" },
          limits: { timeoutMs: 80_000 },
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
      },
    ],
    dataBindings: [
      {
        id: "summary-output",
        source: { kind: "step_output", stepId: "summarize", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

liveTest(
  "a real Claude result reconciles after its canonical event delivery is delayed",
  async () => {
    const startedAt = new Date().toISOString();
    const file = databaseFile();
    let db = new Database(file);
    initializeDaemonDatabase(db);
    migrateWorkflowRecovery0058(db);
    const now = () => new Date().toISOString();
    const definitions = createWorkflowStore({ db, now });
    const legacyActions = createWorkflowActions({
      store: definitions,
      assertLocalWritable: () => undefined,
      now,
    });
    const actor = { kind: "system" as const, id: "scheduler-live-acceptance" };
    definitions.createWorkflowDraft(
      { workflowId: "scheduler-live-acceptance", executable: acceptanceDocument(), actor },
      now(),
    );
    definitions.activateWorkflowDraft(
      {
        workflowId: "scheduler-live-acceptance",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor,
        preflightIssues: [],
      },
      now(),
    );

    const runs = createWorkflowExecutionStore({ db, now, newId: () => crypto.randomUUID() });
    const executions = createWorkflowAgentExecutionStore({ db });
    const context: FilesystemContextRecord = {
      id: "context-scheduler-live",
      hostId: "host-scheduler-live",
      path: process.cwd(),
      type: "repo_worktree",
      label: "workflow scheduler live worktree",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-sdk-scheduler-live",
      hostId: context.hostId,
      kind: "claude-code",
      transport: "claude-sdk",
      label: "Claude SDK generic scheduler acceptance",
      config: {},
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    const sessions = new Map<string, SessionRecord>();
    const events = new Map<string, RuntimeEvent[]>();
    const bindings = new Map<string, ProviderSessionBinding>();
    const asynchronousErrors: unknown[] = [];
    const delayedAssistantEvents: RuntimeEvent[] = [];
    let delayAssistantEvents = true;
    const runtimeRef: { current?: WorkflowAgentRuntime } = {};
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: (sessionId) => sessions.get(sessionId),

      updateAdapterSessionId: (sessionId, adapterSessionId) => {
        const current = sessions.get(sessionId);
        if (current) sessions.set(sessionId, { ...current, adapterSessionId, updatedAt: now() });
      },
      now,
    });
    provider.onEvent((event) => {
      if (delayAssistantEvents && event.type === "message_chunk" && event.role === "assistant") {
        delayedAssistantEvents.push(event);
        return;
      }
      events.set(event.sessionId, [...(events.get(event.sessionId) ?? []), event]);
      void runtimeRef.current?.observeRuntimeEvent(event).catch((error) => {
        asynchronousErrors.push(error);
      });
    });
    const launches = createSessionLaunchManager({
      db,
      localHostId: context.hostId,
      now,
      resolveAllocation: async ({ reservedSessionId }) => {
        const session = sessions.get(reservedSessionId);
        return session ? { verdict: "occupied", session } : { verdict: "available" };
      },
      createSession: async (request, options): Promise<StartSessionResponse> => {
        const session: SessionRecord = {
          id: options.reservedSessionId,
          hostId: context.hostId,
          contextId: context.id,
          runtimeAdapter: "claude-code",
          status: "starting",
          title: request.title ?? "Workflow scheduler live acceptance",
          prompt: request.prompt,
          launchOptions: request.launchOptions,
          createdAt: now(),
          updatedAt: now(),
        };
        sessions.set(session.id, session);
        bindings.set(session.id, provider.startSession({ session, context, request }));
        return { session, node: { id: `node-${session.id}` } as CanvasNodeRecord };
      },
      emitDelta: (delta) => {
        if (delta.kind === "session_launch") {
          void runtimeRef.current?.handleSessionLaunch(delta.operation).catch((error) => {
            asynchronousErrors.push(error);
          });
        }
      },
    });

    const schedulerRef: { current?: WorkflowScheduler } = {};
    runtimeRef.current = createWorkflowAgentRuntime({
      store: definitions,
      executions,
      actions: legacyActions,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      localHostId: context.hostId,
      getContext: () => context,
      getProviderInstance: () => instance,
      enqueueSessionLaunch: (key, request, expectation) =>
        launches.enqueuePinned(key, request, expectation),
      findSessionLaunch: (key) =>
        launches.list().find((operation) => operation.idempotencyKey === key),
      retrySessionLaunch: (launchId) => launches.retry(launchId),
      getSession: (sessionId) => sessions.get(sessionId),
      listRuntimeEvents: (sessionId) => events.get(sessionId) ?? [],
      reportOutcome: async (outcome) => {
        await schedulerRef.current!.reportAgentOutcome(outcome);
      },
      validateResult: (result, contract) => {
        const errors = contract.outputSchema
          ? validateWorkflowJsonValue(contract.outputSchema, result.outputs, "outputs").map(
              (issue) => issue.message,
            )
          : [];
        return errors.length ? { valid: false, errors } : { valid: true };
      },
      now,
    });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: [],
      resolveAgentExecution: async ({ request, step }) => ({
        hostId: context.hostId,
        contextId: context.id,
        runtimeAdapter: "claude-code",
        providerInstanceId: instance.id,
        providerTransport: instance.transport,
        providerConfigDigest: createHash("sha256")
          .update(canonicalWorkflowJson(instance.config))
          .digest("hex"),
        runtimeMode: request.execution.runtimeMode,
        profileId: step.execution.profileId,
        capabilityReferences: step.execution.capabilityReferences,
        capabilities: step.execution.capabilityReferences.map((reference) => {
          const definition = WORKFLOW_AGENT_CAPABILITIES.find(
            (candidate) =>
              candidate.capabilityId === reference.capabilityId &&
              candidate.version === reference.version,
          );
          if (!definition) throw new Error("Live workflow capability is unavailable.");
          return { ...definition, digest: workflowCapabilityDigest(definition) };
        }),
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        authority: step.execution.authority,
        limits: step.execution.limits,
      }),
      dispatchAgent: (request) => runtimeRef.current!.dispatchResolvedAgentEffect(request),
      findAgentExecution: (effectId) =>
        runtimeRef.current!.listExecutions().find((execution) => execution.effectId === effectId),
      cancelAgentExecution: (executionId, attemptFence) =>
        runtimeRef.current!.cancelExecution(executionId, attemptFence),
      now,
      newId: () => crypto.randomUUID(),
      ownerId: "scheduler-live",
    });
    schedulerRef.current = scheduler;

    let linkedSessionId: string | undefined;
    try {
      const started = await scheduler.start(
        {
          workflowId: "scheduler-live-acceptance",
          inputs: {},
          execution: {
            contextId: context.id,
            providerInstanceId: instance.id,
            runtimeMode: "approval-required",
          },
        },
        actor,
      );
      const unknownExecution = await waitFor(() =>
        executions
          .list(started.id)
          .find((execution) =>
            ["unknown_completion", "reported", "succeeded", "failed", "cancelled"].includes(
              execution.state,
            ),
          ),
      );
      expect({
        state: unknownExecution.state,
        error: unknownExecution.error,
        delayedAssistantEvents: delayedAssistantEvents.length,
      }).toMatchObject({ state: "unknown_completion" });
      const paused = await scheduler.reconcile(started.id);
      expect(paused?.status).toBe("waiting_human");
      expect(delayedAssistantEvents.length).toBeGreaterThan(0);
      const delayedEventSequence = delayedAssistantEvents.map((event, index) => ({
        index,
        type: event.type,
        timestamp: event.timestamp,
        digest: createHash("sha256").update(canonicalWorkflowJson(event)).digest("hex"),
      }));
      delayAssistantEvents = false;
      for (const event of delayedAssistantEvents) {
        events.set(event.sessionId, [...(events.get(event.sessionId) ?? []), event]);
        await runtimeRef.current!.observeRuntimeEvent(event);
      }
      const retainedExecution = executions.get(unknownExecution.id)!;
      expect(retainedExecution.state).toBe("unknown_completion");
      expect(retainedExecution.result?.status).toBe("succeeded");
      const pausedAttempt = paused!.attempts[0]!;
      const target = {
        runId: paused!.id,
        stepId: pausedAttempt.stepId,
        attempt: pausedAttempt.attempt,
        attemptFence: pausedAttempt.attemptFence!,
        effectId: pausedAttempt.effectId,
        idempotencyKey: `live-reconcile:${pausedAttempt.id}`,
        actor,
        reason: "Reconcile the late canonical Claude result.",
        at: now(),
      };
      const coordinator = createWorkflowAgentRuntimeRecoveryCoordinator({
        executions: { findByEffect: executions.getByEffect },
        now,
      });
      const sourceOwned = await coordinator.reconcile!({
        runId: target.runId,
        stepId: target.stepId,
        attempt: target.attempt,
        attemptFence: target.attemptFence,
        effectId: target.effectId,
        idempotencyKey: target.idempotencyKey,
      });
      const applied = runs.applyReconciliation({ target, ...sourceOwned });
      const completed = applied.run;
      const attempt = completed.attempts[0]!;
      const execution = executions.get(attempt.executorId!);
      linkedSessionId = execution?.sessionId;
      expect(completed.outputs.markdown).toBe("# Claude scheduler accepted");
      expect(attempt.status).toBe("unknown_completion");
      expect(linkedSessionId).toBeTruthy();
      expect(applied.event.outcome).toBe("confirmed_succeeded");
      expect(applied.event.receipt?.reference).toBe(execution?.id);
      expect(executions.list(completed.id)).toHaveLength(1);
      expect(launches.list()).toHaveLength(1);
      expect(completed.evidence).toHaveLength(2);
      expect(completed.artifacts.some((artifact) => artifact.kind === "markdown")).toBe(true);
      expect(asynchronousErrors).toEqual([]);

      const evidencePath = process.env.AGENT_CANVAS_WORKFLOW_EXECUTION_EVIDENCE_PATH;
      if (evidencePath) {
        writeFileSync(
          evidencePath,
          `${JSON.stringify(
            {
              schemaVersion: 1,
              acceptance: "workflow-recovery-live",
              harness: "claude-sdk",
              gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              startedAt,
              completedAt: now(),
              workflowId: completed.workflowId,
              workflowVersion: completed.workflowVersion,
              workflowDigest: completed.workflowDigest,
              runId: completed.id,
              executionId: execution?.id,
              sessionId: linkedSessionId,
              attemptFence: attempt.attemptFence,
              provider: { id: instance.id, kind: instance.kind, transport: instance.transport },
              resolvedExecution: attempt.execution,
              assertions: {
                activatedVersionPinned: true,
                realProviderSession: true,
                deliveryFaultInjectedBeforePersistence: true,
                sourceProducedUnknownCompletion: true,
                lateCanonicalResultRetained: true,
                explicitFencedReconciliationApplied: true,
                noSecondLaunch: true,
                structuredEvidenceRetained: true,
                markdownArtifactRetained: true,
              },
              delayedEventSequence,
              recoveryEvent: applied.event,
              artifact: completed.artifacts.find((artifact) => artifact.kind === "markdown"),
            },
            null,
            2,
          )}\n`,
        );
      }

      for (const binding of bindings.values()) await provider.stopSession(binding);
      bindings.clear();
      db.close();
      db = new Database(file);
      initializeDaemonDatabase(db);
      const reopened = createWorkflowExecutionStore({
        db,
        now,
        newId: () => crypto.randomUUID(),
      }).getRun(completed.id);
      expect(reopened?.status).toBe("succeeded");
      expect(reopened?.attempts[0]?.attemptFence).toBe(attempt.attemptFence);
      expect(reopened?.attempts[0]?.executorId).toBe(execution?.id);
      console.info(
        `[workflow execution live] harness=claude-sdk run=${completed.id} execution=${execution?.id} session=${linkedSessionId} fence=${attempt.attemptFence} persisted=true`,
      );
    } finally {
      for (const binding of bindings.values()) await provider.stopSession(binding);
      db.close();
    }
  },
  90_000,
);
