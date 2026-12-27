import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createAgentSessionOrchestrationCapabilities } from "./agent-session-orchestration-capabilities";

const AT = "2026-07-18T18:00:00.000Z";

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let now = AT;
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => now,
  });
  const session = {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Agent",
    prompt: "Work",
    createdAt: AT,
    updatedAt: AT,
  } satisfies SessionRecord;
  db.prepare(
    `INSERT INTO sessions (
       id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.hostId,
    session.contextId,
    session.runtimeAdapter,
    session.status,
    session.title,
    session.prompt,
    session.createdAt,
    session.updatedAt,
  );
  return {
    db,
    session,
    capabilities,
    setNow: (value: string) => {
      now = value;
    },
  };
}

describe("agent-session orchestration capabilities", () => {
  test("stores only a digest and authorizes the exact bounded operation", async () => {
    const { db, session, capabilities } = harness();
    const issued = capabilities.issue(session, { operations: ["work.read"] });
    const row = db
      .prepare("SELECT * FROM agent_session_orchestration_capabilities")
      .get() as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(issued.token);
    expect(String(row.token_digest)).toHaveLength(64);
    expect(capabilities.authorize(issued.token, "work.read")).toMatchObject({
      sessionId: session.id,
      operation: "work.read",
    });
    expect(() => capabilities.authorize(issued.token, "work.start")).toThrow("not granted");
  });

  test("normal sessions receive generic source administration without sample evaluation", () => {
    const { session, capabilities } = harness();
    const issued = capabilities.issue(session);

    expect(capabilities.authorize(issued.token, "generic_webhook.read")).toMatchObject({
      sessionId: session.id,
      operation: "generic_webhook.read",
    });
    expect(capabilities.authorize(issued.token, "generic_webhook.write")).toMatchObject({
      sessionId: session.id,
      operation: "generic_webhook.write",
    });
    expect(() => capabilities.authorize(issued.token, "generic_webhook.test")).toThrow(
      "not granted",
    );
  });

  test("keeps generic source administration denied for an explicitly restricted session", () => {
    const { session, capabilities } = harness();
    const issued = capabilities.issue(session, { operations: ["work.read"] });

    expect(() => capabilities.authorize(issued.token, "generic_webhook.read")).toThrow(
      "not granted",
    );
    expect(() => capabilities.authorize(issued.token, "generic_webhook.write")).toThrow(
      "not granted",
    );
  });

  test("expires and revokes with the owning session", async () => {
    const { db, session, capabilities, setNow } = harness();
    const expiring = capabilities.issue(session, { ttlSeconds: 60 });
    setNow("2026-07-18T18:01:01.000Z");
    expect(() => capabilities.authorize(expiring.token, "work.read")).toThrow("expired");
    expect(
      db
        .prepare("SELECT state FROM agent_session_orchestration_capabilities WHERE id = ?")
        .get(expiring.capability.id),
    ).toEqual({ state: "expired" });

    const active = capabilities.issue(session);
    await capabilities.revokeSession(session.id);
    expect(() => capabilities.authorize(active.token, "work.read")).toThrow("revoked");
  });

  test("malformed or impossible expiry fails closed before authorization can renew it", () => {
    const { db, session, capabilities } = harness();
    const malformed = capabilities.issue(session, { operations: ["work.read"] });
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET expires_at = ? WHERE id = ?",
    ).run("not-a-timestamp", malformed.capability.id);

    expect(() => capabilities.authorize(malformed.token, "work.read")).toThrow("malformed");
    expect(
      db
        .prepare(
          `SELECT state, expires_at, last_used_at
           FROM agent_session_orchestration_capabilities WHERE id = ?`,
        )
        .get(malformed.capability.id),
    ).toEqual({ state: "expired", expires_at: "not-a-timestamp", last_used_at: null });

    const farFuture = capabilities.issue(session, { operations: ["work.read"] });
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET expires_at = ? WHERE id = ?",
    ).run("2036-07-18T18:00:00.000Z", farFuture.capability.id);
    expect(() => capabilities.authenticate(farFuture.token)).toThrow("malformed");
    expect(
      db
        .prepare("SELECT state FROM agent_session_orchestration_capabilities WHERE id = ?")
        .get(farFuture.capability.id),
    ).toEqual({ state: "expired" });
  });

  test("malformed operations fail closed before authorization can renew authority", () => {
    const { db, session, capabilities } = harness();
    for (const operations of [
      "not-json",
      JSON.stringify("work.read"),
      JSON.stringify([]),
      JSON.stringify(["work.read", "work.read"]),
      JSON.stringify(["work.read", "workflow.unregistered"]),
    ]) {
      const issued = capabilities.issue(session, { operations: ["work.read"] });
      db.prepare(
        "UPDATE agent_session_orchestration_capabilities SET operations_json = ? WHERE id = ?",
      ).run(operations, issued.capability.id);
      expect(() => capabilities.authorize(issued.token, "work.read")).toThrow("malformed");
      expect(
        db
          .prepare("SELECT last_used_at FROM agent_session_orchestration_capabilities WHERE id = ?")
          .get(issued.capability.id),
      ).toEqual({ last_used_at: null });
    }
  });

  test("slides expiry on authorized use and live provider activity", async () => {
    const { db, session, capabilities, setNow } = harness();
    const issued = capabilities.issue(session, { ttlSeconds: 60 });

    setNow("2026-07-18T18:00:30.000Z");
    capabilities.authorize(issued.token, "work.read");
    expect(
      db
        .prepare(
          `SELECT expires_at, last_used_at
           FROM agent_session_orchestration_capabilities WHERE id = ?`,
        )
        .get(issued.capability.id),
    ).toEqual({
      expires_at: "2026-07-18T18:01:30.000Z",
      last_used_at: "2026-07-18T18:00:30.000Z",
    });

    setNow("2026-07-18T18:01:20.000Z");
    await capabilities.touchSession(session.id);
    const touched = db
      .prepare(
        `SELECT expires_at, last_used_at
         FROM agent_session_orchestration_capabilities WHERE id = ?`,
      )
      .get(issued.capability.id) as { expires_at: string; last_used_at: string };
    expect(Date.parse(touched.expires_at)).toBe(Date.parse("2026-07-18T18:02:20.000Z"));
    expect(touched.last_used_at).toBe("2026-07-18T18:01:20.000Z");

    setNow("2026-07-18T18:02:10.000Z");
    expect(capabilities.authorize(issued.token, "work.read")).toMatchObject({
      sessionId: session.id,
    });
  });

  test("provider activity does not revive a credential after its session is terminal", async () => {
    const { db, session, capabilities, setNow } = harness();
    const issued = capabilities.issue(session, { ttlSeconds: 60 });
    const initialExpiry = issued.capability.expiresAt;
    db.prepare("UPDATE sessions SET status = 'finished' WHERE id = ?").run(session.id);
    setNow("2026-07-18T18:00:30.000Z");
    await capabilities.touchSession(session.id);

    expect(
      db
        .prepare(
          `SELECT expires_at, last_used_at
           FROM agent_session_orchestration_capabilities WHERE id = ?`,
        )
        .get(issued.capability.id),
    ).toEqual({ expires_at: initialExpiry, last_used_at: null });
  });

  test("provider activity cannot revive expired or malformed authority", async () => {
    const { db, session, capabilities, setNow } = harness();
    const expired = capabilities.issue(session, { ttlSeconds: 60 });
    setNow("2026-07-18T18:01:01.000Z");
    await capabilities.touchSession(session.id);
    expect(
      db
        .prepare(
          `SELECT expires_at, last_used_at
           FROM agent_session_orchestration_capabilities WHERE id = ?`,
        )
        .get(expired.capability.id),
    ).toEqual({ expires_at: expired.capability.expiresAt, last_used_at: null });

    const malformed = capabilities.issue(session, { ttlSeconds: 60 });
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET expires_at = ? WHERE id = ?",
    ).run("not-a-timestamp", malformed.capability.id);
    await capabilities.touchSession(session.id);
    expect(
      db
        .prepare(
          `SELECT expires_at, last_used_at
           FROM agent_session_orchestration_capabilities WHERE id = ?`,
        )
        .get(malformed.capability.id),
    ).toEqual({ expires_at: "not-a-timestamp", last_used_at: null });
  });

  test("fails closed after the session becomes terminal or on another host", async () => {
    const { db, session, capabilities } = harness();
    const issued = capabilities.issue(session);
    db.prepare("UPDATE sessions SET status = 'finished' WHERE id = ?").run(session.id);
    expect(() => capabilities.authorize(issued.token, "work.read")).toThrow("unavailable");
    expect(() => capabilities.issue({ ...session, hostId: "host-2" })).toThrow("runtime host");
  });
});
