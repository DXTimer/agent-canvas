import type { SchemaDatabase } from "./migrations";

export function migrateWorkflowScheduleEnablement(db: SchemaDatabase) {
  // Older deployments did not record this boundary. Preserve that uncertainty
  // instead of fabricating an activation time from a later polling attempt.
  const columns = db.prepare("PRAGMA table_info(workflow_primitive_schedules)").all() as {
    name: string;
  }[];
  if (!columns.some((column) => column.name === "enabled_at"))
    db.exec("ALTER TABLE workflow_primitive_schedules ADD COLUMN enabled_at TEXT");
}
