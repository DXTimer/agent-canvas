import { runBootMaintenance, runMigrations, type SchemaDatabase } from "./migrations";

export function initializeDaemonDatabase(db: SchemaDatabase) {
  runMigrations(db);
  runBootMaintenance(db);
}
