import type { LibrarySkillTranslation, LibrarySkillTranslationLink } from "@agent-canvas/shared";
import { skillTranslationFromRow, skillTranslationLinkFromRow } from "./records";

type SkillTranslationStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type SkillTranslationDatabase = {
  prepare(sql: string): SkillTranslationStatement;
};

export function listSkillTranslationLinks(
  db: SkillTranslationDatabase,
  skillId?: string,
): LibrarySkillTranslationLink[] {
  const rows = skillId
    ? db
        .prepare(
          "SELECT * FROM library_skill_translation_links WHERE skill_id = ? ORDER BY updated_at DESC",
        )
        .all(skillId)
    : db.prepare("SELECT * FROM library_skill_translation_links ORDER BY updated_at DESC").all();
  return rows.map((row) => skillTranslationLinkFromRow(row as Record<string, unknown>));
}

export function persistSkillTranslationLink(
  db: SkillTranslationDatabase,
  link: LibrarySkillTranslationLink,
) {
  db.prepare(
    `
    INSERT INTO library_skill_translation_links (
      id,
      skill_id,
      source_variant_id,
      target_variant_id,
      source_harness,
      target_harness,
      host_id,
      source_baseline_hash,
      target_baseline_hash,
      last_translation_id,
      status,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_variant_id = excluded.source_variant_id,
      target_variant_id = excluded.target_variant_id,
      source_harness = excluded.source_harness,
      target_harness = excluded.target_harness,
      source_baseline_hash = excluded.source_baseline_hash,
      target_baseline_hash = excluded.target_baseline_hash,
      last_translation_id = excluded.last_translation_id,
      status = excluded.status,
      updated_at = excluded.updated_at
  `,
  ).run(
    link.id,
    link.skillId,
    link.sourceVariantId,
    link.targetVariantId,
    link.sourceHarness,
    link.targetHarness,
    link.hostId,
    link.sourceBaselineHash,
    link.targetBaselineHash,
    link.lastTranslationId ?? null,
    link.status,
    link.createdAt,
    link.updatedAt,
  );
}

export function listSkillTranslations(
  db: SkillTranslationDatabase,
  skillId?: string,
): LibrarySkillTranslation[] {
  const rows = skillId
    ? db
        .prepare(
          "SELECT * FROM library_skill_translations WHERE skill_id = ? ORDER BY created_at DESC",
        )
        .all(skillId)
    : db.prepare("SELECT * FROM library_skill_translations ORDER BY created_at DESC").all();
  return rows.map((row) => skillTranslationFromRow(row as Record<string, unknown>));
}

export function persistSkillTranslation(
  db: SkillTranslationDatabase,
  translation: LibrarySkillTranslation,
) {
  db.prepare(
    `
    INSERT INTO library_skill_translations (
      id,
      skill_id,
      source_harness,
      target_harness,
      source_variant_id,
      target_variant_id,
      host_id,
      context_id,
      source_path,
      staging_path,
      target_path,
      source_hash,
      target_hash,
      output_hash,
      session_id,
      status,
      error,
      created_at,
      updated_at,
      completed_at,
      promoted_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_variant_id = excluded.source_variant_id,
      target_variant_id = excluded.target_variant_id,
      source_hash = excluded.source_hash,
      target_hash = excluded.target_hash,
      output_hash = excluded.output_hash,
      session_id = excluded.session_id,
      status = excluded.status,
      error = excluded.error,
      updated_at = excluded.updated_at,
      completed_at = excluded.completed_at,
      promoted_at = excluded.promoted_at
  `,
  ).run(
    translation.id,
    translation.skillId,
    translation.sourceHarness,
    translation.targetHarness,
    translation.sourceVariantId ?? null,
    translation.targetVariantId ?? null,
    translation.hostId,
    translation.contextId,
    translation.sourcePath,
    translation.stagingPath,
    translation.targetPath,
    translation.sourceHash ?? null,
    translation.targetHash ?? null,
    translation.outputHash ?? null,
    translation.sessionId ?? null,
    translation.status,
    translation.error ?? null,
    translation.createdAt,
    translation.updatedAt,
    translation.completedAt ?? null,
    translation.promotedAt ?? null,
  );
}
