import {
  buildWorkflowControlClosureSnapshot,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutionRun,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowExternalEventContract,
  type WorkflowExternalEventIntegrationSnapshot,
  type WorkflowVersion,
  type WorkflowActionRunPurpose,
  type WorkflowControlLimits,
} from "@agent-canvas/shared";
import type { WorkflowStore } from "./store";
import {
  buildWorkflowInvocationRootResolutionPack,
  workflowInvocationResolutionEntry,
  type WorkflowInvocationOrchestrator,
} from "./invocation-orchestrator";
import {
  workflowControlRuntimeAdmission,
  workflowPrimitivesRuntimeAdmission,
  type WorkflowControlRuntimeAdmission,
} from "./runtime-admission";
import type { WorkflowScheduler } from "./scheduler";

type WorkflowInvocationDefinitions = Pick<WorkflowStore, "getWorkflow" | "getWorkflowVersion">;

export type WorkflowControlAdmissionCatalog = {
  /** Credential-free trusted event contracts and integration authority snapshots. */
  read(): {
    eventContracts: readonly WorkflowExternalEventContract[];
    integrations: readonly WorkflowExternalEventIntegrationSnapshot[];
  };
};

export class WorkflowInvocationRootLauncherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInvocationRootLauncherError";
  }
}

function exactVersionSnapshot(version: WorkflowVersion): WorkflowExecutionVersionSnapshot {
  return {
    workflowId: version.workflowId,
    version: version.version,
    digest: version.digest,
    sourceDraftRevision: version.sourceDraftRevision,
    executableSnapshot: version.executableSnapshot,
    executable: version.executable,
  };
}

function versionKey(version: Pick<WorkflowVersion, "workflowId" | "version">): string {
  return `${version.workflowId}@${version.version}`;
}

/**
 * Trusted daemon-only root admission for the accepted invocation runtime.
 * Public callers supply only the ordinary start request; closure and resolution
 * authority are rebuilt from activated immutable versions on the local daemon.
 */
export function createWorkflowInvocationRootLauncher(input: {
  definitions: WorkflowInvocationDefinitions;
  scheduler: WorkflowScheduler;
  orchestrator: WorkflowInvocationOrchestrator;
  controlCatalog?: WorkflowControlAdmissionCatalog;
  newId: () => string;
}) {
  const resolveVersion = (workflowId: string, version: number): WorkflowVersion => {
    const resolved = input.definitions.getWorkflowVersion(workflowId, version);
    if (!resolved) {
      throw new WorkflowInvocationRootLauncherError(
        `Invoked workflow version ${workflowId}@${version} is unavailable.`,
      );
    }
    return resolved;
  };

  const resolveClosure = (
    root: WorkflowVersion,
    runPurpose: WorkflowActionRunPurpose,
    primitiveAdmission = false,
  ): WorkflowVersion[] => {
    if (
      (root.executable.documentSchemaVersion !== 2 || runPurpose !== "external_event") &&
      root.executable.documentSchemaVersion !== 3 &&
      root.executable.documentSchemaVersion !== 4 &&
      root.executable.documentSchemaVersion !== 5
    ) {
      throw new WorkflowInvocationRootLauncherError(
        "Invocation root launch requires an exact schema-v2 external-event, schema-v3, or schema-v4 workflow version.",
      );
    }
    if (
      runPurpose === "manual" &&
      !primitiveAdmission &&
      !root.executable.triggers.some((trigger) => trigger.kind === "manual")
    ) {
      throw new WorkflowInvocationRootLauncherError(
        "Invocation root launch requires a manual trigger on the selected version.",
      );
    }
    const versions = new Map<string, WorkflowVersion>([[versionKey(root), root]]);
    const visited = new Set<string>();
    const visit = (version: WorkflowVersion) => {
      const key = versionKey(version);
      if (visited.has(key)) return;
      visited.add(key);
      for (const step of version.executable.steps) {
        if (step.kind === "external_wait") {
          continue;
        }
        const targets =
          step.kind === "event_loop"
            ? step.handlers.map((handler) => handler.target)
            : step.kind === "invoke" || step.kind === "repeat"
              ? [step.target]
              : [];
        for (const target of targets) {
          if (!("workflowId" in target))
            throw new WorkflowInvocationRootLauncherError(
              "Uncompiled handler reference in an execution snapshot.",
            );
          const child = resolveVersion(target.workflowId, target.version);
          if (
            child.workflowId !== target.workflowId ||
            child.version !== target.version ||
            child.digest !== target.digest
          ) {
            throw new WorkflowInvocationRootLauncherError(
              `${step.kind} step ${key}/${step.id} does not match exact version ${target.workflowId}@${target.version}:${target.digest}.`,
            );
          }
          const childKey = versionKey(child);
          versions.set(childKey, child);
          visit(child);
        }
      }
    };
    visit(root);
    return [...versions.values()];
  };

  const start = async (start: {
    request: StartWorkflowExecutionRequest;
    actor: WorkflowActor;
    runId?: string;
    runPurpose?: WorkflowActionRunPurpose;
    triggerProvenance?: Record<string, unknown>;
    limits?: WorkflowControlLimits;
    expectedDigest?: string;
    runtimeAdmission?: WorkflowControlRuntimeAdmission;
  }): Promise<WorkflowExecutionRun> => {
    const workflow = input.definitions.getWorkflow(start.request.workflowId);
    if (!workflow) {
      throw new WorkflowInvocationRootLauncherError(
        `Unknown workflow: ${start.request.workflowId}`,
      );
    }
    const selectedVersion = start.request.version ?? workflow.activeVersion;
    if (!selectedVersion) {
      throw new WorkflowInvocationRootLauncherError(
        `Workflow ${start.request.workflowId} has no active version.`,
      );
    }
    const runPurpose = start.runPurpose ?? "manual";
    const root = resolveVersion(start.request.workflowId, selectedVersion);
    if (start.expectedDigest !== undefined && root.digest !== start.expectedDigest)
      throw new WorkflowInvocationRootLauncherError(
        "Handler version does not match the pinned digest.",
      );
    if (
      runPurpose === "external_event" &&
      !root.executable.triggers.some((trigger) => trigger.kind === "external_event")
    ) {
      throw new WorkflowInvocationRootLauncherError(
        "External-event invocation requires an external-event trigger.",
      );
    }
    const primitiveAdmission =
      root.executable.documentSchemaVersion === 5 &&
      start.runtimeAdmission === workflowPrimitivesRuntimeAdmission();
    const versions = resolveClosure(root, runPurpose, primitiveAdmission);
    if (
      versions.some((version) => version.executable.documentSchemaVersion === 5) &&
      start.runtimeAdmission !== workflowPrimitivesRuntimeAdmission()
    )
      throw new WorkflowInvocationRootLauncherError(
        "Schema-v5 invocation requires the internal primitives admission capability.",
      );
    const rawCatalog = input.controlCatalog?.read() ?? { eventContracts: [], integrations: [] };
    const closureResult = buildWorkflowControlClosureSnapshot({
      root,
      catalog: { versions, ...rawCatalog },
      ...(start.limits ? { limits: start.limits } : {}),
    });
    const blocking = closureResult.issues.filter((issue) => issue.severity === "error");
    if (!closureResult.snapshot || blocking.length) {
      throw new WorkflowInvocationRootLauncherError(
        `Invocation closure is invalid: ${blocking.map((issue) => issue.message).join(" ")}`,
      );
    }
    const closure = closureResult.snapshot;
    const request: StartWorkflowExecutionRequest = {
      ...start.request,
      version: root.version,
    };
    const preparedByVersion = new Map<
      string,
      Awaited<ReturnType<WorkflowScheduler["prepareSnapshot"]>>
    >();
    for (const version of versions) {
      const snapshot = exactVersionSnapshot(version);
      const invocationPreparation =
        snapshot.executable.documentSchemaVersion === 3 ||
        snapshot.executable.documentSchemaVersion === 4 ||
        snapshot.executable.documentSchemaVersion === 5
          ? {
              runtimeAdmission:
                snapshot.executable.documentSchemaVersion === 5
                  ? workflowPrimitivesRuntimeAdmission()
                  : workflowControlRuntimeAdmission(),
              triggerProvenance: start.triggerProvenance ?? {
                kind: "workflow_invocation_resolution_preparation",
                workflowId: snapshot.workflowId,
                version: snapshot.version,
                digest: snapshot.digest,
              },
              transactionPrecondition: () => {
                throw new WorkflowInvocationRootLauncherError(
                  "Preparation-only invocation guard cannot admit a run.",
                );
              },
              transactionPostcondition: () => {
                throw new WorkflowInvocationRootLauncherError(
                  "Preparation-only invocation attachment cannot admit a run.",
                );
              },
            }
          : {};
      const prepared = await input.scheduler.prepareSnapshot(
        {
          workflowId: snapshot.workflowId,
          version: snapshot.version,
          inputs: versionKey(snapshot) === versionKey(root) ? request.inputs : {},
          execution: request.execution,
        },
        snapshot,
        {
          runPurpose,
          ...invocationPreparation,
        },
      );
      preparedByVersion.set(versionKey(snapshot), prepared);
    }
    const entries = versions.map((version) => {
      const snapshot = exactVersionSnapshot(version);
      const prepared = preparedByVersion.get(versionKey(snapshot));
      if (!prepared) {
        throw new WorkflowInvocationRootLauncherError(
          `Workflow ${versionKey(snapshot)} lost its prepared resolution.`,
        );
      }
      return workflowInvocationResolutionEntry({
        reference: {
          workflowId: snapshot.workflowId,
          version: snapshot.version,
          digest: snapshot.digest,
        },
        version: snapshot,
        resolvedExecutions: prepared.resolvedExecutions,
        resolvedActions: prepared.resolvedActions,
      });
    });
    const resolution = buildWorkflowInvocationRootResolutionPack({
      execution: request.execution,
      runPurpose,
      versions: entries,
    });
    const rootSnapshot = exactVersionSnapshot(root);
    const rootPrepared = preparedByVersion.get(versionKey(rootSnapshot));
    if (!rootPrepared) {
      throw new WorkflowInvocationRootLauncherError("Invocation root was not prepared.");
    }
    const runId = start.runId ?? input.newId();
    await input.orchestrator.startRoot({
      runId,
      request,
      actor: start.actor,
      version: rootSnapshot,
      prepared: rootPrepared,
      closure,
      resolution,
      ...(start.triggerProvenance ? { triggerProvenance: start.triggerProvenance } : {}),
    });
    return input.orchestrator.reconcile(runId);
  };

  return {
    start,
    validateSnapshot(snapshot: WorkflowExecutionVersionSnapshot) {
      const root = resolveVersion(snapshot.workflowId, snapshot.version);
      if (
        root.digest !== snapshot.digest ||
        root.executableSnapshot !== snapshot.executableSnapshot
      )
        throw new WorkflowInvocationRootLauncherError(
          "Deployment no longer matches the immutable root version.",
        );
      const versions = resolveClosure(root, "manual", root.executable.documentSchemaVersion === 5);
      const result = buildWorkflowControlClosureSnapshot({
        root,
        catalog: {
          versions,
          ...(input.controlCatalog?.read() ?? { eventContracts: [], integrations: [] }),
        },
      });
      const blocking = result.issues.filter((issue) => issue.severity === "error");
      if (!result.snapshot || blocking.length)
        throw new WorkflowInvocationRootLauncherError(
          `Deployment closure is invalid: ${blocking.map((issue) => issue.message).join(" ")}`,
        );
      return result.snapshot;
    },
    supports(version: WorkflowVersion): boolean {
      return (
        version.executable.documentSchemaVersion === 4 ||
        (version.executable.documentSchemaVersion === 3 &&
          version.executable.steps.some(
            (step) =>
              step.kind === "invoke" || step.kind === "repeat" || step.kind === "external_wait",
          ))
      );
    },
  };
}

export type WorkflowInvocationRootLauncher = ReturnType<
  typeof createWorkflowInvocationRootLauncher
>;
