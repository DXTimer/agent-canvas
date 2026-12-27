import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { IntegrationAuthorizationBindingRecord, SseDelta } from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createDaemonAttentionActions } from "../attention/daemon-attention-actions";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAttention } from "./attention";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";

const START = "2026-07-18T01:00:00.000Z";

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let currentTime = START;
  const deltas: SseDelta[] = [];
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => currentTime,
    assertLocalWritable: () => undefined,
  });
  const attentionActions = createDaemonAttentionActions({
    db: db as never,
    client: createLoopbackDbClient(db as never),
    now: () => currentTime,
    getSession: () => undefined,
    pairedRemoteHosts: () => [],
    fetchSignedJson: async () => {
      throw new Error("No remote fetch expected");
    },
    markHostFetchFailed: () => undefined,
    emitDelta: (delta) => deltas.push(delta),
  });
  const integrationAttention = createIntegrationAttention({
    hostId: "host-1",
    catalog,
    attention: attentionActions,
    now: () => currentTime,
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    requestTtlMs: 60_000,
    onRequestChanged: integrationAttention.persistRequest,
  });
  return {
    db,
    catalog,
    attentionActions,
    integrationAttention,
    authorizations,
    deltas,
    setTime(value: string) {
      currentTime = value;
    },
  };
}

describe("integration attention", () => {
  test("surfaces and resolves a host-scoped human authorization request", () => {
    const state = harness();
    const plan = state.catalog.proposeSetup({
      objective: "Capture a bounded report",
      definitionId: "postgresql",
      instanceLabel: "Reports DB",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "agent_mcp_api",
    });
    const authorization = state.authorizations.createRequest(plan.id);

    expect(state.attentionActions.listAttention()).toEqual([
      expect.objectContaining({
        hostId: "host-1",
        sessionId: undefined,
        type: "approval_needed",
        severity: "normal",
        state: "open",
        title: "Authorize PostgreSQL on this host",
      }),
    ]);
    expect(
      state.db.prepare("SELECT session_id FROM attention_items WHERE state = 'open'").get(),
    ).toEqual({ session_id: null });
    expect(state.deltas.at(-1)).toMatchObject({ kind: "attention", item: { state: "open" } });

    state.attentionActions.persistAttention({
      ...state.attentionActions.listAttention()[0]!,
      state: "resolved",
      resolvedAt: START,
    });
    state.authorizations.createRequest(plan.id);
    expect(state.attentionActions.listAttention()[0]).toMatchObject({
      state: "open",
      resolvedAt: undefined,
    });

    state.setTime("2026-07-18T01:02:00.000Z");
    state.authorizations.getRequest(authorization.request.id);

    expect(state.attentionActions.listAttention()[0]).toMatchObject({
      sessionId: undefined,
      state: "resolved",
      resolvedAt: "2026-07-18T01:02:00.000Z",
    });
  });

  test("keeps invalid bindings visible until the authorization is healthy", () => {
    const state = harness();
    const binding: IntegrationAuthorizationBindingRecord = {
      id: "binding-linear",
      integrationInstanceId: "missing-linear-instance",
      requirementId: "requirement-linear",
      authorizationProfileId: "oauth-read",
      hostId: "host-2",
      state: "needs_reauthentication",
      capabilities: ["read-content-oauth"],
      scopes: ["read"],
      subject: {},
      reauthenticationReason: "Provider refresh was rejected.",
      createdAt: START,
      updatedAt: START,
    };

    state.integrationAttention.persistBinding(binding);
    expect(state.attentionActions.listAttention()[0]).toMatchObject({
      hostId: "host-2",
      sessionId: undefined,
      severity: "high",
      state: "open",
      title: "Reconnect integration",
      body: "Provider refresh was rejected.",
    });

    state.integrationAttention.persistBinding({ ...binding, state: "active" });
    expect(state.attentionActions.listAttention()[0]).toMatchObject({
      state: "resolved",
      resolvedAt: START,
    });
  });

  test("migrates the former session-required table without losing alerts", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE attention_items (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        node_id TEXT,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        suggested_actions_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        state TEXT NOT NULL
      );
      INSERT INTO attention_items (
        id, host_id, session_id, type, severity, title, created_at, state
      ) VALUES (
        'legacy-alert', 'host-1', 'session-1', 'question', 'normal',
        'Existing alert', '${START}', 'open'
      );
    `);

    initializeDaemonDatabase(db);

    expect(db.prepare("SELECT id, session_id, title FROM attention_items").all()).toEqual([
      { id: "legacy-alert", session_id: "session-1", title: "Existing alert" },
    ]);
    expect(
      db
        .prepare("PRAGMA table_info(attention_items)")
        .all()
        .find((column) => (column as { name: string }).name === "session_id"),
    ).toMatchObject({ notnull: 0 });
  });
});
