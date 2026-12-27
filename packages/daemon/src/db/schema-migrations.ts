/**
 * Migration bodies. Each exported function is one entry in the ordered registry
 * in `migrations.ts`, which owns execution order and bookkeeping.
 *
 * These bodies were sliced out of the former `ensureDaemonSchemaColumns` in its
 * exact execution order and must stay verbatim: the order carries implicit
 * dependencies (columns before the backfills that read them, tables before the
 * inserts into them), and the guarded bodies are the last line of defence
 * against re-running destructive work on an already-migrated database.
 *
 * Guards on legacy ids (`daemon_schema_migrations` / `canvas_schema_migrations`)
 * are deliberately left reading their original tables. On a deployed database
 * they short-circuit the destructive work independently of the registry's
 * reconciliation, and they keep a downgrade to a pre-registry daemon safe.
 */
import { eventDedupeHash } from "../sessions/event-dedupe";
import type { SchemaDatabase } from "./migrations";

export function allowGlobalAttention(db: SchemaDatabase) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attention_items'")
    .get() as { sql?: unknown } | undefined;
  if (!row?.sql || !/session_id\s+TEXT\s+NOT NULL/i.test(String(row.sql))) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      ALTER TABLE attention_items RENAME TO attention_items_session_required;
      CREATE TABLE attention_items (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        session_id TEXT,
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
      INSERT INTO attention_items
      SELECT * FROM attention_items_session_required;
      DROP TABLE attention_items_session_required;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function ensureColumn(db: SchemaDatabase, table: string, column: string, definition: string) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("duplicate column name")) {
      throw error;
    }
  }
}

export function backfillUsageDimensions(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const migrationId = "2026-07-31-session-usage-query-dimensions-v1";
  const applied = db
    .prepare("SELECT id FROM daemon_schema_migrations WHERE id = ? LIMIT 1")
    .get(migrationId);
  if (applied) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      UPDATE session_usage
      SET
        usage_relation = CASE
          WHEN json_valid(metadata_json)
            AND json_extract(metadata_json, '$.usageRelation') = 'child'
          THEN 'child'
          ELSE 'direct'
        END,
        usage_kind = CASE
          WHEN json_valid(metadata_json)
          THEN json_extract(metadata_json, '$.usageKind')
          ELSE NULL
        END,
        child_session_id = CASE
          WHEN json_valid(metadata_json)
          THEN json_extract(metadata_json, '$.childSessionId')
          ELSE NULL
        END;
      INSERT INTO daemon_schema_migrations (id, applied_at)
      VALUES ('2026-07-31-session-usage-query-dimensions-v1', CURRENT_TIMESTAMP);
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function backfillUsageRollups(db: SchemaDatabase) {
  const migrationId = "2026-07-31-session-usage-daily-rollups-v1";
  const applied = db
    .prepare("SELECT id FROM daemon_schema_migrations WHERE id = ? LIMIT 1")
    .get(migrationId);
  if (applied) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      DELETE FROM session_usage_daily_rollups;
      INSERT INTO session_usage_daily_rollups (
        bucket_day,
        session_id,
        host_id,
        runtime_adapter,
        session_title,
        session_status,
        model,
        usage_relation,
        records,
        cost_records,
        input_tokens,
        cached_input_tokens,
        cache_creation_input_tokens,
        cache_read_input_tokens,
        cache_write_input_tokens,
        output_tokens,
        reasoning_output_tokens,
        total_tokens,
        total_cost_usd
      )
      SELECT
        substr(candidate.timestamp, 1, 10),
        candidate.session_id,
        COALESCE(candidate.host_id, 'unknown'),
        COALESCE(candidate.runtime_adapter, 'unknown'),
        COALESCE(candidate.session_title, candidate.session_id),
        COALESCE(candidate.session_status, 'archived'),
        COALESCE(candidate.model, 'unknown'),
        candidate.usage_relation,
        COUNT(*),
        SUM(CASE WHEN candidate.total_cost_usd IS NOT NULL THEN 1 ELSE 0 END),
        COALESCE(SUM(candidate.input_tokens), 0),
        COALESCE(SUM(candidate.cached_input_tokens), 0),
        COALESCE(SUM(candidate.cache_creation_input_tokens), 0),
        COALESCE(SUM(candidate.cache_read_input_tokens), 0),
        COALESCE(SUM(candidate.cache_write_input_tokens), 0),
        COALESCE(SUM(candidate.output_tokens), 0),
        COALESCE(SUM(candidate.reasoning_output_tokens), 0),
        COALESCE(SUM(candidate.total_tokens), 0),
        COALESCE(SUM(candidate.total_cost_usd), 0)
      FROM session_usage candidate
      WHERE NOT (
        (
          candidate.usage_kind = 'child_aggregate'
          OR (
            candidate.usage_relation = 'child'
            AND candidate.scope = 'run'
            AND json_valid(candidate.metadata_json)
            AND json_type(candidate.metadata_json, '$.totalToolUseCount') IN ('integer', 'real')
          )
        )
        AND candidate.child_session_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM session_usage detailed
          WHERE detailed.session_id = candidate.session_id
            AND detailed.child_session_id = candidate.child_session_id
            AND detailed.usage_kind = 'child_request'
        )
      )
      GROUP BY
        substr(candidate.timestamp, 1, 10),
        candidate.session_id,
        COALESCE(candidate.host_id, 'unknown'),
        COALESCE(candidate.runtime_adapter, 'unknown'),
        COALESCE(candidate.session_title, candidate.session_id),
        COALESCE(candidate.session_status, 'archived'),
        COALESCE(candidate.model, 'unknown'),
        candidate.usage_relation;
      INSERT INTO daemon_schema_migrations (id, applied_at)
      VALUES ('2026-07-31-session-usage-daily-rollups-v1', CURRENT_TIMESTAMP);
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function migrateCanvasPresentationColumns(db: SchemaDatabase) {
  ensureColumn(db, "canvases", "revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "presentations", "shape_type", "TEXT");
  ensureColumn(db, "presentations", "rotation", "REAL NOT NULL DEFAULT 0");
  ensureColumn(db, "presentations", "parent_presentation_id", "TEXT");
  ensureColumn(db, "presentations", "stacking_index", "TEXT");
}

export function migrateCanvasEdgeAndTombstoneTables(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS edge_presentations (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      relation_id TEXT NOT NULL,
      source_presentation_id TEXT NOT NULL,
      target_presentation_id TEXT NOT NULL,
      port TEXT NOT NULL,
      style TEXT NOT NULL,
      routing TEXT NOT NULL,
      arrow_props_json TEXT,
      status TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_edge_presentations_canvas
      ON edge_presentations (canvas_id, status);
    CREATE INDEX IF NOT EXISTS idx_edge_presentations_relation
      ON edge_presentations (relation_id, status);
    CREATE TABLE IF NOT EXISTS canvas_document_mutations (
      canvas_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_json TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (canvas_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS canvas_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS source_relation_tombstones (
      relation_id TEXT PRIMARY KEY,
      source_item_id TEXT NOT NULL,
      prior_status TEXT NOT NULL CHECK (prior_status IN ('proposed', 'confirmed', 'rejected')),
      archived_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_source_relation_tombstones_source
      ON source_relation_tombstones (source_item_id, archived_at);
    CREATE TABLE IF NOT EXISTS source_presentation_tombstones (
      presentation_id TEXT PRIMARY KEY,
      source_item_id TEXT NOT NULL,
      archived_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_source_presentation_tombstones_source
      ON source_presentation_tombstones (source_item_id, archived_at);
    INSERT OR IGNORE INTO canvas_schema_migrations (id, applied_at)
      VALUES ('2026-07-29-source-relation-tombstones-v1', CURRENT_TIMESTAMP);
  `);
}

export function migrateCanvasDocumentMutationColumns(db: SchemaDatabase) {
  ensureColumn(db, "canvas_document_mutations", "request_json", "TEXT");
}

export function migrateHostMetadataColumns(db: SchemaDatabase) {
  ensureColumn(db, "hosts", "reachable_via", "TEXT");
  ensureColumn(db, "hosts", "resources_json", "TEXT");
  ensureColumn(db, "hosts", "pairing_json", "TEXT");
  ensureColumn(db, "hosts", "release_json", "TEXT");
}

export function migrateSessionLifecycleColumns(db: SchemaDatabase) {
  ensureColumn(db, "sessions", "adapter_session_id", "TEXT");
  ensureColumn(db, "sessions", "launch_options_json", "TEXT");
  ensureColumn(db, "sessions", "parent_session_id", "TEXT");
  ensureColumn(db, "sessions", "adapter_parent_session_id", "TEXT");
  ensureColumn(db, "sessions", "forked_at", "TEXT");
  ensureColumn(db, "sessions", "stopped_at", "TEXT");
  ensureColumn(db, "sessions", "disposition", "TEXT NOT NULL DEFAULT 'open'");
  ensureColumn(db, "sessions", "disposition_at", "TEXT");
  ensureColumn(db, "sessions", "context_snapshot_json", "TEXT");
  ensureColumn(db, "sessions", "placement_owner_host_id", "TEXT");
  ensureColumn(
    db,
    "sessions",
    "placement_epoch",
    "INTEGER NOT NULL DEFAULT 0 CHECK (placement_epoch >= 0)",
  );
}

export function migrateSessionPlacementAndRelocation(db: SchemaDatabase) {
  db.exec(`
    UPDATE sessions
    SET placement_owner_host_id = host_id
    WHERE placement_owner_host_id IS NULL OR placement_owner_host_id = '';
    CREATE TABLE IF NOT EXISTS session_relocation_operations (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_host_id TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      target_workspace_path TEXT,
      base_placement_epoch INTEGER NOT NULL CHECK (base_placement_epoch >= 0),
      target_placement_epoch INTEGER NOT NULL CHECK (target_placement_epoch > base_placement_epoch),
      phase TEXT NOT NULL,
      message TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      continuity_mode TEXT CHECK (continuity_mode IS NULL OR continuity_mode IN ('exact', 'replay')),
      target_adapter_session_id TEXT,
      quiesce_ref TEXT,
      checkpoint_ref TEXT,
      workspace_transfer_ref TEXT,
      import_ref TEXT,
      validation_ref TEXT,
      provider_metadata_json TEXT,
      error TEXT,
      rollback_error TEXT,
      failure_phase TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      committed_at TEXT,
      completed_at TEXT,
      rolled_back_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_relocation_operations_session_created
      ON session_relocation_operations (session_id, created_at DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_relocation_operations_active_session
      ON session_relocation_operations (session_id)
      WHERE phase NOT IN ('completed', 'failed');
  `);
}

export function migrateSessionRelocationColumns(db: SchemaDatabase) {
  ensureColumn(db, "session_relocation_operations", "target_workspace_path", "TEXT");
  ensureColumn(
    db,
    "session_relocation_operations",
    "continuity_mode",
    "TEXT CHECK (continuity_mode IS NULL OR continuity_mode IN ('exact', 'replay'))",
  );
  ensureColumn(db, "session_relocation_operations", "provider_metadata_json", "TEXT");
  ensureColumn(db, "session_relocation_operations", "target_adapter_session_id", "TEXT");
}

export function migrateWorkspaceCleanupColumns(db: SchemaDatabase) {
  ensureColumn(db, "workspace_cleanup_operations", "owner_session_id", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "cleanup_intent", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "cleanup_intent_id", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "discard_changes", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "workspace_cleanup_operations", "next_attempt_at", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "supersedes_operation_id", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "superseded_by_operation_id", "TEXT");
  ensureColumn(db, "workspace_cleanup_operations", "lineage_projected_at", "TEXT");
}

export function migrateSessionDispositionBackfill(db: SchemaDatabase) {
  db.exec(`
    UPDATE sessions
    SET
      disposition = 'done',
      disposition_at = COALESCE(
        disposition_at,
        (
          SELECT attention_items.resolved_at
          FROM attention_items
          WHERE attention_items.session_id = sessions.id
            AND attention_items.type = 'review_ready'
            AND attention_items.state = 'resolved'
          ORDER BY attention_items.resolved_at DESC
          LIMIT 1
        ),
        sessions.updated_at
      )
    WHERE disposition = 'open'
      AND (
        sessions.status = 'archived'
        OR EXISTS (
          SELECT 1
          FROM attention_items
          WHERE attention_items.session_id = sessions.id
            AND attention_items.type = 'review_ready'
            AND attention_items.state = 'resolved'
        )
      );
  `);
}

export function migrateSessionLaunchAndCapabilityColumns(db: SchemaDatabase) {
  ensureColumn(db, "session_launch_operations", "effective_runtime_mode", "TEXT");
  ensureColumn(
    db,
    "agent_session_orchestration_capabilities",
    "idle_ttl_seconds",
    "INTEGER NOT NULL DEFAULT 28800",
  );
  ensureColumn(db, "integration_authorization_requests", "cancel_handle_digest", "TEXT");
  ensureColumn(
    db,
    "trusted_daemons",
    "allowed_source_sensitivities_json",
    'TEXT NOT NULL DEFAULT \'["public","internal"]\'',
  );
}

export function migrateFilesystemContextColumns(db: SchemaDatabase) {
  ensureColumn(db, "filesystem_contexts", "owner_session_id", "TEXT");
  ensureColumn(db, "filesystem_contexts", "created_from_context_id", "TEXT");
  ensureColumn(db, "filesystem_contexts", "managed_by", "TEXT");
  ensureColumn(db, "filesystem_contexts", "cleanup_policy", "TEXT");
}

export function migrateLibraryColumns(db: SchemaDatabase) {
  ensureColumn(db, "library_skill_translations", "source_variant_id", "TEXT");
  ensureColumn(db, "library_skill_translations", "target_variant_id", "TEXT");
  ensureColumn(db, "library_skill_translations", "source_hash", "TEXT");
  ensureColumn(db, "library_skill_translations", "target_hash", "TEXT");
  ensureColumn(db, "library_skill_translations", "output_hash", "TEXT");
  ensureColumn(db, "library_setups", "applied_items_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(
    db,
    "library_mcp_definitions",
    "secret_requirements_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );
}

export function migrateLibraryMcpSecretBindings(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_mcp_secret_bindings (
      definition_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (definition_id, slot_id)
    );
  `);
}

export function migrateSessionUsageTable(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      host_id TEXT,
      runtime_adapter TEXT,
      session_title TEXT,
      session_status TEXT,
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
      model TEXT NOT NULL,
      metadata_json TEXT,
      timestamp TEXT NOT NULL,
      raw_ref TEXT
    );
  `);
  ensureColumn(db, "session_usage", "host_id", "TEXT");
  ensureColumn(db, "session_usage", "runtime_adapter", "TEXT");
  ensureColumn(db, "session_usage", "session_title", "TEXT");
  ensureColumn(db, "session_usage", "session_status", "TEXT");
  ensureColumn(db, "session_usage", "usage_relation", "TEXT NOT NULL DEFAULT 'direct'");
  ensureColumn(db, "session_usage", "usage_kind", "TEXT");
  ensureColumn(db, "session_usage", "child_session_id", "TEXT");
}

export function migrateSessionUsageIndexesAndRollupTables(db: SchemaDatabase) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_usage_timestamp
      ON session_usage (timestamp DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_session_usage_session_timestamp
      ON session_usage (session_id, timestamp DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_session_usage_child
      ON session_usage (session_id, child_session_id, usage_kind);
    CREATE TABLE IF NOT EXISTS session_usage_daily_rollups (
      bucket_day TEXT NOT NULL,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      runtime_adapter TEXT NOT NULL,
      session_title TEXT NOT NULL,
      session_status TEXT NOT NULL,
      model TEXT NOT NULL,
      usage_relation TEXT NOT NULL,
      records INTEGER NOT NULL,
      cost_records INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_creation_input_tokens INTEGER NOT NULL,
      cache_read_input_tokens INTEGER NOT NULL,
      cache_write_input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_output_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      total_cost_usd REAL NOT NULL,
      PRIMARY KEY (
        bucket_day,
        session_id,
        host_id,
        runtime_adapter,
        session_title,
        session_status,
        model,
        usage_relation
      )
    );
    CREATE INDEX IF NOT EXISTS idx_session_usage_rollups_day
      ON session_usage_daily_rollups (bucket_day, session_id);
    CREATE INDEX IF NOT EXISTS idx_session_usage_rollups_session
      ON session_usage_daily_rollups (session_id, bucket_day);
    CREATE INDEX IF NOT EXISTS idx_sessions_status_updated
      ON sessions (status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_events_session_timestamp
      ON events (session_id, timestamp DESC, id DESC);
    CREATE TABLE IF NOT EXISTS fleet_bootstrap_cache (
      host_id TEXT PRIMARY KEY,
      bootstrap_json TEXT,
      observed_at TEXT,
      last_attempt_at TEXT NOT NULL,
      error TEXT
    );
  `);
}

export function migrateProviderInstanceTables(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_instances (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      host_id TEXT NOT NULL,
      label TEXT NOT NULL,
      transport TEXT NOT NULL,
      config TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_session_bindings (
      session_id TEXT PRIMARY KEY,
      provider_instance_id TEXT NOT NULL,
      adapter_session_id TEXT,
      resume_cursor TEXT,
      runtime_payload TEXT,
      status TEXT NOT NULL
    );
  `);
}

export function migrateIntegrationAndHumanControlTables(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integration_definitions (
      id TEXT PRIMARY KEY,
      provider_key TEXT NOT NULL,
      label TEXT NOT NULL,
      description TEXT NOT NULL,
      version INTEGER NOT NULL,
      source TEXT NOT NULL,
      config_schema_json TEXT NOT NULL,
      ui_hints_json TEXT NOT NULL,
      capability_profiles_json TEXT NOT NULL,
      authorization_profiles_json TEXT NOT NULL,
      routes_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS integration_instances (
      id TEXT PRIMARY KEY,
      definition_id TEXT NOT NULL,
      definition_version INTEGER NOT NULL,
      label TEXT NOT NULL,
      host_id TEXT NOT NULL,
      non_secret_config_json TEXT NOT NULL,
      legacy_resource_refs_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_integration_instances_definition
      ON integration_instances (definition_id, status);
    CREATE TABLE IF NOT EXISTS integration_setup_plans (
      id TEXT PRIMARY KEY,
      objective TEXT NOT NULL,
      definition_id TEXT NOT NULL,
      definition_version INTEGER NOT NULL,
      instance_label TEXT NOT NULL,
      host_id TEXT NOT NULL,
      route_id TEXT NOT NULL,
      route_kind TEXT NOT NULL,
      runtime_adapters_json TEXT NOT NULL DEFAULT '[]',
      activation_scope TEXT,
      project_path TEXT,
      capability_profile_ids_json TEXT NOT NULL,
      authorization_profile_ids_json TEXT NOT NULL,
      non_secret_config_json TEXT NOT NULL,
      request_surface TEXT NOT NULL,
      status TEXT NOT NULL,
      blockers_json TEXT NOT NULL,
      route_inventory_json TEXT,
      managed_cli_installation_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_integration_setup_plans_created
      ON integration_setup_plans (created_at DESC);
    CREATE TABLE IF NOT EXISTS managed_cli_installation_requests (
      id TEXT PRIMARY KEY,
      setup_plan_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      plan_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      installed_inventory_json TEXT,
      failure_reason TEXT,
      requested_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_managed_cli_installation_requests_plan
      ON managed_cli_installation_requests (setup_plan_id, requested_at DESC);
    CREATE TABLE IF NOT EXISTS integration_authorization_requirements (
      id TEXT PRIMARY KEY,
      setup_plan_id TEXT NOT NULL,
      authorization_profile_id TEXT NOT NULL,
      method TEXT NOT NULL,
      risk TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      host_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_auth_requirement_plan_profile
      ON integration_authorization_requirements (setup_plan_id, authorization_profile_id);
    CREATE TABLE IF NOT EXISTS integration_authorization_requests (
      id TEXT PRIMARY KEY,
      setup_plan_id TEXT NOT NULL,
      requirement_ids_json TEXT NOT NULL,
      request_surface TEXT NOT NULL,
      state TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      cancelled_at TEXT,
      cancel_handle_digest TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_integration_auth_requests_plan_state
      ON integration_authorization_requests (setup_plan_id, state);
    CREATE TABLE IF NOT EXISTS credential_backend_profiles (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      host_id TEXT NOT NULL,
      state TEXT NOT NULL,
      api_url TEXT NOT NULL,
      project_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      secret_path TEXT NOT NULL,
      bootstrap_secret_ref TEXT,
      cleanup_secret_ref TEXT,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      verified_at TEXT,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS credential_backend_setup_requests (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      state TEXT NOT NULL,
      request_surface TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      fulfilled_at TEXT,
      cancelled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_credential_backend_setup_requests_profile
      ON credential_backend_setup_requests (profile_id, state, created_at DESC);
    CREATE TABLE IF NOT EXISTS integration_authorization_bindings (
      id TEXT PRIMARY KEY,
      integration_instance_id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      authorization_profile_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      state TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      subject_json TEXT NOT NULL,
      secret_ref TEXT NOT NULL,
      issued_at TEXT,
      expires_at TEXT,
      last_verified_at TEXT,
      last_refresh_at TEXT,
      reauthentication_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS integration_oauth_flows (
      id TEXT PRIMARY KEY,
      authorization_request_id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      setup_plan_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      state TEXT NOT NULL,
      state_digest TEXT NOT NULL UNIQUE,
      verifier_secret_ref TEXT NOT NULL,
      human_credential_id TEXT NOT NULL,
      authorization_url TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_integration_oauth_flows_request
      ON integration_oauth_flows (authorization_request_id, state, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_integration_auth_bindings_instance_state
      ON integration_authorization_bindings (integration_instance_id, state);
    CREATE TABLE IF NOT EXISTS integration_setup_plan_binding_uses (
      setup_plan_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      authorization_profile_id TEXT NOT NULL,
      approved_by_credential_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (setup_plan_id, binding_id)
    );
    CREATE INDEX IF NOT EXISTS idx_integration_setup_plan_binding_uses_binding
      ON integration_setup_plan_binding_uses (binding_id, setup_plan_id);
    CREATE TABLE IF NOT EXISTS context_capability_grants (
      id TEXT PRIMARY KEY,
      token_digest TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      integration_instance_id TEXT NOT NULL,
      setup_plan_id TEXT,
      route_kind TEXT NOT NULL,
      capability_profile_ids_json TEXT NOT NULL,
      operations_json TEXT NOT NULL,
      resource_scope_json TEXT NOT NULL,
      context_mode TEXT NOT NULL,
      state TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_context_capability_grants_session
      ON context_capability_grants (session_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_context_capability_grants_instance
      ON context_capability_grants (integration_instance_id, state, expires_at);
    CREATE TABLE IF NOT EXISTS agent_session_orchestration_capabilities (
      id TEXT PRIMARY KEY,
      token_digest TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      operations_json TEXT NOT NULL,
      state TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_session_orchestration_capabilities_session
      ON agent_session_orchestration_capabilities (session_id, state, expires_at);
    CREATE TABLE IF NOT EXISTS context_work_templates (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      prompt TEXT NOT NULL,
      runtime_adapter TEXT NOT NULL,
      provider_instance_id TEXT,
      runtime_host_id TEXT,
      filesystem_context_id TEXT,
      project_id TEXT,
      context_mode TEXT NOT NULL,
      context_package_id TEXT,
      context_selection_json TEXT,
      live_capabilities_json TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_work_runs (
      id TEXT PRIMARY KEY,
      template_id TEXT,
      parent_run_id TEXT,
      reproduction_of_run_id TEXT,
      form TEXT NOT NULL,
      status TEXT NOT NULL,
      objective TEXT NOT NULL,
      prompt TEXT NOT NULL,
      runtime_adapter TEXT NOT NULL,
      provider_instance_id TEXT,
      runtime_host_id TEXT,
      filesystem_context_id TEXT,
      project_id TEXT,
      context_mode TEXT NOT NULL,
      context_package_id TEXT,
      context_selection_json TEXT,
      live_capabilities_json TEXT NOT NULL,
      capability_grant_ids_json TEXT NOT NULL,
      session_ids_json TEXT NOT NULL,
      route_snapshot_json TEXT NOT NULL,
      runtime_snapshot_json TEXT NOT NULL DEFAULT '[]',
      output_ids_json TEXT NOT NULL,
      diagnostic TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_context_work_runs_created
      ON context_work_runs (created_at DESC);
    CREATE TABLE IF NOT EXISTS context_work_continuations (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      previous_context_package_id TEXT,
      next_context_package_id TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_work_outputs (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      session_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      content_ref TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      promoted_source_item_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_work_outputs_run
      ON context_work_outputs (run_id, created_at);
    CREATE TABLE IF NOT EXISTS credential_broker_entries (
      secret_ref TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      binding_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credential_broker_entries_state
      ON credential_broker_entries (state, updated_at);
    CREATE TABLE IF NOT EXISTS human_control_credentials (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL UNIQUE,
      public_key_base64 TEXT NOT NULL,
      counter INTEGER NOT NULL,
      transports_json TEXT NOT NULL,
      label TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      attestation_format TEXT NOT NULL,
      device_type TEXT NOT NULL,
      backed_up INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS human_control_challenges (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      challenge TEXT NOT NULL,
      origin TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      action TEXT,
      action_digest TEXT,
      target_host_id TEXT,
      authorization_request_id TEXT,
      payload_digest TEXT,
      payload_salt TEXT,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_human_control_challenges_expiry
      ON human_control_challenges (kind, expires_at, consumed_at);
    CREATE TABLE IF NOT EXISTS human_control_presence_grants (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL,
      action TEXT NOT NULL,
      action_digest TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      authorization_request_id TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_human_control_grants_expiry
      ON human_control_presence_grants (expires_at, consumed_at);
  `);
}

export function migrateIntegrationAndContextWorkColumns(db: SchemaDatabase) {
  ensureColumn(db, "credential_backend_profiles", "cleanup_secret_ref", "TEXT");
  ensureColumn(db, "context_work_templates", "context_selection_json", "TEXT");
  ensureColumn(db, "context_work_templates", "provider_instance_id", "TEXT");
  ensureColumn(db, "context_work_templates", "runtime_host_id", "TEXT");
  ensureColumn(db, "context_work_templates", "filesystem_context_id", "TEXT");
  ensureColumn(db, "context_work_templates", "project_id", "TEXT");
  ensureColumn(db, "context_work_runs", "context_selection_json", "TEXT");
  ensureColumn(db, "context_work_runs", "provider_instance_id", "TEXT");
  ensureColumn(db, "context_work_runs", "runtime_host_id", "TEXT");
  ensureColumn(db, "context_work_runs", "filesystem_context_id", "TEXT");
  ensureColumn(db, "context_work_runs", "project_id", "TEXT");
  ensureColumn(db, "context_work_runs", "runtime_snapshot_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "integration_oauth_flows", "human_credential_id", "TEXT");
  ensureColumn(db, "integration_setup_plans", "route_inventory_json", "TEXT");
  ensureColumn(db, "integration_setup_plans", "managed_cli_installation_json", "TEXT");
  ensureColumn(
    db,
    "integration_setup_plans",
    "runtime_adapters_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn(db, "integration_setup_plans", "activation_scope", "TEXT");
  ensureColumn(db, "integration_setup_plans", "project_path", "TEXT");
  ensureColumn(db, "sessions", "context_mode", "TEXT");
  ensureColumn(db, "sessions", "context_package_id", "TEXT");
  ensureColumn(db, "context_capability_grants", "setup_plan_id", "TEXT");
}

export function migrateHumanControlChallengeColumns(db: SchemaDatabase) {
  ensureColumn(db, "human_control_challenges", "payload_digest", "TEXT");
  ensureColumn(db, "human_control_challenges", "payload_salt", "TEXT");
}

export function migrateProviderWriteGrantColumns(db: SchemaDatabase) {
  ensureColumn(db, "provider_write_grant_requests", "requested_by_session_id", "TEXT");
  ensureColumn(db, "provider_write_grant_requests", "context_capability_grant_id", "TEXT");
  ensureColumn(db, "provider_write_grant_requests", "setup_plan_id", "TEXT");
  ensureColumn(db, "provider_write_grant_requests", "request_key_digest", "TEXT");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_write_grant_requests_agent_key
      ON provider_write_grant_requests (requested_by_session_id, request_key_digest)
      WHERE request_key_digest IS NOT NULL;
  `);
}

export function backfillIntegrationBindingUses(db: SchemaDatabase) {
  db.exec(`
    INSERT OR IGNORE INTO integration_setup_plan_binding_uses (
      setup_plan_id, binding_id, authorization_profile_id,
      approved_by_credential_id, created_at
    )
    SELECT requirement.setup_plan_id, binding.id,
      binding.authorization_profile_id, 'legacy-fulfillment', binding.created_at
    FROM integration_authorization_bindings binding
    INNER JOIN integration_authorization_requirements requirement
      ON requirement.id = binding.requirement_id;
  `);
}

export function migrateRuntimeEventsTable(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_runtime_events_session_seq
      ON runtime_events (session_id, seq);
  `);
}

export function migrateExternalDataAuditTable(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_data_audit (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT,
      connection_id TEXT,
      source_item_id TEXT,
      source_revision_id TEXT,
      context_package_id TEXT,
      materialization_id TEXT,
      source_host_id TEXT,
      target_host_id TEXT,
      bytes INTEGER,
      outcome TEXT NOT NULL,
      policy_decision TEXT,
      detail_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_external_data_audit_created
      ON external_data_audit (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_external_data_audit_connection
      ON external_data_audit (connection_id, created_at DESC);
  `);
}

export function migrateSourceRevisionHashIndex(db: SchemaDatabase) {
  db.exec(`
    UPDATE source_items
    SET current_revision_id = (
      SELECT revision.id
      FROM source_revisions revision
      WHERE revision.source_item_id = source_items.id
      ORDER BY revision.captured_at DESC, revision.id DESC
      LIMIT 1
    )
    WHERE current_revision_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM source_revisions current
        WHERE current.id = source_items.current_revision_id
      );
    DROP INDEX IF EXISTS idx_source_revisions_item_hash;
    CREATE UNIQUE INDEX idx_source_revisions_item_hash
      ON source_revisions (source_item_id, external_revision, content_hash);
  `);
}

export function migrateSavedImageEditsV1(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_image_edits (
      source_revision_id TEXT PRIMARY KEY,
      source_item_id TEXT NOT NULL,
      parent_revision_id TEXT NOT NULL,
      save_mode TEXT NOT NULL CHECK (save_mode IN ('update_source', 'create_copy')),
      document_base_revision_id TEXT NOT NULL,
      base_resource_id TEXT NOT NULL,
      flattened_resource_id TEXT NOT NULL,
      edit_document_blob_sha256 TEXT NOT NULL,
      edit_document_media_type TEXT NOT NULL CHECK (
        edit_document_media_type = 'application/vnd.agent-canvas.image-edit+json'
      ),
      edit_document_schema_version INTEGER NOT NULL CHECK (
        edit_document_schema_version = 1
      ),
      editor_version TEXT NOT NULL,
      actor_kind TEXT NOT NULL CHECK (
        actor_kind IN ('user', 'daemon', 'session', 'system')
      ),
      actor_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (source_revision_id, flattened_resource_id),
      UNIQUE (source_revision_id, edit_document_blob_sha256)
    );
    CREATE INDEX IF NOT EXISTS idx_source_image_edits_source
      ON source_image_edits (source_item_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_source_image_edits_document_blob
      ON source_image_edits (edit_document_blob_sha256);
    INSERT OR IGNORE INTO canvas_schema_migrations (id, applied_at)
    VALUES ('2026-08-01-saved-image-edits-v1', CURRENT_TIMESTAMP);
  `);
}

export function migrateFileImportDomainV1(db: SchemaDatabase) {
  const migrationId = "2026-07-29-file-import-domain-v1";
  if (db.prepare("SELECT id FROM canvas_schema_migrations WHERE id = ?").get(migrationId)) {
    ensureSourceRevisionResourceProjectionTrigger(db);
    return;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      UPDATE source_items
      SET state = 'blocked'
      WHERE id IN (
        SELECT revision.source_item_id
        FROM source_revisions revision
        JOIN source_items item
          ON item.id = revision.source_item_id
         AND item.current_revision_id = revision.id
        WHERE CASE
          WHEN json_valid(revision.content_manifest_json) = 0 THEN 1
          WHEN json_type(revision.content_manifest_json) != 'array' THEN 1
          ELSE 0
        END = 1
      );

      INSERT OR IGNORE INTO source_revision_resources (
        id,
        source_revision_id,
        blob_sha256,
        role,
        file_name,
        relative_path,
        declared_media_type,
        detected_media_type,
        size_bytes,
        ordinal,
        availability,
        created_at
      )
      SELECT
        'resource:' || revision.id || ':' || printf('%06d', CAST(manifest.key AS INTEGER)),
        revision.id,
        NULLIF(json_extract(manifest.value, '$.blobSha256'), ''),
        CASE json_extract(manifest.value, '$.role')
          WHEN 'primary' THEN 'primary'
          WHEN 'attachment' THEN 'attachment'
          WHEN 'extracted_text' THEN 'extracted_text'
          WHEN 'preview' THEN 'preview'
          WHEN 'data' THEN 'data'
          ELSE 'attachment'
        END,
        COALESCE(NULLIF(json_extract(manifest.value, '$.fileName'), ''), 'resource'),
        NULL,
        COALESCE(
          NULLIF(json_extract(manifest.value, '$.mediaType'), ''),
          blob.media_type,
          'application/octet-stream'
        ),
        COALESCE(
          blob.media_type,
          NULLIF(json_extract(manifest.value, '$.mediaType'), ''),
          'application/octet-stream'
        ),
        CASE
          WHEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) >= 0
            THEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER)
          WHEN blob.size_bytes >= 0 THEN blob.size_bytes
          ELSE 0
        END,
        CAST(manifest.key AS INTEGER),
        CASE
          WHEN NULLIF(json_extract(manifest.value, '$.blobSha256'), '') IS NULL
            THEN 'connector_host_only'
          WHEN blob.sha256 IS NULL THEN 'missing'
          WHEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) >= 0
           AND CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) != blob.size_bytes
            THEN 'corrupt'
          ELSE 'managed'
        END,
        revision.captured_at
      FROM source_revisions revision
      JOIN json_each(
        CASE
          WHEN json_valid(revision.content_manifest_json) = 1
            AND json_type(revision.content_manifest_json) = 'array'
            THEN revision.content_manifest_json
          ELSE '[]'
        END
      ) manifest
      LEFT JOIN content_blobs blob
        ON blob.sha256 = json_extract(manifest.value, '$.blobSha256')
      WHERE json_valid(revision.content_manifest_json) = 1;

      UPDATE source_items
      SET state = 'blocked'
      WHERE id IN (
        SELECT revision.source_item_id
        FROM source_revisions revision
        JOIN source_items item
          ON item.id = revision.source_item_id
         AND item.current_revision_id = revision.id
        JOIN source_revision_resources resource
          ON resource.source_revision_id = revision.id
        WHERE resource.availability IN ('missing', 'corrupt')
        UNION
        SELECT revision.source_item_id
        FROM source_revisions revision
        JOIN source_items item
          ON item.id = revision.source_item_id
         AND item.current_revision_id = revision.id
        JOIN json_each(
          CASE
            WHEN json_valid(revision.content_manifest_json) = 1
             AND json_type(revision.content_manifest_json) = 'array'
              THEN revision.content_manifest_json
            ELSE '[]'
          END
        ) manifest
        GROUP BY revision.id
        HAVING sum(CASE WHEN json_extract(manifest.value, '$.role') = 'primary' THEN 1 ELSE 0 END) > 1
          OR sum(
            CASE
              WHEN NULLIF(json_extract(manifest.value, '$.blobSha256'), '') IS NOT NULL
               AND (
                 length(json_extract(manifest.value, '$.blobSha256')) != 64
                 OR json_extract(manifest.value, '$.blobSha256') GLOB '*[^0-9a-f]*'
               )
                THEN 1
              ELSE 0
            END
          ) > 0
      );

      INSERT OR IGNORE INTO source_origin_bindings (
        id,
        source_item_id,
        kind,
        host_id,
        locator_ref,
        display_hint,
        filesystem_identity_json,
        fingerprint_json,
        availability,
        last_checked_at,
        last_resolved_at,
        created_at,
        updated_at
      )
      SELECT
        'origin:legacy:' || item.id,
        item.id,
        'filesystem_path',
        connection.connector_host_id,
        COALESCE(
          NULLIF(json_extract(revision.metadata_json, '$.sourcePath'), ''),
          item.external_id
        ),
        COALESCE(
          NULLIF(json_extract(revision.metadata_json, '$.fileName'), ''),
          item.title
        ),
        '{}',
        CASE
          WHEN json_extract(revision.metadata_json, '$.fingerprint') IS NULL THEN '{}'
          ELSE json_object(
            'legacyFingerprint',
            json_extract(revision.metadata_json, '$.fingerprint')
          )
        END,
        CASE
          WHEN item.state IN ('missing', 'deleted') THEN 'unavailable'
          WHEN item.state IN ('ready_on_main', 'ready_on_host', 'host_bound') THEN 'ready'
          ELSE 'unverified'
        END,
        item.last_seen_at,
        CASE
          WHEN item.state IN ('ready_on_main', 'ready_on_host', 'host_bound')
            THEN item.last_seen_at
          ELSE NULL
        END,
        item.first_seen_at,
        item.last_seen_at
      FROM source_items item
      JOIN data_connections connection
        ON connection.id = item.connection_id
       AND connection.kind = 'local-files'
      JOIN source_revisions revision
        ON revision.id = item.current_revision_id
      WHERE json_valid(revision.metadata_json) = 1
        AND COALESCE(
          NULLIF(json_extract(revision.metadata_json, '$.sourcePath'), ''),
          NULLIF(item.external_id, '')
        ) IS NOT NULL;

      INSERT INTO canvas_schema_migrations (id, applied_at)
      VALUES ('2026-07-29-file-import-domain-v1', CURRENT_TIMESTAMP);
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  ensureSourceRevisionResourceProjectionTrigger(db);
}

function ensureSourceRevisionResourceProjectionTrigger(db: SchemaDatabase) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_source_revision_resources_insert
    AFTER INSERT ON source_revisions
    WHEN json_valid(NEW.content_manifest_json) = 1
     AND json_type(NEW.content_manifest_json) = 'array'
    BEGIN
      INSERT OR IGNORE INTO source_revision_resources (
        id,
        source_revision_id,
        blob_sha256,
        role,
        file_name,
        relative_path,
        declared_media_type,
        detected_media_type,
        size_bytes,
        ordinal,
        availability,
        created_at
      )
      SELECT
        'resource:' || NEW.id || ':' || printf('%06d', CAST(manifest.key AS INTEGER)),
        NEW.id,
        NULLIF(json_extract(manifest.value, '$.blobSha256'), ''),
        CASE json_extract(manifest.value, '$.role')
          WHEN 'primary' THEN 'primary'
          WHEN 'attachment' THEN 'attachment'
          WHEN 'extracted_text' THEN 'extracted_text'
          WHEN 'preview' THEN 'preview'
          WHEN 'data' THEN 'data'
          ELSE 'attachment'
        END,
        COALESCE(NULLIF(json_extract(manifest.value, '$.fileName'), ''), 'resource'),
        NULL,
        COALESCE(
          NULLIF(json_extract(manifest.value, '$.mediaType'), ''),
          blob.media_type,
          'application/octet-stream'
        ),
        COALESCE(
          blob.media_type,
          NULLIF(json_extract(manifest.value, '$.mediaType'), ''),
          'application/octet-stream'
        ),
        CASE
          WHEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) >= 0
            THEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER)
          WHEN blob.size_bytes >= 0 THEN blob.size_bytes
          ELSE 0
        END,
        CAST(manifest.key AS INTEGER),
        CASE
          WHEN NULLIF(json_extract(manifest.value, '$.blobSha256'), '') IS NULL
            THEN 'connector_host_only'
          WHEN blob.sha256 IS NULL THEN 'missing'
          WHEN CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) >= 0
           AND CAST(json_extract(manifest.value, '$.sizeBytes') AS INTEGER) != blob.size_bytes
            THEN 'corrupt'
          ELSE 'managed'
        END,
        NEW.captured_at
      FROM json_each(NEW.content_manifest_json) manifest
      LEFT JOIN content_blobs blob
        ON blob.sha256 = json_extract(manifest.value, '$.blobSha256');

      UPDATE source_items
      SET state = 'blocked'
      WHERE id = NEW.source_item_id
        AND (
          EXISTS (
            SELECT 1
            FROM source_revision_resources resource
            WHERE resource.source_revision_id = NEW.id
              AND resource.availability IN ('missing', 'corrupt')
          )
          OR (
            SELECT count(*)
            FROM json_each(NEW.content_manifest_json) manifest
            WHERE json_extract(manifest.value, '$.role') = 'primary'
          ) > 1
          OR EXISTS (
            SELECT 1
            FROM json_each(NEW.content_manifest_json) manifest
            WHERE NULLIF(json_extract(manifest.value, '$.blobSha256'), '') IS NOT NULL
              AND (
                length(json_extract(manifest.value, '$.blobSha256')) != 64
                OR json_extract(manifest.value, '$.blobSha256') GLOB '*[^0-9a-f]*'
              )
          )
        );
    END;
  `);
}

/**
 * Retired canvas graph tables are folded into objects/presentations/relations and
 * then dropped. The drop is irreversible, so the whole unit runs in one
 * transaction: a failure mid-way must not leave the source tables gone.
 */
export function migrateLegacyCanvasGraph(db: SchemaDatabase) {
  db.exec("BEGIN IMMEDIATE");
  try {
    applyLegacyCanvasGraph(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function applyLegacyCanvasGraph(db: SchemaDatabase) {
  try {
    db.exec("ALTER TABLE canvas_nodes ADD COLUMN content_json TEXT");
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table")) return;
    if (!(error instanceof Error) || !error.message.includes("duplicate column name")) throw error;
  }
  db.exec(`
    INSERT OR IGNORE INTO objects (
      id,
      kind,
      referenced_record_kind,
      referenced_record_id,
      content_json,
      metadata_json,
      status,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      node.id,
      node.node_type,
      CASE WHEN node.referenced_record_id != '' THEN node.node_type ELSE NULL END,
      NULLIF(node.referenced_record_id, ''),
      node.content_json,
      node.metadata_json,
      'active',
      'legacy-migration',
      COALESCE(canvas.created_at, CURRENT_TIMESTAMP),
      COALESCE(canvas.updated_at, CURRENT_TIMESTAMP)
    FROM canvas_nodes node
    LEFT JOIN canvases canvas ON canvas.id = node.canvas_id;

    INSERT OR IGNORE INTO presentations (
      id,
      canvas_id,
      object_id,
      kind,
      x,
      y,
      width,
      height,
      status,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      node.id,
      node.canvas_id,
      node.id,
      'card',
      node.x,
      node.y,
      node.width,
      node.height,
      'visible',
      'legacy-migration',
      COALESCE(canvas.created_at, CURRENT_TIMESTAMP),
      COALESCE(canvas.updated_at, CURRENT_TIMESTAMP)
    FROM canvas_nodes node
    LEFT JOIN canvases canvas ON canvas.id = node.canvas_id;

    INSERT OR IGNORE INTO relations (
      id,
      source_object_id,
      target_object_id,
      kind,
      status,
      origin,
      created_by,
      created_at,
      updated_at,
      metadata_json
    )
    SELECT
      link.id,
      CASE WHEN link.kind IN ('belongs_to', 'follows_up', 'references', 'uses') THEN link.to_node ELSE link.from_node END,
      CASE WHEN link.kind IN ('belongs_to', 'follows_up', 'references', 'uses') THEN link.from_node ELSE link.to_node END,
      CASE link.kind
        WHEN 'spawned' THEN 'produced'
        WHEN 'follows_up' THEN 'derived_from'
        WHEN 'belongs_to' THEN 'contains'
        ELSE link.kind
      END,
      'confirmed',
      'user',
      'legacy-migration',
      COALESCE(canvas.created_at, CURRENT_TIMESTAMP),
      COALESCE(canvas.updated_at, CURRENT_TIMESTAMP),
      json_object('legacyPort', link.port)
    FROM canvas_links link
    LEFT JOIN canvases canvas ON canvas.id = link.canvas_id
    INNER JOIN objects source_object
      ON source_object.id = CASE WHEN link.kind IN ('belongs_to', 'follows_up', 'references', 'uses') THEN link.to_node ELSE link.from_node END
    INNER JOIN objects target_object
      ON target_object.id = CASE WHEN link.kind IN ('belongs_to', 'follows_up', 'references', 'uses') THEN link.from_node ELSE link.to_node END;

    INSERT OR IGNORE INTO presentations (
      id,
      canvas_id,
      object_id,
      kind,
      x,
      y,
      width,
      height,
      title,
      color,
      status,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      frame.id,
      frame.canvas_id,
      NULL,
      'frame',
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      frame.title,
      frame.color,
      'visible',
      'legacy-migration',
      COALESCE(canvas.created_at, CURRENT_TIMESTAMP),
      COALESCE(canvas.updated_at, CURRENT_TIMESTAMP)
    FROM canvas_frames frame
    LEFT JOIN canvases canvas ON canvas.id = frame.canvas_id;
  `);
  db.exec("DROP TABLE canvas_links; DROP TABLE canvas_frames; DROP TABLE canvas_nodes;");
}

export function repairWorkspaceObjectKinds(db: SchemaDatabase) {
  db.exec(`
    UPDATE objects
    SET kind = 'workspace'
    WHERE id IN (SELECT id FROM workspaces)
      AND kind != 'workspace';
  `);
}

export function backfillCanvasEdgePresentations(db: SchemaDatabase) {
  const migrationId = "2026-07-27-edge-presentations-v1";
  if (db.prepare("SELECT id FROM canvas_schema_migrations WHERE id = ?").get(migrationId)) {
    return;
  }
  db.exec(`
    INSERT OR IGNORE INTO edge_presentations (
      id,
      canvas_id,
      relation_id,
      source_presentation_id,
      target_presentation_id,
      port,
      style,
      routing,
      status,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      'edge:' || relation.id || ':' ||
        CASE
          WHEN relation.kind IN ('contains', 'uses', 'derived_from', 'references')
            THEN target_presentation.id
          ELSE source_presentation.id
        END || ':' ||
        CASE
          WHEN relation.kind IN ('contains', 'uses', 'derived_from', 'references')
            THEN source_presentation.id
          ELSE target_presentation.id
        END,
      source_presentation.canvas_id,
      relation.id,
      CASE
        WHEN relation.kind IN ('contains', 'uses', 'derived_from', 'references')
          THEN target_presentation.id
        ELSE source_presentation.id
      END,
      CASE
        WHEN relation.kind IN ('contains', 'uses', 'derived_from', 'references')
          THEN source_presentation.id
        ELSE target_presentation.id
      END,
      COALESCE(json_extract(relation.metadata_json, '$.legacyPort'), 'blue'),
      COALESCE(json_extract(relation.metadata_json, '$.visualStyle'), 'solid'),
      COALESCE(json_extract(relation.metadata_json, '$.visualRouting'), 'arc'),
      'visible',
      'edge-presentation-backfill',
      relation.created_at,
      relation.updated_at
    FROM relations relation
    INNER JOIN presentations source_presentation
      ON source_presentation.object_id = relation.source_object_id
    INNER JOIN presentations target_presentation
      ON target_presentation.object_id = relation.target_object_id
      AND target_presentation.canvas_id = source_presentation.canvas_id
    WHERE relation.status NOT IN ('archived', 'rejected')
      AND source_presentation.status = 'visible'
      AND target_presentation.status = 'visible';
  `);
  db.exec(`
    INSERT INTO canvas_schema_migrations (id, applied_at)
    VALUES ('2026-07-27-edge-presentations-v1', CURRENT_TIMESTAMP);
  `);
}

/**
 * Supervision Layer V1 (work item W2 — see
 * `docs/specs/supervision-layer-v1-plan.md` section 2 and
 * `docs/specs/supervision-layer-spec.md`). Five tables, one flat supervisor
 * loop per initiative:
 *
 * - `supervision_initiatives`: the durable unit of human intent, its budgets,
 *   and the controlled conductor session config (`parent_id` is modelled per
 *   the spec's tree vocabulary but unused in v1 — no v1 code reads it).
 * - `supervision_conductor_generations`: one row per conductor session
 *   generation (lazy-launched, killed and restarted by `recycleConductor`).
 * - `supervision_turn_reports`: the derived turn report for the supervised
 *   session, one row per `turn_finished`.
 * - `supervision_conductor_turns`: the conductor turn log — full context
 *   sent, raw reply, and the parsed action (or null when unparseable).
 * - `supervision_directives`: a recorded escalation answer, replayed into
 *   later conductor context.
 *
 * `SupervisionFacts` (quiet duration, prompts sent, budgets spent) is
 * deliberately not a table: it is derived at read time from the rows above,
 * so there is nothing to keep in sync.
 */
export function migrateSupervisionTables(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision_initiatives (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      objective TEXT NOT NULL,
      state TEXT NOT NULL,
      session_id TEXT NOT NULL,
      budget_wall_clock_ms INTEGER,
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
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision_conductor_generations (
      id TEXT PRIMARY KEY,
      initiative_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      conductor_session_id TEXT,
      reason TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_supervision_generations_initiative_generation
    ON supervision_conductor_generations (initiative_id, generation);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision_turn_reports (
      id TEXT PRIMARY KEY,
      initiative_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      stop_reason TEXT NOT NULL,
      activity_json TEXT NOT NULL,
      final_message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_supervision_turn_reports_initiative
    ON supervision_turn_reports (initiative_id, created_at);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision_conductor_turns (
      id TEXT PRIMARY KEY,
      initiative_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      context TEXT NOT NULL,
      raw_message TEXT NOT NULL,
      action_json TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_supervision_conductor_turns_initiative
    ON supervision_conductor_turns (initiative_id, created_at);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision_directives (
      id TEXT PRIMARY KEY,
      initiative_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      rationale TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_supervision_directives_initiative
    ON supervision_directives (initiative_id, created_at);
  `);
}

/**
 * Follow-up gap 1/2 for the supervision layer (see `@agent-canvas/shared`'s
 * `supervision.ts`, "Directive authoring/editing/promotion" and "Budget
 * editing"): a directive can now be authored up front instead of only
 * recorded from an escalation answer, and can be `"global"`-scope, not tied
 * to any one initiative. `initiative_id` must therefore become nullable,
 * which SQLite cannot do via `ALTER TABLE ADD COLUMN` — the table is
 * rebuilt, same pattern as `allowGlobalAttention` above. Two columns are
 * added along the way: `author` (nullable — distinguishes an authored
 * directive from one learned via `recordDirective`, which never sets it)
 * and `updated_at` (nullable — set once a directive is edited).
 */
export function migrateSupervisionDirectiveFollowup(db: SchemaDatabase) {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'supervision_directives'",
    )
    .get() as { sql?: unknown } | undefined;
  if (!row?.sql || !/initiative_id\s+TEXT\s+NOT NULL/i.test(String(row.sql))) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      ALTER TABLE supervision_directives RENAME TO supervision_directives_initiative_required;
      CREATE TABLE supervision_directives (
        id TEXT PRIMARY KEY,
        initiative_id TEXT,
        scope TEXT NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        rationale TEXT,
        author TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );
      INSERT INTO supervision_directives
        (id, initiative_id, scope, question, answer, rationale, created_at)
      SELECT id, initiative_id, scope, question, answer, rationale, created_at
      FROM supervision_directives_initiative_required;
      DROP TABLE supervision_directives_initiative_required;
      CREATE INDEX IF NOT EXISTS idx_supervision_directives_initiative
      ON supervision_directives (initiative_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_supervision_directives_scope
      ON supervision_directives (scope, created_at);
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * `budget_wall_clock_ms` becomes NULLABLE, where NULL means "no wall-clock
 * limit" — now the default for a new initiative.
 *
 * A wall-clock budget drains while the SUPERVISED SESSION works, so it is the
 * one budget the conductor cannot spend deliberately. Shown a shrinking clock
 * it does not control, the conductor reads urgency into it and starts steering
 * the session toward a close to beat the cutoff, which inverts the point of
 * supervision. Existing initiatives keep whatever limit they were created
 * with; only the ability to have none is new.
 *
 * SQLite cannot drop a NOT NULL constraint in place, so this rebuilds the
 * table, following `migrateSupervisionDirectiveFollowup` above.
 */
export function migrateSupervisionOptionalWallClock(db: SchemaDatabase) {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'supervision_initiatives'",
    )
    .get() as { sql?: unknown } | undefined;
  if (!row?.sql || !/budget_wall_clock_ms\s+INTEGER\s+NOT NULL/i.test(String(row.sql))) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      ALTER TABLE supervision_initiatives RENAME TO supervision_initiatives_wall_clock_required;
      CREATE TABLE supervision_initiatives (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        objective TEXT NOT NULL,
        state TEXT NOT NULL,
        session_id TEXT NOT NULL,
        budget_wall_clock_ms INTEGER,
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
      INSERT INTO supervision_initiatives
      SELECT id, parent_id, objective, state, session_id,
             budget_wall_clock_ms, budget_conductor_turns,
             conductor_cwd, conductor_runtime_adapter, conductor_transport, conductor_model,
             conductor_settings_json, conductor_mcp_set_json, conductor_turns_per_generation,
             done_notes, created_at, updated_at
      FROM supervision_initiatives_wall_clock_required;
      DROP TABLE supervision_initiatives_wall_clock_required;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Gives cross-source dedup an index to seek instead of a scan to grind through.
 *
 * The check this serves matched on `type`, `summary` and `body` directly, which
 * no index can satisfy — see `sessions/event-dedupe.ts` for the measurements.
 *
 * The backfill is deliberately bounded to the last 24 hours. Hashing all of
 * history would rewrite every row of a table that reaches hundreds of megabytes
 * in practice, and it would buy nothing: dedup only ever asks about lines being
 * ingested now, and both sides of a live comparison are written after this
 * migration. The window covers the one case that could still reach back — a
 * daemon restart re-reading a transcript whose cursor was lost — and older rows
 * keep a NULL hash, which simply never matches.
 */
export function migrateEventDedupeHash(db: SchemaDatabase) {
  ensureColumn(db, "events", "dedupe_hash", "TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_session_dedupe
      ON events (session_id, dedupe_hash);
  `);

  const rows = db
    .prepare(
      `SELECT id, type, summary, body FROM events
       WHERE dedupe_hash IS NULL
         AND timestamp > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-24 hours')`,
    )
    .all() as Array<{ id: string; type: string; summary: string; body: string | null }>;
  if (!rows.length) return;

  const update = db.prepare("UPDATE events SET dedupe_hash = ? WHERE id = ?");
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      update.run(eventDedupeHash(row.type, row.summary, row.body ?? undefined), row.id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * A ledger of one-time data reconciliations that run at boot rather than in
 * this registry.
 *
 * Some backfills cannot live here without dragging a whole subsystem into the
 * schema layer — the Claude harness-output reconciliation needs the canvas
 * graph, which has no business being imported by a migration. They still need
 * to happen exactly once per database, though, and they cannot record that in
 * `schema_migrations`: an id there that is not in the registry is precisely
 * what `assertNoUnknownMigrations` refuses to boot on. So they record it here.
 *
 * Only the table is created now. Whether a given backfill has run is the
 * boot code's business, not the schema's.
 */
export function migrateDaemonBootBackfills(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_boot_backfills (
      id TEXT PRIMARY KEY,
      completed_at TEXT NOT NULL
    );
  `);
}

/**
 * Spoken renditions: assistant replies rewritten to be listened to.
 *
 * `source_hash` is sha256 over the source text, the prompt version, and the
 * variant, so improving the prompt invalidates the cache cleanly while leaving
 * the superseded rows in place — which is what makes the ratings on them worth
 * keeping. The unique index on it is the cache; the (rating, created_at) index
 * serves the "show me every rendition a listener rejected" read that the
 * improvement loop runs.
 *
 * `source_text` is stored alongside `spoken_text` deliberately. A rendition
 * that reads badly can only be judged against what it was rewriting, and the
 * session's timeline is not a durable home for that text.
 */
export function migrateSpeechRenditions(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS speech_renditions (
      id TEXT PRIMARY KEY,
      source_hash TEXT NOT NULL,
      session_id TEXT,
      source_text TEXT NOT NULL,
      spoken_text TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      model TEXT,
      variant TEXT NOT NULL,
      lookups_json TEXT,
      created_at TEXT NOT NULL,
      rating TEXT,
      rated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS speech_renditions_source ON speech_renditions(source_hash);
    CREATE INDEX IF NOT EXISTS speech_renditions_rating ON speech_renditions(rating, created_at);
  `);
}

/**
 * Standalone workflow authoring state. Executable versions are append-only;
 * layout is stored beside executable content but is not part of its digest.
 * Draft mutation rows retain before/after snapshots so editor undo and an
 * inspectable human/agent edit history do not depend on process memory.
 */
export function migrateStandaloneWorkflowAuthoring(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_records (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      active_version INTEGER,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS workflow_record_creation_provenance_immutable
      BEFORE UPDATE OF created_by_json, created_at ON workflow_records
    BEGIN
      SELECT RAISE(ABORT, 'workflow creation provenance is immutable');
    END;

    CREATE TABLE IF NOT EXISTS workflow_drafts (
      workflow_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      layout_revision INTEGER NOT NULL,
      executable_json TEXT NOT NULL,
      layout_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_versions (
      workflow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      digest TEXT NOT NULL,
      source_draft_revision INTEGER NOT NULL,
      executable_json TEXT NOT NULL,
      activated_by_json TEXT NOT NULL,
      activated_at TEXT NOT NULL,
      PRIMARY KEY (workflow_id, version)
    );

    CREATE TRIGGER IF NOT EXISTS workflow_versions_immutable
      BEFORE UPDATE ON workflow_versions
    BEGIN
      SELECT RAISE(ABORT, 'workflow versions are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_versions_permanent
      BEFORE DELETE ON workflow_versions
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow versions are immutable outside a portable restore');
    END;

    CREATE TABLE IF NOT EXISTS workflow_version_selections (
      workflow_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      selected_at TEXT NOT NULL,
      PRIMARY KEY (workflow_id, sequence)
    );

    CREATE TABLE IF NOT EXISTS workflow_draft_mutations (
      workflow_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      base_revision INTEGER NOT NULL,
      result_revision INTEGER NOT NULL,
      base_layout_revision INTEGER NOT NULL,
      result_layout_revision INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      mutations_json TEXT NOT NULL,
      request_json TEXT NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workflow_id, sequence),
      UNIQUE (workflow_id, idempotency_key)
    );

    CREATE TRIGGER IF NOT EXISTS workflow_draft_mutations_immutable
      BEFORE UPDATE ON workflow_draft_mutations
    BEGIN
      SELECT RAISE(ABORT, 'workflow draft mutation history is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_draft_mutations_permanent
      BEFORE DELETE ON workflow_draft_mutations
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow draft mutation history is immutable outside a portable restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_version_selections_immutable
      BEFORE UPDATE ON workflow_version_selections
    BEGIN
      SELECT RAISE(ABORT, 'workflow version selection history is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_version_selections_permanent
      BEFORE DELETE ON workflow_version_selections
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow version selection history is immutable outside a portable restore');
    END;

    CREATE INDEX IF NOT EXISTS idx_workflow_versions_activated
      ON workflow_versions (workflow_id, activated_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_version_selections_created
      ON workflow_version_selections (workflow_id, selected_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_draft_mutations_created
      ON workflow_draft_mutations (workflow_id, created_at);
  `);
}

/**
 * Durable workflow-to-session execution receipts. Reserved as 0042 because the
 * standalone draft/version foundation owns 0041 on its integration branch.
 */
export function migrateWorkflowAgentExecutions(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_agent_executions (
      id TEXT PRIMARY KEY,
      effect_id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      attempt_fence TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      request_json TEXT NOT NULL,
      resolved_execution_json TEXT NOT NULL,
      launch_id TEXT,
      session_id TEXT,
      boundary_event_json TEXT,
      result_json TEXT,
      result_digest TEXT,
      failure_class TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_agent_executions_run
      ON workflow_agent_executions (run_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_agent_executions_session
      ON workflow_agent_executions (session_id, state);
  `);
}

/**
 * Generic standalone workflow runs. Activated executable bytes and sanitized
 * execution resolution are copied onto the run so later draft/profile changes
 * cannot reinterpret historical attempts. Effects continue to use the existing
 * durable outbox; these tables own only authoritative run projections.
 */
export function migrateWorkflowExecutionRuns(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_execution_runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      workflow_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      version_snapshot_json TEXT NOT NULL,
      resolved_executions_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      outputs_json TEXT NOT NULL,
      started_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT,
      cancellation_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_steps (
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      inputs_json TEXT NOT NULL,
      outputs_json TEXT NOT NULL,
      summary TEXT,
      error TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id)
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_attempts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      attempt_fence TEXT UNIQUE,
      effect_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      execution_json TEXT,
      executor_id TEXT,
      result_digest TEXT,
      result_json TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE (run_id, step_id, attempt)
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_decisions (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      status TEXT NOT NULL,
      question TEXT NOT NULL,
      input_schema_json TEXT NOT NULL,
      outcomes_json TEXT NOT NULL,
      selected_outcome_id TEXT,
      response_json TEXT,
      decided_by_json TEXT,
      reason TEXT,
      requested_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE (run_id, step_id)
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_evidence (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      value_json TEXT NOT NULL,
      applicability_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      invalidated_at TEXT,
      invalidation_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_artifacts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      media_type TEXT,
      uri TEXT,
      content TEXT,
      digest TEXT NOT NULL,
      applicability_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_execution_runs_workflow
      ON workflow_execution_runs (workflow_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_runs_status
      ON workflow_execution_runs (status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_steps_status
      ON workflow_execution_steps (run_id, status, ordinal);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_attempts_run
      ON workflow_execution_attempts (run_id, step_id, attempt);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_decisions_open
      ON workflow_execution_decisions (status, requested_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_evidence_run
      ON workflow_execution_evidence (run_id, observed_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_artifacts_run
      ON workflow_execution_artifacts (run_id, created_at);
  `);
}

/** Immutable inputs, proposals, cases, and evaluation evidence for workflow improvement. */
export function migrateWorkflowImprovementRecords(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_improvement_source_snapshots (
      id TEXT PRIMARY KEY,
      digest TEXT NOT NULL UNIQUE,
      sources_json TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_improvement_proposals (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      base_draft_revision INTEGER NOT NULL,
      base_layout_revision INTEGER NOT NULL,
      base_version INTEGER,
      base_executable_digest TEXT,
      source_snapshot_ids_json TEXT NOT NULL,
      mutations_json TEXT NOT NULL,
      structural_diff_json TEXT NOT NULL,
      rationale TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_evaluation_cases (
      id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      expected_json TEXT NOT NULL,
      source_snapshot_ids_json TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (id, revision)
    );

    CREATE TABLE IF NOT EXISTS workflow_evaluation_attempts (
      id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      executable_digest TEXT NOT NULL,
      case_id TEXT NOT NULL,
      case_revision INTEGER NOT NULL,
      mode TEXT NOT NULL,
      attempt_identity TEXT NOT NULL,
      provider_instance_id TEXT,
      harness TEXT,
      status TEXT NOT NULL,
      outcome_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      artifact_ids_json TEXT NOT NULL,
      missing_evidence_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      UNIQUE (proposal_id, executable_digest, case_id, case_revision, mode, attempt_identity)
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_improvement_proposals_workflow
      ON workflow_improvement_proposals (workflow_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_cases_workflow
      ON workflow_evaluation_cases (workflow_id, id, revision);
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_attempts_proposal
      ON workflow_evaluation_attempts (proposal_id, observed_at);

    CREATE TRIGGER IF NOT EXISTS workflow_improvement_source_snapshots_immutable
      BEFORE UPDATE ON workflow_improvement_source_snapshots
    BEGIN
      SELECT RAISE(ABORT, 'workflow improvement source snapshots are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_improvement_proposals_immutable
      BEFORE UPDATE ON workflow_improvement_proposals
    BEGIN
      SELECT RAISE(ABORT, 'workflow improvement proposals are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_cases_immutable
      BEFORE UPDATE ON workflow_evaluation_cases
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation cases are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_attempts_immutable
      BEFORE UPDATE ON workflow_evaluation_attempts
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation attempts are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_improvement_source_snapshots_permanent
      BEFORE DELETE ON workflow_improvement_source_snapshots
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow improvement source snapshots are immutable outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_improvement_proposals_permanent
      BEFORE DELETE ON workflow_improvement_proposals
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow improvement proposals are immutable outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_cases_permanent
      BEFORE DELETE ON workflow_evaluation_cases
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation cases are immutable outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_attempts_permanent
      BEFORE DELETE ON workflow_evaluation_attempts
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation attempts are immutable outside a portable restore');
    END;
  `);
}

/**
 * Marks provisional 0044 rows as unverifiable and adds the store-computed
 * executable digest used to ground later evaluation evidence. New writes set a
 * stronger provenance state explicitly; migration never certifies old claims.
 */
export function migrateWorkflowImprovementRecordHardening(db: SchemaDatabase) {
  const addColumn = (table: string, column: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  addColumn(
    "workflow_improvement_source_snapshots",
    "provenance_state",
    "TEXT NOT NULL DEFAULT 'unverified_legacy'",
  );
  addColumn("workflow_improvement_proposals", "proposed_executable_digest", "TEXT");
  addColumn(
    "workflow_improvement_proposals",
    "provenance_state",
    "TEXT NOT NULL DEFAULT 'unverified_legacy'",
  );
  addColumn(
    "workflow_evaluation_cases",
    "provenance_state",
    "TEXT NOT NULL DEFAULT 'unverified_legacy'",
  );
  addColumn(
    "workflow_evaluation_attempts",
    "provenance_state",
    "TEXT NOT NULL DEFAULT 'unverified_legacy'",
  );
}

/**
 * Carries cancellation provenance forward for databases that already recorded
 * 0043 before that column was authored. Keep 0043 immutable: deployed
 * registries will never replay an applied migration body.
 */
export function migrateWorkflowExecutionCancellationActor(db: SchemaDatabase) {
  ensureColumn(db, "workflow_execution_runs", "cancelled_by_json", "TEXT");
}

/** Adds immutable, versioned execution profiles used by standalone workflow runs. */
export function migrateWorkflowExecutionProfiles(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_execution_profiles (
      id TEXT NOT NULL,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      provider_transport TEXT NOT NULL,
      provider_config_digest TEXT NOT NULL,
      runtime_adapter TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      model TEXT,
      digest TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (id, version)
    );

    CREATE TRIGGER IF NOT EXISTS workflow_execution_profiles_immutable
      BEFORE UPDATE ON workflow_execution_profiles
    BEGIN
      SELECT RAISE(ABORT, 'workflow execution profiles are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_profiles_permanent
      BEFORE DELETE ON workflow_execution_profiles
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow execution profiles are immutable outside a portable restore');
    END;
  `);
}

/** Durable orchestration and canonical evaluator provenance for proposal evaluation. */
export function migrateWorkflowEvaluationOrchestration(db: SchemaDatabase) {
  const addColumn = (table: string, column: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  addColumn("workflow_improvement_proposals", "proposed_executable_json", "TEXT");
  addColumn("workflow_evaluation_attempts", "evaluator_id", "TEXT");
  addColumn("workflow_evaluation_attempts", "evaluator_version", "INTEGER");
  addColumn("workflow_evaluation_attempts", "observation_digest", "TEXT");
  addColumn("workflow_evaluation_attempts", "evaluator_result_digest", "TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_evaluation_jobs (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      executable_digest TEXT NOT NULL,
      case_id TEXT NOT NULL,
      case_revision INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('recorded_replay', 'isolated', 'real_provider')),
      state TEXT NOT NULL CHECK (
        state IN ('created', 'running', 'waiting_human', 'completed', 'failed', 'inconclusive')
      ),
      evaluator_id TEXT NOT NULL,
      evaluator_version INTEGER NOT NULL,
      source_run_id TEXT,
      run_id TEXT,
      execution_selection_json TEXT,
      isolation_context_id TEXT,
      candidate_executable_json TEXT NOT NULL,
      candidate_executable_digest TEXT NOT NULL,
      inputs_digest TEXT NOT NULL,
      observation_digest TEXT,
      evaluator_result_json TEXT,
      evaluator_result_digest TEXT,
      evaluation_attempt_id TEXT,
      limitations_json TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_jobs_proposal
      ON workflow_evaluation_jobs (proposal_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_jobs_run
      ON workflow_evaluation_jobs (run_id, state);

    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_jobs_terminal_immutable
      BEFORE UPDATE ON workflow_evaluation_jobs
      WHEN OLD.state IN ('completed', 'failed', 'inconclusive')
    BEGIN
      SELECT RAISE(ABORT, 'terminal workflow evaluation jobs are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_jobs_permanent
      BEFORE DELETE ON workflow_evaluation_jobs
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation jobs are permanent outside a portable restore');
    END;
  `);
}

/**
 * Reserved 0049 body for authenticated external workflow-trigger receipts and
 * their recoverable dispatch reservations. The integration branch registers
 * this after 0047/0048; keeping the body exported lets focused tests exercise
 * the exact DDL without stealing their migration numbers.
 */
export function migrateWorkflowExternalTriggers(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_trigger_receipts (
      id TEXT PRIMARY KEY,
      event_capability_id TEXT NOT NULL,
      event_contract_version INTEGER NOT NULL CHECK (event_contract_version > 0),
      integration_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      fact_digest TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      UNIQUE (event_capability_id, event_contract_version, integration_id, fact_id)
    );

    CREATE TABLE IF NOT EXISTS workflow_trigger_deliveries (
      integration_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      transport TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (integration_id, delivery_id),
      FOREIGN KEY (receipt_id) REFERENCES workflow_trigger_receipts(id)
    );

    CREATE TABLE IF NOT EXISTS workflow_trigger_dispatches (
      id TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL CHECK (workflow_version > 0),
      workflow_digest TEXT NOT NULL,
      trigger_id TEXT NOT NULL,
      trigger_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      runtime_policy_json TEXT NOT NULL,
      correlation_kind TEXT NOT NULL CHECK (correlation_kind IN ('event', 'subject')),
      correlation_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN (
        'pending', 'leased', 'started', 'completed',
        'ignored_active_subject', 'ignored_stale', 'failed'
      )),
      prior_dispatch_id TEXT,
      prior_run_id TEXT,
      run_id TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      lease_owner TEXT,
      lease_expires_at TEXT,
      available_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (receipt_id, workflow_id, workflow_version, workflow_digest, trigger_id),
      FOREIGN KEY (receipt_id) REFERENCES workflow_trigger_receipts(id),
      FOREIGN KEY (workflow_id, workflow_version) REFERENCES workflow_versions(workflow_id, version),
      FOREIGN KEY (prior_dispatch_id) REFERENCES workflow_trigger_dispatches(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_trigger_active_subject
      ON workflow_trigger_dispatches (workflow_id, trigger_id, correlation_key)
      WHERE correlation_kind = 'subject' AND status IN ('pending', 'leased', 'started');
    CREATE INDEX IF NOT EXISTS idx_workflow_trigger_dispatch_available
      ON workflow_trigger_dispatches (status, available_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_trigger_dispatch_receipt
      ON workflow_trigger_dispatches (receipt_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_trigger_delivery_receipt
      ON workflow_trigger_deliveries (receipt_id, received_at);

    CREATE TRIGGER IF NOT EXISTS workflow_trigger_receipts_immutable
      BEFORE UPDATE ON workflow_trigger_receipts
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger receipts are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_trigger_deliveries_immutable
      BEFORE UPDATE ON workflow_trigger_deliveries
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger deliveries are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_trigger_receipts_permanent
      BEFORE DELETE ON workflow_trigger_receipts
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger receipts are immutable outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_trigger_deliveries_permanent
      BEFORE DELETE ON workflow_trigger_deliveries
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger deliveries are immutable outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_trigger_dispatches_permanent
      BEFORE DELETE ON workflow_trigger_dispatches
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger dispatches are durable outside a portable restore');
    END;
  `);
}

/**
 * Forward hardening for canonical evaluator receipts. Migration 0048 is already
 * integrated; 0049 is reserved by the external-trigger slice, so this is 0050.
 */
export function migrateWorkflowEvaluationReceiptHardening(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(workflow_evaluation_attempts)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "evaluation_job_id")) {
    db.exec("ALTER TABLE workflow_evaluation_attempts ADD COLUMN evaluation_job_id TEXT");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_evaluation_attempts_job
      ON workflow_evaluation_attempts (evaluation_job_id)
      WHERE evaluation_job_id IS NOT NULL;
  `);
}

/**
 * Reserved 0051 body for immutable, daemon-resolved action implementations.
 * The integration branch registers this after the separately owned 0049/0050
 * sequence. Keeping action snapshots separate preserves the published agent
 * execution snapshot bytes and makes action provenance independently auditable.
 */
export function migrateWorkflowResolvedActionExecutions(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(workflow_execution_runs)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "resolved_action_executions_json")) {
    db.exec(
      "ALTER TABLE workflow_execution_runs ADD COLUMN resolved_action_executions_json TEXT NOT NULL DEFAULT '{}'",
    );
  }
}

/** Forward 0052 body: 0051 is reserved by the resolved-action execution slice. */
export function migrateWorkflowExecutionTriggerProvenance(db: SchemaDatabase) {
  ensureColumn(db, "workflow_execution_runs", "trigger_provenance_json", "TEXT");
}

/** Phase-A local admission state for Herald v7 verified deliveries. */
export function migrateHeraldExternalTriggerAdmission(db: SchemaDatabase) {
  // Herald start receipts retain durable authority provenance but are not
  // eligible candidates for external waits.
  ensureColumn(
    db,
    "workflow_trigger_receipt_ingress_authority",
    "route_kind",
    "TEXT NOT NULL DEFAULT 'wait_eligible' CHECK (route_kind IN ('wait_eligible', 'start_only'))",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_herald_sources (
      id TEXT PRIMARY KEY,
      integration_id TEXT NOT NULL UNIQUE,
      integration_definition_id TEXT NOT NULL,
      integration_definition_version INTEGER NOT NULL CHECK (integration_definition_version > 0),
      herald_service_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      endpoint_name TEXT NOT NULL,
      endpoint_incarnation TEXT NOT NULL,
      q TEXT NOT NULL UNIQUE,
      repository_id TEXT NOT NULL,
      audience TEXT NOT NULL,
      host_id TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK (owner_epoch > 0),
      revision INTEGER NOT NULL CHECK (revision > 0),
      authorization_binding_id TEXT NOT NULL,
      authorization_binding_revision INTEGER NOT NULL CHECK (authorization_binding_revision > 0),
      authorization_binding_digest TEXT NOT NULL,
      authorization_status TEXT NOT NULL CHECK (authorization_status IN ('active', 'revoked', 'missing')),
      status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (herald_service_id, customer_id, endpoint_name, endpoint_incarnation)
    );

    CREATE TABLE IF NOT EXISTS workflow_herald_route_bindings (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL CHECK (workflow_version > 0),
      workflow_digest TEXT NOT NULL,
      trigger_id TEXT NOT NULL,
      trigger_json TEXT NOT NULL,
      event_capability_id TEXT NOT NULL,
      event_contract_version INTEGER NOT NULL CHECK (event_contract_version > 0),
      integration_id TEXT NOT NULL,
      input_mapping_json TEXT NOT NULL,
      input_mapping_digest TEXT NOT NULL,
      runtime_profile_id TEXT NOT NULL,
      runtime_profile_version INTEGER NOT NULL CHECK (runtime_profile_version > 0),
      runtime_context_json TEXT NOT NULL,
      ingress_definition_id TEXT NOT NULL,
      ingress_definition_version INTEGER NOT NULL CHECK (ingress_definition_version > 0),
      ingress_binding_digest TEXT NOT NULL,
      binding_revision INTEGER NOT NULL CHECK (binding_revision > 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'superseded')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (source_id, binding_revision),
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id),
      FOREIGN KEY (workflow_id, workflow_version) REFERENCES workflow_versions(workflow_id, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_herald_route_active
      ON workflow_herald_route_bindings (source_id)
      WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS workflow_herald_inbox (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      q TEXT NOT NULL,
      message_id TEXT NOT NULL,
      transport_id TEXT NOT NULL,
      raw_body BLOB NOT NULL,
      raw_digest TEXT NOT NULL,
      assertion_wire BLOB NOT NULL,
      assertion_digest TEXT NOT NULL,
      assertion_id TEXT NOT NULL,
      assertion_kid TEXT NOT NULL,
      assertion_version TEXT NOT NULL CHECK (assertion_version = 'v1'),
      assertion_key_version INTEGER NOT NULL CHECK (assertion_key_version > 0),
      assertion_ring_revision INTEGER NOT NULL CHECK (assertion_ring_revision > 0),
      assertion_audience TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      normalized_fields_json TEXT NOT NULL,
      normalized_digest TEXT NOT NULL,
      semantic_fact TEXT NOT NULL,
      fact_digest TEXT NOT NULL,
      authority_snapshot_json TEXT NOT NULL,
      terminal_decision TEXT NOT NULL CHECK (terminal_decision IN (
        'dispatched', 'duplicate_fact', 'ignored_source_disabled',
        'quarantined_authorization', 'quarantined_target_unavailable',
        'quarantined_fact_collision'
      )),
      receipt_id TEXT,
      dispatch_refs_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (q, message_id),
      UNIQUE (transport_id),
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id),
      FOREIGN KEY (receipt_id) REFERENCES workflow_trigger_receipts(id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_herald_inbox_fact
      ON workflow_herald_inbox (source_id, semantic_fact, created_at);

    CREATE TABLE IF NOT EXISTS workflow_herald_settlement_attempts (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      inbox_id TEXT,
      receipt_handle BLOB NOT NULL,
      lease_expires_at_ms INTEGER NOT NULL,
      deliver_count INTEGER NOT NULL CHECK (deliver_count >= 0),
      generation INTEGER NOT NULL CHECK (generation > 0),
      poller_lease_owner TEXT NOT NULL,
      owner_host_id TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK (owner_epoch > 0),
      ack_state TEXT NOT NULL CHECK (ack_state IN ('ack_pending', 'acked', 'uncertain', 'quarantined')),
      admission_outcome TEXT NOT NULL,
      diagnostic TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT,
      UNIQUE (source_id, message_id, generation),
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id),
      FOREIGN KEY (inbox_id) REFERENCES workflow_herald_inbox(id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_herald_settlement_pending
      ON workflow_herald_settlement_attempts (ack_state, updated_at);

    CREATE TABLE IF NOT EXISTS workflow_herald_poller_leases (
      q TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK (owner_epoch > 0),
      generation INTEGER NOT NULL CHECK (generation > 0),
      owner_fence TEXT NOT NULL,
      lease_owner TEXT NOT NULL,
      lease_expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'released')),
      updated_at TEXT NOT NULL,
      UNIQUE (source_id, owner_epoch),
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_herald_poller_active_owner
      ON workflow_herald_poller_leases (q)
      WHERE status = 'active';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_herald_source_active_owner
      ON workflow_herald_sources (herald_service_id, customer_id, endpoint_name, endpoint_incarnation, owner_epoch)
      WHERE status = 'active';

    CREATE TRIGGER IF NOT EXISTS workflow_herald_inbox_immutable
      BEFORE UPDATE ON workflow_herald_inbox
    BEGIN
      SELECT RAISE(ABORT, 'Herald inbox records are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_herald_inbox_permanent
      BEFORE DELETE ON workflow_herald_inbox
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'Herald inbox records are durable outside a portable restore');
    END;
  `);
}

/** Host-local phase-B Herald transport configuration and durable poison quarantine. */
export function migrateHeraldExternalTriggerWorker(db: SchemaDatabase) {
  ensureColumn(db, "workflow_herald_sources", "consumer_data_url", "TEXT");
  ensureColumn(db, "workflow_herald_sources", "consumer_credential_ref", "TEXT");
  ensureColumn(db, "workflow_herald_sources", "pinned_service_instance_id", "TEXT");
  ensureColumn(db, "workflow_herald_sources", "pinned_audience", "TEXT");
  ensureColumn(db, "workflow_herald_sources", "pinned_ring_revision", "INTEGER");
  ensureColumn(
    db,
    "workflow_herald_sources",
    "pinned_assertion_keys_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_herald_quarantines (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      q TEXT NOT NULL,
      message_id TEXT NOT NULL,
      receipt_handle BLOB NOT NULL,
      raw_body BLOB,
      raw_digest TEXT,
      assertion_wire BLOB,
      assertion_digest TEXT,
      body_omitted INTEGER NOT NULL DEFAULT 1 CHECK (body_omitted IN (0, 1)),
      body_omission_reason TEXT,
      deliver_count INTEGER NOT NULL CHECK (deliver_count >= 0),
      reason TEXT NOT NULL,
      diagnostic TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (q, message_id),
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_herald_quarantines_source
      ON workflow_herald_quarantines (source_id, created_at, id);
    CREATE TRIGGER IF NOT EXISTS workflow_herald_quarantines_immutable
      BEFORE UPDATE ON workflow_herald_quarantines
    BEGIN
      SELECT RAISE(ABORT, 'Herald quarantine records are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_herald_quarantines_permanent
      BEFORE DELETE ON workflow_herald_quarantines
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
    BEGIN
      SELECT RAISE(ABORT, 'Herald quarantine records are durable outside a portable restore');
    END;
  `);
}

/** Follow-up hardening for poison evidence and forward-compatible upgrades. */
export function migrateHeraldExternalTriggerWorkerHardening(db: SchemaDatabase) {
  ensureColumn(
    db,
    "workflow_herald_quarantines",
    "body_omitted",
    "INTEGER NOT NULL DEFAULT 1 CHECK (body_omitted IN (0, 1))",
  );
  ensureColumn(db, "workflow_herald_quarantines", "body_omission_reason", "TEXT");
}

/** Durable, revision-fenced non-consuming connection observations for Herald sources. */
export function migrateHeraldExternalTriggerManagement(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_herald_source_checks (
      source_id TEXT PRIMARY KEY,
      source_revision INTEGER NOT NULL CHECK (source_revision > 0),
      state TEXT NOT NULL CHECK (state IN ('passed', 'failed', 'stale')),
      observed_at TEXT NOT NULL,
      service_instance_id TEXT,
      audience TEXT,
      ring_revision INTEGER,
      queue_depth INTEGER CHECK (queue_depth IS NULL OR queue_depth >= 0),
      dlq_depth INTEGER CHECK (dlq_depth IS NULL OR dlq_depth >= 0),
      capabilities_json TEXT NOT NULL,
      diagnostic TEXT,
      FOREIGN KEY (source_id) REFERENCES workflow_herald_sources(id)
    );
  `);
}

/** Generic Webhook Trigger v3 Canvas records. Immutable content is separated
 * from mutable lifecycle and settlement state so releases are never rewritten. */
export function migrateGenericWebhookTriggerV3(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_trigger_manifests (
      digest TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, event_key TEXT NOT NULL,
      manifest_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (trigger_id, digest)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_releases (
      release_digest TEXT PRIMARY KEY, release_id TEXT NOT NULL UNIQUE,
      manifest_digest TEXT NOT NULL, output_contract_digest TEXT NOT NULL,
      semantic_definition_digest TEXT NOT NULL, source_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL CHECK (source_revision > 0), workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL CHECK (workflow_version > 0), workflow_digest TEXT NOT NULL,
      trigger_id TEXT NOT NULL, binding_id TEXT NOT NULL,
      binding_revision INTEGER NOT NULL CHECK (binding_revision > 0),
      authorization_scope_id TEXT NOT NULL, release_json TEXT NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY (manifest_digest) REFERENCES canvas_trigger_manifests(digest)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_bindings (
      binding_id TEXT NOT NULL, binding_revision INTEGER NOT NULL CHECK (binding_revision > 0),
      release_id TEXT NOT NULL, release_digest TEXT NOT NULL, workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL CHECK (workflow_version > 0), binding_json TEXT NOT NULL,
      created_at TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('draft', 'active', 'retired')),
      PRIMARY KEY (binding_id, binding_revision),
      FOREIGN KEY (release_digest) REFERENCES canvas_trigger_releases(release_digest)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_release_lifecycle (
      release_digest TEXT PRIMARY KEY, release_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('published', 'retired', 'quarantined')),
      admission_fence INTEGER NOT NULL CHECK (admission_fence >= 0),
      authorization_revision INTEGER NOT NULL CHECK (authorization_revision > 0),
      retirement_cutoff INTEGER NOT NULL CHECK (retirement_cutoff >= 0),
      lifecycle_json TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (release_digest) REFERENCES canvas_trigger_releases(release_digest)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_sources (
      source_id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL CHECK (source_revision > 0), policy_digest TEXT NOT NULL,
      policy_revision INTEGER NOT NULL CHECK (policy_revision > 0), source_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'active', 'disabled')), updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_inbox (
      message_id TEXT PRIMARY KEY, transport_id TEXT NOT NULL UNIQUE, release_digest TEXT NOT NULL,
      source_id TEXT NOT NULL, body BLOB NOT NULL, body_sha256 TEXT NOT NULL,
      headers_json TEXT NOT NULL, claims_json TEXT NOT NULL, claims_digest TEXT NOT NULL,
      consumer_context_json TEXT NOT NULL, assertion_json TEXT NOT NULL,
      replay_generation INTEGER NOT NULL CHECK (replay_generation >= 0), semantic_fact_id TEXT,
      dispatch_id TEXT, state TEXT NOT NULL CHECK (state IN ('admitted', 'duplicate', 'quarantined', 'settled')),
      retention_expires_at INTEGER NOT NULL CHECK (retention_expires_at >= 0), created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_settlements (
      message_id TEXT NOT NULL, lease_epoch TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ack_pending', 'acked', 'uncertain', 'retry', 'quarantined')),
      diagnostic TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (message_id, lease_epoch),
      FOREIGN KEY (message_id) REFERENCES canvas_trigger_inbox(message_id)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_idempotency (
      authority TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL, response_json TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY (authority, method, path, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_evidence (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, release_digest TEXT, message_id TEXT,
      evidence_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_quarantines (
      id TEXT PRIMARY KEY, message_id TEXT, release_digest TEXT NOT NULL,
      reason TEXT NOT NULL, diagnostic TEXT NOT NULL, evidence_json TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_canvas_trigger_release_state
      ON canvas_trigger_release_lifecycle (state, updated_at);
    CREATE INDEX IF NOT EXISTS idx_canvas_trigger_inbox_release
      ON canvas_trigger_inbox (release_digest, created_at);
    CREATE TRIGGER IF NOT EXISTS canvas_trigger_manifests_immutable BEFORE UPDATE ON canvas_trigger_manifests
      BEGIN SELECT RAISE(ABORT, 'Canvas trigger manifests are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS canvas_trigger_releases_immutable BEFORE UPDATE ON canvas_trigger_releases
      BEGIN SELECT RAISE(ABORT, 'Canvas trigger releases are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS canvas_trigger_bindings_immutable BEFORE UPDATE ON canvas_trigger_bindings
      BEGIN SELECT RAISE(ABORT, 'Canvas trigger bindings are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS canvas_trigger_inbox_immutable BEFORE UPDATE ON canvas_trigger_inbox
      BEGIN SELECT RAISE(ABORT, 'Canvas trigger inbox records are immutable'); END;
  `);
}

/** Follow-up hardening for the v3 admission and durable dispatch boundary. */
export function migrateGenericWebhookTriggerV3Hardening(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_trigger_output_contracts (
      digest TEXT PRIMARY KEY, output_contract_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_policy_artifacts (
      digest TEXT PRIMARY KEY, policy_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
      policy_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_trigger_dispatches (
      dispatch_id TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, release_digest TEXT NOT NULL,
      semantic_fact_id TEXT NOT NULL, authorization_scope_id TEXT NOT NULL,
      replay_generation INTEGER NOT NULL CHECK (replay_generation >= 0),
      lease_epoch TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('reserved', 'dispatched', 'settled', 'retry', 'uncertain', 'quarantined')),
      invocation_id TEXT, workflow_run_id TEXT, settlement_intent_json TEXT NOT NULL,
      diagnostic TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (message_id) REFERENCES canvas_trigger_inbox(message_id),
      FOREIGN KEY (release_digest) REFERENCES canvas_trigger_releases(release_digest)
    );
    CREATE INDEX IF NOT EXISTS idx_canvas_trigger_dispatches_state
      ON canvas_trigger_dispatches (state, updated_at);
  `);
}

/** Per-delivery lease fences and post-dispatch settlement recovery for v3. */
export function migrateGenericWebhookTriggerV3Durability(db: SchemaDatabase) {
  ensureColumn(db, "canvas_trigger_dispatches", "lease_id", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatches", "lease_owner", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatches", "leased_until", "INTEGER");
  ensureColumn(db, "canvas_trigger_dispatches", "dispatch_completed_at", "TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_trigger_dispatch_deliveries (
      dispatch_id TEXT NOT NULL, message_id TEXT PRIMARY KEY, release_digest TEXT NOT NULL,
      lease_id TEXT NOT NULL, lease_owner TEXT NOT NULL, lease_epoch TEXT NOT NULL,
      leased_until INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'acked', 'uncertain', 'quarantined')),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (dispatch_id) REFERENCES canvas_trigger_dispatches(dispatch_id),
      FOREIGN KEY (message_id) REFERENCES canvas_trigger_inbox(message_id),
      FOREIGN KEY (release_digest) REFERENCES canvas_trigger_releases(release_digest)
    );
    CREATE INDEX IF NOT EXISTS idx_canvas_trigger_dispatch_deliveries_pending
      ON canvas_trigger_dispatch_deliveries (dispatch_id, state, updated_at);
    INSERT OR IGNORE INTO canvas_trigger_dispatch_deliveries
      (dispatch_id, message_id, release_digest, lease_id, lease_owner, lease_epoch, leased_until, state, created_at, updated_at)
    SELECT dispatch_id, message_id, release_digest, COALESCE(lease_id, 'legacy'),
      COALESCE(lease_owner, 'legacy'), lease_epoch, COALESCE(leased_until, 0),
      CASE WHEN state = 'settled' THEN 'acked' ELSE 'pending' END, created_at, updated_at
    FROM canvas_trigger_dispatches;
  `);
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "lease_operation_id", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "heartbeat_operation_id", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "settlement_operation_id", "TEXT");
}

/** Upgrade existing v3 databases with restart-safe consumer lease operation staging. */
export function migrateGenericWebhookTriggerV3LeaseOperationRecovery(db: SchemaDatabase) {
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "lease_operation_id", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "heartbeat_operation_id", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "heartbeat_extend_seconds", "INTEGER");
  ensureColumn(db, "canvas_trigger_dispatch_deliveries", "settlement_operation_id", "TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_trigger_consumer_leases (
      message_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, consumer_id TEXT NOT NULL,
      lease_operation_id TEXT NOT NULL, lease_id TEXT, lease_epoch TEXT,
      leased_until INTEGER, item_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('acquiring', 'leased', 'admitted')),
      updated_at TEXT NOT NULL
    );
  `);
}

/** Atomic dispatch claims and deterministic invocation identities for v3 recovery. */
export function migrateGenericWebhookTriggerV3DispatchClaims(db: SchemaDatabase) {
  ensureColumn(db, "canvas_trigger_dispatches", "dispatch_claim_owner", "TEXT");
  ensureColumn(db, "canvas_trigger_dispatches", "dispatch_claimed_until", "INTEGER");
  ensureColumn(db, "canvas_trigger_dispatches", "dispatch_invocation_id", "TEXT");
}

/**
 * Reserved 0053 body for exact baseline/candidate evaluation comparisons.
 * Integration owns registry ordering and composition wiring.
 */
export function migrateWorkflowEvaluationComparisons(db: SchemaDatabase) {
  ensureColumn(db, "workflow_improvement_proposals", "base_draft_executable_json", "TEXT");
  ensureColumn(db, "workflow_improvement_proposals", "base_draft_executable_digest", "TEXT");
  ensureColumn(db, "workflow_evaluation_jobs", "comparison_id", "TEXT");
  ensureColumn(db, "workflow_evaluation_jobs", "comparison_subject", "TEXT");
  ensureColumn(db, "workflow_evaluation_jobs", "subject_version", "INTEGER");
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_evaluation_comparisons (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      baseline_executable_digest TEXT NOT NULL,
      candidate_executable_digest TEXT NOT NULL,
      case_id TEXT NOT NULL,
      case_revision INTEGER NOT NULL,
      inputs_digest TEXT NOT NULL,
      evaluator_id TEXT NOT NULL,
      evaluator_version INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('recorded_replay', 'isolated', 'real_provider')),
      execution_selection_json TEXT,
      baseline_source_run_id TEXT,
      candidate_source_run_id TEXT,
      baseline_job_id TEXT NOT NULL UNIQUE,
      candidate_job_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (
        state IN ('created', 'running', 'waiting_human', 'completed', 'failed', 'inconclusive')
      ),
      limitations_json TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      provenance_state TEXT NOT NULL CHECK (provenance_state IN ('computed', 'restored'))
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_comparisons_workflow
      ON workflow_evaluation_comparisons (workflow_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_comparisons_proposal
      ON workflow_evaluation_comparisons (proposal_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_evaluation_jobs_comparison
      ON workflow_evaluation_jobs (comparison_id, comparison_subject);
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_comparisons_terminal_immutable
    BEFORE UPDATE ON workflow_evaluation_comparisons
    WHEN OLD.state IN ('completed', 'failed', 'inconclusive')
      AND NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'terminal workflow evaluation comparisons are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_evaluation_comparisons_permanent
    BEFORE DELETE ON workflow_evaluation_comparisons
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow evaluation comparisons are permanent outside a portable restore');
    END;
  `);
}

/** Forward 0054 body: 0053 is reserved by workflow evaluation comparisons. */
export function migrateGitHubWorkflowTriggerReconciliation(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_github_trigger_reconciliation (
      integration_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'leased')),
      cursor_json TEXT,
      result_complete INTEGER CHECK (result_complete IS NULL OR result_complete IN (0, 1)),
      last_outcome TEXT NOT NULL
        CHECK (last_outcome IN ('never', 'complete', 'incomplete', 'unavailable')),
      next_run_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at TEXT,
      claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      last_error TEXT,
      last_started_at TEXT,
      last_succeeded_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (status = 'scheduled' AND lease_owner IS NULL AND lease_expires_at IS NULL) OR
        (status = 'leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      ),
      CHECK (
        (result_complete IS NULL AND cursor_json IS NULL) OR
        (result_complete = 1 AND cursor_json IS NULL) OR
        (result_complete = 0 AND cursor_json IS NOT NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_github_trigger_reconciliation_due
      ON workflow_github_trigger_reconciliation (status, next_run_at, integration_id);
  `);
}

/** Forward 0055 body: immutable per-subject environment seals for paired evaluation. */
export function migrateWorkflowEvaluationEnvironmentSeals(db: SchemaDatabase) {
  ensureColumn(db, "workflow_evaluation_comparisons", "baseline_prepared_snapshot_json", "TEXT");
  ensureColumn(db, "workflow_evaluation_comparisons", "baseline_prepared_snapshot_digest", "TEXT");
  ensureColumn(db, "workflow_evaluation_comparisons", "candidate_prepared_snapshot_json", "TEXT");
  ensureColumn(db, "workflow_evaluation_comparisons", "candidate_prepared_snapshot_digest", "TEXT");
  ensureColumn(db, "workflow_evaluation_comparisons", "common_environment_digest", "TEXT");
  ensureColumn(db, "workflow_evaluation_comparisons", "declared_differences_json", "TEXT");
}

/**
 * Reserved 0056 body for source-grounded workflow extraction. Migration 0055
 * belongs to the environment seal and 0057 to invocation persistence;
 * integration owns registry ordering.
 */
export function migrateWorkflowExtraction(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_extraction_jobs (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      target_workflow_id TEXT NOT NULL,
      authoring_context_id TEXT NOT NULL,
      launch_idempotency_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('reserved', 'submitted', 'cancelled', 'failed')),
      generation INTEGER NOT NULL CHECK (generation >= 0),
      source_plan_json TEXT NOT NULL,
      directives_json TEXT NOT NULL,
      requested_by_json TEXT NOT NULL,
      authoring_session_id TEXT,
      launch_operation_id TEXT UNIQUE,
      orchestration_capability_id TEXT UNIQUE,
      source_snapshot_id TEXT,
      source_snapshot_digest TEXT,
      submission_idempotency_key TEXT UNIQUE,
      submission_digest TEXT,
      initial_executable_digest TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      CHECK (
        (authoring_session_id IS NULL AND launch_operation_id IS NULL AND
         orchestration_capability_id IS NULL) OR
        (authoring_session_id IS NOT NULL AND launch_operation_id IS NOT NULL AND
         orchestration_capability_id IS NOT NULL)
      ),
      CHECK (
        (source_snapshot_id IS NULL AND source_snapshot_digest IS NULL) OR
        (source_snapshot_id IS NOT NULL AND source_snapshot_digest IS NOT NULL)
      ),
      CHECK (
        state != 'submitted' OR
        (authoring_session_id IS NOT NULL AND launch_operation_id IS NOT NULL AND
         orchestration_capability_id IS NOT NULL AND source_snapshot_id IS NOT NULL AND
         submission_idempotency_key IS NOT NULL AND submission_digest IS NOT NULL AND
         initial_executable_digest IS NOT NULL AND completed_at IS NOT NULL)
      ),
      CHECK (
        state = 'reserved' OR completed_at IS NOT NULL
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_extraction_active_target
      ON workflow_extraction_jobs (target_workflow_id)
      WHERE state IN ('reserved', 'submitted');
    CREATE INDEX IF NOT EXISTS idx_workflow_extraction_session
      ON workflow_extraction_jobs (authoring_session_id, state, updated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_extraction_authoring_session
      ON workflow_extraction_jobs (authoring_session_id)
      WHERE authoring_session_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS workflow_extraction_provenance (
      extraction_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL UNIQUE,
      source_snapshot_id TEXT NOT NULL,
      source_snapshot_digest TEXT NOT NULL,
      source_plan_json TEXT NOT NULL,
      directives_json TEXT NOT NULL,
      initial_executable_json TEXT NOT NULL,
      initial_executable_digest TEXT NOT NULL,
      evaluation_cases_json TEXT NOT NULL,
      rationale TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      provenance_state TEXT NOT NULL CHECK (provenance_state IN ('computed', 'restored'))
    );
    CREATE TRIGGER IF NOT EXISTS workflow_extraction_jobs_terminal_immutable
      BEFORE UPDATE ON workflow_extraction_jobs
      WHEN OLD.state IN ('submitted', 'cancelled', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
        )
    BEGIN
      SELECT RAISE(ABORT, 'terminal workflow extraction jobs are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_extraction_jobs_permanent
      BEFORE DELETE ON workflow_extraction_jobs
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow extraction jobs are permanent outside a portable restore');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_extraction_provenance_immutable
      BEFORE UPDATE ON workflow_extraction_provenance
    BEGIN
      SELECT RAISE(ABORT, 'workflow extraction provenance is immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS workflow_extraction_provenance_permanent
      BEFORE DELETE ON workflow_extraction_provenance
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow extraction provenance is permanent outside a portable restore');
    END;
  `);
}

/**
 * Reserved 0057 body for durable workflow invocation identity and lifecycle.
 * Integration owns registry ordering after the separately owned 0056 extraction
 * body. This migration alone does not enable schema-v3 execution.
 */
export function migrateWorkflowInvocationPersistence(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_invocation_root_packs (
      root_run_id TEXT PRIMARY KEY,
      closure_digest TEXT NOT NULL,
      closure_json TEXT NOT NULL,
      resolution_digest TEXT NOT NULL,
      resolution_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (root_run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
    );

    CREATE TABLE IF NOT EXISTS workflow_invocations (
      id TEXT PRIMARY KEY,
      root_run_id TEXT NOT NULL,
      parent_run_id TEXT NOT NULL,
      parent_step_id TEXT NOT NULL,
      invocation_index INTEGER NOT NULL CHECK (invocation_index >= 0),
      target_workflow_id TEXT NOT NULL,
      target_workflow_version INTEGER NOT NULL CHECK (target_workflow_version >= 1),
      target_workflow_digest TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      input_json TEXT NOT NULL,
      child_version_digest TEXT NOT NULL,
      child_version_json TEXT NOT NULL,
      child_resolution_digest TEXT NOT NULL,
      child_resolution_json TEXT NOT NULL,
      reservation_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('reserved', 'claimed', 'child_attached', 'succeeded', 'failed', 'cancelled')
      ),
      claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
      claim_fence TEXT UNIQUE,
      lease_owner TEXT,
      lease_expires_at TEXT,
      child_run_id TEXT UNIQUE,
      result_digest TEXT,
      result_json TEXT,
      error TEXT,
      cancellation_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT,
      UNIQUE (parent_run_id, parent_step_id, invocation_index),
      FOREIGN KEY (root_run_id) REFERENCES workflow_invocation_root_packs(root_run_id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (parent_run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (child_run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      CHECK (
        (status = 'reserved'
          AND claim_fence IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
          AND child_run_id IS NULL AND result_digest IS NULL AND result_json IS NULL
          AND completed_at IS NULL AND cancelled_at IS NULL)
        OR
        (status = 'claimed'
          AND claim_fence IS NOT NULL AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
          AND child_run_id IS NULL AND result_digest IS NULL AND result_json IS NULL
          AND completed_at IS NULL AND cancelled_at IS NULL)
        OR
        (status = 'child_attached'
          AND claim_fence IS NOT NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
          AND child_run_id IS NOT NULL AND result_digest IS NULL AND result_json IS NULL
          AND completed_at IS NULL AND cancelled_at IS NULL)
        OR
        (status IN ('succeeded', 'failed')
          AND claim_fence IS NOT NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
          AND child_run_id IS NOT NULL AND result_digest IS NOT NULL AND result_json IS NOT NULL
          AND completed_at IS NOT NULL AND cancelled_at IS NULL)
        OR
        (status = 'cancelled'
          AND lease_owner IS NULL AND lease_expires_at IS NULL
          AND result_digest IS NULL AND result_json IS NULL
          AND cancellation_reason IS NOT NULL AND completed_at IS NOT NULL
          AND cancelled_at IS NOT NULL
          AND (
            (claim_generation = 0 AND claim_fence IS NULL AND child_run_id IS NULL)
            OR (claim_generation >= 1 AND claim_fence IS NOT NULL)
          ))
      )
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_invocations_root
      ON workflow_invocations (root_run_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_invocations_claimable
      ON workflow_invocations (status, lease_expires_at, created_at, id);

    CREATE TRIGGER IF NOT EXISTS workflow_invocation_root_packs_immutable
    BEFORE UPDATE ON workflow_invocation_root_packs
    BEGIN
      SELECT RAISE(ABORT, 'workflow invocation root packs are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_invocation_root_packs_permanent
    BEFORE DELETE ON workflow_invocation_root_packs
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow invocation root packs are permanent outside a portable restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_invocation_identity_immutable
    BEFORE UPDATE ON workflow_invocations
    WHEN OLD.id != NEW.id
      OR OLD.root_run_id != NEW.root_run_id
      OR OLD.parent_run_id != NEW.parent_run_id
      OR OLD.parent_step_id != NEW.parent_step_id
      OR OLD.invocation_index != NEW.invocation_index
      OR OLD.target_workflow_id != NEW.target_workflow_id
      OR OLD.target_workflow_version != NEW.target_workflow_version
      OR OLD.target_workflow_digest != NEW.target_workflow_digest
      OR OLD.input_digest != NEW.input_digest
      OR OLD.input_json != NEW.input_json
      OR OLD.child_version_digest != NEW.child_version_digest
      OR OLD.child_version_json != NEW.child_version_json
      OR OLD.child_resolution_digest != NEW.child_resolution_digest
      OR OLD.child_resolution_json != NEW.child_resolution_json
      OR OLD.reservation_digest != NEW.reservation_digest
      OR OLD.created_at != NEW.created_at
      OR (OLD.child_run_id IS NOT NULL AND OLD.child_run_id IS NOT NEW.child_run_id)
    BEGIN
      SELECT RAISE(ABORT, 'workflow invocation identity is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_invocation_lifecycle_guard
    BEFORE UPDATE ON workflow_invocations
    WHEN NOT (
      (OLD.status = 'reserved' AND NEW.status = 'claimed'
        AND NEW.claim_generation = OLD.claim_generation + 1)
      OR (OLD.status = 'claimed' AND NEW.status = 'claimed'
        AND NEW.claim_generation = OLD.claim_generation + 1)
      OR (OLD.status = 'claimed' AND NEW.status = 'child_attached'
        AND NEW.claim_generation = OLD.claim_generation
        AND NEW.claim_fence = OLD.claim_fence
        AND OLD.child_run_id IS NULL AND NEW.child_run_id IS NOT NULL)
      OR (OLD.status = 'child_attached' AND NEW.status IN ('succeeded', 'failed')
        AND NEW.claim_generation = OLD.claim_generation
        AND NEW.claim_fence = OLD.claim_fence
        AND NEW.child_run_id IS OLD.child_run_id)
      OR (OLD.status IN ('reserved', 'claimed', 'child_attached') AND NEW.status = 'cancelled'
        AND NEW.claim_generation = OLD.claim_generation
        AND NEW.claim_fence IS OLD.claim_fence
        AND NEW.child_run_id IS OLD.child_run_id)
    )
    BEGIN
      SELECT RAISE(ABORT, 'invalid workflow invocation lifecycle transition');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_invocations_permanent
    BEFORE DELETE ON workflow_invocations
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow invocations are permanent outside a portable restore');
    END;
  `);
}
