import {
  isCompiledWorkflowEventLoop,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  workflowPrimitiveEntityKey,
  DEFAULT_WORKFLOW_CONTROL_LIMITS,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowExecutionSelection,
  type WorkflowExecutionRun,
  type WorkflowActor,
  type WorkflowPrimitiveDeployment,
  type WorkflowPrimitiveDeploymentStatusRequest,
} from "@agent-canvas/shared";
import { randomUUID } from "node:crypto";
import type { createContentStore } from "../external-data/content-store";
import {
  WorkflowPrimitiveError,
  type WorkflowPrimitivesDatabase,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import {
  createWorkflowPrimitiveEventLoopWorker,
  type WorkflowPrimitiveHandlerExecution,
} from "./primitive-event-loop-worker";
import type { WorkflowExecutionStore } from "./execution-store";
import type { WorkflowScheduler } from "./scheduler";
import type { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import type { createWorkflowControlRuntimeLifecycle } from "./control-runtime-lifecycle";
import { workflowPrimitivesRuntimeAdmission } from "./runtime-admission";

type Deployment = {
  snapshot: WorkflowExecutionVersionSnapshot;
  execution: WorkflowExecutionSelection;
  inputs: Record<string, unknown>;
};
type Row = { snapshot_json: string; execution_json: string; inputs_json: string };
export function createWorkflowPrimitivesCoordinator(input: {
  db: WorkflowPrimitivesDatabase;
  store: WorkflowPrimitivesStore;
  runs: WorkflowExecutionStore;
  scheduler: WorkflowScheduler;
  ownerId: string;
  launcher: ReturnType<typeof createWorkflowInvocationRootLauncher>;
  controls: Pick<
    ReturnType<typeof createWorkflowControlRuntimeLifecycle>,
    "reconcileRoot" | "cancelTree"
  >;
  blobs: Pick<ReturnType<typeof createContentStore>, "putBytes">;
  onError: (error: unknown) => void;
}) {
  const active = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listDeployments = (workflowId: string): WorkflowPrimitiveDeployment[] =>
    (
      input.db
        .prepare(
          "SELECT * FROM workflow_primitive_deployments WHERE workflow_id=? ORDER BY version DESC",
        )
        .all(workflowId) as Array<Row & { version: number; owner_id: string; enabled: number }>
    ).map((row) => ({
      workflowId,
      version: Number(row.version),
      ownerId: row.owner_id,
      enabled: Boolean(row.enabled),
      digest: (JSON.parse(row.snapshot_json) as WorkflowExecutionVersionSnapshot).digest,
      execution: JSON.parse(row.execution_json),
      inputs: JSON.parse(row.inputs_json),
    }));
  const auditDeployment = (workflowId: string, actor: WorkflowActor, details: unknown) => {
    input.db
      .prepare("INSERT INTO workflow_primitive_audit VALUES(?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        workflowId,
        null,
        "deployment.changed",
        canonicalWorkflowJson(actor),
        canonicalWorkflowJson(details),
        new Date().toISOString(),
      );
  };
  const deployment = (workflowId: string, version: number): Deployment => {
    const row = input.db
      .prepare(
        "SELECT * FROM workflow_primitive_deployments WHERE workflow_id=? AND version=? AND enabled=1 AND owner_id=?",
      )
      .get(workflowId, version, input.ownerId) as Row | undefined;
    if (!row)
      throw new WorkflowPrimitiveError(
        "paused",
        "This workflow deployment is inactive or owned by another daemon.",
      );
    return {
      snapshot: JSON.parse(row.snapshot_json),
      execution: JSON.parse(row.execution_json),
      inputs: JSON.parse(row.inputs_json),
    };
  };
  const result = (run: WorkflowExecutionRun): WorkflowPrimitiveHandlerExecution => ({
    id: run.id,
    status:
      run.status === "succeeded" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "needs_attention"
        ? run.status
        : "running",
    outputs: run.outputs,
  });
  const loops = createWorkflowPrimitiveEventLoopWorker({
    store: input.store,
    blobs: input.blobs,
    resolveHandlerState: (target) => {
      // New private handlers declare reusable state requirements. Legacy external versions
      // retain their original contract, including handlers authored before source metadata.
      const row = input.db
        .prepare(
          "SELECT v.executable_json FROM workflow_versions v JOIN workflow_private_handlers h ON h.workflow_id=v.workflow_id WHERE v.workflow_id=? AND v.version=? AND v.digest=?",
        )
        .get(target.workflowId, target.version, target.digest) as
        | { executable_json: string }
        | undefined;
      return row
        ? (
            JSON.parse(
              row.executable_json,
            ) as import("@agent-canvas/shared").WorkflowExecutableDocumentV5
          ).primitives.state
        : undefined;
    },
    resolveStep: (runId) => {
      const run = input.runs.getRun(runId);
      const step = run?.versionSnapshot.executable.steps.find(
        (step) =>
          step.kind === "event_loop" &&
          run.steps.some(
            (projection) =>
              projection.stepId === step.id && projection.status === "waiting_external",
          ),
      );
      if (step?.kind !== "event_loop") return undefined;
      if (!isCompiledWorkflowEventLoop(step))
        throw new WorkflowPrimitiveError(
          "invalid",
          "Uncompiled handler reference in an execution snapshot.",
        );
      return step;
    },
    handlers: {
      async start(request) {
        const instance = input.store.getInstance(request.rootRunId);
        if (!instance)
          throw new WorkflowPrimitiveError("unknown", "Parent workflow instance is unavailable.");
        const configuration = deployment(instance.workflowId, instance.workflowVersion);
        const child = await input.launcher.start({
          runId: request.id,
          expectedDigest: request.target.digest,
          runtimeAdmission: workflowPrimitivesRuntimeAdmission(),
          request: {
            workflowId: request.target.workflowId,
            version: request.target.version,
            inputs: request.inputs,
            execution: configuration.execution,
          },
          actor: { kind: "system", id: input.ownerId },
          limits: {
            ...DEFAULT_WORKFLOW_CONTROL_LIMITS,
            maxTotalChildRuns: request.maxChildRuns,
            maxControlTimeoutMs: Math.min(
              request.timeoutMs,
              DEFAULT_WORKFLOW_CONTROL_LIMITS.maxControlTimeoutMs,
            ),
          },
          triggerProvenance: {
            kind: "workflow_event_handler",
            rootRunId: request.rootRunId,
            fence: request.fence,
            target: request.target,
          },
        });
        if (child.workflowDigest !== request.target.digest)
          throw new WorkflowPrimitiveError(
            "conflict",
            "Handler workflow no longer matches its pinned digest.",
          );
        return result(child);
      },
      async inspect(id) {
        if (!input.runs.getRun(id)) return undefined;
        await input.controls.reconcileRoot(id);
        return result(input.runs.getRun(id)!);
      },
      async cancel(id, reason) {
        await input.controls.cancelTree({
          runId: id,
          reason,
          actor: { kind: "system", id: input.ownerId },
        });
      },
    },
  });
  const reconcileInstance = async (runId: string) => {
    if (active.has(runId)) return;
    active.add(runId);
    try {
      const instance = input.store.getInstance(runId);
      if (
        !instance ||
        instance.phase === "paused" ||
        instance.phase === "succeeded" ||
        instance.phase === "closed"
      )
        return;
      const config = deployment(instance.workflowId, instance.workflowVersion);
      let run = input.runs.getRun(runId);
      if (!run)
        run = await input.launcher.start({
          runId,
          expectedDigest: config.snapshot.digest,
          runtimeAdmission: workflowPrimitivesRuntimeAdmission(),
          request: {
            workflowId: instance.workflowId,
            version: instance.workflowVersion,
            inputs: config.inputs,
            execution: config.execution,
          },
          actor: { kind: "system", id: input.ownerId },
          triggerProvenance: { kind: "workflow_keyed_instance", key: instance.key },
        });
      await input.controls.reconcileRoot(runId);
      run = input.runs.getRun(runId)!;
      if (
        run.status === "failed" ||
        run.status === "cancelled" ||
        run.status === "needs_attention"
      ) {
        for (const attempt of input.store.listHandlerAttempts(runId)) {
          for (const childId of JSON.parse(String(attempt.execution_ids_json)) as string[]) {
            const child = input.runs.getRun(childId);
            if (child && !["succeeded", "failed", "cancelled"].includes(child.status))
              await input.controls.cancelTree({
                runId: childId,
                reason: "Persistent root execution stopped.",
                actor: { kind: "system", id: input.ownerId },
              });
          }
        }
        input.store.finish(runId, run.status === "cancelled" ? "cancelled" : "failed");
        return;
      }
      if (instance.phase === "planning") await loops.tick(runId);
      if (input.store.getInstance(runId)?.phase === "executing") {
        const loop = run.versionSnapshot.executable.steps.find(
          (step) => step.kind === "event_loop",
        );
        if (loop) input.runs.completeEventLoop(runId, loop.id);
        await input.controls.reconcileRoot(runId);
        await input.scheduler.reconcile(runId);
        const updated = input.runs.getRun(runId)!;
        if (updated.status === "succeeded") input.store.finish(runId, "succeeded");
        else if (
          updated.status === "failed" ||
          updated.status === "cancelled" ||
          updated.status === "needs_attention" ||
          updated.attempts.some((attempt) => attempt.status === "unknown_completion")
        )
          input.store.finish(runId, updated.status === "cancelled" ? "cancelled" : "failed");
      }
    } catch (error) {
      const current = input.store.getInstance(runId);
      if (
        current &&
        current.phase !== "succeeded" &&
        current.phase !== "closed" &&
        current.phase !== "paused"
      )
        input.store.finish(runId, "failed", error instanceof Error ? error.message : String(error));
      input.onError(error);
    } finally {
      active.delete(runId);
    }
  };
  const tick = async () => {
    const rows = input.db
      .prepare(
        `SELECT instance.run_id FROM workflow_primitive_instances instance JOIN workflow_primitive_deployments deployment
      ON deployment.workflow_id=instance.workflow_id AND deployment.version=instance.workflow_version
      WHERE deployment.owner_id=? AND deployment.enabled=1 AND instance.phase IN ('planning','executing')`,
      )
      .all(input.ownerId) as { run_id: string }[];
    await Promise.all(rows.map((row) => reconcileInstance(row.run_id)));
  };
  return {
    tick,
    reconcileInstance,
    listDeployments,
    setDeploymentEnabled(
      workflowId: string,
      request: WorkflowPrimitiveDeploymentStatusRequest,
      actor: WorkflowActor,
    ) {
      if (actor.kind !== "human" || !actor.id.trim() || !request.reason.trim())
        throw new WorkflowPrimitiveError(
          "invalid",
          "A human audit reason is required to change a deployment.",
        );
      input.db.exec("BEGIN IMMEDIATE");
      try {
        const current = listDeployments(workflowId).find((row) => row.version === request.version);
        if (!current) throw new WorkflowPrimitiveError("unknown", "Deployment is unavailable.");
        if (current.ownerId !== input.ownerId || current.digest !== request.expectedDigest)
          throw new WorkflowPrimitiveError(
            "conflict",
            "Deployment identity or owning daemon does not match.",
          );
        input.db
          .prepare(
            "UPDATE workflow_primitive_deployments SET enabled=? WHERE workflow_id=? AND version=?",
          )
          .run(Number(request.enabled), workflowId, request.version);
        auditDeployment(workflowId, actor, request);
        input.db.exec("COMMIT");
        return { ...current, enabled: request.enabled };
      } catch (error) {
        input.db.exec("ROLLBACK");
        throw error;
      }
    },
    async closeAndResumeBacklog(runId: string, actor: WorkflowActor, reason: string) {
      const instance = input.store.getInstance(runId);
      if (!instance || instance.phase !== "paused" || actor.kind !== "human" || !reason.trim())
        throw new WorkflowPrimitiveError(
          "conflict",
          "A paused entity and a human reconciliation reason are required.",
        );
      deployment(instance.workflowId, instance.workflowVersion);
      const root = input.runs.getRun(runId);
      if (!root || !["failed", "cancelled", "succeeded"].includes(root.status))
        throw new WorkflowPrimitiveError(
          "conflict",
          "Resolve or cancel the root execution before closing this entity.",
        );
      for (const handler of input.store.listHandlerAttempts(runId)) {
        for (const childId of JSON.parse(String(handler.execution_ids_json)) as string[]) {
          const child = input.runs.getRun(childId);
          if (child && !["failed", "cancelled", "succeeded"].includes(child.status))
            throw new WorkflowPrimitiveError(
              "conflict",
              "Resolve or cancel every handler before closing this entity.",
            );
        }
      }
      const closed = input.store.closeAndResumeBacklog(runId, actor, reason);
      await tick();
      return closed;
    },
    async resume(runId: string, actor: WorkflowActor, reason: string) {
      if (actor.kind !== "human" || !reason.trim())
        throw new WorkflowPrimitiveError(
          "invalid",
          "A human audit reason is required to resume an entity.",
        );
      const instance = input.store.getInstance(runId);
      if (!instance || instance.phase !== "paused")
        throw new WorkflowPrimitiveError("conflict", "The entity is not paused.");
      deployment(instance.workflowId, instance.workflowVersion);
      const check = (id: string) => {
        const run = input.runs.getRun(id);
        if (
          run &&
          (["failed", "cancelled", "needs_attention"].includes(run.status) ||
            run.attempts.some(
              (attempt) =>
                attempt.status === "unknown_completion" &&
                run.steps.some(
                  (step) =>
                    step.stepId === attempt.stepId &&
                    step.status !== "succeeded" &&
                    step.attempt === attempt.attempt,
                ),
            ))
        )
          throw new WorkflowPrimitiveError(
            "conflict",
            `Execution ${id} still needs recovery. Inspect it and reconcile its side effects before resuming this entity.`,
          );
        return run;
      };
      const root = check(runId);
      if (instance.snapshot && !root)
        throw new WorkflowPrimitiveError(
          "conflict",
          "The approved execution is missing; restore its execution history before resuming.",
        );
      for (const attempt of input.store.listHandlerAttempts(runId)) {
        if (attempt.fence !== instance.handlerFence) continue;
        for (const childId of JSON.parse(String(attempt.execution_ids_json)) as string[])
          check(childId);
      }
      input.store.resume(runId, actor, reason, Boolean(instance.snapshot && root));
      await reconcileInstance(runId);
      return input.store.getInstance(runId)!;
    },
    admitWebhook(event: {
      workflowId: string;
      version: number;
      triggerId: string;
      dispatchId: string;
      payload: Record<string, unknown>;
    }) {
      const config = deployment(event.workflowId, event.version);
      if (config.snapshot.executable.documentSchemaVersion !== 5)
        throw new WorkflowPrimitiveError("invalid", "Webhook deployment is not schema v5.");
      const declarations = config.snapshot.executable.primitives;
      const binding = declarations.webhooks?.find(
        (binding) => binding.triggerId === event.triggerId,
      );
      if (!binding)
        throw new WorkflowPrimitiveError(
          "invalid",
          "The pinned workflow has no typed event binding for this webhook.",
        );
      const key = workflowPrimitiveEntityKey(declarations, event.payload);
      return input.store.deliverIngress(event.dispatchId, {
        workflowId: event.workflowId,
        key,
        eventId: `webhook:${event.dispatchId}`,
        type: binding.eventType,
        payload: event.payload,
      });
    },
    /** Trusted composition only. Public activation stays gated by provider acceptance. */
    install(
      config: Deployment,
      actor: WorkflowActor = { kind: "system", id: input.ownerId },
      reason = "Trusted runtime composition",
      onInstalled?: () => void,
    ) {
      const document = config.snapshot.executable;
      if (
        document.documentSchemaVersion !== 5 ||
        config.snapshot.digest !== workflowExecutableDigest(document) ||
        config.snapshot.executableSnapshot !== canonicalWorkflowJson(document)
      )
        throw new WorkflowPrimitiveError(
          "invalid",
          "Deployment requires an exact schema-v5 version snapshot.",
        );
      const encoded = [
        canonicalWorkflowJson(config.snapshot),
        canonicalWorkflowJson(config.execution),
        canonicalWorkflowJson(config.inputs),
      ];
      input.launcher.validateSnapshot(config.snapshot);
      input.store.install(
        config.snapshot.workflowId,
        config.snapshot.version,
        document.primitives,
        true,
        () => {
          const prior = input.db
            .prepare(
              "SELECT * FROM workflow_primitive_deployments WHERE workflow_id=? AND version=?",
            )
            .get(config.snapshot.workflowId, config.snapshot.version) as
            | (Row & { owner_id: string })
            | undefined;
          const otherOwner = input.db
            .prepare(
              "SELECT owner_id FROM workflow_primitive_deployments WHERE workflow_id=? AND owner_id<>? LIMIT 1",
            )
            .get(config.snapshot.workflowId, input.ownerId);
          if (otherOwner)
            throw new WorkflowPrimitiveError(
              "conflict",
              "This workflow belongs to another daemon. Ownership transfer is not supported.",
            );
          if (
            prior &&
            [prior.snapshot_json, prior.execution_json, prior.inputs_json].some(
              (value, index) => value !== encoded[index],
            )
          )
            throw new WorkflowPrimitiveError(
              "conflict",
              "Deployment inputs and runtime selections are pinned to their version.",
            );
          input.db
            .prepare(
              "INSERT INTO workflow_primitive_deployments VALUES(?,?,?,?,?, ?,1,?) ON CONFLICT(workflow_id,version) DO UPDATE SET enabled=1,owner_id=excluded.owner_id",
            )
            .run(
              config.snapshot.workflowId,
              config.snapshot.version,
              ...encoded,
              input.ownerId,
              new Date().toISOString(),
            );
          auditDeployment(config.snapshot.workflowId, actor, {
            version: config.snapshot.version,
            digest: config.snapshot.digest,
            enabled: true,
            reason,
          });
          onInstalled?.();
        },
      );
      return listDeployments(config.snapshot.workflowId).find(
        (row) => row.version === config.snapshot.version,
      )!;
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void tick().catch(input.onError), 1000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
