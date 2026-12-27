import type { LibraryPreset, LibrarySetup } from "@agent-canvas/shared";

type CompositionStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type CompositionDatabase = {
  prepare(sql: string): CompositionStatement;
};

function setupFromRow(row: Record<string, unknown>): LibrarySetup {
  return {
    id: String(row.id),
    name: String(row.name),
    target: {
      hostId: String(row.host_id),
      harness: String(row.harness) as LibrarySetup["target"]["harness"],
      scope: String(row.scope) as LibrarySetup["target"]["scope"],
      projectPath: row.project_path ? String(row.project_path) : undefined,
      contextId: row.context_id ? String(row.context_id) : undefined,
    },
    items: JSON.parse(String(row.items_json || "[]")) as LibrarySetup["items"],
    appliedItems: JSON.parse(
      String(row.applied_items_json || "[]"),
    ) as LibrarySetup["appliedItems"],
    status: String(row.status) as LibrarySetup["status"],
    lastAppliedAt: row.last_applied_at ? String(row.last_applied_at) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function presetFromRow(row: Record<string, unknown>): LibraryPreset {
  return {
    id: String(row.id),
    ownerHostId: String(row.owner_host_id),
    name: String(row.name),
    color: String(row.color),
    desc: String(row.desc),
    items: JSON.parse(String(row.items_json || "[]")) as LibraryPreset["items"],
    target: row.target_json
      ? (JSON.parse(String(row.target_json)) as LibraryPreset["target"])
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listLibrarySetups(db: CompositionDatabase): LibrarySetup[] {
  return db
    .prepare("SELECT * FROM library_setups ORDER BY name COLLATE NOCASE")
    .all()
    .map((row) => setupFromRow(row as Record<string, unknown>));
}

export function getLibrarySetup(db: CompositionDatabase, id: string): LibrarySetup | undefined {
  const row = db.prepare("SELECT * FROM library_setups WHERE id = ?").get(id);
  return row ? setupFromRow(row as Record<string, unknown>) : undefined;
}

export function persistLibrarySetup(db: CompositionDatabase, setup: LibrarySetup) {
  db.prepare(
    `
    INSERT INTO library_setups (
      id, name, host_id, harness, scope, project_path, context_id, items_json,
      applied_items_json, status, last_applied_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      items_json = excluded.items_json,
      applied_items_json = excluded.applied_items_json,
      status = excluded.status,
      last_applied_at = excluded.last_applied_at,
      updated_at = excluded.updated_at
  `,
  ).run(
    setup.id,
    setup.name,
    setup.target.hostId,
    setup.target.harness,
    setup.target.scope,
    setup.target.projectPath ?? null,
    setup.target.contextId ?? null,
    JSON.stringify(setup.items),
    JSON.stringify(setup.appliedItems),
    setup.status,
    setup.lastAppliedAt ?? null,
    setup.createdAt,
    setup.updatedAt,
  );
}

export function listLibraryPresets(db: CompositionDatabase): LibraryPreset[] {
  return db
    .prepare("SELECT * FROM library_presets ORDER BY name COLLATE NOCASE")
    .all()
    .map((row) => presetFromRow(row as Record<string, unknown>));
}

export function getLibraryPreset(db: CompositionDatabase, id: string): LibraryPreset | undefined {
  const row = db.prepare("SELECT * FROM library_presets WHERE id = ?").get(id);
  return row ? presetFromRow(row as Record<string, unknown>) : undefined;
}

export function persistLibraryPreset(db: CompositionDatabase, preset: LibraryPreset) {
  db.prepare(
    `
    INSERT INTO library_presets (
      id, owner_host_id, name, color, desc, items_json, target_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      color = excluded.color,
      desc = excluded.desc,
      items_json = excluded.items_json,
      target_json = excluded.target_json,
      updated_at = excluded.updated_at
  `,
  ).run(
    preset.id,
    preset.ownerHostId,
    preset.name,
    preset.color,
    preset.desc,
    JSON.stringify(preset.items),
    preset.target ? JSON.stringify(preset.target) : null,
    preset.createdAt,
    preset.updatedAt,
  );
}

export function deleteLibraryPreset(db: CompositionDatabase, id: string) {
  db.prepare("DELETE FROM library_presets WHERE id = ?").run(id);
}
