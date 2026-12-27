import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AttentionItemRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { listAttention, persistAttention, resolveSessionAttentionItems } from "./store";

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

function item(overrides: Partial<AttentionItemRecord> = {}): AttentionItemRecord {
  return {
    id: "attn-1",
    hostId: "host-1",
    sessionId: "session-1",
    type: "needs_input",
    severity: "normal",
    title: "Needs input",
    body: "body",
    suggestedActions: ["Reply"],
    createdAt: "2026-09-01T00:00:00.000Z",
    state: "open",
    ...overrides,
  } as AttentionItemRecord;
}

test("resolves every open item for the session and returns just those", () => {
  const db = database();
  persistAttention(db, item({ id: "open-1" }));
  persistAttention(db, item({ id: "open-2" }));
  persistAttention(db, item({ id: "other-session", sessionId: "session-2" }));
  persistAttention(
    db,
    item({ id: "already", state: "resolved", resolvedAt: "2026-08-31T00:00:00.000Z" }),
  );

  const resolved = resolveSessionAttentionItems(db, "session-1", "2026-09-01T12:00:00.000Z");

  // Exactly the rows this call changed. The already-resolved one is not
  // included, which is what lets the caller emit one delta per row without
  // re-announcing old ones.
  expect(resolved.map((i) => i.id).sort()).toEqual(["open-1", "open-2"]);
  for (const item of resolved) {
    expect(item.state).toBe("resolved");
    expect(item.resolvedAt).toBe("2026-09-01T12:00:00.000Z");
  }
  // The earlier resolution keeps its own timestamp.
  const stored = listAttention(db);
  expect(stored.find((i) => i.id === "already")?.resolvedAt).toBe("2026-08-31T00:00:00.000Z");
  expect(stored.find((i) => i.id === "other-session")?.state).toBe("open");
  db.close();
});

test("resolving twice changes nothing the second time", () => {
  const db = database();
  persistAttention(db, item({ id: "open-1" }));

  expect(resolveSessionAttentionItems(db, "session-1", "2026-09-01T12:00:00.000Z")).toHaveLength(1);
  expect(resolveSessionAttentionItems(db, "session-1", "2026-09-01T13:00:00.000Z")).toEqual([]);

  expect(listAttention(db)[0]?.resolvedAt).toBe("2026-09-01T12:00:00.000Z");
  db.close();
});

test("a session with nothing open reports nothing, which is the common case", () => {
  const db = database();
  expect(resolveSessionAttentionItems(db, "session-1", "2026-09-01T12:00:00.000Z")).toEqual([]);
  db.close();
});

test("the returned records survive the round trip intact", () => {
  // They are handed straight to clients as deltas, so the row has to rebuild
  // into the same record the per-item path used to emit.
  const db = database();
  persistAttention(db, item({ id: "open-1", severity: "high", suggestedActions: ["A", "B"] }));

  const [resolved] = resolveSessionAttentionItems(db, "session-1", "2026-09-01T12:00:00.000Z");

  expect(resolved).toMatchObject({
    id: "open-1",
    hostId: "host-1",
    sessionId: "session-1",
    type: "needs_input",
    severity: "high",
    title: "Needs input",
    body: "body",
    suggestedActions: ["A", "B"],
    state: "resolved",
  });
  db.close();
});
