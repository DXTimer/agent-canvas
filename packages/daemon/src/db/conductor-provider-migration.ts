import type { SchemaDatabase } from "./migrations";

export function migrateConductorProvider(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(supervision_initiatives)").all() as {
    name: string;
  }[];
  if (!columns.some((column) => column.name === "conductor_provider_instance_id")) {
    db.exec("ALTER TABLE supervision_initiatives ADD COLUMN conductor_provider_instance_id TEXT");
  }
}
