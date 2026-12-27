import type { LibraryMcpVariant, LibrarySkillVariant } from "@agent-canvas/shared";

type LibraryVariantStoreStatement = {
  run(...params: unknown[]): unknown;
};

export type LibraryVariantStoreDatabase = {
  prepare(sql: string): LibraryVariantStoreStatement;
};

export function persistSkillVariant(db: LibraryVariantStoreDatabase, variant: LibrarySkillVariant) {
  db.prepare(
    `
    INSERT INTO library_skill_variants (
      id,
      skill_id,
      name,
      harness,
      source,
      scope,
      host_id,
      context_id,
      locator,
      path,
      registry_id,
      version,
      hash,
      files_json,
      created_at,
      last_seen_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      skill_id = excluded.skill_id,
      name = excluded.name,
      harness = excluded.harness,
      source = excluded.source,
      scope = excluded.scope,
      host_id = excluded.host_id,
      context_id = excluded.context_id,
      locator = excluded.locator,
      path = excluded.path,
      registry_id = excluded.registry_id,
      version = excluded.version,
      hash = excluded.hash,
      files_json = excluded.files_json,
      last_seen_at = excluded.last_seen_at
  `,
  ).run(
    variant.id,
    variant.skillId,
    variant.name,
    variant.harness,
    variant.source,
    variant.scope,
    variant.hostId,
    variant.contextId ?? null,
    variant.locator,
    variant.path ?? null,
    variant.registryId ?? null,
    variant.version,
    variant.hash,
    JSON.stringify(variant.files),
    variant.createdAt,
    variant.lastSeenAt,
  );
}

export function persistMcpVariant(db: LibraryVariantStoreDatabase, variant: LibraryMcpVariant) {
  db.prepare(
    `
    INSERT INTO library_mcp_variants (
      id,
      mcp_id,
      name,
      harness,
      scope,
      host_id,
      context_id,
      path,
      project_path,
      transport,
      version,
      hash,
      env_json,
      command,
      args_json,
      url,
      created_at,
      last_seen_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      mcp_id = excluded.mcp_id,
      name = excluded.name,
      harness = excluded.harness,
      scope = excluded.scope,
      host_id = excluded.host_id,
      context_id = excluded.context_id,
      path = excluded.path,
      project_path = excluded.project_path,
      transport = excluded.transport,
      version = excluded.version,
      hash = excluded.hash,
      env_json = excluded.env_json,
      command = excluded.command,
      args_json = excluded.args_json,
      url = excluded.url,
      last_seen_at = excluded.last_seen_at
  `,
  ).run(
    variant.id,
    variant.mcpId,
    variant.name,
    variant.harness,
    variant.scope,
    variant.hostId,
    variant.contextId ?? null,
    variant.path,
    variant.projectPath ?? null,
    variant.transport,
    variant.version,
    variant.hash,
    JSON.stringify(variant.env),
    variant.command ?? null,
    JSON.stringify(variant.args),
    variant.url ?? null,
    variant.createdAt,
    variant.lastSeenAt,
  );
}
