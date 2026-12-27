import type { WorkflowDatabase } from "./store";
import type {
  ResolvedWorkflowAgentEffect,
  WorkflowAgentExecutionFailureClass,
  WorkflowAgentExecutionRecord,
  WorkflowAgentExecutionSnapshot,
  WorkflowAgentExecutionState,
  WorkflowAgentResult,
} from "./agent-runtime-contract";

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function fromRow(row: Record<string, unknown>): WorkflowAgentExecutionRecord {
  return {
    id: String(row.id),
    effectId: String(row.effect_id),
    runId: String(row.run_id),
    stepId: String(row.step_id),
    attempt: Number(row.attempt),
    attemptFence: String(row.attempt_fence),
    state: row.state as WorkflowAgentExecutionState,
    request: parseJson<ResolvedWorkflowAgentEffect>(row.request_json),
    execution: parseJson<WorkflowAgentExecutionSnapshot>(row.resolved_execution_json),
    launchId: optionalText(row.launch_id),
    sessionId: optionalText(row.session_id),
    boundaryEvent: row.boundary_event_json
      ? parseJson<WorkflowAgentExecutionRecord["boundaryEvent"]>(row.boundary_event_json)
      : undefined,
    result: row.result_json ? parseJson<WorkflowAgentResult>(row.result_json) : undefined,
    resultDigest: optionalText(row.result_digest),
    failureClass: optionalText(row.failure_class) as WorkflowAgentExecutionFailureClass | undefined,
    error: optionalText(row.error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: optionalText(row.completed_at),
  };
}

export type PrepareWorkflowAgentExecutionInput = {
  id: string;
  attemptFence: string;
  request: ResolvedWorkflowAgentEffect;
  createdAt: string;
};

export type UpdateWorkflowAgentExecution = Partial<
  Pick<
    WorkflowAgentExecutionRecord,
    | "state"
    | "launchId"
    | "sessionId"
    | "boundaryEvent"
    | "result"
    | "resultDigest"
    | "failureClass"
    | "error"
    | "completedAt"
  >
>;

export function createWorkflowAgentExecutionStore({ db }: { db: WorkflowDatabase }) {
  const get = (id: string): WorkflowAgentExecutionRecord | undefined => {
    const row = db.prepare("SELECT * FROM workflow_agent_executions WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? fromRow(row) : undefined;
  };

  const getByEffect = (effectId: string): WorkflowAgentExecutionRecord | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_agent_executions WHERE effect_id = ?")
      .get(effectId) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : undefined;
  };

  const getBySession = (sessionId: string): WorkflowAgentExecutionRecord | undefined => {
    const row = db
      .prepare(
        `SELECT * FROM workflow_agent_executions
         WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : undefined;
  };

  const list = (runId?: string): WorkflowAgentExecutionRecord[] => {
    const rows = (
      runId
        ? db
            .prepare(
              "SELECT * FROM workflow_agent_executions WHERE run_id = ? ORDER BY created_at, id",
            )
            .all(runId)
        : db.prepare("SELECT * FROM workflow_agent_executions ORDER BY created_at, id").all()
    ) as Record<string, unknown>[];
    return rows.map(fromRow);
  };

  const prepare = (
    input: PrepareWorkflowAgentExecutionInput,
  ): { execution: WorkflowAgentExecutionRecord; created: boolean } => {
    const existing = getByEffect(input.request.effect.id);
    if (existing) return { execution: existing, created: false };
    db.prepare(
      `INSERT INTO workflow_agent_executions
       (id, effect_id, run_id, step_id, attempt, attempt_fence, state, request_json,
        resolved_execution_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.request.effect.id,
      input.request.effect.runId,
      input.request.stepId,
      input.request.attempt,
      input.attemptFence,
      JSON.stringify(input.request),
      JSON.stringify(input.request.execution),
      input.createdAt,
      input.createdAt,
    );
    return { execution: get(input.id)!, created: true };
  };

  const update = (
    id: string,
    expectedFence: string,
    change: UpdateWorkflowAgentExecution,
    updatedAt: string,
  ): WorkflowAgentExecutionRecord | undefined => {
    const current = get(id);
    if (!current || current.attemptFence !== expectedFence) return undefined;
    const next = { ...current, ...change, updatedAt };
    db.prepare(
      `UPDATE workflow_agent_executions
       SET state = ?, launch_id = ?, session_id = ?, boundary_event_json = ?, result_json = ?,
           result_digest = ?, failure_class = ?, error = ?, updated_at = ?, completed_at = ?
       WHERE id = ? AND attempt_fence = ?`,
    ).run(
      next.state,
      next.launchId ?? null,
      next.sessionId ?? null,
      next.boundaryEvent ? JSON.stringify(next.boundaryEvent) : null,
      next.result ? JSON.stringify(next.result) : null,
      next.resultDigest ?? null,
      next.failureClass ?? null,
      next.error ?? null,
      updatedAt,
      next.completedAt ?? null,
      id,
      expectedFence,
    );
    return get(id);
  };

  return { get, getByEffect, getBySession, list, prepare, update };
}

export type WorkflowAgentExecutionStore = ReturnType<typeof createWorkflowAgentExecutionStore>;
