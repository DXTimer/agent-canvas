import type { WorkflowExecutionRunStatus, WorkflowLatestRunSummary } from "@agent-canvas/shared";
import { relativeTime } from "../data/view-model-formatters";
/**
 * The tabs of a workflow's page, kept in the URL so a reload stays put. Build
 * and Runs are the everyday tabs; the rest sit under More, and extraction is a
 * way to create a workflow rather than a tab of one.
 */
export const WORKFLOW_TABS = [
  "build",
  "runs",
  "versions",
  "improve",
  "triggers",
  "extract",
] as const;
export type WorkflowTab = (typeof WORKFLOW_TABS)[number];

export function workflowTabFromParam(value: string | null | undefined): WorkflowTab | undefined {
  return value && (WORKFLOW_TABS as readonly string[]).includes(value)
    ? (value as WorkflowTab)
    : undefined;
}

const LAST_RUN_STATE: Record<WorkflowExecutionRunStatus, string> = {
  running: "running",
  waiting_human: "waiting for you",
  waiting_external: "waiting on an outside event",
  waiting_child: "waiting on another workflow",
  needs_attention: "needs attention",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

/** "Last run succeeded 2h ago" for a workflow list row. */
export function lastRunLabel(
  run: Pick<WorkflowLatestRunSummary, "status" | "createdAt"> | undefined,
  referenceTime = Date.now(),
) {
  if (!run) return "";
  return `Last run ${LAST_RUN_STATE[run.status]} · ${relativeTime(run.createdAt, referenceTime)} ago`;
}
