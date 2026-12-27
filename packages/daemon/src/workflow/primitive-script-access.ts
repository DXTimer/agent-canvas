import {
  WorkflowPrimitiveError,
  type WorkflowPrimitivesDatabase,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import {
  createWorkflowPrimitiveScopedAccess,
  type WorkflowPrimitiveScope,
} from "./primitive-scoped-access";
import type { WorkflowScriptRuntime, WorkflowScriptExecutionRequest } from "./script-runtime";
import type { createContentStore } from "../external-data/content-store";

export function assertWorkflowScriptAttemptActive(
  db: WorkflowPrimitivesDatabase,
  execution: WorkflowScriptExecutionRequest,
  now = new Date().toISOString(),
) {
  const owned = execution.schedule
    ? db
        .prepare(
          "SELECT 1 FROM workflow_primitive_schedules WHERE workflow_id=? AND id=? AND fence=? AND lease_until>?",
        )
        .get(execution.schedule.workflowId, execution.schedule.id, execution.attemptFence, now)
    : db
        .prepare(
          "SELECT 1 FROM workflow_execution_attempts attempt JOIN workflow_execution_runs run ON run.id=attempt.run_id WHERE attempt.run_id=? AND attempt.step_id=? AND attempt.attempt_fence=? AND attempt.status='running' AND run.status='running'",
        )
        .get(execution.runId, execution.stepId, execution.attemptFence);
  if (!owned)
    throw new WorkflowPrimitiveError(
      "lease_lost",
      "The script's owning attempt or schedule is no longer active.",
    );
}

/** Scope comes from the engine's request and live database fences, never script JSON. */
export function createWorkflowPrimitiveScriptAccess(input: {
  db: WorkflowPrimitivesDatabase;
  store: WorkflowPrimitivesStore;
  scripts: WorkflowScriptRuntime;
  blobs: Pick<ReturnType<typeof createContentStore>, "putBytes">;
  now?: () => string;
}) {
  const now = input.now ?? (() => new Date().toISOString());
  const access = createWorkflowPrimitiveScopedAccess(input);
  const resolve = (execution: WorkflowScriptExecutionRequest): WorkflowPrimitiveScope => {
    const row = input.db
      .prepare("SELECT state,attempt_fence FROM workflow_script_executions WHERE id=?")
      .get(execution.id) as { state: string; attempt_fence: string } | undefined;
    if (row?.state !== "running" || row.attempt_fence !== execution.attemptFence)
      throw new WorkflowPrimitiveError("lease_lost", "Script attempt is no longer active.");
    const common = {
      executionId: execution.id,
      attemptFence: execution.attemptFence,
      actor: { kind: "system" as const, id: `script:${execution.id}` },
    };
    if (execution.schedule) {
      const schedule = input.db
        .prepare(
          "SELECT fence,lease_until FROM workflow_primitive_schedules WHERE workflow_id=? AND id=?",
        )
        .get(execution.schedule.workflowId, execution.schedule.id) as
        | { fence: string; lease_until: string }
        | undefined;
      if (schedule?.fence !== execution.attemptFence || schedule.lease_until <= now())
        throw new WorkflowPrimitiveError("lease_lost", "Polling schedule lease expired.");
      return {
        ...common,
        workflowId: execution.schedule.workflowId,
        workflowVersion: input.store.definition(execution.schedule.workflowId).version,
      };
    }
    const run = input.db
      .prepare(
        `SELECT run.workflow_id,run.workflow_version,run.trigger_provenance_json FROM workflow_execution_runs run JOIN workflow_execution_attempts attempt ON attempt.run_id=run.id
      WHERE run.id=? AND attempt.step_id=? AND attempt.attempt_fence=? AND attempt.status='running' AND run.status='running'`,
      )
      .get(execution.runId, execution.stepId, execution.attemptFence) as
      | { workflow_id: string; workflow_version: number; trigger_provenance_json: string | null }
      | undefined;
    if (!run) throw new WorkflowPrimitiveError("lease_lost", "Workflow step is no longer active.");
    const invocation = input.db
      .prepare("SELECT root_run_id FROM workflow_invocations WHERE child_run_id=?")
      .get(execution.runId) as { root_run_id: string } | undefined;
    const ownerRunId = invocation?.root_run_id ?? execution.runId!;
    const parent = input.db
      .prepare(
        `SELECT instance.run_id FROM workflow_primitive_instances instance JOIN workflow_primitive_handler_attempts handler ON handler.run_id=instance.run_id AND handler.fence=instance.handler_fence
      WHERE instance.phase='planning' AND instance.handler_lease_until>? AND EXISTS (SELECT 1 FROM json_each(handler.execution_ids_json) child WHERE child.value=?)`,
      )
      .get(now(), ownerRunId) as { run_id: string } | undefined;
    const owner = input.db
      .prepare("SELECT trigger_provenance_json FROM workflow_execution_runs WHERE id=?")
      .get(ownerRunId) as { trigger_provenance_json: string | null } | undefined;
    const provenance = owner?.trigger_provenance_json
      ? JSON.parse(owner.trigger_provenance_json)
      : undefined;
    if (!parent && provenance?.event?.kind === "workflow_event_handler")
      throw new WorkflowPrimitiveError(
        "lease_lost",
        "The owning event handler is no longer active.",
      );
    const instance = input.store.getInstance(parent?.run_id ?? ownerRunId);
    if (
      instance?.phase === "paused" ||
      instance?.phase === "succeeded" ||
      instance?.phase === "closed"
    )
      throw new WorkflowPrimitiveError("lease_lost", "Owning entity is no longer active.");
    return {
      ...common,
      workflowId: instance?.workflowId ?? run.workflow_id,
      workflowVersion: instance?.workflowVersion ?? run.workflow_version,
      runId: instance?.runId ?? execution.runId,
      key: instance?.key,
      ...(parent ? { handlerFence: instance?.handlerFence } : {}),
      ...(instance?.snapshot ? { snapshot: instance.snapshot } : {}),
    };
  };
  return (
    execution: WorkflowScriptExecutionRequest,
    operation: string,
    request: Record<string, unknown>,
  ) => access(() => resolve(execution), operation, request);
}
