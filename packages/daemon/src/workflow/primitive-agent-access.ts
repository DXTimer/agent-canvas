import {
  WorkflowPrimitiveError,
  type WorkflowPrimitivesDatabase,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import type { WorkflowScriptRuntime } from "./script-runtime";
import {
  createWorkflowPrimitiveScopedAccess,
  type WorkflowRuntimePrimitiveOperation,
} from "./primitive-scoped-access";
export {
  WORKFLOW_RUNTIME_PRIMITIVE_OPERATIONS,
  type WorkflowRuntimePrimitiveOperation,
} from "./primitive-scoped-access";
import type { createContentStore } from "../external-data/content-store";

/** Authorize against the live session, attempt fence, and parent handler on every call. */
export function createWorkflowPrimitiveAgentAccess(input: {
  db: WorkflowPrimitivesDatabase;
  store: WorkflowPrimitivesStore;
  scripts: WorkflowScriptRuntime;
  blobs: Pick<ReturnType<typeof createContentStore>, "putBytes">;
  now?: () => string;
}) {
  const now = input.now ?? (() => new Date().toISOString());
  const scope = (sessionId: string) => {
    const attempt = input.db
      .prepare(
        `SELECT agent.id,agent.run_id,agent.attempt_fence FROM workflow_agent_executions agent
      JOIN workflow_execution_attempts attempt ON attempt.run_id=agent.run_id AND attempt.step_id=agent.step_id AND attempt.attempt_fence=agent.attempt_fence
      WHERE agent.session_id=? AND agent.state IN ('running','awaiting_result') AND attempt.status='running' ORDER BY agent.created_at DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string; run_id: string; attempt_fence: string } | undefined;
    if (!attempt)
      throw new WorkflowPrimitiveError("lease_lost", "Session has no live workflow attempt.");
    const invocation = input.db
      .prepare("SELECT root_run_id FROM workflow_invocations WHERE child_run_id=?")
      .get(attempt.run_id) as { root_run_id: string } | undefined;
    const ownerRunId = invocation?.root_run_id ?? attempt.run_id;
    const handler = input.db
      .prepare(
        `SELECT instance.run_id,instance.workflow_id,instance.workflow_version,instance.entity_key,instance.handler_fence FROM workflow_primitive_instances instance
      JOIN workflow_primitive_handler_attempts handler ON handler.run_id=instance.run_id AND handler.fence=instance.handler_fence
      WHERE instance.phase='planning' AND instance.handler_lease_until>? AND EXISTS (SELECT 1 FROM json_each(handler.execution_ids_json) child WHERE child.value=?)`,
      )
      .get(now(), ownerRunId) as
      | {
          run_id: string;
          workflow_id: string;
          workflow_version: number;
          entity_key: string;
          handler_fence: string;
        }
      | undefined;
    if (!handler) {
      const run = input.db
        .prepare(
          "SELECT workflow_id,workflow_version,version_snapshot_json,trigger_provenance_json FROM workflow_execution_runs WHERE id=? AND status='running'",
        )
        .get(ownerRunId) as
        | {
            workflow_id: string;
            workflow_version: number;
            version_snapshot_json: string;
            trigger_provenance_json: string | null;
          }
        | undefined;
      const provenance = run?.trigger_provenance_json
        ? JSON.parse(run.trigger_provenance_json)
        : undefined;
      if (
        !run ||
        JSON.parse(run.version_snapshot_json).executable.documentSchemaVersion !== 5 ||
        provenance?.event?.kind === "workflow_event_handler"
      )
        throw new WorkflowPrimitiveError(
          "lease_lost",
          "The owning workflow or event handler is no longer active.",
        );
      const instance = input.store.getInstance(ownerRunId);
      if (
        instance?.phase === "paused" ||
        instance?.phase === "succeeded" ||
        instance?.phase === "closed"
      )
        throw new WorkflowPrimitiveError("lease_lost", "Owning entity is no longer active.");
      return {
        attempt,
        handler: {
          run_id: instance?.runId ?? attempt.run_id,
          workflow_id: run.workflow_id,
          workflow_version: run.workflow_version,
          entity_key: instance?.key,
          handler_fence: undefined,
        },
        snapshot: instance?.snapshot,
        actor: { kind: "agent" as const, id: sessionId },
      };
    }
    return { attempt, handler, actor: { kind: "agent" as const, id: sessionId } };
  };
  const access = createWorkflowPrimitiveScopedAccess(input);
  return async (
    sessionId: string,
    operation: WorkflowRuntimePrimitiveOperation,
    request: Record<string, unknown>,
  ): Promise<unknown> =>
    access(
      () => {
        const { attempt, handler, actor, ...extra } = scope(sessionId);
        return {
          workflowId: handler.workflow_id,
          workflowVersion: handler.workflow_version,
          runId: handler.run_id,
          key: handler.entity_key,
          executionId: attempt.id,
          attemptFence: attempt.attempt_fence,
          handlerFence: handler.handler_fence,
          actor,
          ...extra,
        };
      },
      operation,
      request,
    );
}
