import type { LibraryManagedSkill } from "@agent-canvas/shared";

type ManagedSkillStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type ManagedSkillDatabase = {
  prepare(sql: string): ManagedSkillStatement;
};

function managedSkillFromRow(row: Record<string, unknown>): LibraryManagedSkill {
  return {
    id: String(row.id),
    skillId: String(row.skill_id),
    name: String(row.name),
    desc: String(row.desc),
    revision: String(row.revision),
    files: JSON.parse(String(row.files_json || "[]")) as string[],
    ownerHostId: String(row.owner_host_id),
    sourceVariantIds: JSON.parse(String(row.source_variant_ids_json || "[]")) as string[],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listManagedSkills(db: ManagedSkillDatabase): LibraryManagedSkill[] {
  return db
    .prepare("SELECT * FROM library_managed_skills ORDER BY name COLLATE NOCASE")
    .all()
    .map((row) => managedSkillFromRow(row as Record<string, unknown>));
}

export function getManagedSkill(
  db: ManagedSkillDatabase,
  ownerHostId: string,
  skillId: string,
): LibraryManagedSkill | undefined {
  const row = db
    .prepare("SELECT * FROM library_managed_skills WHERE owner_host_id = ? AND skill_id = ?")
    .get(ownerHostId, skillId);
  return row ? managedSkillFromRow(row as Record<string, unknown>) : undefined;
}

export function persistManagedSkill(db: ManagedSkillDatabase, skill: LibraryManagedSkill) {
  db.prepare(
    `
    INSERT INTO library_managed_skills (
      id,
      skill_id,
      name,
      desc,
      revision,
      files_json,
      owner_host_id,
      source_variant_ids_json,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      desc = excluded.desc,
      revision = excluded.revision,
      files_json = excluded.files_json,
      source_variant_ids_json = excluded.source_variant_ids_json,
      updated_at = excluded.updated_at
  `,
  ).run(
    skill.id,
    skill.skillId,
    skill.name,
    skill.desc,
    skill.revision,
    JSON.stringify(skill.files),
    skill.ownerHostId,
    JSON.stringify(skill.sourceVariantIds),
    skill.createdAt,
    skill.updatedAt,
  );
}
