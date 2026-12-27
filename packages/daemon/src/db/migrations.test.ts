import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import baseline from "./schema-baseline.fixture.json";
import {
  LEGACY_MIGRATION_IDS,
  MIGRATIONS,
  MigrationVersionError,
  RECONCILE_LEGACY_MIGRATION_TABLES_ID,
  RENUMBERED_MIGRATION_IDS,
  appliedMigrationIds,
  runMigrations,
  type SchemaDatabase,
} from "./migrations";
import { DAEMON_SCHEMA_SQL } from "./schema-definition";
import { migrateLegacyCanvasGraph, migrateSupervisionOptionalWallClock } from "./schema-migrations";
import { initializeDaemonDatabase } from "./schema";
import { WORKFLOW_PRIMITIVE_BACKUP_TABLES } from "../backup/workflow-primitives-tables";

const PRIMITIVE_OBJECTS = new Set([
  ...WORKFLOW_PRIMITIVE_BACKUP_TABLES.flatMap((table) => [
    table.name,
    `sqlite_autoindex_${table.name}_1`,
  ]),
  "sqlite_autoindex_workflow_primitive_approvals_2",
  "sqlite_autoindex_workflow_primitive_events_2",
  "workflow_primitive_active_definition",
  "workflow_primitive_active_key",
  "workflow_primitive_events_inbox",
  ...[
    "workflow_state_history",
    "workflow_state_commits",
    "workflow_primitive_artifacts",
    "workflow_primitive_approval_history",
    "workflow_primitive_audit",
    "workflow_script_log_chunks",
  ].flatMap((table) => [`${table}_immutable_update`, `${table}_immutable_delete`]),
]);

/**
 * `schema_migrations` is the registry's own bookkeeping and did not exist when
 * the baseline fixture was captured, so it is excluded from schema comparison.
 */
const REGISTRY_OBJECTS = new Set(["schema_migrations", "sqlite_autoindex_schema_migrations_1"]);
const WORKFLOW_PREPARATION_OBJECTS = [
  "workflow_trigger_preparations",
  "workflow_trigger_activations",
].flatMap((table) => [table, `sqlite_autoindex_${table}_1`]);
const ROOT_CONVERSATION_OBJECTS = new Set([
  "root_follow_ups",
  "root_follow_ups_task",
  "sqlite_autoindex_root_follow_ups_1",
  "sqlite_autoindex_root_follow_ups_2",
  "root_follow_up_revision_insert",
  "root_follow_up_revision_update",
  "root_result_formats",
  "sqlite_autoindex_root_result_formats_1",
  "sqlite_autoindex_root_result_formats_2",
  "root_result_format_active",
  "root_results",
  "sqlite_autoindex_root_results_1",
  "sqlite_autoindex_root_results_2",
  "root_results_host_sequence",
  "root_results_host_revision",
  "root_results_unread",
  "root_result_insert",
  "root_result_read",
  "root_result_completion",
  "root_result_outcome",
  "root_progress_clock",
  "root_requests_host_revision",
  "root_configuration_revision_insert",
  "root_configuration_revision_update",
  "root_request_revision_insert",
  "root_request_revision_update",
  ...[
    "root_delegations",
    "root_clarifications",
    "session_launch_operations",
    "sessions",
    "supervision_turn_reports",
    "supervision_initiatives",
    "attention_items",
    "filesystem_contexts",
  ].flatMap((table) =>
    ["insert", "update", "delete"].map((event) => `root_progress_${table}_${event}`),
  ),
  "root_delegations",
  "sqlite_autoindex_root_delegations_1",
  "sqlite_autoindex_root_delegations_2",
  "sqlite_autoindex_root_delegations_3",
  "sqlite_autoindex_root_delegations_4",
  "sqlite_autoindex_root_delegations_5",
  "root_clarifications",
  "root_clarifications_request",
  "root_conversations",
  "sqlite_autoindex_root_conversations_1",
  "root_generations",
  "sqlite_autoindex_root_generations_1",
  "sqlite_autoindex_root_generations_2",
  "root_requests",
  "root_requests_host_sequence",
  "sqlite_autoindex_root_requests_1",
  "sqlite_sequence",
]);
const MAESTRO_OBJECTS = new Set([
  ...["maestro_conversations", "maestro_objectives", "maestro_operations", "maestro_inbox"].flatMap(
    (name) => [name, `sqlite_autoindex_${name}_1`],
  ),
  "maestro_foreground",
  "maestro_owner",
  "maestro_objectives_session",
  "maestro_operations_session",
  "maestro_inbox_pending",
]);
const DEPLOYMENT_OBJECTS = new Set(
  [
    "deployment_state",
    "deployment_members",
    "deployment_devices",
    "deployment_invitations",
    "deployment_resources",
    "chatgpt_connections",
    "chatgpt_refresh_leases",
    "deployment_jobs",
    "deployment_drafts",
  ].flatMap((name) => [name, `sqlite_autoindex_${name}_1`]),
);
const isRetiredObject = (name: string) =>
  name.includes("supervision_") ||
  name.startsWith("root_") ||
  name.startsWith("sqlite_autoindex_root_");
const WORKFLOW_AUTHORING_PROPOSAL_OBJECTS = new Set([
  "workflow_authoring_proposals",
  "sqlite_autoindex_workflow_authoring_proposals_1",
  "workflow_authoring_proposals_open",
  "workflow_authoring_session_bindings",
  "sqlite_autoindex_workflow_authoring_session_bindings_1",
  "workflow_private_handlers",
  "sqlite_autoindex_workflow_private_handlers_1",
  "sqlite_autoindex_workflow_private_handlers_2",
  "workflow_version_sources",
  "sqlite_autoindex_workflow_version_sources_1",
  "workflow_handler_library_versions",
  "sqlite_autoindex_workflow_handler_library_versions_1",
  "workflow_handler_publications",
  "sqlite_autoindex_workflow_handler_publications_1",
  "workflow_script_checks",
  "sqlite_autoindex_workflow_script_checks_1",
  "workflow_script_checks_running",
  "workflow_script_checks_history_immutable",
  "workflow_script_checks_identity_immutable",
  "workflow_private_handlers_immutable_update",
  "workflow_private_handlers_immutable_delete",
  "workflow_version_sources_immutable_update",
  "workflow_version_sources_immutable_delete",
  "workflow_handler_library_versions_immutable_update",
  "workflow_handler_library_versions_immutable_delete",
  "workflow_handler_publications_immutable_update",
  "workflow_handler_publications_immutable_delete",
]);
const CONVERSATION_OBJECTS = new Set([
  "runtime_event_receipts",
  "sqlite_autoindex_runtime_event_receipts_1",
  "runtime_active_work",
  "sqlite_autoindex_runtime_active_work_1",
  "provider_runtime_diagnostics",
  "sqlite_autoindex_provider_runtime_diagnostics_1",
  "conversation_relocation_imports",
  "conversation_items_relocation_page",
  "conversation_submissions_relocation_page",
  "conversation_attachments_relocation_page",
  "conversation_event_receipts_relocation_page",
  "conversation_hidden_turns_relocation_page",
  "conversation_operations_relocation_page",
  "conversation_answers_relocation_page",
  "session_source_control_links_relocation_page",
  "runtime_events_relocation_page",
  "session_approvals_relocation_page",

  "sqlite_autoindex_conversation_relocation_imports_1",
  "conversation_answers",
  "sqlite_autoindex_conversation_answers_1",
  "conversation_operations",
  "sqlite_autoindex_conversation_operations_1",
  "session_source_control_links",
  "sqlite_autoindex_session_source_control_links_1",
  "conversation_hidden_turns",
  "sqlite_autoindex_conversation_hidden_turns_1",
  "conversation_items",
  "conversation_tool_output_chunks",
  "sqlite_autoindex_conversation_tool_output_chunks_1",
  "conversation_tool_output_chunks_relocation_page",
  "conversation_items_page",
  "conversation_items_recent",
  "conversation_items_final_reply",
  "conversation_items_reply_refs",
  "conversation_items_usage",
  "conversation_items_root_turns",
  "conversation_items_native_turn",
  "conversation_items_native_work",
  "conversation_submissions_state",
  "conversation_submissions_turn",
  "conversation_state",
  "conversation_submissions",
  "conversation_submissions_order",
  "conversation_attachments",
  "conversation_event_receipts",
  "sqlite_autoindex_conversation_items_1",
  "sqlite_autoindex_conversation_state_1",
  "sqlite_autoindex_conversation_submissions_1",
  "sqlite_autoindex_conversation_attachments_1",
  "sqlite_autoindex_conversation_event_receipts_1",
]);
const APPROVAL_OBJECTS = new Set([
  "session_approvals",
  "session_approval_actions",
  "idx_session_approvals_session",
  "sqlite_autoindex_session_approvals_1",
  "sqlite_autoindex_session_approval_actions_1",
]);
const HERALD_ADMISSION_OBJECTS = new Set([
  "workflow_herald_sources",
  "workflow_herald_route_bindings",
  "workflow_herald_inbox",
  "workflow_herald_settlement_attempts",
  "workflow_herald_poller_leases",
  "workflow_herald_quarantines",
  "workflow_herald_source_checks",
  "idx_workflow_herald_route_active",
  "idx_workflow_herald_inbox_fact",
  "idx_workflow_herald_settlement_pending",
  "idx_workflow_herald_poller_active_owner",
  "idx_workflow_herald_source_active_owner",
  "idx_workflow_herald_quarantines_source",
  "workflow_herald_inbox_immutable",
  "workflow_herald_inbox_permanent",
  "workflow_herald_quarantines_immutable",
  "workflow_herald_quarantines_permanent",
  "sqlite_autoindex_workflow_herald_sources_1",
  "sqlite_autoindex_workflow_herald_sources_2",
  "sqlite_autoindex_workflow_herald_sources_3",
  "sqlite_autoindex_workflow_herald_sources_4",
  "sqlite_autoindex_workflow_herald_route_bindings_1",
  "sqlite_autoindex_workflow_herald_route_bindings_2",
  "sqlite_autoindex_workflow_herald_inbox_1",
  "sqlite_autoindex_workflow_herald_inbox_2",
  "sqlite_autoindex_workflow_herald_inbox_3",
  "sqlite_autoindex_workflow_herald_settlement_attempts_1",
  "sqlite_autoindex_workflow_herald_settlement_attempts_2",
  "sqlite_autoindex_workflow_herald_poller_leases_1",
  "sqlite_autoindex_workflow_herald_poller_leases_2",
  "sqlite_autoindex_workflow_herald_quarantines_1",
  "sqlite_autoindex_workflow_herald_quarantines_2",
  "sqlite_autoindex_workflow_herald_source_checks_1",
  "canvas_trigger_manifests",
  "canvas_trigger_releases",
  "canvas_trigger_bindings",
  "canvas_trigger_release_lifecycle",
  "canvas_trigger_sources",
  "canvas_trigger_inbox",
  "canvas_trigger_settlements",
  "canvas_trigger_idempotency",
  "canvas_trigger_evidence",
  "canvas_trigger_quarantines",
  "canvas_trigger_output_contracts",
  "canvas_trigger_policy_artifacts",
  "canvas_trigger_dispatches",
  "canvas_trigger_dispatch_deliveries",
  "canvas_trigger_consumer_leases",
  "idx_canvas_trigger_dispatches_state",
  "idx_canvas_trigger_release_state",
  "idx_canvas_trigger_inbox_release",
  "canvas_trigger_manifests_immutable",
  "canvas_trigger_releases_immutable",
  "canvas_trigger_bindings_immutable",
  "canvas_trigger_inbox_immutable",
  "sqlite_autoindex_canvas_trigger_manifests_1",
  "sqlite_autoindex_canvas_trigger_manifests_2",
  "sqlite_autoindex_canvas_trigger_releases_1",
  "sqlite_autoindex_canvas_trigger_releases_2",
  "sqlite_autoindex_canvas_trigger_bindings_1",
  "sqlite_autoindex_canvas_trigger_release_lifecycle_1",
  "sqlite_autoindex_canvas_trigger_release_lifecycle_2",
  "sqlite_autoindex_canvas_trigger_inbox_1",
  "sqlite_autoindex_canvas_trigger_inbox_2",
  "sqlite_autoindex_canvas_trigger_settlements_1",
  "sqlite_autoindex_canvas_trigger_sources_1",
  "sqlite_autoindex_canvas_trigger_idempotency_1",
  "sqlite_autoindex_canvas_trigger_evidence_1",
  "sqlite_autoindex_canvas_trigger_quarantines_1",
  "sqlite_autoindex_canvas_trigger_output_contracts_1",
  "sqlite_autoindex_canvas_trigger_policy_artifacts_1",
  "sqlite_autoindex_canvas_trigger_dispatches_1",
  "sqlite_autoindex_canvas_trigger_dispatches_2",
  "idx_canvas_trigger_dispatch_deliveries_pending",
  "sqlite_autoindex_canvas_trigger_dispatch_deliveries_1",
  "sqlite_autoindex_canvas_trigger_consumer_leases_1",
]);

const USAGE_ROLLUPS_MIGRATION_ID = "2026-07-31-session-usage-daily-rollups-v1";
const EVENT_QUERY_INDEXES = new Set(["idx_events_timestamp"]);
const CODEX_RUNTIME_OBJECTS = new Set([
  "codex_runtime_state",
  "sqlite_autoindex_codex_runtime_state_1",
]);
const AUTOMATION_OBJECTS = new Set([
  "automations",
  "automation_runs",
  "automations_due",
  "automation_occurrence",
  "automation_run_history",
  "automation_run_session",
  "automation_run_state",
  "sqlite_autoindex_automations_1",
  "sqlite_autoindex_automation_runs_1",
]);
const RESTORE_MARKER_ID = "backup-restore-commit:8f3c1d2e-4a5b-6c7d-8e9f-0a1b2c3d4e5f";

type SchemaObject = { type: string; name: string; sql: string | null };

function normalizeSql(sql: string | null) {
  return sql ? sql.replace(/\s+/gu, " ").trim() : sql;
}

function schemaObjects(db: Database): SchemaObject[] {
  return (
    db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{
      type: string;
      name: string;
      sql: string | null;
    }>
  )
    .filter((row) => !REGISTRY_OBJECTS.has(row.name) && !ROOT_CONVERSATION_OBJECTS.has(row.name))
    .map((row) => ({ type: row.type, name: row.name, sql: normalizeSql(row.sql) }));
}

function tableColumns(db: Database, objects: SchemaObject[]) {
  const columns: Record<string, unknown> = {};
  for (const name of objects
    .filter((object) => object.type === "table")
    .map((object) => object.name)
    .sort()) {
    columns[name] = db.prepare(`PRAGMA table_info(${name})`).all();
  }
  return columns;
}

/**
 * A database exactly as a pre-registry daemon left it: the full schema plus both
 * legacy bookkeeping tables with their recorded ids, and no `schema_migrations`.
 */
function deployedDatabase() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec("DROP TABLE schema_migrations;");
  return db;
}

/**
 * A rollup row whose source `session_usage` rows have been pruned. Re-running
 * `backfillUsageRollups` deletes every rollup and rebuilds only what
 * `session_usage` can still explain, so this row is unrecoverable if the
 * backfill ever runs a second time.
 */
function insertPrunedRollupSentinel(db: Database) {
  db.prepare(
    `
      INSERT INTO session_usage_daily_rollups (
        bucket_day, session_id, host_id, runtime_adapter, session_title,
        session_status, model, usage_relation, records, cost_records,
        input_tokens, cached_input_tokens, cache_creation_input_tokens,
        cache_read_input_tokens, cache_write_input_tokens, output_tokens,
        reasoning_output_tokens, total_tokens, total_cost_usd
      ) VALUES (
        '2026-01-01', 'pruned-session', 'host-1', 'codex-cli', 'Pruned',
        'archived', 'model-x', 'direct', 7, 0,
        11, 0, 0, 0, 0, 3, 0, 14, 0.5
      )
    `,
  ).run();
}

function prunedRollupSentinel(db: Database) {
  return db
    .prepare("SELECT records, total_tokens FROM session_usage_daily_rollups WHERE session_id = ?")
    .get("pruned-session");
}

function insertArchivedOpenSession(db: Database, id: string) {
  db.prepare(
    `
      INSERT INTO sessions (
        id, host_id, context_id, runtime_adapter, status, title, prompt,
        created_at, updated_at, disposition
      ) VALUES (?, 'host-1', 'context-1', 'codex-cli', 'archived', 'Archived', 'p',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', 'open')
    `,
  ).run(id);
}

function sessionDisposition(db: Database, id: string) {
  return (
    db.prepare("SELECT disposition FROM sessions WHERE id = ?").get(id) as {
      disposition: string;
    }
  ).disposition;
}

test("a fresh database preserves the schema baseline outside explicitly tested additions", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  const objects = schemaObjects(db)
    .filter(
      (object) =>
        !APPROVAL_OBJECTS.has(object.name) &&
        !HERALD_ADMISSION_OBJECTS.has(object.name) &&
        !WORKFLOW_AUTHORING_PROPOSAL_OBJECTS.has(object.name) &&
        !PRIMITIVE_OBJECTS.has(object.name) &&
        !WORKFLOW_PREPARATION_OBJECTS.includes(object.name) &&
        !EVENT_QUERY_INDEXES.has(object.name) &&
        !CODEX_RUNTIME_OBJECTS.has(object.name) &&
        !AUTOMATION_OBJECTS.has(object.name) &&
        !CONVERSATION_OBJECTS.has(object.name) &&
        !MAESTRO_OBJECTS.has(object.name) &&
        !DEPLOYMENT_OBJECTS.has(object.name),
    )
    .map((object) =>
      object.name === "library_mcp_definitions"
        ? {
            ...object,
            sql:
              object.sql?.replace(" , secret_references_json TEXT NOT NULL DEFAULT '{}')", " )") ??
              null,
          }
        : object.name === "sessions"
          ? {
              ...object,
              sql:
                object.sql?.replace(
                  " , runtime_state_json TEXT, external_claude_background_json TEXT, runtime_summary_json TEXT, role TEXT)",
                  " )",
                ) ?? null,
            }
          : object,
    );
  expect(objects).toEqual(
    (baseline.schema_objects as SchemaObject[]).filter((object) => !isRetiredObject(object.name)),
  );
  const columns = tableColumns(db, objects);
  columns.library_mcp_definitions = (
    columns.library_mcp_definitions as Array<{ name: string }>
  ).filter((column) => column.name !== "secret_references_json");
  columns.sessions = (columns.sessions as Array<{ name: string }>).filter(
    (column) =>
      ![
        "runtime_state_json",
        "external_claude_background_json",
        "runtime_summary_json",
        "role",
      ].includes(column.name),
  );
  expect(columns).toEqual(
    Object.fromEntries(
      Object.entries(baseline.table_columns).filter(([name]) => !isRetiredObject(name)),
    ),
  );
  db.close();
});

test("0094 preserves sessions while adding nullable runtime evidence and native attachment identity", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  insertArchivedOpenSession(db, "retained-session");
  db.exec("ALTER TABLE sessions DROP COLUMN runtime_state_json");
  db.exec("ALTER TABLE sessions DROP COLUMN external_claude_background_json");
  const migration = MIGRATIONS.find((entry) => entry.id === "0094-session-runtime-observations")!;
  migration.up(db);
  migration.up(db);
  expect(
    db
      .prepare(
        "SELECT id, runtime_state_json, external_claude_background_json FROM sessions WHERE id = ?",
      )
      .get("retained-session"),
  ).toEqual({
    id: "retained-session",
    runtime_state_json: null,
    external_claude_background_json: null,
  });
  db.close();
});

test("the migration path adds only declared registry, Maestro, approval and webhook objects", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  const added = (
    db.prepare("SELECT name FROM sqlite_master ORDER BY name").all() as Array<{ name: string }>
  )
    .map((row) => row.name)
    .filter((name) => !baseline.schema_objects.some((object) => object.name === name));
  expect(added).toEqual(
    [
      ...REGISTRY_OBJECTS,
      "sqlite_sequence",
      ...MAESTRO_OBJECTS,
      ...DEPLOYMENT_OBJECTS,
      ...APPROVAL_OBJECTS,
      ...HERALD_ADMISSION_OBJECTS,
      ...WORKFLOW_AUTHORING_PROPOSAL_OBJECTS,
      ...PRIMITIVE_OBJECTS,
      ...WORKFLOW_PREPARATION_OBJECTS,
      ...EVENT_QUERY_INDEXES,
      ...CODEX_RUNTIME_OBJECTS,
      ...AUTOMATION_OBJECTS,
      ...CONVERSATION_OBJECTS,
    ].sort(),
  );
  expect(appliedMigrationIds(db)).toEqual(new Set(MIGRATIONS.map((migration) => migration.id)));
  db.close();
});

test("0096 upgrades existing event history without changing rows and is idempotent", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec("DROP INDEX idx_events_timestamp");
  db.exec(`INSERT INTO events (id, session_id, type, level, summary, timestamp)
    VALUES ('retained-event', 'retained-session', 'progress', 'info', 'retained', '2026-10-01')`);
  const migration = MIGRATIONS.find((entry) => entry.id === "0096-global-event-window-index")!;
  migration.up(db);
  migration.up(db);
  expect(db.prepare("SELECT id, summary FROM events").all()).toEqual([
    { id: "retained-event", summary: "retained" },
  ]);
  const columns = db.prepare("PRAGMA index_info(idx_events_timestamp)").all() as { name: string }[];
  expect(columns.map((column) => column.name)).toEqual(["timestamp", "id"]);
  db.close();
});

test("0071 adds portable reference metadata without modifying legacy credential values", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const column = (
    db.prepare("PRAGMA table_info(library_mcp_definitions)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string;
    }>
  ).find((entry) => entry.name === "secret_references_json");
  expect(column).toMatchObject({ type: "TEXT", notnull: 1, dflt_value: "'{}'" });
  const migration = MIGRATIONS.find((entry) => entry.id === "0071-infisical-mcp-references")!;
  expect(() => migration.up(db)).not.toThrow();
  db.close();
});

test("databases with the earlier Root migration ids upgrade after Infisical", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const oldRootIds = [
    "0071-conductor-provider",
    "0072-root-conversation",
    "0073-root-queue",
    "0074-root-clarification",
    "0075-root-delegation",
    "0076-root-progress",
  ];
  for (const id of oldRootIds) {
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
      id,
    );
  }
  for (const migration of MIGRATIONS.slice(-6)) {
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(migration.id);
  }

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of oldRootIds) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  db.close();
});

test("databases with the PR Root migration ids upgrade after structured conversations", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const oldRootIds = [
    "0072-conductor-provider",
    "0073-root-conversation",
    "0074-root-queue",
    "0075-root-clarification",
    "0076-root-delegation",
    "0077-root-progress",
  ];
  for (const id of oldRootIds)
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
      id,
    );
  for (const migration of MIGRATIONS.slice(-6))
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(migration.id);

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of oldRootIds) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  db.close();
});

test("databases with Root ids before workflow authoring proposals upgrade safely", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const oldRootIds = [
    "0079-conductor-provider",
    "0080-root-conversation",
    "0081-root-queue",
    "0082-root-clarification",
    "0083-root-delegation",
    "0084-root-progress",
  ];
  for (const id of oldRootIds)
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
      id,
    );
  for (const migration of MIGRATIONS.slice(-6))
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(migration.id);

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of oldRootIds) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  db.close();
});

test("databases with Root ids before workflow primitives upgrade safely", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const oldRootIds = [
    "0080-conductor-provider",
    "0081-root-conversation",
    "0082-root-queue",
    "0083-root-clarification",
    "0084-root-delegation",
    "0085-root-progress",
  ];
  for (const id of oldRootIds)
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
      id,
    );
  for (const migration of MIGRATIONS.slice(-6))
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(migration.id);

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of oldRootIds) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  db.close();
});

test("databases with earlier Root result and follow-up ids upgrade safely", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const oldIds = [
    "0077-root-results",
    "0086-root-results",
    "0087-root-result-formatting",
    "0088-root-follow-ups",
  ];
  for (const id of oldIds)
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
      id,
    );
  for (const migration of MIGRATIONS.slice(-3))
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(migration.id);

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of oldIds) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  db.close();
});

test("initializing an already-initialized database changes nothing", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const before = schemaObjects(db);
  const appliedBefore = db
    .prepare("SELECT id, applied_at FROM schema_migrations ORDER BY id")
    .all();

  initializeDaemonDatabase(db);
  initializeDaemonDatabase(db);

  expect(schemaObjects(db)).toEqual(before);
  expect(db.prepare("SELECT id, applied_at FROM schema_migrations ORDER BY id").all()).toEqual(
    appliedBefore,
  );
  db.close();
});

test("an up-to-date boot performs no table introspection", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  const statements: string[] = [];
  const recorder: SchemaDatabase = {
    exec(sql: string) {
      statements.push(sql);
      return db.exec(sql);
    },
    prepare(sql: string) {
      statements.push(sql);
      return db.prepare(sql);
    },
  };
  initializeDaemonDatabase(recorder);

  const introspection = statements.filter((sql) =>
    /ALTER\s+TABLE|sqlite_master|PRAGMA\s+table_info/iu.test(sql),
  );
  expect(introspection).toEqual([]);
  // CREATE TABLE IF NOT EXISTS schema_migrations, SELECT id, and the three
  // boot-maintenance statements. Nothing per-table, nothing per-column.
  expect(statements).toHaveLength(5);
  db.close();
});

test("boot maintenance keeps running on every start", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    `
      INSERT INTO human_control_presence_grants (
        id, credential_id, action, action_digest, target_host_id,
        authorization_request_id, issued_at, expires_at, consumed_at
      ) VALUES ('grant-1', 'cred-1', 'act', 'digest', 'host-1', 'request-1',
        '2026-08-01T00:00:00.000Z', '2126-08-01T00:00:00.000Z', NULL)
    `,
  ).run();

  initializeDaemonDatabase(db);

  expect(db.prepare("SELECT count(*) AS total FROM human_control_presence_grants").get()).toEqual({
    total: 0,
  });
  db.close();
});

test("the registry is ordered, uniquely numbered, and disjoint from the legacy ids", () => {
  const ids = MIGRATIONS.map((migration) => migration.id);

  expect(new Set(ids).size).toBe(ids.length);
  expect(ids[0]).toBe(RECONCILE_LEGACY_MIGRATION_TABLES_ID);
  for (const id of ids) {
    expect(id).toMatch(/^\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    expect(LEGACY_MIGRATION_IDS.has(id)).toBe(false);
  }
  expect([...ids].sort()).toEqual(ids);
  expect(ids.map((id) => Number(id.slice(0, 4)))).toEqual(ids.map((_, index) => index));
});

test("0059 installs portable control history without coupling waits to receipt journals", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  expect(
    [
      "workflow_execution_repeats",
      "workflow_execution_repeat_results",
      "workflow_execution_external_waits",
      "workflow_trigger_receipt_ingress_authority",
    ].map((name) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    ),
  ).toEqual([
    { name: "workflow_execution_repeats" },
    { name: "workflow_execution_repeat_results" },
    { name: "workflow_execution_external_waits" },
    { name: "workflow_trigger_receipt_ingress_authority" },
  ]);
  expect(
    (
      db.prepare("PRAGMA foreign_key_list(workflow_execution_external_waits)").all() as Array<{
        table: string;
      }>
    ).map((row) => row.table),
  ).not.toContain("workflow_trigger_receipts");
  expect(appliedMigrationIds(db).has("0059-workflow-control-runtime")).toBe(true);
  db.close();
});

test("Herald migration is valid from an empty database and idempotent after reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-herald-migrations-"));
  const databasePath = join(directory, "daemon.sqlite");
  const heraldTables = [
    "workflow_herald_sources",
    "workflow_herald_route_bindings",
    "workflow_herald_inbox",
    "workflow_herald_settlement_attempts",
    "workflow_herald_poller_leases",
    "workflow_herald_quarantines",
  ];
  const heraldIndexes = [
    "idx_workflow_herald_route_active",
    "idx_workflow_herald_inbox_fact",
    "idx_workflow_herald_settlement_pending",
    "idx_workflow_herald_poller_active_owner",
    "idx_workflow_herald_source_active_owner",
    "idx_workflow_herald_quarantines_source",
  ];
  const snapshot = (db: Database) =>
    db
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE name IN (${[...heraldTables, ...heraldIndexes, "edge_presentations"]
           .map(() => "?")
           .join(", ")})
         ORDER BY type, name`,
      )
      .all(...heraldTables, ...heraldIndexes, "edge_presentations");

  try {
    let db = new Database(databasePath);
    runMigrations(db);
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN (${heraldTables.map(() => "?").join(", ")})
           ORDER BY name`,
        )
        .all(...heraldTables),
    ).toEqual(heraldTables.sort().map((name) => ({ name })));
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name IN (${heraldIndexes.map(() => "?").join(", ")})
           ORDER BY name`,
        )
        .all(...heraldIndexes),
    ).toEqual(heraldIndexes.sort().map((name) => ({ name })));
    const sourceSql = (
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("workflow_herald_sources") as { sql: string }
    ).sql;
    const edgeSql = (
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("edge_presentations") as { sql: string }
    ).sql;
    expect(sourceSql).toContain(
      "UNIQUE (herald_service_id, customer_id, endpoint_name, endpoint_incarnation)",
    );
    expect(edgeSql).not.toContain("herald_service_id");
    expect(
      (
        db.prepare("PRAGMA table_info(workflow_herald_quarantines)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    ).toContain("body_omitted");
    expect(appliedMigrationIds(db).has("0064-workflow-herald-worker-hardening")).toBe(true);
    const beforeReopen = snapshot(db);
    db.close();

    db = new Database(databasePath);
    runMigrations(db);
    expect(snapshot(db)).toEqual(beforeReopen);
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("0060 installs immutable branch/join history after workflow control runtime", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);

  expect(
    [
      "workflow_step_completion_orders",
      "workflow_branch_selections",
      "workflow_branch_join_decisions",
    ].map((name) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    ),
  ).toEqual([
    { name: "workflow_step_completion_orders" },
    { name: "workflow_branch_selections" },
    { name: "workflow_branch_join_decisions" },
  ]);
  expect(appliedMigrationIds(db).has("0060-workflow-branch-join-selection")).toBe(true);
  const index = MIGRATIONS.findIndex(
    (migration) => migration.id === "0060-workflow-branch-join-selection",
  );
  expect(MIGRATIONS[index - 1]?.id).toBe("0059-workflow-control-runtime");
  db.close();
});

test("0061 adds only durable exact approval occurrences and action identity storage", () => {
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    expect(schemaObjects(db).filter((object) => APPROVAL_OBJECTS.has(object.name))).toEqual([
      {
        type: "index",
        name: "idx_session_approvals_session",
        sql: "CREATE INDEX idx_session_approvals_session ON session_approvals(session_id)",
      },
      { type: "index", name: "sqlite_autoindex_session_approval_actions_1", sql: null },
      { type: "index", name: "sqlite_autoindex_session_approvals_1", sql: null },
      {
        type: "table",
        name: "session_approval_actions",
        sql: "CREATE TABLE session_approval_actions ( approval_id TEXT NOT NULL, action_id TEXT NOT NULL, request_json TEXT NOT NULL, PRIMARY KEY (approval_id, action_id) )",
      },
      {
        type: "table",
        name: "session_approvals",
        sql: "CREATE TABLE session_approvals ( approval_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, record_json TEXT NOT NULL )",
      },
    ]);
    expect(appliedMigrationIds(db).has("0061-session-approval-lifecycle")).toBe(true);
    const index = MIGRATIONS.findIndex(
      (migration) => migration.id === "0061-session-approval-lifecycle",
    );
    expect(MIGRATIONS[index - 1]?.id).toBe("0060-workflow-branch-join-selection");
    expect(MIGRATIONS[index + 1]?.id).toBe("0062-workflow-herald-external-trigger-admission");
  } finally {
    db.close();
  }
});

test("0070 upgrades a database that already applied 0068 with lease operation staging", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec("DROP TABLE canvas_trigger_consumer_leases");
  db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(
    "0070-generic-webhook-trigger-v3-lease-operation-recovery",
  );

  initializeDaemonDatabase(db);

  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'canvas_trigger_consumer_leases'",
      )
      .get(),
  ).toEqual({ name: "canvas_trigger_consumer_leases" });
  expect(
    appliedMigrationIds(db).has("0070-generic-webhook-trigger-v3-lease-operation-recovery"),
  ).toBe(true);
  db.close();
});

test("DAEMON_SCHEMA_SQL is frozen as migration 0001", () => {
  // The baseline SQL runs exactly once per database, so anything appended to it
  // after this hash was pinned would never reach an already-migrated database.
  // Do not update this hash to make the test pass: add a new entry to
  // MIGRATIONS in packages/daemon/src/db/migrations.ts instead, and only touch
  // schema-definition.ts together with a regenerated schema-baseline fixture.
  expect(createHash("sha256").update(DAEMON_SCHEMA_SQL).digest("hex")).toBe(
    "81a6553c38c742e38e22342ab0dbe6e8642c91c61f9e55fd85d4c920cd735d64",
  );
});

test("the simulated deployed database carries every legacy migration id", () => {
  const db = deployedDatabase();

  expect(
    (
      db.prepare("SELECT id FROM daemon_schema_migrations ORDER BY id").all() as Array<{
        id: string;
      }>
    ).map((row) => row.id),
  ).toEqual([
    "2026-07-31-session-usage-daily-rollups-v1",
    "2026-07-31-session-usage-query-dimensions-v1",
    "2026-08-21-canonical-project-identities-v1",
  ]);
  expect(
    (
      db.prepare("SELECT id FROM canvas_schema_migrations ORDER BY id").all() as Array<{
        id: string;
      }>
    ).map((row) => row.id),
  ).toEqual([
    "2026-07-27-edge-presentations-v1",
    "2026-07-29-file-import-domain-v1",
    "2026-07-29-source-relation-tombstones-v1",
    "2026-08-01-saved-image-edits-v1",
  ]);
  expect([...LEGACY_MIGRATION_IDS].sort()).toEqual([
    "2026-07-27-edge-presentations-v1",
    "2026-07-29-file-import-domain-v1",
    "2026-07-29-source-relation-tombstones-v1",
    "2026-07-31-session-usage-daily-rollups-v1",
    "2026-07-31-session-usage-query-dimensions-v1",
    "2026-08-01-saved-image-edits-v1",
    "2026-08-21-canonical-project-identities-v1",
  ]);
  db.close();
});

test("upgrading a deployed database does not re-run applied work", () => {
  const db = deployedDatabase();
  insertPrunedRollupSentinel(db);
  db.prepare("INSERT INTO canvas_schema_migrations (id, applied_at) VALUES (?, ?)").run(
    RESTORE_MARKER_ID,
    "2026-08-20T00:00:00.000Z",
  );

  initializeDaemonDatabase(db);

  // The destructive rollup rebuild never ran.
  expect(prunedRollupSentinel(db)).toEqual({ records: 7, total_tokens: 14 });

  // Every legacy id was reconciled, and every registry entry is recorded.
  const applied = appliedMigrationIds(db);
  for (const id of LEGACY_MIGRATION_IDS) expect(applied.has(id)).toBe(true);
  for (const migration of MIGRATIONS) expect(applied.has(migration.id)).toBe(true);
  expect(applied.size).toBe(MIGRATIONS.length + LEGACY_MIGRATION_IDS.size);

  // The backup-restore commit marker is not a migration: not copied, not destroyed.
  expect(applied.has(RESTORE_MARKER_ID)).toBe(false);
  expect(
    db
      .prepare("SELECT applied_at FROM canvas_schema_migrations WHERE id = ?")
      .get(RESTORE_MARKER_ID),
  ).toEqual({ applied_at: "2026-08-20T00:00:00.000Z" });

  // The legacy tables keep their rows; a downgrade must still find them.
  expect(db.prepare("SELECT count(*) AS total FROM daemon_schema_migrations").get()).toEqual({
    total: 3,
  });
  expect(db.prepare("SELECT count(*) AS total FROM canvas_schema_migrations").get()).toEqual({
    total: 5,
  });

  // A second boot is a no-op.
  const appliedRows = db.prepare("SELECT id, applied_at FROM schema_migrations ORDER BY id").all();
  initializeDaemonDatabase(db);
  expect(db.prepare("SELECT id, applied_at FROM schema_migrations ORDER BY id").all()).toEqual(
    appliedRows,
  );
  expect(prunedRollupSentinel(db)).toEqual({ records: 7, total_tokens: 14 });
  db.close();
});

test("the pruned rollup sentinel really does detect a re-run", () => {
  // Negative control for the test above: without the guard the row is destroyed,
  // which is exactly the corruption the reconciliation exists to prevent.
  const db = deployedDatabase();
  insertPrunedRollupSentinel(db);
  db.prepare("DELETE FROM daemon_schema_migrations WHERE id = ?").run(USAGE_ROLLUPS_MIGRATION_ID);

  initializeDaemonDatabase(db);

  expect(prunedRollupSentinel(db)).toBeNull();
  db.close();
});

test("a one-time backfill stops running once the registry has recorded it", () => {
  const db = deployedDatabase();
  insertArchivedOpenSession(db, "before-upgrade");

  initializeDaemonDatabase(db);
  expect(sessionDisposition(db, "before-upgrade")).toBe("done");

  insertArchivedOpenSession(db, "after-upgrade");
  initializeDaemonDatabase(db);
  expect(sessionDisposition(db, "after-upgrade")).toBe("open");
  db.close();
});

test("a database written by a newer daemon fails fast", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
    "0099-something-from-the-future",
  );

  let thrown: unknown;
  try {
    initializeDaemonDatabase(db);
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(MigrationVersionError);
  expect((thrown as MigrationVersionError).unknownIds).toEqual(["0099-something-from-the-future"]);
  expect(String((thrown as Error).message)).toContain("0099-something-from-the-future");
  expect(String((thrown as Error).message)).toContain("newer daemon");
  db.close();
});

test("an unknown id left in a legacy table fails fast on the upgrading boot", () => {
  const db = deployedDatabase();
  db.prepare("INSERT INTO daemon_schema_migrations (id, applied_at) VALUES (?, ?)").run(
    "2027-01-01-written-by-a-newer-daemon",
    "2027-01-01T00:00:00.000Z",
  );

  expect(() => initializeDaemonDatabase(db)).toThrow(/2027-01-01-written-by-a-newer-daemon/u);
  db.close();
});

test("the legacy canvas graph migration drops its source tables atomically", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    CREATE TABLE canvas_nodes (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      node_type TEXT NOT NULL,
      referenced_record_id TEXT NOT NULL,
      metadata_json TEXT,
      x REAL NOT NULL,
      y REAL NOT NULL,
      width REAL NOT NULL,
      height REAL NOT NULL
    );
    CREATE TABLE canvas_links (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      from_node TEXT NOT NULL,
      to_node TEXT NOT NULL,
      port TEXT NOT NULL
    );
    CREATE TABLE canvas_frames (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      width REAL NOT NULL,
      height REAL NOT NULL,
      title TEXT NOT NULL,
      color TEXT NOT NULL
    );
    INSERT INTO canvases (id, title, created_at, updated_at)
      VALUES ('canvas-1', 'Legacy', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
    INSERT INTO canvas_nodes VALUES ('node-1', 'canvas-1', 'note', '', '{}', 1, 2, 3, 4);
  `);

  const failing: SchemaDatabase = {
    exec(sql: string) {
      if (sql.includes("DROP TABLE canvas_links")) throw new Error("simulated crash");
      return db.exec(sql);
    },
    prepare: (sql: string) => db.prepare(sql),
  };
  expect(() => migrateLegacyCanvasGraph(failing)).toThrow("simulated crash");

  // Nothing was dropped and nothing was half-written.
  expect(db.prepare("SELECT count(*) AS total FROM canvas_nodes").get()).toEqual({ total: 1 });
  expect(db.prepare("SELECT count(*) AS total FROM canvas_links").get()).toEqual({ total: 0 });
  expect(db.prepare("SELECT count(*) AS total FROM canvas_frames").get()).toEqual({ total: 0 });
  expect(
    db.prepare("SELECT count(*) AS total FROM objects WHERE created_by = 'legacy-migration'").get(),
  ).toEqual({ total: 0 });
  expect(
    (db.prepare("PRAGMA table_info(canvas_nodes)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  ).not.toContain("content_json");

  // The retry succeeds and completes the drop.
  migrateLegacyCanvasGraph(db);
  expect(
    db.prepare("SELECT count(*) AS total FROM objects WHERE created_by = 'legacy-migration'").get(),
  ).toEqual({ total: 1 });
  expect(
    db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('canvas_nodes', 'canvas_links', 'canvas_frames')`,
      )
      .all(),
  ).toEqual([]);
  db.close();
});

test("runMigrations replays only the entries a caller retires", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.exec(`
    DROP TABLE runtime_events;
    DELETE FROM schema_migrations WHERE id = '0026-runtime-events-table';
  `);

  runMigrations(db);

  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_events'")
      .get(),
  ).toEqual({ name: "runtime_events" });
  expect(appliedMigrationIds(db).has("0026-runtime-events-table")).toBe(true);
  db.close();
});

/**
 * `budget_wall_clock_ms` became nullable so an initiative can have NO
 * wall-clock limit, which is now the default. Existing initiatives must keep
 * whatever limit they were created with — only the ability to have none is new.
 */
test("0037 makes the wall-clock budget nullable without disturbing existing limits", () => {
  const db = new Database(":memory:");
  // A pre-0037 table: NOT NULL, exactly as older daemons created it.
  db.exec(`
    CREATE TABLE supervision_initiatives (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      objective TEXT NOT NULL,
      state TEXT NOT NULL,
      session_id TEXT NOT NULL,
      budget_wall_clock_ms INTEGER NOT NULL,
      budget_conductor_turns INTEGER NOT NULL,
      conductor_cwd TEXT NOT NULL,
      conductor_runtime_adapter TEXT NOT NULL,
      conductor_transport TEXT,
      conductor_model TEXT,
      conductor_settings_json TEXT,
      conductor_mcp_set_json TEXT NOT NULL,
      conductor_turns_per_generation INTEGER NOT NULL,
      done_notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO supervision_initiatives VALUES
     ('i1', NULL, 'keep my limit', 'running', 's1', 7200000, 20, '/tmp', 'claude-code',
      NULL, NULL, NULL, '[]', 10, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run();

  migrateSupervisionOptionalWallClock(db as unknown as SchemaDatabase);

  const kept = db
    .prepare("SELECT budget_wall_clock_ms, objective FROM supervision_initiatives WHERE id = 'i1'")
    .get() as { budget_wall_clock_ms: number; objective: string };
  expect(kept.budget_wall_clock_ms).toBe(7200000);
  expect(kept.objective).toBe("keep my limit");

  // The point of the migration: NULL is now accepted.
  db.prepare(
    "UPDATE supervision_initiatives SET budget_wall_clock_ms = NULL WHERE id = 'i1'",
  ).run();
  const cleared = db
    .prepare("SELECT budget_wall_clock_ms FROM supervision_initiatives WHERE id = 'i1'")
    .get() as { budget_wall_clock_ms: number | null };
  expect(cleared.budget_wall_clock_ms).toBeNull();

  // Idempotent: running it again on the already-migrated table is a no-op.
  migrateSupervisionOptionalWallClock(db as unknown as SchemaDatabase);
  expect(
    (db.prepare("SELECT COUNT(*) AS n FROM supervision_initiatives").get() as { n: number }).n,
  ).toBe(1);
  db.close();
});

test("a database that applied a migration under its old number still boots", () => {
  // Reproduces a Mac mini that refused every upgrade after `0037-events-dedupe-hash`
  // was renumbered to 0038. It had applied the migration under the old id, so its
  // `schema_migrations` held a name no later build knew, and the daemon read that
  // as a database from the future and would not start.
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const renumbered = "0037-events-dedupe-hash";
  const sinceRenumbering = [
    "0037-supervision-optional-wall-clock",
    "0038-events-dedupe-hash",
    "0039-daemon-boot-backfills",
  ];
  // The column and index survive, because on that machine the migration really
  // did run — only the name it was recorded under has moved.
  for (const id of sinceRenumbering) {
    db.prepare("DELETE FROM schema_migrations WHERE id = ?").run(id);
  }
  db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)").run(
    renumbered,
  );

  initializeDaemonDatabase(db);

  const applied = appliedMigrationIds(db);
  for (const id of sinceRenumbering) expect(applied.has(id)).toBe(true);
  // The old row is left where it is. Deleting it would be a second rewrite of
  // history to repair the first one.
  expect(applied.has(renumbered)).toBe(true);
  db.close();
});

test("a renumbered id is never also a live one", () => {
  // The set exists to excuse ids the registry no longer has. One that is still
  // in MIGRATIONS would be excusing a migration that must actually run.
  const live = new Set(MIGRATIONS.map((migration) => migration.id));
  for (const id of RENUMBERED_MIGRATION_IDS) {
    expect(live.has(id)).toBe(false);
    expect(LEGACY_MIGRATION_IDS.has(id)).toBe(false);
  }
});
