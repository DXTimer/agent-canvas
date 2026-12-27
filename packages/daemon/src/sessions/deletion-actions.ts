import { randomUUID } from "node:crypto";
import { existsSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type {
  HostRecord,
  NormalizedEventRecord,
  SessionRecord,
  SseDelta,
} from "@agent-canvas/shared";
import { touchCanvas } from "../canvas/canvas-store-queries";
import { createGraphManager } from "../canvas/graph-manager";
import { httpError } from "../http";
import type { JsonlCursorStore } from "../terminal/jsonl-cursor-store";

type SessionDeletionStatement = {
  all<T = Record<string, never>>(...params: unknown[]): T[];
  get<T = Record<string, never>>(...params: unknown[]): T;
  run(...params: unknown[]): unknown;
};

export type SessionDeletionDatabase = {
  prepare(sql: string): SessionDeletionStatement;
};

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createSessionDeletionActions({
  db,
  rawEventDir,
  runtimeDir,
  hookOffsets,
  hookSeen,
  transcriptSeen,
  transcriptOffsets,
  getSession,
  remoteHostForSession,
  fetchSignedJson,
  cleanupRuntimeAdapter,
  forgetSessionBinding,
  clearRuntimeEvents,
  closeTerminalClients,
  emitDelta,
  now,
}: {
  db: SessionDeletionDatabase;
  rawEventDir: string;
  runtimeDir: string;
  hookOffsets: JsonlCursorStore;
  hookSeen: Map<string, Set<string>>;
  transcriptSeen: Map<string, Set<string>>;
  transcriptOffsets: JsonlCursorStore;
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  cleanupRuntimeAdapter: (session: SessionRecord) => void | Promise<void>;
  /** Drop the persisted provider binding for a deleted session. */
  forgetSessionBinding: (sessionId: string) => void;
  /** Drop the in-memory RuntimeEvent backfill buffer for a deleted session. */
  clearRuntimeEvents: (sessionId: string) => Promise<void>;
  closeTerminalClients: (sessionId: string) => void;
  emitDelta: (delta: SseDelta) => void;
  now: () => string;
}) {
  const deleteLocalSession = async (sessionId: string) => {
    const session = getSession(sessionId);
    if (!session) {
      throw httpError(404, `Unknown session: ${sessionId}`);
    }

    // Preserve bindings, history and artifacts if the native worker cannot be
    // stopped. Detaching its terminal alone does not prove it stopped.
    await cleanupRuntimeAdapter(session);
    forgetSessionBinding(sessionId);
    // Awaited, not fired and forgotten: the delete and any append still in
    // flight for this session share the worker's queue, and only awaiting here
    // keeps them in the order they were issued.
    await clearRuntimeEvents(sessionId);
    closeTerminalClients(sessionId);

    const graph = createGraphManager(db);
    const sessionObjects = graph
      .listObjects()
      .filter(
        (object) =>
          object.referencedRecordKind === "session" && object.referencedRecordId === sessionId,
      );
    const timestamp = now();
    for (const object of sessionObjects) {
      graph.archiveObject(object.id, timestamp);
    }
    const affectedCanvasIds = new Set<string>();
    for (const event of graph.drainEvents()) {
      if (event.kind === "presentation") {
        affectedCanvasIds.add(event.canvasId);
        emitDelta({ kind: "canvas", canvasId: event.canvasId });
      }
    }
    for (const canvasId of affectedCanvasIds) touchCanvas(db, canvasId, timestamp);
    db.prepare(
      `
        INSERT INTO session_tombstones (session_id, deleted_at)
        VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at
      `,
    ).run(sessionId, timestamp);
    db.prepare("DELETE FROM events WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM github_pull_request_candidates WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM session_pull_requests WHERE session_id = ?").run(sessionId);
    db.prepare(
      `DELETE FROM github_pull_request_status_history
       WHERE pull_request_id NOT IN (SELECT pull_request_id FROM session_pull_requests)`,
    ).run();
    db.prepare(
      `DELETE FROM github_pull_requests
       WHERE id NOT IN (SELECT pull_request_id FROM session_pull_requests)`,
    ).run();
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);

    await hookOffsets.forgetSession(sessionId);
    deleteSessionPathState(hookSeen, sessionId);
    transcriptSeen.delete(sessionId);
    await transcriptOffsets.forgetSession(sessionId);

    const rawEventPath = join(rawEventDir, `${sessionId}.jsonl`);
    if (existsSync(rawEventPath)) unlinkSync(rawEventPath);

    const sessionRuntimeDir = join(runtimeDir, session.runtimeAdapter, sessionId);
    if (existsSync(sessionRuntimeDir)) rmSync(sessionRuntimeDir, { recursive: true, force: true });

    emitDelta({
      kind: "event",
      event: {
        id: randomUUID(),
        sessionId,
        type: "session_stopped",
        level: "info",
        summary: "Session deleted.",
        timestamp: now(),
      } satisfies NormalizedEventRecord,
    });
    emitDelta({ kind: "session_deleted", sessionId });

    return { ok: true, deletedSessionId: sessionId };
  };

  const deleteSession = async (sessionId: string) => {
    if (getSession(sessionId)) return await deleteLocalSession(sessionId);

    const remote = await remoteHostForSession(sessionId);
    if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
    return fetchSignedJson<{ ok: boolean; deletedSessionId?: string }>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}`,
      30_000,
      { method: "DELETE" },
    );
  };

  return { deleteLocalSession, deleteSession };
}

function deleteSessionPathState(map: Map<string, unknown>, sessionId: string) {
  const prefix = `${sessionId}:`;
  for (const key of map.keys()) {
    if (key === sessionId || key.startsWith(prefix)) map.delete(key);
  }
}
