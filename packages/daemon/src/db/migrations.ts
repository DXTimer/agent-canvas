import { migrateWorkflowPrimitives } from "./workflow-primitives-migration";
import { migrateWorkflowPreparation } from "./workflow-preparation-migration";
import { migrateWorkflowScheduleEnablement } from "./workflow-schedule-enablement-migration";
import { upgradeWorkflowPrimitives } from "./workflow-primitives-upgrade";
import {
  fenceWorkflowScriptCheckReceipts,
  migrateWorkflowHandlerAuthoring,
} from "./workflow-handler-authoring-migration";
import {
  CANONICAL_PROJECT_IDENTITY_MIGRATION_ID,
  migrateCanonicalProjectIdentities,
} from "./project-identity-migration";
import { DAEMON_SCHEMA_SQL } from "./schema-definition";
import { migrateConductorProvider } from "./conductor-provider-migration";
import { retireLegacyOrchestration } from "./retire-legacy-orchestration";
import { migrateMaestro } from "../maestro/migration";
import { migrateConversationToolOutput } from "./conversation-tool-output-migration";
import { migrateLeanConversationHistory } from "./lean-conversation-history-migration";
import { migrateRootConversation } from "./root-conversation-migration";
import { migrateRootQueue } from "./root-queue-migration";
import { migrateRootClarification } from "./root-clarification-migration";
import { migrateRootDelegation } from "./root-delegation-migration";
import { migrateRootProgress } from "./root-progress-migration";
import { migrateRootResults } from "./root-results-migration";
import { migrateRootFollowUps } from "./root-follow-up-migration";
import { migrateRootResultFormatting } from "./root-result-format-migration";
import {
  allowGlobalAttention,
  backfillCanvasEdgePresentations,
  backfillIntegrationBindingUses,
  backfillUsageDimensions,
  backfillUsageRollups,
  migrateCanvasDocumentMutationColumns,
  migrateCanvasEdgeAndTombstoneTables,
  migrateCanvasPresentationColumns,
  migrateDaemonBootBackfills,
  migrateEventDedupeHash,
  migrateExternalDataAuditTable,
  migrateFileImportDomainV1,
  migrateFilesystemContextColumns,
  migrateGitHubWorkflowTriggerReconciliation,
  migrateHostMetadataColumns,
  migrateHumanControlChallengeColumns,
  migrateIntegrationAndContextWorkColumns,
  migrateIntegrationAndHumanControlTables,
  migrateLegacyCanvasGraph,
  migrateLibraryColumns,
  migrateLibraryMcpSecretBindings,
  migrateProviderInstanceTables,
  migrateProviderWriteGrantColumns,
  migrateRuntimeEventsTable,
  migrateSavedImageEditsV1,
  migrateSessionDispositionBackfill,
  migrateSessionLaunchAndCapabilityColumns,
  migrateSessionLifecycleColumns,
  migrateSessionPlacementAndRelocation,
  migrateSessionRelocationColumns,
  migrateSessionUsageIndexesAndRollupTables,
  migrateSessionUsageTable,
  migrateSourceRevisionHashIndex,
  migrateSpeechRenditions,
  migrateStandaloneWorkflowAuthoring,
  migrateSupervisionDirectiveFollowup,
  migrateSupervisionOptionalWallClock,
  migrateSupervisionTables,
  migrateWorkspaceCleanupColumns,
  migrateWorkflowAgentExecutions,
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowEvaluationEnvironmentSeals,
  migrateWorkflowEvaluationOrchestration,
  migrateWorkflowEvaluationReceiptHardening,
  migrateWorkflowExecutionCancellationActor,
  migrateWorkflowExecutionProfiles,
  migrateWorkflowExecutionRuns,
  migrateWorkflowExecutionTriggerProvenance,
  migrateWorkflowExtraction,
  migrateWorkflowExternalTriggers,
  migrateHeraldExternalTriggerAdmission,
  migrateHeraldExternalTriggerWorker,
  migrateHeraldExternalTriggerWorkerHardening,
  migrateHeraldExternalTriggerManagement,
  migrateGenericWebhookTriggerV3,
  migrateGenericWebhookTriggerV3Hardening,
  migrateGenericWebhookTriggerV3Durability,
  migrateGenericWebhookTriggerV3DispatchClaims,
  migrateGenericWebhookTriggerV3LeaseOperationRecovery,
  migrateWorkflowImprovementRecords,
  migrateWorkflowImprovementRecordHardening,
  migrateWorkflowInvocationPersistence,
  migrateWorkflowResolvedActionExecutions,
  repairWorkspaceObjectKinds,
} from "./schema-migrations";
import { migrateWorkflowControlRuntime } from "./workflow-control-runtime-migration";
import { migrateWorkflowRecovery0058 } from "./workflow-recovery-migration";
import { migrateWorkflowBranchJoinSelection0060 } from "./workflow-branch-join-selection-migration";
import { migrateApprovalLifecycle } from "./approval-lifecycle-migration";
import { migrateInfisicalMcpReferences } from "./infisical-mcp-references-migration";
import {
  migrateConversation,
  migrateConversationSubmissionIndexes,
} from "./conversation-migration";
import { migrateProviderDiagnostics } from "../sessions/provider-runtime/retained-diagnostics";
import { migrateConversationAnswers } from "./conversation-answers-migration";
import { migrateProviderTransports } from "./provider-transport-migration";
import { migrateRuntimeEventAuthority } from "./runtime-event-authority-migration";
import { migrateAutomations } from "./automations-migration";
import { migrateDeployment } from "./deployment-migration";

/**
 * The structural database contract every migration body is written against.
 * Hoisted here (it used to be redeclared per file) so bodies can `import type`
 * it without creating a runtime dependency back on the registry.
 */
export type SchemaDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

export type Migration = {
  /** "NNNN-kebab-name"; NNNN is the zero-padded execution order. Never reused, never renamed. */
  id: string;
  /** Idempotent. Manages its own transaction when it writes data. */
  up: (db: SchemaDatabase) => void;
};

export const RECONCILE_LEGACY_MIGRATION_TABLES_ID = "0000-reconcile-legacy-migration-tables";

/**
 * Migration ids recorded by daemons that predate this registry. They live in
 * `daemon_schema_migrations` / `canvas_schema_migrations` on deployed databases
 * and are copied verbatim into `schema_migrations` by the reconciliation, so
 * they legitimately appear in `schema_migrations` without appearing in
 * MIGRATIONS. They are the complete set that was ever written in the wild.
 */
export const LEGACY_MIGRATION_IDS: ReadonlySet<string> = new Set([
  "2026-07-27-edge-presentations-v1",
  "2026-07-29-file-import-domain-v1",
  "2026-07-29-source-relation-tombstones-v1",
  "2026-07-31-session-usage-query-dimensions-v1",
  "2026-07-31-session-usage-daily-rollups-v1",
  "2026-08-01-saved-image-edits-v1",
  CANONICAL_PROJECT_IDENTITY_MIGRATION_ID,
]);

/**
 * Ids this registry wrote itself and has since renumbered.
 *
 * Distinct from LEGACY_MIGRATION_IDS, which is about databases predating the
 * registry: these were written BY the registry, under a number a merge forced
 * to move. A database holding one has already had that work done, and without
 * this would be refused as "written by a newer daemon" — the one thing it
 * certainly was not.
 *
 * Renumbering is only ever safe for a migration whose body is idempotent. The
 * new id was never recorded on such a database, so it runs again on the next
 * boot; if running it twice is not a no-op, the id cannot move.
 */
export const RENUMBERED_MIGRATION_IDS: ReadonlySet<string> = new Set([
  // Root migrations moved after the workflow series. Each body is idempotent.
  "0041-conductor-provider",
  "0042-root-conversation",
  "0043-root-queue",
  "0044-root-clarification",
  "0045-root-delegation",
  "0046-root-progress",
  // Main claimed 0071 for Infisical after the Root branch used 0071-0076.
  // Preserve those recorded ids and re-run the idempotent Root bodies below.
  "0071-conductor-provider",
  "0072-root-conversation",
  "0073-root-queue",
  "0074-root-clarification",
  "0075-root-delegation",
  "0076-root-progress",
  // Main claimed 0072-0077 for structured conversations while this branch was
  // in use. The idempotent Root migrations now run after that series.
  "0072-conductor-provider",
  "0073-root-conversation",
  "0074-root-queue",
  "0075-root-clarification",
  "0076-root-delegation",
  "0077-root-progress",
  // Main claimed 0079 for workflow authoring proposals. The Root migrations
  // used 0079-0084 on this branch before this merge.
  "0079-conductor-provider",
  "0080-root-conversation",
  "0081-root-queue",
  "0082-root-clarification",
  "0083-root-delegation",
  "0084-root-progress",
  // Main claimed 0080-0084 for workflow primitives and authoring. Preserve
  // the Root ids written by the previous stack before running them again.
  "0080-conductor-provider",
  "0081-root-conversation",
  "0082-root-queue",
  "0083-root-clarification",
  "0084-root-delegation",
  "0085-root-progress",
  // Root results were recorded under these ids before the latest main merge.
  "0077-root-results",
  "0086-root-results",
  "0087-root-result-formatting",
  "0088-root-follow-ups",

  // Was 0037 until origin's supervision migration claimed that number. Its
  // body adds a column, creates an index IF NOT EXISTS, and hashes only rows
  // whose hash is still NULL, so the second run does nothing.
  "0037-events-dedupe-hash",
]);

/**
 * `canvas_schema_migrations` doubles as the crash-safe backup-restore commit
 * marker store (`backup/actions.ts` writes and deletes `backup-restore-commit:<uuid>`
 * rows). Those rows are not migrations: the reconciliation must neither copy
 * them into `schema_migrations` nor disturb them.
 */
const BACKUP_RESTORE_MARKER_PREFIX = "backup-restore-commit:";

export class MigrationVersionError extends Error {
  readonly unknownIds: string[];

  constructor(unknownIds: string[]) {
    super(
      `This database has migration ids this daemon does not recognise ` +
        `(${unknownIds.join(", ")}) and cannot be migrated. Refusing to start.\n` +
        `Usually the database was written by a newer daemon: upgrade this one, or ` +
        `restore a database written by this version.\n` +
        `But if one of those ids was renumbered in the registry — the same migration ` +
        `under a different number — this database simply applied it under the old name. ` +
        `Add the old id to RENUMBERED_MIGRATION_IDS in db/migrations.ts.`,
    );
    this.name = "MigrationVersionError";
    this.unknownIds = unknownIds;
  }
}

function tableExists(db: SchemaDatabase, name: string) {
  return Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name),
  );
}

/**
 * Folds the two pre-registry bookkeeping tables into `schema_migrations` so an
 * already-deployed database never re-runs work it has already applied. Runs
 * once, before every other migration.
 *
 * (The third pre-registry bookkeeping mechanism was `ensureColumn`'s
 * try-ALTER-and-swallow-duplicate idempotence, which had no record to reconcile;
 * the registry replaces it outright.)
 *
 * The legacy tables are deliberately NOT dropped: `canvas_schema_migrations`
 * remains the backup-restore commit-marker store, and leaving both in place
 * keeps a downgrade to a pre-registry daemon safe.
 */
function reconcileLegacyMigrationTables(db: SchemaDatabase) {
  if (tableExists(db, "daemon_schema_migrations")) {
    db.exec(`
      INSERT OR IGNORE INTO schema_migrations (id, applied_at)
      SELECT id, applied_at FROM daemon_schema_migrations;
    `);
  }
  if (tableExists(db, "canvas_schema_migrations")) {
    db.exec(`
      INSERT OR IGNORE INTO schema_migrations (id, applied_at)
      SELECT id, applied_at FROM canvas_schema_migrations
      WHERE id NOT LIKE '${BACKUP_RESTORE_MARKER_PREFIX}%';
    `);
  }
}

/**
 * The ordered registry. Entries are append-only: never reorder, never renumber,
 * never edit a landed body. `schema-definition.ts` is frozen as `0001-baseline-schema`
 * — new tables and columns are new entries here (see migrations.test.ts).
 *
 * Entries 0002-0034 are `ensureDaemonSchemaColumns` sliced in its original
 * execution order. That order carries implicit dependencies (a column exists
 * before the backfill that reads it; `daemon_schema_migrations` is created by
 * `backfillUsageDimensions` before `backfillUsageRollups` reads it; the
 * `context_work_*` project_id columns exist before the canonical-identity
 * remap). Reordering silently corrupts or hard-fails upgrades.
 *
 * Bodies that already recorded a legacy id keep their own guard on it. On a
 * deployed database the guard fires and the destructive work is skipped; the
 * registry then records the entry so the guard is never consulted again.
 */
export const MIGRATIONS: Migration[] = [
  { id: RECONCILE_LEGACY_MIGRATION_TABLES_ID, up: reconcileLegacyMigrationTables },
  { id: "0001-baseline-schema", up: (db) => void db.exec(DAEMON_SCHEMA_SQL) },
  { id: "0002-attention-global-items", up: allowGlobalAttention },
  { id: "0003-canvas-presentation-columns", up: migrateCanvasPresentationColumns },
  { id: "0004-canvas-edge-and-tombstone-tables", up: migrateCanvasEdgeAndTombstoneTables },
  { id: "0005-canvas-document-mutation-columns", up: migrateCanvasDocumentMutationColumns },
  { id: "0006-host-metadata-columns", up: migrateHostMetadataColumns },
  { id: "0007-session-lifecycle-columns", up: migrateSessionLifecycleColumns },
  { id: "0008-session-placement-and-relocation", up: migrateSessionPlacementAndRelocation },
  { id: "0009-session-relocation-columns", up: migrateSessionRelocationColumns },
  { id: "0010-workspace-cleanup-columns", up: migrateWorkspaceCleanupColumns },
  { id: "0011-session-disposition-backfill", up: migrateSessionDispositionBackfill },
  {
    id: "0012-session-launch-and-capability-columns",
    up: migrateSessionLaunchAndCapabilityColumns,
  },
  { id: "0013-filesystem-context-columns", up: migrateFilesystemContextColumns },
  { id: "0014-library-columns", up: migrateLibraryColumns },
  { id: "0015-library-mcp-secret-bindings", up: migrateLibraryMcpSecretBindings },
  { id: "0016-session-usage-table", up: migrateSessionUsageTable },
  { id: "0017-session-usage-query-dimensions", up: backfillUsageDimensions },
  {
    id: "0018-session-usage-indexes-and-rollup-tables",
    up: migrateSessionUsageIndexesAndRollupTables,
  },
  { id: "0019-session-usage-daily-rollups", up: backfillUsageRollups },
  { id: "0020-provider-instance-tables", up: migrateProviderInstanceTables },
  { id: "0021-integration-and-human-control-tables", up: migrateIntegrationAndHumanControlTables },
  { id: "0022-integration-and-context-work-columns", up: migrateIntegrationAndContextWorkColumns },
  { id: "0023-human-control-challenge-columns", up: migrateHumanControlChallengeColumns },
  { id: "0024-provider-write-grant-columns", up: migrateProviderWriteGrantColumns },
  { id: "0025-integration-binding-use-backfill", up: backfillIntegrationBindingUses },
  { id: "0026-runtime-events-table", up: migrateRuntimeEventsTable },
  { id: "0027-external-data-audit-table", up: migrateExternalDataAuditTable },
  { id: "0028-source-revision-hash-index", up: migrateSourceRevisionHashIndex },
  { id: "0029-file-import-domain", up: migrateFileImportDomainV1 },
  { id: "0030-saved-image-edits", up: migrateSavedImageEditsV1 },
  { id: "0031-legacy-canvas-graph", up: migrateLegacyCanvasGraph },
  { id: "0032-canvas-edge-presentations", up: backfillCanvasEdgePresentations },
  { id: "0033-workspace-object-kind-repair", up: repairWorkspaceObjectKinds },
  { id: "0034-canonical-project-identities", up: migrateCanonicalProjectIdentities },
  { id: "0035-supervision-tables", up: migrateSupervisionTables },
  { id: "0036-supervision-directive-followup", up: migrateSupervisionDirectiveFollowup },
  // Both branches numbered their migration 0037: origin's relaxes the
  // supervision wall clock, mine adds a dedupe hash to `events`. The registry
  // requires ids to be densely and uniquely numbered, so one had to move, and
  // it is mine — origin's has already been applied on machines that pulled it,
  // and an id is the primary key in `schema_migrations`, so renaming an applied
  // one makes `assertNoUnknownMigrations` refuse to boot that daemon.
  //
  // Renaming the applied rows in place was NOT the whole repair, though this
  // comment once claimed it was: it fixed the databases in front of me and
  // missed every other machine that had run the migration, which found out by
  // refusing to boot after an upgrade. The old id lives in
  // RENUMBERED_MIGRATION_IDS now, which is the repair that reaches them all.
  { id: "0037-supervision-optional-wall-clock", up: migrateSupervisionOptionalWallClock },
  { id: "0038-events-dedupe-hash", up: migrateEventDedupeHash },
  { id: "0039-daemon-boot-backfills", up: migrateDaemonBootBackfills },
  { id: "0040-speech-renditions", up: migrateSpeechRenditions },
  { id: "0041-standalone-workflow-authoring", up: migrateStandaloneWorkflowAuthoring },
  { id: "0042-workflow-agent-executions", up: migrateWorkflowAgentExecutions },
  { id: "0043-workflow-execution-runs", up: migrateWorkflowExecutionRuns },
  { id: "0044-workflow-improvement-records", up: migrateWorkflowImprovementRecords },
  {
    id: "0045-workflow-improvement-record-hardening",
    up: migrateWorkflowImprovementRecordHardening,
  },
  {
    id: "0046-workflow-execution-cancellation-actor",
    up: migrateWorkflowExecutionCancellationActor,
  },
  { id: "0047-workflow-execution-profiles", up: migrateWorkflowExecutionProfiles },
  { id: "0048-workflow-evaluation-orchestration", up: migrateWorkflowEvaluationOrchestration },
  { id: "0049-workflow-external-triggers", up: migrateWorkflowExternalTriggers },
  {
    id: "0050-workflow-evaluation-receipt-hardening",
    up: migrateWorkflowEvaluationReceiptHardening,
  },
  {
    id: "0051-workflow-resolved-action-executions",
    up: migrateWorkflowResolvedActionExecutions,
  },
  {
    id: "0052-workflow-execution-trigger-provenance",
    up: migrateWorkflowExecutionTriggerProvenance,
  },
  {
    id: "0053-workflow-evaluation-comparisons",
    up: migrateWorkflowEvaluationComparisons,
  },
  {
    id: "0054-workflow-github-trigger-reconciliation",
    up: migrateGitHubWorkflowTriggerReconciliation,
  },
  {
    id: "0055-workflow-evaluation-environment-seals",
    up: migrateWorkflowEvaluationEnvironmentSeals,
  },
  {
    id: "0056-workflow-extraction",
    up: migrateWorkflowExtraction,
  },
  {
    id: "0057-workflow-invocation-persistence",
    up: migrateWorkflowInvocationPersistence,
  },
  {
    id: "0058-workflow-recovery",
    up: migrateWorkflowRecovery0058,
  },
  {
    id: "0059-workflow-control-runtime",
    up: migrateWorkflowControlRuntime,
  },
  {
    id: "0060-workflow-branch-join-selection",
    up: migrateWorkflowBranchJoinSelection0060,
  },
  { id: "0061-session-approval-lifecycle", up: migrateApprovalLifecycle },
  {
    id: "0062-workflow-herald-external-trigger-admission",
    up: migrateHeraldExternalTriggerAdmission,
  },
  {
    id: "0063-workflow-herald-external-trigger-worker",
    up: migrateHeraldExternalTriggerWorker,
  },
  {
    id: "0064-workflow-herald-worker-hardening",
    up: migrateHeraldExternalTriggerWorkerHardening,
  },
  {
    id: "0065-workflow-herald-management",
    up: migrateHeraldExternalTriggerManagement,
  },
  { id: "0066-generic-webhook-trigger-v3", up: migrateGenericWebhookTriggerV3 },
  { id: "0067-generic-webhook-trigger-v3-hardening", up: migrateGenericWebhookTriggerV3Hardening },
  {
    id: "0068-generic-webhook-trigger-v3-durability",
    up: migrateGenericWebhookTriggerV3Durability,
  },
  {
    id: "0069-generic-webhook-trigger-v3-dispatch-claims",
    up: migrateGenericWebhookTriggerV3DispatchClaims,
  },
  {
    id: "0070-generic-webhook-trigger-v3-lease-operation-recovery",
    up: migrateGenericWebhookTriggerV3LeaseOperationRecovery,
  },
  { id: "0071-infisical-mcp-references", up: migrateInfisicalMcpReferences },
  { id: "0072-structured-conversation", up: migrateConversation },
  {
    id: "0073-conversation-rewind-visibility",
    up: (db) =>
      db.exec(`CREATE TABLE IF NOT EXISTS conversation_hidden_turns (
    session_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, hidden_at TEXT NOT NULL,
    PRIMARY KEY(session_id, thread_id, turn_id)
  )`),
  },
  {
    id: "0074-conversation-operations-and-pr-links",
    up: (db) =>
      db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_operations (
      session_id TEXT NOT NULL, operation_id TEXT NOT NULL, record_json TEXT NOT NULL,
      PRIMARY KEY(session_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS session_source_control_links (
      session_id TEXT NOT NULL, identity TEXT NOT NULL, record_json TEXT NOT NULL, linked_at TEXT NOT NULL,
      PRIMARY KEY(session_id, identity)
    );
  `),
  },
  { id: "0075-conversation-answer-receipts", up: migrateConversationAnswers },
  { id: "0076-provider-runtime-diagnostics", up: migrateProviderDiagnostics },
  {
    id: "0077-conversation-native-scope-indexes",
    up: (db) => {
      migrateConversationSubmissionIndexes(db);
      db.exec(`
      CREATE INDEX IF NOT EXISTS conversation_items_native_turn ON conversation_items(session_id, json_extract(event_json, '$.type'), COALESCE(json_extract(event_json, '$.threadId'), ''), json_extract(event_json, '$.turnId'));
      CREATE INDEX IF NOT EXISTS conversation_items_native_work ON conversation_items(session_id, json_extract(event_json, '$.type'), COALESCE(json_extract(event_json, '$.threadId'), ''), json_extract(event_json, '$.workId'), last_sequence);
    `);
    },
  },
  {
    id: "0078-conversation-relocation-imports",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS conversation_relocation_imports (
        operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
        digest TEXT NOT NULL, epoch INTEGER NOT NULL
      )`);
      // A single-column secondary index includes rowid as its suffix, allowing
      // a bounded session/rowid seek without sorting the session's full history.
      for (const table of [
        "conversation_items",
        "conversation_submissions",
        "conversation_attachments",
        "conversation_event_receipts",
        "conversation_hidden_turns",
        "conversation_operations",
        "conversation_answers",
        "session_source_control_links",
        "runtime_events",
        "session_approvals",
      ])
        db.exec(`CREATE INDEX IF NOT EXISTS ${table}_relocation_page ON ${table}(session_id)`);
    },
  },
  {
    id: "0079-workflow-authoring-proposals",
    up: (db) =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_authoring_proposals (
        id TEXT PRIMARY KEY, goal TEXT NOT NULL, host_id TEXT NOT NULL,
        runtime_adapter TEXT NOT NULL, provider_instance_id TEXT NOT NULL,
        workflow_id TEXT, base_revision INTEGER, base_layout_revision INTEGER,
        session_id TEXT, launch_operation_id TEXT, revision INTEGER NOT NULL DEFAULT 0,
        executable_json TEXT, layout_json TEXT, mutations_json TEXT NOT NULL DEFAULT '[]',
        saved_workflow_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workflow_authoring_proposals_open
        ON workflow_authoring_proposals(saved_workflow_id, updated_at);
      CREATE TABLE IF NOT EXISTS workflow_authoring_session_bindings (
        session_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, owner_host_id TEXT NOT NULL
      );
    `),
  },
  { id: "0080-workflow-primitives", up: migrateWorkflowPrimitives },
  { id: "0081-workflow-primitives-upgrade", up: upgradeWorkflowPrimitives },
  { id: "0082-workflow-handler-authoring", up: migrateWorkflowHandlerAuthoring },
  { id: "0083-workflow-script-check-receipts", up: fenceWorkflowScriptCheckReceipts },
  { id: "0084-workflow-schedule-enablement", up: migrateWorkflowScheduleEnablement },
  { id: "0085-conductor-provider", up: migrateConductorProvider },
  { id: "0086-root-conversation", up: migrateRootConversation },
  { id: "0087-root-queue", up: migrateRootQueue },
  { id: "0088-root-clarification", up: migrateRootClarification },
  { id: "0089-root-delegation", up: migrateRootDelegation },
  { id: "0090-root-progress", up: migrateRootProgress },
  { id: "0091-root-results", up: migrateRootResults },
  { id: "0092-root-result-formatting", up: migrateRootResultFormatting },
  { id: "0093-root-follow-ups", up: migrateRootFollowUps },
  {
    id: "0094-session-runtime-observations",
    up: (db) => {
      const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
      if (!columns.some((column) => column.name === "runtime_state_json"))
        db.exec("ALTER TABLE sessions ADD COLUMN runtime_state_json TEXT");
      if (!columns.some((column) => column.name === "external_claude_background_json"))
        db.exec("ALTER TABLE sessions ADD COLUMN external_claude_background_json TEXT");
    },
  },
  { id: "0095-workflow-preparation", up: migrateWorkflowPreparation },
  {
    id: "0096-global-event-window-index",
    up: (db) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_events_timestamp
        ON events (timestamp DESC, id DESC)`),
  },
  { id: "0097-provider-transports", up: migrateProviderTransports },
  { id: "0098-runtime-event-authority", up: migrateRuntimeEventAuthority },
  {
    id: "0099-codex-runtime-management",
    up: (db) =>
      void db.exec(
        "CREATE TABLE IF NOT EXISTS codex_runtime_state (host_id TEXT PRIMARY KEY, value_json TEXT NOT NULL)",
      ),
  },
  { id: "0100-simple-automations", up: migrateAutomations },
  { id: "0101-shared-deployment", up: migrateDeployment },
  { id: "0102-maestro", up: migrateMaestro },
  { id: "0103-retire-legacy-orchestration", up: retireLegacyOrchestration },
  {
    id: "0104-conversation-recent-reads",
    up: (db) =>
      db.exec(`
        CREATE INDEX IF NOT EXISTS conversation_items_recent
          ON conversation_items(session_id, last_sequence);
        CREATE INDEX IF NOT EXISTS conversation_items_root_turns
          ON conversation_items(session_id, json_extract(event_json, '$.runtimeGenerationId'),
            last_sequence, json_extract(event_json, '$.turnId'), json_extract(event_json, '$.timestamp'))
          WHERE json_extract(event_json, '$.type') = 'turn_started'
            AND COALESCE(json_extract(event_json, '$.parentThreadId'), '') = '';
      `),
  },
  { id: "0105-lean-conversation-history", up: migrateLeanConversationHistory },
  { id: "0106-conversation-tool-output", up: migrateConversationToolOutput },
  {
    id: "0107-conversation-final-replies",
    up: (db) =>
      db.exec(`CREATE INDEX IF NOT EXISTS conversation_items_final_reply
      ON conversation_items(session_id, COALESCE(json_extract(event_json, '$.threadId'), ''),
        json_extract(event_json, '$.turnId'), json_extract(event_json, '$.runtimeGenerationId'),
        json_extract(event_json, '$.providerInstanceId'),
        COALESCE(json_extract(event_json, '$.parentThreadId'), ''), last_sequence DESC)
      WHERE json_extract(event_json, '$.type') = 'message_chunk'
        AND json_extract(event_json, '$.role') = 'assistant'
        AND json_extract(event_json, '$.messagePhase') = 'final_answer'
        AND COALESCE(json_extract(event_json, '$.parentToolUseId'), '') = ''`),
  },
];

function ensureSchemaMigrationsTable(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
}

function readAppliedIds(db: SchemaDatabase) {
  const rows = db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Migration ids this database has already applied, including reconciled legacy ids. */
export function appliedMigrationIds(db: SchemaDatabase) {
  ensureSchemaMigrationsTable(db);
  return readAppliedIds(db);
}

function recordMigration(db: SchemaDatabase, id: string) {
  db.prepare(
    "INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)",
  ).run(id);
}

function assertNoUnknownMigrations(applied: ReadonlySet<string>) {
  const known = new Set<string>(MIGRATIONS.map((migration) => migration.id));
  const unknown = [...applied]
    .filter(
      (id) => !known.has(id) && !LEGACY_MIGRATION_IDS.has(id) && !RENUMBERED_MIGRATION_IDS.has(id),
    )
    .sort();
  if (unknown.length) throw new MigrationVersionError(unknown);
}

/**
 * Creates `schema_migrations` if absent, reconciles the legacy bookkeeping
 * tables once, refuses to touch a database written by a newer daemon, then runs
 * every pending migration in registry order and records it.
 *
 * On an up-to-date database this is one CREATE TABLE IF NOT EXISTS and one
 * SELECT — no table introspection, no probing ALTERs.
 */
/**
 * The id every connection must already see applied.
 *
 * Exactly one connection migrates — the boot-scope one, before any other
 * exists. Every connection opened afterwards asserts this instead, so a
 * connection can never quietly run against a schema older than the code
 * expects; it fails at open, loudly, rather than at the first query that
 * misses a column.
 */
export function latestMigrationId(): string {
  const last = MIGRATIONS[MIGRATIONS.length - 1];
  if (!last) throw new Error("No migrations are registered.");
  return last.id;
}

export function assertSchemaMigrated(db: SchemaDatabase, expectedId: string) {
  const row = db
    .prepare("SELECT id FROM schema_migrations WHERE id = ? LIMIT 1")
    .get(expectedId) as { id?: string } | undefined;
  if (row?.id !== expectedId) {
    throw new Error(
      `Database is not migrated to ${expectedId}; open it with a daemon that migrates first.`,
    );
  }
}

export function runMigrations(db: SchemaDatabase) {
  ensureSchemaMigrationsTable(db);
  let applied = readAppliedIds(db);

  // The reconciliation runs before the newer-daemon check so that legacy ids
  // are in `schema_migrations` when the check reads it.
  if (!applied.has(RECONCILE_LEGACY_MIGRATION_TABLES_ID)) {
    reconcileLegacyMigrationTables(db);
    recordMigration(db, RECONCILE_LEGACY_MIGRATION_TABLES_ID);
    applied = readAppliedIds(db);
  }

  assertNoUnknownMigrations(applied);

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    migration.up(db);
    recordMigration(db, migration.id);
    applied.add(migration.id);
  }
}

/**
 * Intentional every-boot work. These are not migrations: they must run on every
 * start, they are cheap, and none of them introspect the schema.
 *
 * Runs after `runMigrations` because a fresh database has no tables until the
 * baseline migration has been applied.
 */
export function runBootMaintenance(db: SchemaDatabase) {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  // Retired trigger; a database written by an older daemon still carries it.
  db.exec("DROP TRIGGER IF EXISTS workflow_procedure_definitions_referenced;");
  // Presence assertions are consumed in the authority-bearing operation itself.
  // Delete bearer grants written by the superseded interim design.
  db.exec("DELETE FROM human_control_presence_grants;");
}
