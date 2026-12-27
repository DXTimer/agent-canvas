import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCanvasBackupBundle } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateGitHubWorkflowTriggerReconciliation,
  migrateWorkflowEvaluationOrchestration,
} from "../db/schema-migrations";
import { writeManagedSkillPayload } from "../library/managed-skill-files";
import { persistManagedSkill } from "../library/managed-skill-store";
import { createIntegrationCatalog } from "../integrations/catalog";
import { createIntegrationAuthorizations } from "../integrations/authorizations";
import {
  AGENT_CANVAS_BACKUP_FORMAT,
  AGENT_CANVAS_BACKUP_VERSION,
  createBackupActions,
} from "./actions";
import { AGENT_CANVAS_BACKUP_POLICY } from "./policy";

const EXPORTED_AT = "2026-07-14T08:00:00.000Z";
const IMPORTED_AT = "2026-07-14T09:00:00.000Z";
const roots: string[] = [];
const CANVAS_TRIGGER_TABLES = [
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
] as const;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateGitHubWorkflowTriggerReconciliation(db);
  return db;
}

function actions(db: Database, hostId: string, at: string, dataDir?: string) {
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test-version",
    now: () => at,
    assertLocalWritable: () => undefined,
    dataDir,
  });
}

function seedPortableHistory(db: Database) {
  db.exec(`
    INSERT INTO filesystem_contexts (
      id, host_id, path, type, label, created_at, last_used_at
    ) VALUES (
      'context-1', 'source-host', '/source/repo', 'repo_main', 'repo', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO sessions (
      id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
    ) VALUES (
      'session-1', 'source-host', 'context-1', 'claude-code', 'running', 'Imported session',
      'Do the work', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO events (
      id, session_id, type, level, summary, body, timestamp, raw_ref
    ) VALUES (
      'event-1', 'session-1', 'message', 'info', 'Finished work', 'Evidence', '${EXPORTED_AT}',
      '/source/raw-event.json'
    );

    INSERT INTO runtime_events (
      session_id, seq, event_json, timestamp
    ) VALUES (
      'session-1', 1, '{"type":"turn_finished","sessionId":"session-1","timestamp":"${EXPORTED_AT}"}', '${EXPORTED_AT}'
    );

    INSERT INTO session_usage (
      id, session_id, host_id, source, scope, input_tokens, cached_input_tokens,
      cache_creation_input_tokens, cache_read_input_tokens, cache_write_input_tokens,
      output_tokens, reasoning_output_tokens, total_tokens, timestamp, raw_ref
    ) VALUES (
      'usage-1', 'session-1', 'source-host', 'claude', 'turn', 10, 0, 0, 0, 0, 5, 0, 15,
      '${EXPORTED_AT}', '/source/raw-usage.json'
    );

    INSERT INTO attention_items (
      id, host_id, session_id, type, severity, title, created_at, state
    ) VALUES (
      'attention-1', 'source-host', 'session-1', 'question', 'warning', 'Old question',
      '${EXPORTED_AT}', 'open'
    );

    INSERT INTO canvases (
      id, title, created_at, updated_at, revision
    ) VALUES (
      'canvas-1', 'Source canvas', '${EXPORTED_AT}', '${EXPORTED_AT}', 3
    );

    INSERT INTO objects (
      id, kind, title, status, created_by, created_at, updated_at
    ) VALUES
      ('object-1', 'task', 'Task', 'active', 'user', '${EXPORTED_AT}', '${EXPORTED_AT}'),
      ('object-2', 'report', 'Report', 'active', 'agent', '${EXPORTED_AT}', '${EXPORTED_AT}');

    INSERT INTO relations (
      id, source_object_id, target_object_id, kind, status, origin, created_by, created_at, updated_at
    ) VALUES (
      'relation-1', 'object-1', 'object-2', 'produced', 'confirmed', 'agent', 'agent',
      '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO presentations (
      id, canvas_id, object_id, kind, shape_type, x, y, width, height, rotation,
      parent_presentation_id, stacking_index, status, created_by, created_at, updated_at
    ) VALUES
      (
        'presentation-1', 'canvas-1', 'object-1', 'card', 'agent-canvas-card',
        10, 20, 240, 120, 0, NULL, 'a1', 'visible', 'user',
        '${EXPORTED_AT}', '${EXPORTED_AT}'
      ),
      (
        'presentation-2', 'canvas-1', 'object-2', 'card', 'agent-canvas-card',
        350, 20, 240, 120, 0, NULL, 'a2', 'visible', 'agent',
        '${EXPORTED_AT}', '${EXPORTED_AT}'
      );

    INSERT INTO edge_presentations (
      id, canvas_id, relation_id, source_presentation_id, target_presentation_id,
      port, style, routing, arrow_props_json, status, created_by, created_at, updated_at
    ) VALUES (
      'edge-1', 'canvas-1', 'relation-1', 'presentation-1', 'presentation-2',
      'green', 'dashed', 'elbow', '{"shapeId":"shape:native-edge"}',
      'visible', 'user', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO workspaces (
      id, title, objective, status, created_at, updated_at
    ) VALUES (
      'workspace-1', 'Workspace', 'Ship safely', 'active', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO context_packages (
      id, scope_json, objective, package_json, token_estimate, created_at
    ) VALUES (
      'package-1', '{}', 'Ship safely', '{}', 12, '${EXPORTED_AT}'
    );

    INSERT INTO agent_tasks (
      id, workspace_id, scope_json, objective, status, context_package_id, agent_kind,
      created_by, created_at, updated_at
    ) VALUES (
      'task-1', 'workspace-1', '{}', 'Ship safely', 'completed', 'package-1', 'codex',
      'user', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO proposals (
      id, agent_task_id, status, summary, object_patches_json, relation_patches_json,
      membership_patches_json, created_at
    ) VALUES (
      'proposal-1', 'task-1', 'accepted', 'Accepted proposal', '[]', '[]', '[]', '${EXPORTED_AT}'
    );

    INSERT INTO library_setups (
      id, name, host_id, harness, scope, items_json, status, created_at, updated_at
    ) VALUES (
      'setup-1', 'Codex global', 'source-host', 'codex', 'global',
      '[{"kind":"skill","assetId":"managed-review"}]', 'draft', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO library_presets (
      id, owner_host_id, name, color, desc, items_json, created_at, updated_at
    ) VALUES (
      'preset-1', 'source-host', 'Review', '#4493f8', 'Review tools',
      '[{"kind":"skill","assetId":"managed-review"}]', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO hosts (
      id, name, address, daemon_version, capabilities_json, last_seen, status
    ) VALUES (
      'remote-host', 'Remote', 'http://remote', '1', '[]', '${EXPORTED_AT}', 'online'
    );

    INSERT INTO data_connections (
      id, kind, label, connector_host_id, non_secret_config_json,
      credential_binding_ref, sync_policy_json, status, last_checked_at,
      created_at, updated_at
    ) VALUES (
      'remote-reports', 'postgresql', 'Remote reports', 'remote-host',
      '{"host":"db.internal","database":"reports"}', 'daemon:remote-host',
      '{"_remoteIntegrationInstanceId":"remote-reports"}', 'active', '${EXPORTED_AT}',
      '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO content_blobs (
      sha256, size_bytes, media_type, storage_class, created_at, verified_at
    ) VALUES (
      '${"a".repeat(64)}', 12, 'application/octet-stream', 'managed',
      '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO source_items (
      id, connection_id, external_id, external_url, kind, title, current_revision_id,
      state, first_seen_at, last_seen_at, deleted_at
    ) VALUES (
      'source-1', 'remote-reports', 'report-1', NULL, 'file', 'Report',
      'revision-1', 'ready_on_main', '${EXPORTED_AT}', '${EXPORTED_AT}', NULL
    );

    INSERT INTO source_revisions (
      id, source_item_id, external_revision, source_updated_at, metadata_json,
      content_manifest_json, content_hash, trust_level, sensitivity, captured_at
    ) VALUES (
      'revision-1', 'source-1', 'v1', '${EXPORTED_AT}', '{}',
      '[{"blobSha256":"${"a".repeat(64)}","role":"primary","mediaType":"text/plain","fileName":"report.txt","sizeBytes":12}]',
      'manifest-hash-1', 'trusted_source', 'internal', '${EXPORTED_AT}'
    );

    INSERT INTO source_derivations (
      id, source_revision_id, processor, processor_version, configuration_hash,
      input_manifest_hash, state, durability, started_at, finished_at, error_code,
      created_at, updated_at
    ) VALUES (
      'derivation-1', 'revision-1', 'text-extractor', '1', 'config-hash-1',
      'manifest-hash-1', 'completed', 'durable', '${EXPORTED_AT}', '${EXPORTED_AT}',
      NULL, '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO source_derived_resources (
      id, source_derivation_id, blob_sha256, role, media_type, file_name,
      size_bytes, ordinal, created_at
    ) VALUES (
      'derived-1', 'derivation-1', '${"a".repeat(64)}', 'extracted_text',
      'text/plain', 'report.txt', 12, 0, '${EXPORTED_AT}'
    );

    INSERT INTO provider_instances (
      id, kind, host_id, label, transport, config, enabled, created_at, updated_at
    ) VALUES (
      'private-provider', 'claude-code', 'source-host', 'Private', 'claude-sdk',
      '{"apiKey":"must-not-export"}', 1, '${EXPORTED_AT}', '${EXPORTED_AT}'
    );

    INSERT INTO trusted_daemons (
      host_id, public_key_pem, paired_at, approved_roots_json, allowed_runtime_adapters_json,
      terminal_permission, read_only, updated_at
    ) VALUES (
      'remote-host', 'private trust material', '${EXPORTED_AT}', '[]', '[]', 0, 1, '${EXPORTED_AT}'
    );
  `);
  const integrationCatalog = createIntegrationCatalog({
    db,
    hostId: "source-host",
    now: () => EXPORTED_AT,
    assertLocalWritable: () => undefined,
  });
  integrationCatalog.createInstance({
    id: "reports-db",
    definitionId: "postgresql",
    label: "Reports DB",
    config: { host: "db.internal", database: "reports" },
  });
  const setupPlan = integrationCatalog.proposeSetup({
    objective: "Capture a read-only report",
    definitionId: "postgresql",
    instanceLabel: "Reports DB",
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  createIntegrationAuthorizations({
    db,
    catalog: integrationCatalog,
    now: () => EXPORTED_AT,
    assertLocalWritable: () => undefined,
  }).createRequest(setupPlan.id);
  db.exec(`
    INSERT INTO context_work_templates (
      id, title, objective, prompt, runtime_adapter, context_mode,
      context_package_id, live_capabilities_json, created_by, created_at, updated_at
    ) VALUES (
      'work-template-1', 'Decision work', 'Decide from evidence', 'Make the decision.',
      'codex-cli', 'pinned', 'package-1', '[]', 'local-api', '${EXPORTED_AT}', '${EXPORTED_AT}'
    );
    INSERT INTO context_work_runs (
      id, template_id, parent_run_id, reproduction_of_run_id, form, status,
      objective, prompt, runtime_adapter, context_mode, context_package_id,
      live_capabilities_json, capability_grant_ids_json, session_ids_json,
      route_snapshot_json, output_ids_json, diagnostic, created_by,
      created_at, updated_at, completed_at
    ) VALUES (
      'work-run-1', 'work-template-1', NULL, NULL, 'one_off', 'running',
      'Decide from evidence', 'Make the decision.', 'codex-cli', 'pinned', 'package-1',
      '[]', '["grant-host-only"]', '["session-1"]', '[]', '["work-output-1"]', NULL,
      'local-api', '${EXPORTED_AT}', '${EXPORTED_AT}', NULL
    );
    INSERT INTO context_work_continuations (
      id, run_id, session_id, text_sha256, previous_context_package_id,
      next_context_package_id, created_by, created_at
    ) VALUES (
      'work-continuation-1', 'work-run-1', 'session-1', '${"c".repeat(64)}',
      'package-1', 'package-1', 'local-api', '${EXPORTED_AT}'
    );
    INSERT INTO context_work_outputs (
      id, run_id, session_id, kind, title, content_ref, content_sha256,
      metadata_json, promoted_source_item_id, created_at
    ) VALUES (
      'work-output-1', 'work-run-1', 'session-1', 'conversation_decision', 'Decision',
      'canvas://objects/object-1', '${"d".repeat(64)}', '{"format":"canvas"}', NULL,
      '${EXPORTED_AT}'
    );
  `);
}

function count(db: Database, table: string) {
  return Number(
    (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
  );
}

function seedCanvasTriggerState(db: Database) {
  db.exec(`
    INSERT INTO canvas_trigger_output_contracts
      (digest, output_contract_json, created_at)
    VALUES ('output-1', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_policy_artifacts
      (digest, policy_id, revision, policy_json, created_at)
    VALUES ('policy-1', 'policy', 1, '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_manifests
      (digest, trigger_id, event_key, manifest_json, created_at)
    VALUES ('manifest-1', 'trigger-1', 'event.created', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_sources
      (source_id, endpoint_id, source_revision, policy_digest, policy_revision,
       source_json, state, updated_at)
    VALUES ('source-1', 'endpoint-1', 1, 'policy-1', 1, '{}', 'active', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_releases
      (release_digest, release_id, manifest_digest, output_contract_digest,
       semantic_definition_digest, source_id, source_revision, workflow_id,
       workflow_version, workflow_digest, trigger_id, binding_id, binding_revision,
       authorization_scope_id, release_json, created_at)
    VALUES ('release-1', 'release-1', 'manifest-1', 'output-1', 'semantic-1',
      'source-1', 1, 'workflow-1', 1, 'workflow-digest-1', 'trigger-1',
      'binding-1', 1, 'scope-1', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_bindings
      (binding_id, binding_revision, release_id, release_digest, workflow_id,
       workflow_version, binding_json, created_at, state)
    VALUES ('binding-1', 1, 'release-1', 'release-1', 'workflow-1', 1,
      '{}', '${EXPORTED_AT}', 'active');
    INSERT INTO canvas_trigger_release_lifecycle
      (release_digest, release_id, state, admission_fence, authorization_revision,
       retirement_cutoff, lifecycle_json, updated_at)
    VALUES ('release-1', 'release-1', 'published', 1, 1, 0, '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_inbox
      (message_id, transport_id, release_digest, source_id, body, body_sha256,
       headers_json, claims_json, claims_digest, consumer_context_json,
       assertion_json, replay_generation, semantic_fact_id, dispatch_id, state,
       retention_expires_at, created_at)
    VALUES ('message-1', 'transport-1', 'release-1', 'source-1', X'7B7D',
      'body-hash-1', '{}', '{}', 'claims-hash-1', '{}', '{}', 0,
      'fact-1', 'dispatch-1', 'admitted', 9999999999, '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_settlements
      (message_id, lease_epoch, state, diagnostic, updated_at)
    VALUES ('message-1', 'epoch-1', 'acked', NULL, '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_idempotency
      (authority, method, path, idempotency_key, request_digest, response_json, created_at)
    VALUES ('host-1', 'POST', '/trigger', 'request-1', 'request-hash-1', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_evidence
      (id, kind, release_digest, message_id, evidence_json, created_at)
    VALUES ('evidence-1', 'admission', 'release-1', 'message-1', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_quarantines
      (id, message_id, release_digest, reason, diagnostic, evidence_json, created_at)
    VALUES ('quarantine-1', 'message-1', 'release-1', 'test', 'redacted', '{}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_dispatches
      (dispatch_id, message_id, release_digest, semantic_fact_id,
       authorization_scope_id, replay_generation, lease_epoch, state,
       invocation_id, workflow_run_id, settlement_intent_json, diagnostic,
       created_at, updated_at)
    VALUES ('dispatch-1', 'message-1', 'release-1', 'fact-1', 'scope-1', 0,
      'epoch-1', 'settled', 'invocation-1', 'run-1', '{}', NULL,
      '${EXPORTED_AT}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_dispatch_deliveries
      (dispatch_id, message_id, release_digest, lease_id, lease_owner,
       lease_epoch, leased_until, state, created_at, updated_at)
    VALUES ('dispatch-1', 'message-1', 'release-1', 'lease-1', 'worker-1',
      'epoch-1', 9999999999, 'acked', '${EXPORTED_AT}', '${EXPORTED_AT}');
    INSERT INTO canvas_trigger_consumer_leases
      (message_id, source_id, consumer_id, lease_operation_id, lease_id,
       lease_epoch, leased_until, item_json, state, updated_at)
    VALUES ('message-1', 'source-1', 'consumer-1', 'operation-1', 'lease-1',
      'epoch-1', 9999999999, '{}', 'leased', '${EXPORTED_AT}');
  `);
}

describe("portable backup", () => {
  test("round-trips managed skill metadata and file payloads", () => {
    const sourceRoot = join(tmpdir(), `agent-canvas-backup-source-${crypto.randomUUID()}`);
    const destinationRoot = join(tmpdir(), `agent-canvas-backup-dest-${crypto.randomUUID()}`);
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(destinationRoot, { recursive: true });
    roots.push(sourceRoot, destinationRoot);
    const source = database();
    persistManagedSkill(source, {
      id: "managed-review",
      skillId: "review",
      name: "review",
      desc: "Review skill",
      revision: "revision-1",
      files: ["SKILL.md", "references/checks.md"],
      ownerHostId: "source-host",
      sourceVariantIds: ["source-1"],
      createdAt: EXPORTED_AT,
      updatedAt: EXPORTED_AT,
    });
    writeManagedSkillPayload({
      dataDir: sourceRoot,
      assetId: "managed-review",
      replace: false,
      payload: {
        name: "review",
        desc: "Review skill",
        files: [
          { path: "SKILL.md", content: Buffer.from("Review safely.\n").toString("base64") },
          {
            path: "references/checks.md",
            content: Buffer.from("Check the diff.\n").toString("base64"),
          },
        ],
      },
    });
    const bundle = actions(source, "source-host", EXPORTED_AT, sourceRoot).exportBackup();
    expect(bundle.managedAssets?.skills).toHaveLength(1);

    const destination = database();
    const result = actions(
      destination,
      "destination-host",
      IMPORTED_AT,
      destinationRoot,
    ).importBackup({ bundle });
    expect(result.managedAssets?.skills).toEqual({ imported: 1, skipped: 0 });
    expect(
      destination
        .prepare("SELECT owner_host_id FROM library_managed_skills WHERE id = ?")
        .get("managed-review"),
    ).toEqual({ owner_host_id: "destination-host" });
    expect(
      readFileSync(
        join(destinationRoot, "library", "managed-skills", "managed-review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("Review safely.\n");

    const repeated = actions(
      destination,
      "destination-host",
      IMPORTED_AT,
      destinationRoot,
    ).importBackup({ bundle });
    expect(repeated.managedAssets?.skills).toEqual({ imported: 0, skipped: 1 });
  });

  test("round-trips canvas and session history without credentials or trust", () => {
    const source = database();
    seedPortableHistory(source);
    source
      .prepare(
        `INSERT INTO provider_write_grants (
           id, connection_id, capability, resource_scope, approved_by, state,
           expires_at, created_at, revoked_at
         ) VALUES ('write-grant-host-only', 'connection-1', 'page.update',
           'write-scope-canary', 'human-control:host-only', 'active', ?, ?, NULL)`,
      )
      .run("2026-07-18T01:00:00.000Z", EXPORTED_AT);
    source
      .prepare(
        `INSERT INTO provider_write_grant_requests (
           id, connection_id, capability, resource_scope, state, expires_at,
           approved_by, fulfilled_grant_id, requested_by_session_id,
           context_capability_grant_id, setup_plan_id, request_key_digest,
           created_at, updated_at
         ) VALUES ('write-request-host-only', 'connection-1', 'page.update',
           'write-request-canary', 'awaiting_user', ?, NULL, NULL,
           'write-session-canary', 'write-live-grant-canary',
           'write-plan-canary', 'write-request-key-canary', ?, ?)`,
      )
      .run("2026-07-18T01:00:00.000Z", EXPORTED_AT, EXPORTED_AT);
    source
      .prepare(
        "UPDATE integration_authorization_requests SET cancel_handle_digest = ? WHERE id = 'request-1'",
      )
      .run("e".repeat(64));
    source
      .prepare(
        `INSERT INTO credential_backend_profiles (
           id, kind, host_id, state, api_url, project_id, environment, secret_path,
           bootstrap_secret_ref, cleanup_secret_ref, created_at, updated_at
         ) VALUES (
           'vault-host-only', 'infisical', 'source-host', 'active',
           'https://vault-host-only.example/api', 'vault-project-host-only', 'prod',
           '/vault-path-host-only', 'vault-bootstrap-host-only', 'vault-cleanup-host-only', ?, ?
         )`,
      )
      .run(EXPORTED_AT, EXPORTED_AT);
    const oauthRequirement = source
      .prepare("SELECT id, setup_plan_id FROM integration_authorization_requirements LIMIT 1")
      .get() as { id: string; setup_plan_id: string };
    source
      .prepare(
        `INSERT INTO credential_broker_entries
         (secret_ref, state, binding_id, created_at, updated_at)
         VALUES ('oauth-transient-ref', 'active', 'oauth-flow:flow-1', ?, ?)`,
      )
      .run(EXPORTED_AT, EXPORTED_AT);
    source
      .prepare(
        `INSERT INTO integration_oauth_flows (
          id, authorization_request_id, requirement_id, setup_plan_id, host_id, state,
          state_digest, verifier_secret_ref, human_credential_id, authorization_url, redirect_uri,
          expires_at, created_at, updated_at, completed_at, error
        ) VALUES (
          'flow-1', 'request-1', ?, ?, 'source-host', 'awaiting_provider', ?,
          'oauth-transient-ref', 'human-1', 'https://linear.app/oauth/authorize',
          'http://127.0.0.1:4127/api/integrations/oauth/callback', ?, ?, ?, NULL, NULL
        )`,
      )
      .run(
        oauthRequirement.id,
        oauthRequirement.setup_plan_id,
        "7".repeat(64),
        EXPORTED_AT,
        EXPORTED_AT,
        EXPORTED_AT,
      );
    const bundle = actions(source, "source-host", EXPORTED_AT).exportBackup();

    expect(bundle.format).toBe(AGENT_CANVAS_BACKUP_FORMAT);
    expect(bundle.version).toBe(AGENT_CANVAS_BACKUP_VERSION);
    expect(bundle.policy).toMatchObject({
      id: "agent-canvas-portable-state",
      version: AGENT_CANVAS_BACKUP_POLICY.version,
      bundleSchemaVersion: 1,
    });
    expect(bundle.excluded).toEqual([
      "secrets",
      "host-trust",
      "provider-credentials",
      "runtime-processes",
    ]);
    expect(Object.keys(bundle.tables)).not.toContain("hosts");
    expect(Object.keys(bundle.tables)).not.toContain("provider_instances");
    expect(Object.keys(bundle.tables)).not.toContain("trusted_daemons");
    expect(JSON.stringify(bundle)).not.toContain("must-not-export");
    expect(JSON.stringify(bundle)).not.toContain("private trust material");
    expect(JSON.stringify(bundle)).not.toContain("grant-host-only");
    expect(JSON.stringify(bundle)).not.toContain("write-scope-canary");
    expect(JSON.stringify(bundle)).not.toContain("write-request-canary");
    expect(JSON.stringify(bundle)).not.toContain("write-session-canary");
    expect(JSON.stringify(bundle)).not.toContain("write-live-grant-canary");
    expect(JSON.stringify(bundle)).not.toContain("write-plan-canary");
    expect(JSON.stringify(bundle)).not.toContain("write-request-key-canary");
    expect(Object.keys(bundle.tables)).not.toContain("provider_write_grants");
    expect(Object.keys(bundle.tables)).not.toContain("provider_write_grant_requests");
    expect(JSON.stringify(bundle)).not.toContain("e".repeat(64));
    expect(JSON.stringify(bundle)).not.toContain("oauth-transient-ref");
    expect(Object.keys(bundle.tables)).not.toContain("integration_oauth_flows");
    expect(Object.keys(bundle.tables)).not.toContain("credential_backend_profiles");
    expect(JSON.stringify(bundle)).not.toContain("vault-bootstrap-host-only");
    expect(JSON.stringify(bundle)).not.toContain("vault-cleanup-host-only");
    expect(JSON.stringify(bundle)).not.toContain("vault-project-host-only");
    expect(bundle.tables.events[0].raw_ref).toBeNull();
    expect(bundle.tables.session_usage[0].raw_ref).toBeNull();
    expect(bundle.tables.data_connections[0]).toMatchObject({
      credential_binding_ref: null,
      status: "disabled",
      last_checked_at: null,
    });

    const collidingDestination = database();
    collidingDestination
      .prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run("canvas-1", "Destination wins", IMPORTED_AT, IMPORTED_AT);
    expect(() =>
      actions(collidingDestination, "destination-host", IMPORTED_AT).importBackup({ bundle }),
    ).toThrow("Backup identity collision in canvases");
    expect(count(collidingDestination, "objects")).toBe(0);

    const destination = database();
    const result = actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle });

    expect(result.ok).toBe(true);
    expect(result.mode).toBe("merge");
    expect(result.tables.canvases).toEqual({ imported: 1, skipped: 0 });
    expect(result.tables.objects).toEqual({ imported: 2, skipped: 0 });
    expect(result.tables.runtime_events).toEqual({ imported: 1, skipped: 0 });
    expect(count(destination, "events")).toBe(1);
    expect(count(destination, "session_usage")).toBe(1);
    expect(count(destination, "relations")).toBe(1);
    expect(count(destination, "presentations")).toBe(2);
    expect(count(destination, "edge_presentations")).toBe(1);
    expect(
      destination
        .prepare("SELECT arrow_props_json FROM edge_presentations WHERE id = 'edge-1'")
        .get(),
    ).toEqual({ arrow_props_json: '{"shapeId":"shape:native-edge"}' });
    expect(count(destination, "workspaces")).toBe(1);
    expect(count(destination, "context_packages")).toBe(1);
    expect(count(destination, "agent_tasks")).toBe(1);
    expect(count(destination, "proposals")).toBe(1);
    expect(count(destination, "library_setups")).toBe(1);
    expect(count(destination, "library_presets")).toBe(1);
    expect(count(destination, "integration_definitions")).toBe(7);
    expect(count(destination, "integration_instances")).toBe(1);
    expect(count(destination, "integration_setup_plans")).toBe(1);
    expect(count(destination, "integration_authorization_requirements")).toBe(1);
    expect(count(destination, "integration_authorization_requests")).toBe(1);
    expect(count(destination, "data_connections")).toBe(1);
    expect(count(destination, "source_items")).toBe(1);
    expect(count(destination, "source_revisions")).toBe(1);
    expect(count(destination, "source_revision_resources")).toBe(1);
    expect(count(destination, "source_derivations")).toBe(1);
    expect(count(destination, "source_derived_resources")).toBe(1);
    expect(count(destination, "content_blobs")).toBe(1);
    expect(count(destination, "context_work_templates")).toBe(1);
    expect(count(destination, "context_work_runs")).toBe(1);
    expect(count(destination, "context_work_continuations")).toBe(1);
    expect(count(destination, "context_work_outputs")).toBe(1);
    expect(
      destination
        .prepare(
          `SELECT status, capability_grant_ids_json, runtime_host_id,
                  filesystem_context_id, project_id
           FROM context_work_runs LIMIT 1`,
        )
        .get(),
    ).toEqual({
      status: "cancelled",
      capability_grant_ids_json: "[]",
      runtime_host_id: null,
      filesystem_context_id: null,
      project_id: null,
    });
    expect(
      destination
        .prepare(
          "SELECT state, cancel_handle_digest FROM integration_authorization_requests LIMIT 1",
        )
        .get(),
    ).toEqual({ state: "expired", cancel_handle_digest: null });
    expect(
      (
        destination.prepare("SELECT host_id FROM library_setups WHERE id = 'setup-1'").get() as {
          host_id: string;
        }
      ).host_id,
    ).toBe("destination-host");
    expect(
      (
        destination
          .prepare("SELECT host_id FROM integration_authorization_requirements LIMIT 1")
          .get() as { host_id: string }
      ).host_id,
    ).toBe("destination-host");
    expect(
      destination
        .prepare("SELECT host_id, status FROM integration_instances WHERE id = 'reports-db'")
        .get() as { host_id: string; status: string },
    ).toEqual({ host_id: "destination-host", status: "error" });
    expect(
      (
        destination.prepare("SELECT host_id FROM integration_setup_plans LIMIT 1").get() as {
          host_id: string;
        }
      ).host_id,
    ).toBe("destination-host");
    expect(
      (
        destination
          .prepare("SELECT owner_host_id FROM library_presets WHERE id = 'preset-1'")
          .get() as { owner_host_id: string }
      ).owner_host_id,
    ).toBe("destination-host");

    const session = destination.prepare("SELECT * FROM sessions WHERE id = 'session-1'").get() as {
      host_id: string;
      status: string;
      stopped_at: string;
    };
    expect(session).toMatchObject({
      host_id: "destination-host",
      status: "stopped",
      stopped_at: IMPORTED_AT,
    });
    const attention = destination
      .prepare("SELECT * FROM attention_items WHERE id = 'attention-1'")
      .get() as { host_id: string; state: string; resolved_at: string };
    expect(attention).toMatchObject({
      host_id: "destination-host",
      state: "resolved",
      resolved_at: IMPORTED_AT,
    });
    expect(
      (
        destination.prepare("SELECT title FROM canvases WHERE id = 'canvas-1'").get() as {
          title: string;
        }
      ).title,
    ).toBe("Source canvas");

    const repeated = actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle });
    expect(repeated.tables.sessions).toEqual({ imported: 0, skipped: 1 });
    expect(repeated.tables.runtime_events).toEqual({ imported: 0, skipped: 1 });
    expect(count(destination, "runtime_events")).toBe(1);
  });

  test("redacts local source origin locators from portable metadata", () => {
    const db = database();
    const rawPath = "/Users/private/Documents/backup-path-canary.txt";
    db.prepare(
      `INSERT INTO data_connections (
         id, kind, label, connector_host_id, non_secret_config_json,
         credential_binding_ref, sync_policy_json, status, last_checked_at,
         created_at, updated_at
       ) VALUES ('local', 'local-files', 'Local', 'source-host', ?, NULL, '{}', 'active', NULL, ?, ?)`,
    ).run(
      JSON.stringify({ root: "/Users/private/Documents", recursive: false }),
      EXPORTED_AT,
      EXPORTED_AT,
    );
    db.prepare(
      `INSERT INTO source_items (
         id, connection_id, external_id, external_url, kind, title,
         current_revision_id, state, first_seen_at, last_seen_at, deleted_at
       ) VALUES ('local-item', 'local', ?, ?, 'file', 'backup-path-canary.txt',
         'local-revision', 'host_bound', ?, ?, NULL)`,
    ).run(rawPath, `file://${rawPath}`, EXPORTED_AT, EXPORTED_AT);
    db.prepare(
      `INSERT INTO source_revisions (
         id, source_item_id, external_revision, source_updated_at, metadata_json,
         content_manifest_json, content_hash, trust_level, sensitivity, captured_at
       ) VALUES ('local-revision', 'local-item', '1', NULL, ?, '[]', 'local-content',
         'user', 'internal', ?)`,
    ).run(
      JSON.stringify({
        sourcePath: rawPath,
        nested: { absolutePath: rawPath },
        fileName: "backup-path-canary.txt",
      }),
      EXPORTED_AT,
    );

    const bundle = actions(db, "source-host", EXPORTED_AT).exportBackup();
    expect(JSON.stringify(bundle)).not.toContain(rawPath);
    expect(bundle.tables.source_items[0]).toMatchObject({
      external_id: "portable-source:local-item",
      external_url: null,
    });
    expect(JSON.parse(String(bundle.tables.data_connections[0].non_secret_config_json))).toEqual({
      recursive: false,
    });
    expect(JSON.parse(String(bundle.tables.source_revisions[0].metadata_json))).toEqual({
      nested: {},
      fileName: "backup-path-canary.txt",
    });
    expect(
      actions(db, "source-host", IMPORTED_AT).importBackup({ bundle }).tables.source_items,
    ).toEqual({ imported: 0, skipped: 1 });
  });

  test("rejects incompatible bundles before writing", () => {
    const db = database();
    const empty = actions(db, "source-host", EXPORTED_AT).exportBackup();
    expect(() =>
      actions(db, "destination-host", IMPORTED_AT).importBackup({
        bundle: { ...empty, version: 99 } as unknown as AgentCanvasBackupBundle,
      }),
    ).toThrow("Unsupported backup version");
    expect(count(db, "sessions")).toBe(0);
  });

  test("round-trips portable MCP templates without host-local bindings", () => {
    const source = database();
    source
      .prepare(
        `
      INSERT INTO library_mcp_definitions (
        id, name, desc, transport, source, version, command, args_json, env_json, headers_json,
        raw_configs_json, discovered_from_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        "portable-mcp",
        "portable-mcp",
        "Portable MCP",
        "stdio",
        "discovered",
        "v1",
        "portable-mcp",
        "[]",
        '["TOKEN"]',
        "[]",
        JSON.stringify({
          claude: '{"command":"portable-mcp","env":{"TOKEN":"backup-secret"}}',
        }),
        "[]",
        EXPORTED_AT,
        EXPORTED_AT,
      );

    const bundle = actions(source, "source-host", EXPORTED_AT).exportBackup();
    expect(bundle.managedAssets?.mcps).toHaveLength(1);
    expect(JSON.stringify(bundle)).not.toContain("backup-secret");

    const destination = database();
    const result = actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle });
    expect(result.managedAssets?.mcps).toEqual({ imported: 1, skipped: 0 });
    expect(count(destination, "library_mcp_definitions")).toBe(1);
    expect(count(destination, "library_mcp_secret_bindings")).toBe(0);
  });

  test("rolls back earlier table inserts when a later row violates the schema", () => {
    const source = database();
    seedPortableHistory(source);
    const bundle = structuredClone(
      actions(source, "source-host", EXPORTED_AT).exportBackup(),
    ) as AgentCanvasBackupBundle;
    bundle.tables.runtime_events[0].event_json = null;

    const destination = database();
    expect(() =>
      actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle }),
    ).toThrow();
    expect(count(destination, "filesystem_contexts")).toBe(0);
    expect(count(destination, "sessions")).toBe(0);
  });

  test("clean restore clearing refuses active sessions and removes only portable state", () => {
    const db = database();
    seedPortableHistory(db);
    const backup = actions(db, "source-host", IMPORTED_AT);

    expect(() => backup.clearPortableState()).toThrow("Stop active sessions");
    expect(count(db, "sessions")).toBe(1);
    expect(count(db, "hosts")).toBe(1);

    db.prepare("UPDATE sessions SET status = 'stopped', stopped_at = ?").run(IMPORTED_AT);
    db.prepare(
      `INSERT INTO content_replicas (
         blob_sha256, location_kind, location_id, state, last_verified_at,
         last_accessed_at, evictable, error
       ) SELECT sha256, 'main', 'source-host', 'ready', verified_at, verified_at, 0, NULL
         FROM content_blobs`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_github_trigger_reconciliation (
         integration_id, status, last_outcome, next_run_at, claim_generation,
         consecutive_failures, created_at, updated_at
       ) VALUES ('github-repo-1', 'scheduled', 'never', ?, 0, 0, ?, ?)`,
    ).run(IMPORTED_AT, IMPORTED_AT, IMPORTED_AT);
    backup.clearPortableState();

    expect(count(db, "sessions")).toBe(0);
    expect(count(db, "canvases")).toBe(0);
    expect(count(db, "source_items")).toBe(0);
    expect(count(db, "content_blobs")).toBe(1);
    expect(count(db, "content_replicas")).toBe(1);
    expect(count(db, "hosts")).toBe(1);
    expect(count(db, "provider_instances")).toBe(1);
    expect(count(db, "trusted_daemons")).toBe(1);
    expect(count(db, "workflow_github_trigger_reconciliation")).toBe(0);
  });

  test("clean restore removes every host-owned Canvas trigger table", () => {
    const source = database();
    const emptyBundle = actions(source, "source-host", EXPORTED_AT).exportBackup();
    for (const table of CANVAS_TRIGGER_TABLES) {
      expect(emptyBundle.tables).not.toHaveProperty(table);
    }
    source.close();

    const destination = database();
    seedCanvasTriggerState(destination);
    expect(CANVAS_TRIGGER_TABLES.every((table) => count(destination, table) === 1)).toBe(true);

    actions(destination, "destination-host", IMPORTED_AT).replacePortableState(emptyBundle);

    for (const table of CANVAS_TRIGGER_TABLES) {
      expect(count(destination, table)).toBe(0);
    }
    destination.close();
  });

  test("clean replacement rolls clear, import, and portable holds back in one transaction", () => {
    const source = database();
    seedPortableHistory(source);
    source.prepare("UPDATE canvases SET title = 'Replacement canvas' WHERE id = 'canvas-1'").run();
    const bundle = actions(source, "source-host", EXPORTED_AT).exportBackup();

    const destination = database();
    seedPortableHistory(destination);
    destination.prepare("UPDATE sessions SET status = 'stopped' WHERE id = 'session-1'").run();
    destination
      .prepare("UPDATE canvases SET title = 'Original canvas' WHERE id = 'canvas-1'")
      .run();
    const backup = actions(destination, "destination-host", IMPORTED_AT);

    expect(() =>
      backup.replacePortableState(bundle, () => {
        destination
          .prepare(
            "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('restore-hold', ?, 'user', 'restore', 'test', 'durable', NULL, ?)",
          )
          .run("a".repeat(64), IMPORTED_AT);
        throw new Error("injected before commit");
      }),
    ).toThrow("injected before commit");

    expect(destination.prepare("SELECT title FROM canvases WHERE id = 'canvas-1'").get()).toEqual({
      title: "Original canvas",
    });
    expect(
      destination.prepare("SELECT 1 FROM content_holds WHERE id = 'restore-hold'").get(),
    ).toBeNull();
    expect(
      destination
        .prepare("SELECT 1 FROM canvas_schema_migrations WHERE id LIKE 'backup-restore-commit:%'")
        .get(),
    ).toBeNull();
  });

  test("normalized resource rows replace compatibility-trigger projections on restore", () => {
    const source = database();
    seedPortableHistory(source);
    source
      .prepare(
        `UPDATE source_revision_resources
         SET id = 'normalized-resource-1', relative_path = 'folder/report.txt'
         WHERE source_revision_id = 'revision-1' AND ordinal = 0`,
      )
      .run();
    const bundle = actions(source, "source-host", EXPORTED_AT).exportBackup();
    const destination = database();
    const legacyMetadataOnly = structuredClone(bundle);
    legacyMetadataOnly.tables.source_revision_resources = [];
    actions(destination, "destination-host", IMPORTED_AT).importBackup({
      bundle: legacyMetadataOnly,
    });
    expect(
      destination
        .prepare("SELECT id FROM source_revision_resources WHERE source_revision_id = 'revision-1'")
        .get(),
    ).toEqual({ id: "resource:revision-1:000000" });

    actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle });

    expect(count(destination, "source_revision_resources")).toBe(1);
    expect(
      destination
        .prepare(
          "SELECT id, relative_path FROM source_revision_resources WHERE source_revision_id = 'revision-1'",
        )
        .get(),
    ).toEqual({
      id: "normalized-resource-1",
      relative_path: "folder/report.txt",
    });
  });
});
