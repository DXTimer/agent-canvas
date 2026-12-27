import { createMemoryJsonlCursorStore } from "../terminal/jsonl-cursor-store";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionDeletionActions, type SessionDeletionDatabase } from "./deletion-actions";
import { insertSession, insertUsage, listUsage } from "./store";

const session = (): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  title: "Historical work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
});

test("session deletion preserves historical usage rows and raw usage logs", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const record = session();
  insertSession(sqlite, record);
  insertUsage(sqlite, {
    id: "usage-1",
    sessionId: record.id,
    hostId: record.hostId,
    runtimeAdapter: record.runtimeAdapter,
    sessionTitle: record.title,
    sessionStatus: record.status,
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 100,
    cachedInputTokens: 50,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 25,
    reasoningOutputTokens: 10,
    totalTokens: 125,
    timestamp: "2026-07-01T00:04:00.000Z",
  });

  const root = mkdtempSync(join(tmpdir(), "agent-canvas-delete-"));
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(join(runtimeDir, "codex-cli", record.id), { recursive: true });
  writeFileSync(join(rawEventDir, `${record.id}.jsonl`), "{}\n");
  const rawUsagePath = join(rawEventDir, `${record.id}.usage.jsonl`);
  writeFileSync(rawUsagePath, "{}\n");
  const cursor = { offset: 0, device: 0, inode: 0, checkpoint: "" };
  const hookOffsets = createMemoryJsonlCursorStore();
  await hookOffsets.persist(`${record.id}:/tmp/hooks.jsonl`, cursor);
  const hookSeen = new Map([[`${record.id}:/tmp/hooks.jsonl`, new Set(["hook-1"])]]);
  const transcriptOffsets = createMemoryJsonlCursorStore();
  await transcriptOffsets.persist(`${record.id}:/tmp/transcript.jsonl`, cursor);

  const actions = createSessionDeletionActions({
    db: sqlite as unknown as SessionDeletionDatabase,
    rawEventDir,
    runtimeDir,
    hookOffsets,
    hookSeen,
    transcriptSeen: new Map(),
    transcriptOffsets,
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({ ok: true }) as T,
    cleanupRuntimeAdapter: () => undefined,
    forgetSessionBinding: () => undefined,
    clearRuntimeEvents: async () => undefined,
    closeTerminalClients: () => undefined,
    emitDelta: () => undefined,
    now: () => "2026-07-01T00:10:00.000Z",
  });

  await actions.deleteLocalSession(record.id);

  expect(listUsage(sqlite, record.id)).toHaveLength(1);
  expect(existsSync(rawUsagePath)).toBe(true);
  expect(sqlite.prepare("SELECT id FROM sessions WHERE id = ?").get(record.id)).toBeNull();
  expect(
    sqlite.prepare("SELECT deleted_at FROM session_tombstones WHERE session_id = ?").get(record.id),
  ).toEqual({ deleted_at: "2026-07-01T00:10:00.000Z" });
  // The store no longer exposes its map; what matters is that the session's
  // positions are gone, which is what a later pass would read.
  expect(hookOffsets.get(`${record.id}:/tmp/hooks.jsonl`)).toBeUndefined();
  expect(hookSeen.size).toBe(0);
  expect(transcriptOffsets.get(`${record.id}:/tmp/transcript.jsonl`)).toBeUndefined();
});
