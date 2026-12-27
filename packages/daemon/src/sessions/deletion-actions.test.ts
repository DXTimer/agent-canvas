import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SessionRecord, SseDelta } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createMemoryJsonlCursorStore } from "../terminal/jsonl-cursor-store";
import { createSessionDeletionActions, type SessionDeletionDatabase } from "./deletion-actions";
import { getSession, insertSession } from "./store";

function fixture(cleanup: () => Promise<void>) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const session: SessionRecord = {
    id: "adopted-session",
    hostId: "local",
    contextId: "context",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "External worker",
    prompt: "",
    createdAt: "2026-09-30T00:00:00Z",
    updatedAt: "2026-09-30T00:00:00Z",
    externalClaudeBackground: { backgroundId: "native-worker", configDir: "/tmp/claude-profile" },
  };
  insertSession(db, session);
  const root = mkdtempSync(join(tmpdir(), "canvas-native-delete-test-"));
  const rawEventDir = join(root, "raw");
  const runtimeDir = join(root, "runtime");
  const sessionRuntimeDir = join(runtimeDir, "claude-code", session.id);
  mkdirSync(rawEventDir);
  mkdirSync(sessionRuntimeDir, { recursive: true });
  const rawEventPath = join(rawEventDir, `${session.id}.jsonl`);
  writeFileSync(rawEventPath, "{}\n");
  writeFileSync(join(sessionRuntimeDir, "hook-events.jsonl"), "{}\n");
  const hookSeen = new Map([[`${session.id}:/tmp/hooks.jsonl`, new Set(["hook-1"])]]);
  const transcriptSeen = new Map([[session.id, new Set(["message-1"])]]);
  const stages: string[] = [];
  const deltas: SseDelta[] = [];
  const actions = createSessionDeletionActions({
    db: db as unknown as SessionDeletionDatabase,
    rawEventDir,
    runtimeDir,
    hookOffsets: createMemoryJsonlCursorStore(),
    hookSeen,
    transcriptSeen,
    transcriptOffsets: createMemoryJsonlCursorStore(),
    getSession: (id) => getSession(db, id),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    cleanupRuntimeAdapter: async () => {
      stages.push("cleanup");
      await cleanup();
      stages.push("native-stopped");
    },
    forgetSessionBinding: () => {
      stages.push("forget-binding");
    },
    clearRuntimeEvents: async () => {
      stages.push("clear-events");
    },
    closeTerminalClients: () => {
      stages.push("close-terminal");
    },
    emitDelta: (delta) => {
      deltas.push(delta);
    },
    now: () => "2026-09-30T00:10:00Z",
  });
  return {
    db,
    session,
    stages,
    deltas,
    actions,
    rawEventPath,
    sessionRuntimeDir,
    hookSeen,
    transcriptSeen,
    dispose() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("deletion waits for native shutdown before forgetting bindings, history, or files", async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(() => gate.promise);
  try {
    const deleting = f.actions.deleteLocalSession(f.session.id);
    expect(f.stages).toEqual(["cleanup"]);
    expect(getSession(f.db, f.session.id)?.status).toBe("running");
    expect(existsSync(f.rawEventPath)).toBe(true);
    expect(existsSync(f.sessionRuntimeDir)).toBe(true);
    expect(f.deltas).toEqual([]);
    gate.resolve();
    await deleting;
    expect(f.stages).toEqual([
      "cleanup",
      "native-stopped",
      "forget-binding",
      "clear-events",
      "close-terminal",
    ]);
    expect(getSession(f.db, f.session.id)).toBeUndefined();
    expect(existsSync(f.rawEventPath)).toBe(false);
    expect(existsSync(f.sessionRuntimeDir)).toBe(false);
    expect(f.deltas.at(-1)).toEqual({ kind: "session_deleted", sessionId: f.session.id });
  } finally {
    f.dispose();
  }
});

test("failed native shutdown retains the complete Canvas session for retry", async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(() => gate.promise);
  try {
    const deleting = f.actions.deleteLocalSession(f.session.id);
    const failure = deleting.catch((error: unknown) => error);
    gate.reject(new Error("Native stop could not be confirmed"));
    expect(await failure).toEqual(new Error("Native stop could not be confirmed"));
    expect(f.stages).toEqual(["cleanup"]);
    expect(getSession(f.db, f.session.id)?.status).toBe("running");
    expect(
      f.db
        .prepare("SELECT session_id FROM session_tombstones WHERE session_id = ?")
        .get(f.session.id),
    ).toBeNull();
    expect(existsSync(f.rawEventPath)).toBe(true);
    expect(existsSync(f.sessionRuntimeDir)).toBe(true);
    expect(f.hookSeen.size).toBe(1);
    expect(f.transcriptSeen.size).toBe(1);
    expect(f.deltas).toEqual([]);
  } finally {
    f.dispose();
  }
});
