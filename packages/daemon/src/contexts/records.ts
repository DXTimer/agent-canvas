import type { FilesystemContextRecord, FilesystemContextType } from "@agent-canvas/shared";

export function contextFromRow(row: Record<string, unknown>): FilesystemContextRecord {
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    path: String(row.path),
    type: row.type as FilesystemContextType,
    label: String(row.label),
    repo: row.repo_json ? JSON.parse(String(row.repo_json)) : undefined,
    ownerSessionId: row.owner_session_id ? String(row.owner_session_id) : undefined,
    createdFromContextId: row.created_from_context_id
      ? String(row.created_from_context_id)
      : undefined,
    managedBy: row.managed_by
      ? (String(row.managed_by) as FilesystemContextRecord["managedBy"])
      : undefined,
    cleanupPolicy: row.cleanup_policy
      ? (String(row.cleanup_policy) as FilesystemContextRecord["cleanupPolicy"])
      : undefined,
    createdAt: String(row.created_at),
    lastUsedAt: String(row.last_used_at),
  };
}

export function sortContexts(items: FilesystemContextRecord[]) {
  return [...items].sort((left, right) => {
    const labelDelta = left.label.localeCompare(right.label);
    if (labelDelta !== 0) return labelDelta;
    const hostDelta = left.hostId.localeCompare(right.hostId);
    if (hostDelta !== 0) return hostDelta;
    return left.path.localeCompare(right.path);
  });
}
