import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { insertSession, searchSessions } from "./store";

function insert(db: Database, id: string, title: string, prompt: string, hostId = "host-1") {
  insertSession(db, {
    id,
    hostId,
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "finished",
    title,
    prompt,
    createdAt: "2026-08-06T00:00:00.000Z",
    updatedAt: "2026-08-06T00:00:00.000Z",
  } satisfies SessionRecord);
}

describe("server-backed session search", () => {
  test("finds title, prompt, and normalized conversation content with host scoping", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    insert(db, "title-hit", "OAuth review", "Inspect the provider");
    insert(db, "conversation-hit", "Runtime work", "Inspect the daemon");
    insert(db, "remote-hit", "OAuth remote", "Inspect", "host-2");
    db.prepare(
      `INSERT INTO events (id, session_id, type, level, summary, body, timestamp)
       VALUES (?, ?, 'message', 'info', ?, ?, ?)`,
    ).run(
      "event-1",
      "conversation-hit",
      "Assistant response",
      "The MCP oauth lock is shared across isolated homes.",
      "2026-08-06T00:01:00.000Z",
    );

    const result = searchSessions(db, { query: "oauth", hostId: "host-1" });
    expect(result.sessions.map((session) => session.id).sort()).toEqual([
      "conversation-hit",
      "title-hit",
    ]);
    expect(result.matches.find((match) => match.sessionId === "title-hit")?.field).toBe("title");
    expect(result.matches.find((match) => match.sessionId === "conversation-hit")).toMatchObject({
      field: "conversation",
      snippet: "The MCP oauth lock is shared across isolated homes.",
    });
  });

  test("escapes LIKE wildcards and rejects unbounded requests", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    insert(db, "literal", "Investigate 100% CPU", "No wildcard");
    insert(db, "other", "Investigate CPU", "No wildcard");
    expect(searchSessions(db, { query: "100%" }).sessions.map((session) => session.id)).toEqual([
      "literal",
    ]);
    expect(() => searchSessions(db, { query: "x" })).toThrow("between 2 and 512 bytes");
    expect(() => searchSessions(db, { query: "valid", limit: 101 })).toThrow("between 1 and 100");
  });
});
