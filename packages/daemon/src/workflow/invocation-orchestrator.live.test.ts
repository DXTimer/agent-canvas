import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  buildWorkflowControlClosureSnapshot,
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  workflowExecutableDigest,
  type CanvasNodeRecord,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type ProviderSessionBinding,
  type RuntimeEvent,
  type SessionRecord,
  type StartSessionResponse,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { createWorkflowActions } from "./actions";
import { createWorkflowAgentRuntime, type WorkflowAgentRuntime } from "./agent-runtime";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { WORKFLOW_AGENT_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import { createWorkflowExecutionStore } from "./execution-store";
import {
  buildWorkflowInvocationPreparedSnapshot,
  workflowInvocationFrozenResolutionDigest,
} from "./invocation-prepared-builder";
import {
  buildWorkflowInvocationRootResolutionPack,
  createWorkflowInvocationOrchestrator,
  workflowInvocationResolutionEntry,
} from "./invocation-orchestrator";
import { createWorkflowInvocationStore } from "./invocation-store";
import { createWorkflowScheduler, type WorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const live = process.env.AGENT_CANVAS_LIVE_WORKFLOW_INVOCATION === "1" ? test : test.skip;
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-invocation-live-"));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  const value = await read();
  if (value !== undefined) return value;
  throw new Error(`Live invocation did not settle within ${timeoutMs}ms.`);
}

function childDocument(): WorkflowExecutableDocument {
  const stringSchema = { type: "string" } as const;
  return {
    documentSchemaVersion: 2,
    title: "Provider-backed invoked child",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "markdown", schema: stringSchema, required: true }],
    steps: [
      {
        id: "provider-child",
        title: "Produce child output",
        kind: "agent",
        objective:
          "Do not use tools or modify files. Return a successful workflow result whose outputs.markdown is exactly '# Invoked Claude child accepted'.",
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
        id: "child-output",
        source: { kind: "step_output", stepId: "provider-child", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function rootDocument(child: WorkflowExecutionVersionSnapshot): WorkflowExecutableDocument {
  const stringSchema = { type: "string" } as const;
  return {
    documentSchemaVersion: 3,
    title: "Provider-backed invocation root",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "markdown", schema: stringSchema, required: true }],
    steps: [
      {
        id: "invoke-provider-child",
        title: "Invoke provider child",
        kind: "invoke",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
        target: {
          workflowId: child.workflowId,
          version: child.version,
          digest: child.digest,
        },
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [{ workflowOutputId: "markdown", stepOutputId: "markdown" }],
      },
    ],
    dataBindings: [
      {
        id: "root-output",
        source: {
          kind: "step_output",
          stepId: "invoke-provider-child",
          outputId: "markdown",
        },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  } as unknown as WorkflowExecutableDocument;
}

function snapshot(workflowId: string, executable: WorkflowExecutableDocument) {
  const digest = workflowExecutableDigest(executable);
  return {
    workflowId,
    version: 1,
    digest,
    sourceDraftRevision: 0,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  } satisfies WorkflowExecutionVersionSnapshot;
}

function activated(
  version: WorkflowExecutionVersionSnapshot,
  actor: WorkflowActor,
): WorkflowVersion {
  return { ...version, activatedBy: actor, activatedAt: new Date().toISOString() };
}

live(
  "a real provider child completes, restart-deduplicates, and cancels through an invoked root",
  async () => {
    const evidencePath = process.env.AGENT_CANVAS_WORKFLOW_INVOCATION_EVIDENCE_PATH?.trim();
    if (!evidencePath || !isAbsolute(evidencePath)) {
      throw new Error(
        "AGENT_CANVAS_WORKFLOW_INVOCATION_EVIDENCE_PATH must be an explicit absolute path.",
      );
    }
    const evidenceDatabasePath = `${evidencePath}.sqlite`;
    mkdirSync(dirname(evidencePath), { recursive: true });
    const file = databaseFile();
    let db = new Database(file);
    let databaseClosed = false;
    initializeDaemonDatabase(db);
    migrateWorkflowRecovery0058(db);
    const now = () => new Date().toISOString();
    const actor: WorkflowActor = { kind: "system", id: "invocation-live-acceptance" };
    const context: FilesystemContextRecord = {
      id: "context-invocation-live",
      hostId: "host-invocation-live",
      path: process.cwd(),
      type: "repo_worktree",
      label: "workflow invocation live worktree",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-sdk-invocation-live",
      hostId: context.hostId,
      kind: "claude-code",
      transport: "claude-sdk",
      label: "Claude SDK invocation acceptance",
      config: {},
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    const sessions = new Map<string, SessionRecord>();
    const events = new Map<string, RuntimeEvent[]>();
    const bindings = new Map<string, ProviderSessionBinding>();
    const asynchronousErrors: unknown[] = [];
    const providerCancellationRequests: string[] = [];
    const runtimeRef: { current?: WorkflowAgentRuntime } = {};
    const schedulerRef: { current?: WorkflowScheduler } = {};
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
      events.set(event.sessionId, [...(events.get(event.sessionId) ?? []), event]);
      void runtimeRef.current?.observeRuntimeEvent(event).catch((error) => {
        asynchronousErrors.push(error);
      });
    });
    const definitions = createWorkflowStore({ db, now });
    const actions = createWorkflowActions({
      store: definitions,
      assertLocalWritable: () => undefined,
      now,
    });
    const runs = createWorkflowExecutionStore({ db, now, newId: () => crypto.randomUUID() });
    const executions = createWorkflowAgentExecutionStore({ db });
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
          title: request.title ?? "Workflow invocation live acceptance",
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
    runtimeRef.current = createWorkflowAgentRuntime({
      store: definitions,
      executions,
      actions,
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
      cancelSessionLaunch: (id) => launches.cancel(id),
      stopSession: (sessionId) => {
        const binding = bindings.get(sessionId);
        if (binding) {
          providerCancellationRequests.push(sessionId);
          void provider.stopSession(binding);
        }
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
      ownerId: "invocation-live-scheduler",
    });
    schedulerRef.current = scheduler;
    const invocations = createWorkflowInvocationStore({
      db,
      newFence: () => crypto.randomUUID(),
      now,
    });
    const orchestrator = createWorkflowInvocationOrchestrator({
      invocations,
      runs,
      scheduler,
      now,
      ownerId: "invocation-live-worker",
    });
    const child = snapshot("invocation-live-child", childDocument());
    const root = snapshot("invocation-live-root", rootDocument(child));
    const closureResult = buildWorkflowControlClosureSnapshot({
      root: activated(root, actor),
      catalog: { versions: [activated(child, actor)], eventContracts: [], integrations: [] },
    });
    expect(closureResult.issues).toEqual([]);
    const closure = closureResult.snapshot!;
    const childRequest: StartWorkflowExecutionRequest = {
      workflowId: child.workflowId,
      version: child.version,
      inputs: {},
      execution: {
        contextId: context.id,
        providerInstanceId: instance.id,
        runtimeMode: "approval-required",
      },
    };
    const childPrepared = await scheduler.prepareSnapshot(childRequest, child);
    const rootEntry = workflowInvocationResolutionEntry({
      reference: closure.root,
      version: root,
      resolvedExecutions: {},
      resolvedActions: {},
    });
    const childEntry = workflowInvocationResolutionEntry({
      reference: { workflowId: child.workflowId, version: child.version, digest: child.digest },
      version: child,
      resolvedExecutions: childPrepared.resolvedExecutions,
      resolvedActions: childPrepared.resolvedActions,
    });
    const resolution = buildWorkflowInvocationRootResolutionPack({
      execution: childRequest.execution,
      runPurpose: "manual",
      versions: [rootEntry, childEntry],
    });
    const rootRequest: StartWorkflowExecutionRequest = {
      workflowId: root.workflowId,
      version: root.version,
      inputs: {},
      execution: childRequest.execution,
    };
    const frozenRoot = {
      versionDigest: rootEntry.versionDigest,
      execution: childRequest.execution,
      runPurpose: "manual" as const,
      resolvedExecutions: {},
      resolvedActions: {},
    };
    const rootPrepared = buildWorkflowInvocationPreparedSnapshot({
      request: rootRequest,
      version: root,
      frozen: {
        ...frozenRoot,
        digest: workflowInvocationFrozenResolutionDigest(frozenRoot),
      },
    });

    try {
      await orchestrator.startRoot({
        runId: "provider-root",
        request: rootRequest,
        actor,
        version: root,
        prepared: rootPrepared,
        closure,
        resolution,
      });
      await orchestrator.reconcile("provider-root");
      const completed = await waitFor(async () => {
        const run = await orchestrator.reconcile("provider-root");
        return run.status === "succeeded" ? run : undefined;
      });
      const providerReservation = invocations.list("provider-root")[0]!;
      const providerChildRun = runs.getRun(providerReservation.childRunId!)!;
      const providerAgentExecution = executions.list(providerChildRun.id)[0]!;
      const providerAttempt = providerChildRun.attempts[0]!;
      const rawModelReports = [
        ...new Set(
          [...events.values()]
            .flat()
            .filter((event): event is RuntimeEvent & { type: "usage" } => event.type === "usage")
            .map((event) => event.usage.model)
            .filter((model): model is string => Boolean(model)),
        ),
      ];
      const actualModels = [
        ...new Set(
          rawModelReports
            .map((model) => model.replace(/\[[0-9;]*m\]?/gu, "").trim())
            .filter((model) => model.length > 0),
        ),
      ];
      expect(completed.outputs.markdown).toBe("# Invoked Claude child accepted");
      expect(providerReservation.status).toBe("succeeded");
      expect(runs.listRuns()).toHaveLength(2);
      expect(executions.list()).toHaveLength(1);
      expect(actualModels.length).toBeGreaterThan(0);
      expect(asynchronousErrors).toEqual([]);

      await orchestrator.startRoot({
        runId: "provider-root",
        request: rootRequest,
        actor,
        version: root,
        prepared: rootPrepared,
        closure,
        resolution,
      });
      expect(invocations.list("provider-root")).toHaveLength(1);
      expect(runs.listRuns()).toHaveLength(2);
      expect(executions.list()).toHaveLength(1);

      await orchestrator.startRoot({
        runId: "cancel-root",
        request: rootRequest,
        actor,
        version: root,
        prepared: rootPrepared,
        closure,
        resolution,
      });
      await orchestrator.reconcile("cancel-root");
      const cancelReservation = invocations.list("cancel-root")[0]!;
      const cancelChildRunId = cancelReservation.childRunId!;
      const cancelAgentExecution = executions.list(cancelChildRunId)[0]!;
      expect(["launching", "running", "awaiting_result"]).toContain(cancelAgentExecution.state);
      let dbFirstCancellationObserved = true;
      const cleanupSnapshots: Array<{
        runId: string;
        rootStatus?: string;
        childStatus?: string;
        reservationStatus?: string;
      }> = [];
      const checkingScheduler: WorkflowScheduler = {
        ...scheduler,
        cancel: async (runId, reason, cancellingActor) => {
          const snapshot = {
            runId,
            rootStatus: runs.getRun("cancel-root")?.status,
            childStatus: runs.getRun(cancelChildRunId)?.status,
            reservationStatus: invocations.get(cancelReservation.id)?.status,
          };
          cleanupSnapshots.push(snapshot);
          dbFirstCancellationObserved &&=
            snapshot.rootStatus === "cancelled" &&
            snapshot.childStatus === "cancelled" &&
            snapshot.reservationStatus === "cancelled";
          return scheduler.cancel(runId, reason, cancellingActor);
        },
      };
      const cancellingOrchestrator = createWorkflowInvocationOrchestrator({
        invocations,
        runs,
        scheduler: checkingScheduler,
        now,
        ownerId: "invocation-live-cancelling-worker",
      });
      await cancellingOrchestrator.cancelTree({
        runId: "cancel-root",
        reason: "provider-backed cancellation acceptance",
        actor,
      });
      expect(runs.getRun("cancel-root")?.status).toBe("cancelled");
      expect(runs.getRun(cancelChildRunId)?.status).toBe("cancelled");
      expect(invocations.get(cancelReservation.id)?.status).toBe("cancelled");
      const cancelledRuntimeExecutionState = executions.get(cancelAgentExecution.id)?.state;
      expect(cancelledRuntimeExecutionState).toBe("cancelled");
      expect(dbFirstCancellationObserved).toBe(true);
      expect(providerCancellationRequests).toHaveLength(1);

      const cancelledProviderSessionId = providerCancellationRequests[0]!;
      const cancellationSession = sessions.get(cancelledProviderSessionId);
      const providerCancellation = {
        requestedSessionId: cancelledProviderSessionId,
        adapterStopReturned: true,
        providerTerminationConfirmationObservable: false,
        providerTerminationConfirmed: false,
        lastObservedSessionStatus: cancellationSession?.status,
      };
      for (const binding of bindings.values()) await provider.stopSession(binding);
      bindings.clear();
      db.close();
      databaseClosed = true;
      db = new Database(file);
      databaseClosed = false;
      initializeDaemonDatabase(db);
      const reopenedDefinitions = createWorkflowStore({ db, now });
      const reopenedRuns = createWorkflowExecutionStore({
        db,
        now,
        newId: () => crypto.randomUUID(),
      });
      const reopenedScheduler = createWorkflowScheduler({
        definitions: reopenedDefinitions,
        runs: reopenedRuns,
        outbox: reopenedDefinitions,
        actions: [],
        installedActionCapabilities: [],
        resolveAgentExecution: async () => {
          throw new Error("restart must not resolve another child");
        },
        dispatchAgent: async () => {
          throw new Error("restart must not dispatch another child");
        },
        now,
        newId: () => crypto.randomUUID(),
        ownerId: "invocation-restart-scheduler",
      });
      const reopenedInvocations = createWorkflowInvocationStore({
        db,
        newFence: () => crypto.randomUUID(),
        now,
      });
      const reopened = createWorkflowInvocationOrchestrator({
        invocations: reopenedInvocations,
        runs: reopenedRuns,
        scheduler: reopenedScheduler,
        now,
        ownerId: "invocation-restart-worker",
      });
      expect((await reopened.reconcile("provider-root")).status).toBe("succeeded");
      expect(reopenedRuns.listRuns()).toHaveLength(4);
      expect(reopenedInvocations.list("provider-root")).toHaveLength(1);
      expect(reopenedInvocations.list("provider-root")[0]?.childRunId).toBe(providerChildRun.id);
      const evidence = {
        schemaVersion: 1,
        source: {
          sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
          test: "packages/daemon/src/workflow/invocation-orchestrator.live.test.ts",
        },
        provider: {
          instanceId: instance.id,
          kind: instance.kind,
          transport: instance.transport,
          runtimeAdapter: providerAgentExecution.execution.runtimeAdapter,
          actualModels,
          rawModelReports,
          providerConfigDigest: providerAgentExecution.execution.providerConfigDigest,
        },
        authority: {
          rootWorkflowDigest: root.digest,
          childWorkflowDigest: child.digest,
          closureDigest: `sha256:${createHash("sha256").update(canonicalWorkflowJson(closure)).digest("hex")}`,
          resolutionDigest: `sha256:${createHash("sha256").update(canonicalWorkflowJson(resolution)).digest("hex")}`,
          frozenChildResolutionDigest: providerReservation.childResolutionDigest,
        },
        completedTree: {
          rootRunId: completed.id,
          childRunId: providerChildRun.id,
          reservationId: providerReservation.id,
          reservationDigest: providerReservation.reservationDigest,
          attemptId: providerAttempt.id,
          attemptFence: providerAttempt.attemptFence,
          effectId: providerAttempt.effectId,
          executorId: providerAttempt.executorId,
          executionId: providerAgentExecution.id,
          sessionId: providerAgentExecution.sessionId,
          resultDigest: providerAgentExecution.resultDigest,
          output: completed.outputs,
        },
        restart: {
          rootRunCount: reopenedRuns.listRuns().filter((run) => run.id === "provider-root").length,
          childReservationCount: reopenedInvocations.list("provider-root").length,
          childRunIdStable: true,
          totalPersistedRunsAcrossCompletedAndCancelledTrees: reopenedRuns.listRuns().length,
        },
        cancellation: {
          rootRunId: "cancel-root",
          childRunId: cancelChildRunId,
          reservationId: cancelReservation.id,
          executionId: cancelAgentExecution.id,
          attemptFence: cancelAgentExecution.attemptFence,
          dbFirstCancellationObserved,
          cleanupSnapshots,
          runtimeExecutionState: cancelledRuntimeExecutionState,
          provider: providerCancellation,
        },
        persistence: { reopenedSuccessfully: true, databasePath: evidenceDatabasePath },
      };
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
      databaseClosed = true;
      copyFileSync(file, evidenceDatabasePath);
      chmodSync(evidenceDatabasePath, 0o600);
      writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
      chmodSync(evidencePath, 0o600);
      console.info(
        `[workflow invocation live] evidence=${evidencePath} database=${evidenceDatabasePath}`,
      );
    } finally {
      for (const binding of bindings.values()) await provider.stopSession(binding);
      if (!databaseClosed) db.close();
    }
  },
  120_000,
);
