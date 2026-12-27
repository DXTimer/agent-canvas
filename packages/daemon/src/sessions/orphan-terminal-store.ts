import type { FilesystemContextRecord, RuntimeAdapter, SessionRecord } from "@agent-canvas/shared";
import { insertSession } from "./store";

type OrphanTerminalStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type OrphanTerminalDatabase = {
  prepare(sql: string): OrphanTerminalStatement;
};

export function isSessionTombstoned(db: OrphanTerminalDatabase, sessionId: string) {
  return Boolean(
    db
      .prepare("SELECT session_id FROM session_tombstones WHERE session_id = ? LIMIT 1")
      .get(sessionId),
  );
}

export function recoverOrphanTerminalSession({
  db,
  sessionId,
  hostId,
  contexts,
  cwd,
  observedAt,
}: {
  db: OrphanTerminalDatabase;
  sessionId: string;
  hostId: string;
  contexts: FilesystemContextRecord[];
  cwd?: string;
  observedAt: string;
}): SessionRecord | undefined {
  if (isSessionTombstoned(db, sessionId)) return undefined;
  const usage = db
    .prepare(
      `
        SELECT host_id, runtime_adapter, session_title, metadata_json, timestamp
        FROM session_usage
        WHERE session_id = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT 1
      `,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!usage) return undefined;

  const runtimeAdapter = usage.runtime_adapter;
  if (runtimeAdapter !== "claude-code" && runtimeAdapter !== "codex-cli") return undefined;
  const metadata = jsonObject(usage.metadata_json);
  const metadataContextId = stringValue(metadata?.contextId);
  const metadataCwd = stringValue(metadata?.cwd);
  const context =
    contexts.find((candidate) => candidate.ownerSessionId === sessionId) ??
    contexts.find((candidate) => candidate.id === metadataContextId) ??
    contexts.find((candidate) => candidate.path === cwd) ??
    contexts.find((candidate) => candidate.path === metadataCwd);
  const timestamp = validTimestamp(usage.timestamp) ?? observedAt;
  const title =
    stringValue(usage.session_title) ??
    stringValue(metadata?.sessionTitle) ??
    `Recovered session ${sessionId.slice(0, 8)}`;
  const recovered: SessionRecord = {
    id: sessionId,
    hostId,
    contextId: context?.id ?? `recovered:${sessionId}`,
    runtimeAdapter: runtimeAdapter as RuntimeAdapter,
    status: "running",
    title,
    prompt:
      stringValue(metadata?.prompt) ??
      "Recovered from a live rmux terminal after its session record was missing.",
    adapterSessionId: stringValue(metadata?.adapterSessionId),
    createdAt: timestamp,
    updatedAt: observedAt,
  };
  insertSession(db, recovered);
  return recovered;
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function validTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}
