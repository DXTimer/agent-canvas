import {
  canonicalWorkflowJson,
  isValidTransportForKind,
  runtimeModesForTransport,
  WORKFLOW_EXECUTION_RUN_STATUSES,
  type CreateWorkflowExecutionProfileRequest,
  type ProviderInstanceRecord,
  type RecoverWorkflowExecutionRequest,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutionDependencyReference,
  type WorkflowExecutionRecoveryReceipt,
  type WorkflowExecutionRunStatus,
} from "@agent-canvas/shared";
import { createHash } from "node:crypto";
import { httpError } from "../http";
import type { WorkflowAgentExecutionStore } from "./agent-runtime-store";
import {
  WorkflowExecutionStoreError,
  type WorkflowExecutionReconciliationResult,
  type WorkflowExecutionStore,
} from "./execution-store";
import { WorkflowSchedulerError, type WorkflowScheduler } from "./scheduler";
import {
  WorkflowExecutionProfileStoreError,
  type WorkflowExecutionProfileStore,
} from "./execution-profile-store";
import type { WorkflowInvocationExecutionController } from "./invocation-execution-controller";

const STORE_ERROR_STATUS: Record<WorkflowExecutionStoreError["code"], number> = {
  run_exists: 409,
  run_unknown: 404,
  run_terminal: 409,
  decision_unknown: 404,
  decision_resolved: 409,
  decision_invalid: 422,
  outcome_invalid: 422,
  outcome_conflict: 409,
  recovery_invalid: 422,
  recovery_conflict: 409,
  recovery_unsupported: 409,
};

const SCHEDULER_ERROR_STATUS: Record<WorkflowSchedulerError["code"], number> = {
  workflow_unknown: 404,
  version_unknown: 404,
  version_invalid: 409,
  preflight_failed: 422,
};

async function translated<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WorkflowExecutionStoreError) {
      throw httpError(STORE_ERROR_STATUS[error.code], error.message);
    }
    if (error instanceof WorkflowSchedulerError) {
      throw httpError(SCHEDULER_ERROR_STATUS[error.code], error.message);
    }
    throw error;
  }
}

/**
 * Trusted server-side boundary. Implementations must use the supplied idempotency key at the
 * provider/catalog boundary and return references only; credential payloads are forbidden.
 */
export type WorkflowExecutionRecoveryCoordinator = {
  recheckDependency?(input: {
    runId: string;
    stepId: string;
    attempt: number;
    dependency: WorkflowExecutionDependencyReference;
    idempotencyKey: string;
  }): Promise<{ satisfied: boolean; receipt: WorkflowExecutionRecoveryReceipt }>;
  reconcile?(input: {
    runId: string;
    stepId: string;
    attempt: number;
    attemptFence: string;
    effectId: string;
    idempotencyKey: string;
  }): Promise<{
    reconciler: { id: string; version: number };
    receipt: WorkflowExecutionRecoveryReceipt;
    resolution: WorkflowExecutionReconciliationResult;
  }>;
};

export function createWorkflowExecutionActions({
  store,
  scheduler,
  agentExecutions,
  profiles,
  getProviderInstance,
  assertLocalWritable,
  recovery,
  invocations,
  now = () => new Date().toISOString(),
}: {
  store: WorkflowExecutionStore;
  scheduler: WorkflowScheduler;
  agentExecutions: Pick<WorkflowAgentExecutionStore, "list">;
  profiles: WorkflowExecutionProfileStore;
  getProviderInstance: (id: string) => ProviderInstanceRecord | undefined;
  assertLocalWritable: (action: string) => void;
  recovery?: WorkflowExecutionRecoveryCoordinator;
  invocations?: WorkflowInvocationExecutionController;
  now?: () => string;
}) {
  const executorSessions = (runIds: readonly string[]) => {
    const allowedRuns = new Set(invocations?.treeRunIdsFor(runIds) ?? runIds);
    return agentExecutions
      .list()
      .filter((execution) => allowedRuns.has(execution.runId) && execution.sessionId)
      .map((execution) => ({ executorId: execution.id, sessionId: execution.sessionId! }));
  };

  const projectRun = (run: NonNullable<ReturnType<WorkflowExecutionStore["getRun"]>>) =>
    invocations?.projectRun(run) ?? run;

  const refreshedProjectedRun = (
    runId: string,
    fallback: NonNullable<ReturnType<WorkflowExecutionStore["getRun"]>>,
  ) => projectRun(store.getRun(runId) ?? fallback);

  const reconcileInvocationOwner = async (runId: string) => {
    await invocations?.reconcileOwned(runId);
  };

  const createProfile = (request: CreateWorkflowExecutionProfileRequest, actor: WorkflowActor) => {
    assertLocalWritable("Create workflow execution profile");
    const provider = getProviderInstance(request.providerInstanceId);
    if (!provider || !provider.enabled) {
      throw httpError(
        422,
        `Enabled workflow provider ${request.providerInstanceId} is unavailable.`,
      );
    }
    if (
      provider.kind !== request.runtimeAdapter ||
      !isValidTransportForKind(provider.kind, provider.transport) ||
      !runtimeModesForTransport(provider.transport).includes(request.runtimeMode)
    ) {
      throw httpError(422, `Provider ${provider.id} cannot enforce the selected workflow runtime.`);
    }
    try {
      return {
        profile: profiles.create({
          ...request,
          providerTransport: provider.transport,
          providerConfigDigest: createHash("sha256")
            .update(canonicalWorkflowJson(provider.config))
            .digest("hex"),
          actor,
        }),
      };
    } catch (error) {
      if (error instanceof WorkflowExecutionProfileStoreError) {
        throw httpError(error.code === "immutable" ? 409 : 400, error.message);
      }
      throw error;
    }
  };

  const getRun = (runId: string) => {
    const run = store.getRun(runId);
    if (!run) throw httpError(404, `Unknown workflow run: ${runId}`);
    return { run: projectRun(run), executorSessions: executorSessions([run.id]) };
  };

  const listRuns = (query: { workflowId?: string; status?: string }) => {
    let status: WorkflowExecutionRunStatus | undefined;
    if (query.status) {
      if (!WORKFLOW_EXECUTION_RUN_STATUSES.includes(query.status as WorkflowExecutionRunStatus)) {
        throw httpError(
          400,
          `status must be one of: ${WORKFLOW_EXECUTION_RUN_STATUSES.join(", ")}.`,
        );
      }
      status = query.status as WorkflowExecutionRunStatus;
    }
    const persistedRuns = store.listRuns({ workflowId: query.workflowId, status });
    return {
      runs: invocations?.projectRuns(persistedRuns) ?? persistedRuns,
      executorSessions: executorSessions(persistedRuns.map((run) => run.id)),
    };
  };

  const latestRuns = () => ({
    runs: store.latestRunIds().flatMap((runId) => {
      const run = store.getRun(runId);
      if (!run) return [];
      const projected = projectRun(run);
      return [
        {
          workflowId: projected.workflowId,
          runId: projected.id,
          status: projected.status,
          createdAt: projected.createdAt,
        },
      ];
    }),
  });

  const startRun = (request: StartWorkflowExecutionRequest, actor: WorkflowActor) => {
    assertLocalWritable("Start standalone workflow run");
    return translated(async () => {
      const run =
        (await invocations?.startIfInvocation(request, actor)) ??
        (await scheduler.start(request, actor));
      return { run: projectRun(run), executorSessions: executorSessions([run.id]) };
    });
  };

  const respondDecision = (
    runId: string,
    decisionId: string,
    input: { outcomeId: string; response: Record<string, unknown>; reason?: string },
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Respond to standalone workflow decision");
    return translated(async () => {
      const run = await scheduler.respondDecision({ runId, decisionId, ...input, actor });
      await reconcileInvocationOwner(runId);
      return {
        run: refreshedProjectedRun(runId, run),
        executorSessions: executorSessions([runId]),
      };
    });
  };

  const cancelRun = (runId: string, reason: string, actor: WorkflowActor) => {
    assertLocalWritable("Cancel standalone workflow run");
    return translated(async () => {
      const invocationRun = await invocations?.cancelIfInvocation(runId, reason, actor);
      if (invocationRun) {
        await reconcileInvocationOwner(runId);
        return {
          run: refreshedProjectedRun(runId, invocationRun),
          executorSessions: executorSessions([runId]),
        };
      }
      const run = await scheduler.cancel(runId, reason, actor);
      return { run, executorSessions: executorSessions([runId]) };
    });
  };

  const recoverStep = (
    runId: string,
    stepId: string,
    request: RecoverWorkflowExecutionRequest,
    actor: WorkflowActor,
  ) => {
    assertLocalWritable("Recover standalone workflow step");
    return translated(async () => {
      const target = {
        runId,
        stepId,
        attempt: request.attempt,
        attemptFence: request.attemptFence,
        effectId: request.effectId,
        idempotencyKey: request.idempotencyKey,
        actor,
        reason: request.reason,
        at: now(),
      };
      const duplicate = store.getRecoveryApplication(request.action, target);
      if (duplicate) {
        await reconcileInvocationOwner(runId);
        return {
          ...duplicate,
          run: refreshedProjectedRun(runId, duplicate.run),
          executorSessions: executorSessions([runId]),
        };
      }
      const inspected = store.inspectRecoveryTarget(target);
      if (request.action === "fail") {
        const applied = store.failPausedAttempt(target);
        await reconcileInvocationOwner(runId);
        return {
          ...applied,
          run: refreshedProjectedRun(runId, applied.run),
          executorSessions: executorSessions([runId]),
        };
      }
      if (request.action === "retry") {
        const attempt = inspected.attempt;
        const dependency = attempt?.failure?.dependency;
        let receipt: WorkflowExecutionRecoveryReceipt | undefined;
        if (
          attempt?.failure?.class === "missing_dependency" ||
          attempt?.failure?.class === "missing_credential"
        ) {
          if (!dependency || !recovery?.recheckDependency) {
            throw new WorkflowExecutionStoreError(
              "recovery_unsupported",
              "No trusted dependency recheck is available for this paused attempt.",
            );
          }
          const checked = await recovery.recheckDependency({
            runId,
            stepId,
            attempt: request.attempt,
            dependency,
            idempotencyKey: request.idempotencyKey,
          });
          if (!checked.satisfied) {
            throw new WorkflowExecutionStoreError(
              "recovery_invalid",
              "The frozen dependency is still unavailable.",
            );
          }
          receipt = checked.receipt;
        }
        const applied = store.retryPausedAttempt(target, receipt);
        const run = (await scheduler.reconcile(runId)) ?? applied.run;
        await reconcileInvocationOwner(runId);
        return {
          ...applied,
          run: refreshedProjectedRun(runId, run),
          executorSessions: executorSessions([runId]),
        };
      }
      if (!recovery?.reconcile) {
        throw new WorkflowExecutionStoreError(
          "recovery_unsupported",
          "No trusted reconciler registry is available.",
        );
      }
      const reconciled = await recovery.reconcile({
        runId,
        stepId,
        attempt: request.attempt,
        attemptFence: request.attemptFence,
        effectId: request.effectId,
        idempotencyKey: request.idempotencyKey,
      });
      const applied = store.applyReconciliation({
        target,
        ...reconciled,
      });
      const run = (await scheduler.reconcile(runId)) ?? applied.run;
      await reconcileInvocationOwner(runId);
      return {
        ...applied,
        run: refreshedProjectedRun(runId, run),
        executorSessions: executorSessions([runId]),
      };
    });
  };

  return {
    listProfiles: () => ({ profiles: profiles.list() }),
    createProfile,
    listRuns,
    latestRuns,
    getRun,
    startRun,
    cancelRun,
    recoverStep,
    respondDecision,
    listAttempts: (runId: string) => ({ attempts: getRun(runId).run.attempts }),
    listDecisions: (runId: string) => ({ decisions: getRun(runId).run.decisions }),
    listEvidence: (runId: string) => ({ evidence: getRun(runId).run.evidence }),
    listArtifacts: (runId: string) => ({ artifacts: getRun(runId).run.artifacts }),
    listRecoveryEvents: (runId: string) => ({ events: store.listRecoveryEvents(runId) }),
  };
}

export type WorkflowExecutionActions = ReturnType<typeof createWorkflowExecutionActions>;
