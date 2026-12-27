import { createHash, randomUUID } from "node:crypto";
import type { AutomationDefinition, AutomationRun } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import { httpError } from "../http";
import { latestAutomationOccurrence, nextAutomationOccurrence } from "./schedule";

const pending = ["queued", "prechecking", "dispatching", "running"];
export function createAutomationStore(db: SchemaDatabase) {
  function transaction<T>(action: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function get(id: string) {
    const row = db.prepare("SELECT definition_json FROM automations WHERE id = ?").get(id) as
      | { definition_json: string }
      | undefined;
    if (!row) throw httpError(404, "Automation not found.");
    return JSON.parse(row.definition_json) as AutomationDefinition;
  }
  function save(definition: AutomationDefinition) {
    db.prepare(
      `INSERT INTO automations(id, host_id, status, next_run_at, definition_json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, next_run_at = excluded.next_run_at, definition_json = excluded.definition_json`,
    ).run(
      definition.id,
      definition.hostId,
      definition.status,
      definition.nextRunAt ?? null,
      JSON.stringify(definition),
    );
    return definition;
  }
  function run(id: string) {
    const row = db.prepare("SELECT run_json FROM automation_runs WHERE id = ?").get(id) as
      | { run_json: string }
      | undefined;
    if (!row) throw httpError(404, "Automation run not found.");
    return JSON.parse(row.run_json) as AutomationRun;
  }
  function saveRun(value: AutomationRun) {
    db.prepare(
      `INSERT INTO automation_runs(id, automation_id, revision, due_at, source, state, session_id, run_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, session_id = excluded.session_id, run_json = excluded.run_json`,
    ).run(
      value.id,
      value.automationId,
      value.revision,
      value.dueAt,
      value.source,
      value.state,
      value.sessionId ?? null,
      JSON.stringify(value),
    );
    return value;
  }
  function runs(automationId?: string, activeOnly = false, limit = 100) {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (automationId) {
      conditions.push("automation_id = ?");
      params.push(automationId);
    }
    if (activeOnly) conditions.push(`state IN (${pending.map((s) => `'${s}'`).join(",")})`);
    const rows = db
      .prepare(
        `SELECT run_json FROM automation_runs ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY due_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit) as { run_json: string }[];
    return rows.map((row) => JSON.parse(row.run_json) as AutomationRun);
  }
  function reserve(definition: AutomationDefinition, dueAt: string, now: string, manual = false) {
    const id = manual
      ? randomUUID()
      : createHash("sha256")
          .update(`${definition.id}:${definition.revision}:${dueAt}`)
          .digest("hex");
    const existing = db.prepare("SELECT run_json FROM automation_runs WHERE id = ?").get(id) as
      | { run_json: string }
      | undefined;
    if (existing) return JSON.parse(existing.run_json) as AutomationRun;
    return saveRun({
      id,
      automationId: definition.id,
      hostId: definition.hostId,
      revision: definition.revision,
      source: manual ? "manual" : "schedule",
      dueAt,
      state: "queued",
      definition,
      ...(definition.target.kind === "heartbeat"
        ? { sessionId: definition.target.sessionId, submissionId: `automation_${id}` }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
  }
  return {
    transaction,
    get,
    save,
    run,
    saveRun,
    runs,
    pendingCleanups() {
      return (
        db
          .prepare(
            "SELECT run_json FROM automation_runs WHERE json_extract(run_json, '$.cleanup.state') = 'queued' LIMIT 100",
          )
          .all() as { run_json: string }[]
      ).map((row) => JSON.parse(row.run_json) as AutomationRun);
    },
    list() {
      return (
        db
          .prepare("SELECT definition_json FROM automations WHERE status != 'deleted' ORDER BY id")
          .all() as { definition_json: string }[]
      ).map((row) => JSON.parse(row.definition_json) as AutomationDefinition);
    },
    reserveManual(id: string, now: string) {
      return transaction(() => {
        const definition = get(id);
        if (definition.status === "deleted" || definition.status === "completed")
          throw httpError(409, "This automation is complete or deleted.");
        return reserve(definition, now, now, true);
      });
    },
    reserveDue(now: string) {
      return transaction(() => {
        // Repair one-time occurrences skipped by older daemons. An admitted
        // occurrence still owns its lifecycle until dispatch/recovery finishes.
        const stranded = db
          .prepare(
            `SELECT id FROM automations WHERE status = 'active'
          AND next_run_at IS NULL AND json_extract(definition_json, '$.schedule.kind') = 'once'
          AND EXISTS (SELECT 1 FROM automation_runs WHERE automation_id = automations.id
            AND revision = json_extract(definition_json, '$.revision') AND source = 'schedule'
            AND state = 'skipped')
          AND NOT EXISTS (SELECT 1 FROM automation_runs WHERE automation_id = automations.id
            AND state IN ('queued', 'prechecking', 'dispatching', 'running'))`,
          )
          .all() as { id: string }[];
        for (const { id } of stranded) save({ ...get(id), status: "completed", updatedAt: now });
        const rows = db
          .prepare(
            "SELECT id FROM automations WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at LIMIT 100",
          )
          .all(now) as { id: string }[];
        return rows.map(({ id }) => {
          const definition = get(id);
          const due = latestAutomationOccurrence(
            definition.schedule,
            Date.parse(now),
            definition.nextRunAt!,
          );
          const value = reserve(definition, due, now);
          const nextRunAt = nextAutomationOccurrence(definition.schedule, Date.parse(now));
          const late = Date.parse(now) - Date.parse(due);
          const grace =
            definition.missedRuns?.policy === "latest"
              ? (definition.missedRuns.graceMinutes ?? 30) * 60_000
              : 60_000;
          save({
            ...definition,
            nextRunAt,
            status:
              late > grace && definition.schedule.kind === "once" ? "completed" : definition.status,
            updatedAt: now,
          });
          if (late > grace)
            return saveRun({
              ...value,
              state: "skipped",
              reason: "Missed scheduled time.",
              completedAt: now,
              updatedAt: now,
            });
          return value;
        });
      });
    },
  };
}
export type AutomationStore = ReturnType<typeof createAutomationStore>;
