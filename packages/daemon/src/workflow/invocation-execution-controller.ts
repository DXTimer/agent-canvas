import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutionControlProjection,
  type WorkflowExecutionInvocation,
  type WorkflowExecutionRun,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import type { WorkflowStore } from "./store";
import type { WorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import {
  workflowInvocationChildProvenance,
  workflowInvocationChildRunId,
  type WorkflowInvocationReservation,
  type WorkflowInvocationStore,
} from "./invocation-store";
import {
  inspectWorkflowInvocationStoredAuthority,
  type WorkflowInvocationOrchestrator,
} from "./invocation-orchestrator";
import type { WorkflowExecutionStore } from "./execution-store";

type WorkflowInvocationDefinitions = Pick<WorkflowStore, "getWorkflow" | "getWorkflowVersion">;

export class WorkflowInvocationExecutionControllerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInvocationExecutionControllerError";
  }
}

function exactDigest(json: string): string {
  return `sha256:${createHash("sha256").update(json).digest("hex")}`;
}

function validateChildIdentity(
  reservation: WorkflowInvocationReservation,
  child: WorkflowExecutionRun,
): void {
  const exactResolution = canonicalWorkflowJson({
    resolvedExecutions: child.resolvedExecutions,
    resolvedActions: child.resolvedActions,
  });
  if (
    child.id !== workflowInvocationChildRunId(reservation.id) ||
    child.workflowId !== reservation.target.workflowId ||
    child.workflowVersion !== reservation.target.version ||
    child.workflowDigest !== reservation.target.digest ||
    canonicalWorkflowJson(child.versionSnapshot) !== reservation.childVersionJson ||
    exactResolution !== reservation.childResolutionJson ||
    canonicalWorkflowJson(child.inputs) !== reservation.inputJson ||
    canonicalWorkflowJson(child.triggerProvenance) !==
      canonicalWorkflowJson(workflowInvocationChildProvenance(reservation))
  ) {
    throw new WorkflowInvocationExecutionControllerError(
      `Invocation ${reservation.id} does not match its exact durable child run.`,
    );
  }
}

function validateTerminalChild(
  reservation: WorkflowInvocationReservation,
  child: WorkflowExecutionRun | undefined,
): void {
  if (reservation.status === "succeeded" || reservation.status === "failed") {
    if (
      !child ||
      child.status !== reservation.status ||
      !child.completedAt ||
      reservation.completedAt !== child.completedAt
    ) {
      throw new WorkflowInvocationExecutionControllerError(
        `Terminal invocation ${reservation.id} disagrees with its durable child status or completion.`,
      );
    }
    const resultJson = canonicalWorkflowJson({ status: child.status, outputs: child.outputs });
    if (
      reservation.resultJson !== resultJson ||
      reservation.resultDigest !== exactDigest(resultJson)
    ) {
      throw new WorkflowInvocationExecutionControllerError(
        `Terminal invocation ${reservation.id} disagrees with its durable child result.`,
      );
    }
    return;
  }
  if (reservation.status !== "cancelled" || !child) return;
  if (
    child.status !== "cancelled" ||
    !child.cancelledAt ||
    !reservation.cancelledAt ||
    !reservation.completedAt ||
    reservation.completedAt !== reservation.cancelledAt ||
    Date.parse(reservation.cancelledAt) < Date.parse(child.cancelledAt)
  ) {
    throw new WorkflowInvocationExecutionControllerError(
      `Cancelled invocation ${reservation.id} disagrees with its durable child cancellation.`,
    );
  }
}

export function workflowInvocationProjection(
  reservation: WorkflowInvocationReservation,
  child: WorkflowExecutionRun | undefined,
): WorkflowExecutionInvocation {
  const childRunId = reservation.childRunId ?? workflowInvocationChildRunId(reservation.id);
  if (reservation.childRunId && (!child || child.id !== reservation.childRunId)) {
    throw new WorkflowInvocationExecutionControllerError(
      `Invocation ${reservation.id} has no exact durable child run.`,
    );
  }
  if (child) validateChildIdentity(reservation, child);
  validateTerminalChild(reservation, child);
  const status: WorkflowExecutionInvocation["status"] = (() => {
    if (reservation.status === "claimed") return "starting";
    if (reservation.status !== "child_attached") return reservation.status;
    if (!child) {
      throw new WorkflowInvocationExecutionControllerError(
        `Attached invocation ${reservation.id} has no durable child run.`,
      );
    }
    if (child.status === "needs_attention") return "needs_attention";
    if (child.status === "succeeded" || child.status === "failed" || child.status === "cancelled") {
      return child.status;
    }
    return "running";
  })();
  const projection = {
    id: reservation.id,
    rootRunId: reservation.rootRunId,
    parentRunId: reservation.parentRunId,
    parentStepId: reservation.parentStepId,
    iteration: reservation.invocationIndex,
    target: reservation.target,
    childRunId,
    status,
    inputDigest: reservation.inputDigest,
    reservedAt: reservation.createdAt,
    ...(child ? { startedAt: child.createdAt } : {}),
    ...(reservation.resultDigest ? { outputDigest: reservation.resultDigest } : {}),
    ...(reservation.completedAt
      ? { completedAt: reservation.completedAt }
      : child?.completedAt
        ? { completedAt: child.completedAt }
        : child?.cancelledAt
          ? { completedAt: child.cancelledAt }
          : {}),
  } satisfies WorkflowExecutionInvocation;
  return projection;
}

export function createWorkflowInvocationExecutionController(input: {
  definitions: WorkflowInvocationDefinitions;
  runs: WorkflowExecutionStore;
  invocations: WorkflowInvocationStore;
  launcher: Pick<WorkflowInvocationRootLauncher, "start">;
  orchestrator: Pick<WorkflowInvocationOrchestrator, "cancelTree" | "reconcile">;
  controls?: {
    project(rootRunId: string): WorkflowExecutionControlProjection;
    reconcileRoot(rootRunId: string): Promise<unknown>;
    cancelTree(input: {
      runId: string;
      reason: string;
      actor: WorkflowActor;
    }): Promise<WorkflowExecutionRun>;
  };
}) {
  const rootRunId = (runId: string): string | undefined => {
    if (input.invocations.getRootPacks(runId)) return runId;
    return input.invocations.getByChildRunId(runId)?.rootRunId;
  };

  const selectedVersion = (request: StartWorkflowExecutionRequest): WorkflowVersion | undefined => {
    const workflow = input.definitions.getWorkflow(request.workflowId);
    const version = request.version ?? workflow?.activeVersion;
    return version ? input.definitions.getWorkflowVersion(request.workflowId, version) : undefined;
  };

  const handlesStart = (request: StartWorkflowExecutionRequest): boolean => {
    const version = selectedVersion(request);
    return (
      version?.executable.documentSchemaVersion === 3 ||
      version?.executable.documentSchemaVersion === 4
    );
  };

  const startIfInvocation = async (
    request: StartWorkflowExecutionRequest,
    actor: WorkflowActor,
  ): Promise<WorkflowExecutionRun | undefined> => {
    if (!handlesStart(request)) return undefined;
    const run = await input.launcher.start({ request, actor });
    if (input.controls) {
      await input.controls.reconcileRoot(run.id);
      return input.runs.getRun(run.id) ?? run;
    }
    return run;
  };

  const cancelIfInvocation = async (
    runId: string,
    reason: string,
    actor: WorkflowActor,
  ): Promise<WorkflowExecutionRun | undefined> => {
    if (!rootRunId(runId)) return undefined;
    if (input.controls) {
      return input.controls.cancelTree({ runId, reason, actor });
    }
    return input.orchestrator.cancelTree({ runId, reason, actor });
  };

  const treeRunIds = (runId: string): string[] => {
    const rootId = rootRunId(runId);
    if (!rootId) return [runId];
    const attached = input.invocations
      .list(rootId)
      .map((reservation) => reservation.childRunId)
      .filter((childRunId): childRunId is string => Boolean(childRunId));
    return [rootId, ...new Set(attached)];
  };

  const treeRunIdsFor = (runIds: readonly string[]): string[] => [
    ...new Set(runIds.flatMap(treeRunIds)),
  ];

  const reconcileOwned = async (runId: string): Promise<WorkflowExecutionRun | undefined> => {
    const rootId = rootRunId(runId);
    if (!rootId) return undefined;
    if (input.controls) await input.controls.reconcileRoot(rootId);
    else await input.orchestrator.reconcile(runId);
    return input.runs.getRun(runId);
  };

  const projectRun = (run: WorkflowExecutionRun): WorkflowExecutionRun => {
    const rootId = rootRunId(run.id);
    if (!rootId) return run;
    const packs = input.invocations.getRootPacks(rootId);
    const root = input.runs.getRun(rootId);
    const persisted = input.runs.getRun(run.id);
    if (!packs || !root || !persisted) {
      throw new WorkflowInvocationExecutionControllerError(
        `Invocation root ${rootId} has incomplete durable authority.`,
      );
    }
    let authority: ReturnType<typeof inspectWorkflowInvocationStoredAuthority>;
    try {
      authority = inspectWorkflowInvocationStoredAuthority({ packs, root });
    } catch (error) {
      throw new WorkflowInvocationExecutionControllerError(
        `Invocation root ${rootId} has invalid sealed authority: ${
          error instanceof Error ? error.message : "unknown validation failure"
        }`,
      );
    }
    const closure = authority.closure;
    const controlsInClosure = [
      root.versionSnapshot.executable,
      ...closure.versions.map((item) => item.executable),
    ].flatMap((document) =>
      document.steps.filter((step) => step.kind === "repeat" || step.kind === "external_wait"),
    );
    if (controlsInClosure.length > 0 && !input.controls) {
      throw new WorkflowInvocationExecutionControllerError(
        `Invocation root ${rootId} contains control state without a production controller.`,
      );
    }
    const reservations = input.invocations.list(rootId);
    const selected =
      rootId === run.id
        ? reservations
        : reservations.filter((reservation) => reservation.childRunId === run.id);
    if (rootId !== run.id && selected.length !== 1) {
      throw new WorkflowInvocationExecutionControllerError(
        `Invocation child ${run.id} has invalid parent ownership.`,
      );
    }
    const invocations = selected.map((reservation) =>
      workflowInvocationProjection(
        reservation,
        reservation.childRunId ? input.runs.getRun(reservation.childRunId) : undefined,
      ),
    );
    const controlProjection = input.controls?.project(rootId);
    const selectRunOwned = <T extends { runId: string }>(items: readonly T[]): T[] =>
      rootId === run.id ? [...items] : items.filter((item) => item.runId === run.id);
    return {
      ...persisted,
      control: {
        closure,
        invocations,
        repeats: selectRunOwned(controlProjection?.repeats ?? []),
        waits: selectRunOwned(controlProjection?.waits ?? []),
        recoveries: selectRunOwned(controlProjection?.recoveries ?? []),
      },
    };
  };

  const projectRuns = (runs: readonly WorkflowExecutionRun[]): WorkflowExecutionRun[] =>
    runs.map(projectRun);

  return {
    handlesStart,
    startIfInvocation,
    cancelIfInvocation,
    reconcileOwned,
    projectRun,
    projectRuns,
    rootRunId,
    treeRunIds,
    treeRunIdsFor,
  };
}

export type WorkflowInvocationExecutionController = ReturnType<
  typeof createWorkflowInvocationExecutionController
>;
