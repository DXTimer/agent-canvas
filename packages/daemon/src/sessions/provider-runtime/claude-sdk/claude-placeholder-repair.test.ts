import { authoritativeNativeBinding, persistNativeIdentity } from "../native-session-identity";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../../../db/schema";
import {
  ensureProviderInstance,
  insertSession,
  getSession,
  upsertProviderSessionBinding,
  getProviderSessionBinding,
} from "../../store";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { repairClaudePlaceholderIdentities } from "./claude-placeholder-repair";

const nativeId = "00000000-0000-4000-8000-000000000003";
function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = "2026-09-21T00:00:00.000Z";
  ensureProviderInstance(db, {
    id: "sdk",
    kind: "claude-code",
    transport: "claude-sdk",
    config: {},
    hostId: "host",
    label: "SDK",
    enabled: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insertSession(db, {
    id: "canvas",
    hostId: "host",
    contextId: "ctx",
    runtimeAdapter: "claude-code",
    adapterSessionId: "canvas",
    status: "running",
    prompt: "",
    title: "",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  upsertProviderSessionBinding(db, {
    sessionId: "canvas",
    providerInstanceId: "sdk",
    adapterSessionId: "canvas",
    resumeCursor: "canvas",
    status: "running",
  });
  let sequence = 0;
  const add = (overrides: Record<string, unknown> = {}) => {
    const event = {
      sessionId: "canvas",
      providerInstanceId: "sdk",
      providerKind: "claude-code",
      timestamp,
      threadId: nativeId,
      turnId: "turn",
      type: "turn_finished",
      stopReason: "end_turn",
      ...overrides,
    } as RuntimeEvent;
    sequence++;
    db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
      "canvas",
      `event:${sequence}`,
      sequence,
      sequence,
      JSON.stringify(event),
    );
  };
  return { db, add };
}

test("startup repairs exact poisoned identities atomically from durable completed root evidence and is idempotent", () => {
  const { db, add } = fixture();
  try {
    add();
    add();
    expect(repairClaudePlaceholderIdentities(db)).toEqual({ repaired: ["canvas"], unrepaired: [] });
    expect(getSession(db, "canvas")?.adapterSessionId).toBe(nativeId);
    expect(getProviderSessionBinding(db, "canvas")).toMatchObject({
      adapterSessionId: nativeId,
      resumeCursor: nativeId,
    });
    expect(repairClaudePlaceholderIdentities(db)).toEqual({ repaired: [], unrepaired: [] });
    expect(db.query("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual({ n: 2 });
  } finally {
    db.close();
  }
});

test("insufficient, child, failed, foreign and ambiguous native evidence remains unrepaired", () => {
  for (const events of [
    [],
    [{ parentThreadId: "parent" }],
    [{ parentTurnId: "parent-turn" }],
    [{ stopReason: "error_provider" }],
    [{ providerInstanceId: "foreign" }],
    [{ sessionId: "foreign" }],
    [{ threadId: "invalid" }],
    [{}, { threadId: "11111111-2222-3333-4444-555555555555" }],
  ]) {
    const { db, add } = fixture();
    try {
      for (const event of events) add(event);
      expect(repairClaudePlaceholderIdentities(db)).toEqual({
        repaired: [],
        unrepaired: ["canvas"],
      });
      expect(getSession(db, "canvas")?.adapterSessionId).toBe("canvas");
      expect(getProviderSessionBinding(db, "canvas")?.adapterSessionId).toBe("canvas");
    } finally {
      db.close();
    }
  }
});

test("real IDs or non-SDK bindings cannot be repaired by old evidence", () => {
  for (const sql of [
    "UPDATE sessions SET adapter_session_id = 'legitimate'",
    "UPDATE provider_session_bindings SET adapter_session_id = 'legitimate'",
    "UPDATE provider_instances SET transport = 'claude-pty'",
  ]) {
    const { db, add } = fixture();
    try {
      add();
      db.exec(sql);
      expect(repairClaudePlaceholderIdentities(db)).toEqual({ repaired: [], unrepaired: [] });
    } finally {
      db.close();
    }
  }
});

test("authoritative callback persists both identity halves atomically and rejects stale memory", () => {
  for (const fail of [false, true]) {
    const { db } = fixture();
    try {
      const session = getSession(db, "canvas")!,
        current = getProviderSessionBinding(db, "canvas")!;
      const next = authoritativeNativeBinding(session, current, "sdk", nativeId)!;
      if (fail)
        db.exec(
          "CREATE TRIGGER reject_binding BEFORE UPDATE ON provider_session_bindings BEGIN SELECT RAISE(ABORT, 'controlled storage failure'); END",
        );
      if (fail) {
        expect(() => persistNativeIdentity(db, session, current, next, "now")).toThrow(
          "controlled storage failure",
        );
        expect(getSession(db, "canvas")?.adapterSessionId).toBe("canvas");
        expect(getProviderSessionBinding(db, "canvas")?.adapterSessionId).toBe("canvas");
      } else {
        persistNativeIdentity(db, session, current, next, "now");
        expect(getSession(db, "canvas")?.adapterSessionId).toBe(nativeId);
        expect(getProviderSessionBinding(db, "canvas")?.resumeCursor).toBe(nativeId);
        expect(() => persistNativeIdentity(db, session, current, next, "later")).toThrow(
          "changed during adoption",
        );
        expect(getSession(db, "canvas")?.adapterSessionId).toBe(nativeId);
      }
    } finally {
      db.close();
    }
  }
});

test("stored identity repair keeps both halves aligned for Maestro-owned workers", () => {
  const { db, add } = fixture();
  try {
    db.exec(`INSERT INTO maestro_objectives(id,session_id,owner_id,state,record_json)
      VALUES ('objective','maestro','owner','active','{"workSessionIds":["canvas"]}');`);
    add();
    expect(repairClaudePlaceholderIdentities(db)).toEqual({ repaired: ["canvas"], unrepaired: [] });
    expect(getSession(db, "canvas")?.adapterSessionId).toBe(nativeId);
    expect(getProviderSessionBinding(db, "canvas")).toMatchObject({
      adapterSessionId: nativeId,
      resumeCursor: nativeId,
    });
    expect(repairClaudePlaceholderIdentities(db)).toEqual({ repaired: [], unrepaired: [] });
  } finally {
    db.close();
  }
});
