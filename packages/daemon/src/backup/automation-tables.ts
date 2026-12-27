import type { AutomationDefinition, AutomationRun, BackupRow } from "@agent-canvas/shared";
import { automationInputSchema } from "@agent-canvas/shared/schemas/automations";
import { httpError } from "../http";

export const AUTOMATION_BACKUP_TABLES = [
  {
    name: "automations",
    columns: ["id", "host_id", "status", "next_run_at", "definition_json"],
    keyColumns: ["id"],
  },
  {
    name: "automation_runs",
    columns: [
      "id",
      "automation_id",
      "revision",
      "due_at",
      "source",
      "state",
      "session_id",
      "run_json",
    ],
    keyColumns: ["id"],
  },
] as const;

export function validateAutomationBackup(tables: Record<string, unknown>) {
  const definition = (value: AutomationDefinition) => {
    const {
      id,
      hostId,
      revision,
      status,
      starts,
      nextRunAt,
      pauseReason,
      createdBySessionId,
      createdAt,
      updatedAt,
      ...input
    } = value;
    automationInputSchema.parse(input);
    if (
      !id ||
      !hostId ||
      !Number.isInteger(revision) ||
      revision < 1 ||
      !Number.isInteger(starts) ||
      starts < 0 ||
      !["active", "paused", "completed", "deleted"].includes(status) ||
      !Number.isFinite(Date.parse(createdAt)) ||
      !Number.isFinite(Date.parse(updatedAt)) ||
      (nextRunAt !== undefined && !Number.isFinite(Date.parse(nextRunAt))) ||
      (pauseReason !== undefined && typeof pauseReason !== "string") ||
      (createdBySessionId !== undefined && typeof createdBySessionId !== "string")
    )
      throw new Error("Invalid automation definition");
  };
  try {
    for (const row of tables.automations as BackupRow[]) {
      const value = JSON.parse(String(row.definition_json)) as AutomationDefinition;
      definition(value);
      if (
        value.id !== row.id ||
        value.hostId !== row.host_id ||
        value.status !== row.status ||
        (value.nextRunAt ?? null) !== row.next_run_at
      )
        throw new Error("Automation columns disagree with definition");
    }
    for (const row of tables.automation_runs as BackupRow[]) {
      const value = JSON.parse(String(row.run_json)) as AutomationRun;
      definition(value.definition);
      if (
        value.id !== row.id ||
        value.automationId !== row.automation_id ||
        value.definition.id !== value.automationId ||
        value.revision !== row.revision ||
        value.dueAt !== row.due_at ||
        value.source !== row.source ||
        value.state !== row.state ||
        (value.sessionId ?? null) !== row.session_id ||
        !["manual", "schedule"].includes(value.source) ||
        ![
          "queued",
          "prechecking",
          "dispatching",
          "running",
          "completed",
          "skipped",
          "failed",
          "cancelled",
          "needs_attention",
        ].includes(value.state)
      )
        throw new Error("Invalid automation run");
    }
  } catch (error) {
    throw httpError(
      400,
      `Invalid automation backup: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Import is historical. The user must review targets before explicitly resuming. */
export function importAutomationRow(
  name: string,
  row: BackupRow,
  sourceHostId: string,
  localHostId: string,
  importedAt: string,
) {
  if (name === "automations") {
    const value = JSON.parse(String(row.definition_json)) as AutomationDefinition;
    if (value.hostId === sourceHostId) value.hostId = localHostId;
    if (value.status === "active" || value.status === "paused") {
      value.status = "paused";
      value.pauseReason =
        "Restored from backup. Review the owning host, workspace and provider or conversation binding before resuming.";
    }
    value.updatedAt = importedAt;
    row.host_id = value.hostId;
    row.status = value.status;
    row.definition_json = JSON.stringify(value);
  } else if (name === "automation_runs") {
    const value = JSON.parse(String(row.run_json)) as AutomationRun;
    if (value.hostId === sourceHostId) value.hostId = localHostId;
    if (["queued", "prechecking", "dispatching", "running"].includes(value.state)) {
      value.state = "cancelled";
      value.reason = "Restored as history; pending execution was cancelled.";
      value.completedAt = importedAt;
    }
    // Cleanup handles and launch/submission identities belong to the original daemon.
    if (value.cleanup?.state === "queued")
      value.cleanup = { state: "retained", reason: "Restored as history; cleanup was cancelled." };
    value.updatedAt = importedAt;
    row.state = value.state;
    row.run_json = JSON.stringify(value);
  }
}
