import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { initializeDaemonDatabase } from "./schema";

test("legacy usage schema is upgraded before indexes and rollups are created", () => {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE session_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      scope TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_creation_input_tokens INTEGER NOT NULL,
      cache_read_input_tokens INTEGER NOT NULL,
      cache_write_input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_output_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      total_cost_usd REAL,
      duration_ms INTEGER,
      num_turns INTEGER,
      service_tier TEXT,
      model TEXT,
      metadata_json TEXT,
      timestamp TEXT NOT NULL,
      raw_ref TEXT
    );
    INSERT INTO session_usage (
      id,
      session_id,
      source,
      scope,
      input_tokens,
      cached_input_tokens,
      cache_creation_input_tokens,
      cache_read_input_tokens,
      cache_write_input_tokens,
      output_tokens,
      reasoning_output_tokens,
      total_tokens,
      metadata_json,
      timestamp
    )
    VALUES (
      'legacy-usage',
      'legacy-session',
      'legacy',
      'turn',
      10,
      0,
      0,
      0,
      0,
      5,
      0,
      15,
      '{"usageRelation":"child","usageKind":"child_request","childSessionId":"child-1"}',
      '2026-07-31T00:00:00.000Z'
    );
  `);

  initializeDaemonDatabase(database);

  const usage = database
    .prepare("SELECT usage_relation, usage_kind, child_session_id FROM session_usage WHERE id = ?")
    .get("legacy-usage") as Record<string, unknown>;
  expect(usage).toEqual({
    usage_relation: "child",
    usage_kind: "child_request",
    child_session_id: "child-1",
  });
  expect(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("idx_session_usage_child"),
  ).not.toBeNull();
  expect(
    database
      .prepare("SELECT records FROM session_usage_daily_rollups WHERE session_id = ?")
      .get("legacy-session"),
  ).toEqual({ records: 1 });
});
