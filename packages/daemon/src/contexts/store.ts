import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { contextFromRow } from "./records";

type ContextStoreStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type ContextStoreDatabase = {
  prepare(sql: string): ContextStoreStatement;
};

export function persistContext(db: ContextStoreDatabase, context: FilesystemContextRecord) {
  db.prepare(
    `
      INSERT INTO filesystem_contexts (
        id,
        host_id,
        path,
        type,
        label,
        repo_json,
        owner_session_id,
        created_from_context_id,
        managed_by,
        cleanup_policy,
        created_at,
        last_used_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        path = excluded.path,
        type = excluded.type,
        label = excluded.label,
        repo_json = excluded.repo_json,
        owner_session_id = COALESCE(excluded.owner_session_id, filesystem_contexts.owner_session_id),
        created_from_context_id = COALESCE(excluded.created_from_context_id, filesystem_contexts.created_from_context_id),
        managed_by = COALESCE(excluded.managed_by, filesystem_contexts.managed_by),
        cleanup_policy = COALESCE(excluded.cleanup_policy, filesystem_contexts.cleanup_policy),
        last_used_at = excluded.last_used_at
    `,
  ).run(
    context.id,
    context.hostId,
    context.path,
    context.type,
    context.label,
    context.repo ? JSON.stringify(context.repo) : null,
    context.ownerSessionId ?? null,
    context.createdFromContextId ?? null,
    context.managedBy ?? null,
    context.cleanupPolicy ?? null,
    context.createdAt,
    context.lastUsedAt,
  );
}

export function listContexts(db: ContextStoreDatabase): FilesystemContextRecord[] {
  return db
    .prepare("SELECT * FROM filesystem_contexts ORDER BY label ASC")
    .all()
    .map((row) => contextFromRow(row as Record<string, unknown>));
}

export function deleteContext(db: ContextStoreDatabase, contextId: string) {
  db.prepare("DELETE FROM filesystem_contexts WHERE id = ?").run(contextId);
}
