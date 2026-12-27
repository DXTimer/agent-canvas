import type { LibrarySource, McpTransport } from "./library-common";

export type BackupScalar = string | number | null;
export type BackupRow = Record<string, BackupScalar>;

export type BackupTableName =
  | "maestro_conversations"
  | "maestro_objectives"
  | "maestro_operations"
  | "maestro_inbox"
  | "automations"
  | "automation_runs"
  | "conversation_items"
  | "conversation_tool_output_chunks"
  | "conversation_state"
  | "conversation_submissions"
  | "conversation_attachments"
  | "conversation_answers"
  | "conversation_hidden_turns"
  | "session_source_control_links"
  | "workflow_authoring_proposals"
  | "workflow_primitive_deployments"
  | "workflow_primitive_definitions"
  | "workflow_state_namespaces"
  | "workflow_state_records"
  | "workflow_state_history"
  | "workflow_state_commits"
  | "workflow_primitive_instances"
  | "workflow_primitive_events"
  | "workflow_primitive_artifacts"
  | "workflow_primitive_approvals"
  | "workflow_primitive_approval_history"
  | "workflow_primitive_schedules"
  | "workflow_primitive_schedule_attempts"
  | "workflow_script_assets"
  | "workflow_private_handlers"
  | "workflow_version_sources"
  | "workflow_handler_library_versions"
  | "workflow_handler_publications"
  | "workflow_script_checks"
  | "workflow_script_environments"
  | "workflow_script_executions"
  | "workflow_script_log_chunks"
  | "workflow_primitive_audit"
  | "workflow_primitive_handler_attempts"
  | "filesystem_contexts"
  | "sessions"
  | "github_pull_requests"
  | "session_pull_requests"
  | "github_pull_request_status_history"
  | "events"
  | "runtime_events"
  | "session_usage"
  | "attention_items"
  | "canvases"
  | "objects"
  | "relations"
  | "source_relation_tombstones"
  | "source_presentation_tombstones"
  | "presentations"
  | "edge_presentations"
  | "workspaces"
  | "context_packages"
  | "agent_tasks"
  | "proposals"
  | "library_setups"
  | "library_presets"
  | "data_connections"
  | "source_items"
  | "source_revisions"
  | "source_revision_resources"
  | "source_image_edits"
  | "source_derivations"
  | "source_derived_resources"
  | "content_blobs"
  | "context_package_resources"
  | "external_data_audit"
  | "integration_definitions"
  | "integration_instances"
  | "integration_setup_plans"
  | "integration_authorization_requirements"
  | "integration_authorization_requests"
  | "context_work_templates"
  | "context_work_runs"
  | "context_work_continuations"
  | "context_work_outputs"
  | "workflow_records"
  | "workflow_drafts"
  | "workflow_versions"
  | "workflow_execution_profiles"
  | "workflow_version_selections"
  | "workflow_draft_mutations"
  | "workflow_execution_runs"
  | "workflow_execution_steps"
  | "workflow_step_completion_orders"
  | "workflow_branch_selections"
  | "workflow_branch_join_decisions"
  | "workflow_execution_attempts"
  | "workflow_execution_recovery_events"
  | "workflow_execution_decisions"
  | "workflow_execution_evidence"
  | "workflow_execution_artifacts"
  | "workflow_improvement_source_snapshots"
  | "workflow_improvement_proposals"
  | "workflow_evaluation_cases"
  | "workflow_evaluation_attempts"
  | "workflow_evaluation_jobs"
  | "workflow_evaluation_comparisons"
  | "workflow_extraction_jobs"
  | "workflow_extraction_provenance"
  | "workflow_invocation_root_packs"
  | "workflow_invocations"
  | "workflow_execution_repeats"
  | "workflow_execution_repeat_results"
  | "workflow_execution_external_waits"
  | "workflow_procedure_definitions"
  | "workflow_workstreams"
  | "workflow_procedure_runs"
  | "workflow_step_runs"
  | "workflow_signals"
  | "workflow_evidence"
  | "workflow_decisions";

export type BackupPolicyDataClass =
  | "durable-user-state"
  | "portable-history"
  | "reconstructible-inventory"
  | "credentials-and-trust"
  | "machine-local-runtime"
  | "external-files";

export type BackupPolicyEntry = {
  id: string;
  label: string;
  dataClass: BackupPolicyDataClass;
  recordTypes: string[];
  description: string;
};

/**
 * The independently versioned data-selection contract embedded into every
 * backup. Bundle versions describe serialization compatibility; policy versions
 * describe which product data was deliberately included or excluded.
 */
export type BackupPolicyManifest = {
  id: "agent-canvas-portable-state";
  version: number;
  bundleSchemaVersion: 1;
  included: BackupPolicyEntry[];
  excluded: BackupPolicyEntry[];
};

export type BackupManagedSkillAsset = {
  id: string;
  skillId: string;
  name: string;
  desc: string;
  revision: string;
  ownerHostId: string;
  sourceVariantIds: string[];
  createdAt: string;
  updatedAt: string;
  files: Array<{ path: string; content: string }>;
};

export type BackupManagedMcpDefinition = {
  id: string;
  name: string;
  desc: string;
  transport: McpTransport;
  source: LibrarySource | "discovered";
  repo: string | null;
  version: string;
  command?: string;
  args: string[];
  url?: string;
  env: string[];
  headers: string[];
  installCommand?: string;
  templates: Record<string, string>;
  secretRequirements: Array<{ id: string; kind: "env" | "header" | "config"; key: string }>;
  discoveredFrom: string[];
  createdAt: string;
  updatedAt: string;
};

export type AgentCanvasBackupBundle = {
  format: "agent-canvas-portable-backup";
  version: 1;
  exportedAt: string;
  source: {
    hostId: string;
    daemonVersion: string;
  };
  policy: BackupPolicyManifest;
  excluded: readonly ["secrets", "host-trust", "provider-credentials", "runtime-processes"];
  tables: Record<BackupTableName, BackupRow[]>;
  /** Agent Canvas-owned file payloads; absent in older compatible v1 bundles. */
  managedAssets?: {
    skills: BackupManagedSkillAsset[];
    /** Portable MCP templates only; host-local binding values are never exported. */
    mcps?: BackupManagedMcpDefinition[];
  };
};

/**
 * Metadata describing the encrypted, content-bearing archive. This is stored
 * inside the authenticated payload, never as an unauthenticated sidecar.
 */
export type ContentBearingBackupManifest = {
  format: "agent-canvas-content-backup";
  version: 1;
  createdAt: string;
  archiveId: string;
  policyVersion: number;
  complete: boolean;
  metadataSha256: string;
  blobs: Array<{
    sha256: string;
    sizeBytes: number;
    storageClass: "managed" | "cache";
    sensitivity: "public" | "internal" | "confidential" | "restricted";
    owningReferences: Array<{
      kind:
        | "source_revision_resource"
        | "image_edit_document"
        | "source_derived_resource"
        | "context_package_resource"
        | "workflow_script"
        | "workflow_artifact"
        | "workflow_script_log"
        | "content_hold"
        | "graph_object";
      id: string;
    }>;
    requiredBy: Array<
      | "primary_resource"
      | "editable_document"
      | "durable_derivative"
      | "cache_derivative"
      | "context_resource"
      | "portable_hold"
      | "graph"
    >;
  }>;
  omittedCacheDerivatives: Array<{
    derivationId: string;
    sourceRevisionId: string;
    processor: string;
    processorVersion: string;
    configurationHash: string;
    inputManifestHash: string;
    originalBlobSha256: string;
  }>;
  logicalBytes: number;
  physicalBytes: number;
  dedupSavingsBytes: number;
  /** Only durable user and retained agent-run holds are portable. */
  portableHolds: Array<{
    blobSha256: string;
    holderKind: "user" | "agent_run";
    holderId: string;
    reason: string;
    createdAt: string;
  }>;
  exclusions: string[];
};

export type ContentBearingBackupResult = {
  archivePath: string;
  manifest: ContentBearingBackupManifest;
  encryptedBytes: number;
};

export type ContentBearingRestoreMode = "merge" | "clean";

export type ContentBearingRestoreResult = {
  mode: ContentBearingRestoreMode;
  archiveId: string;
  restoredBlobCount: number;
  reusedBlobCount: number;
  metadata: ImportBackupResponse;
};

export type ExportContentBearingBackupRequest = {
  archivePath: string;
  passphrase: string;
};

export type RestoreContentBearingBackupRequest = {
  archivePath: string;
  passphrase: string;
  mode?: ContentBearingRestoreMode;
  /**
   * Clean restore is intentionally gated because it replaces existing portable
   * state after the archive has been authenticated and staged.
   */
  confirmClean?: "DELETE_EXISTING_PORTABLE_STATE";
};

export type BackupScope = "local" | "fleet";

export type ExportBackupRequest = {
  scope?: BackupScope;
};

export type FleetBackupHostBundle = {
  hostId: string;
  hostName: string;
  bundle: AgentCanvasBackupBundle;
};

export type FleetBackupFailure = {
  hostId: string;
  hostName: string;
  error: string;
};

export type AgentCanvasFleetBackupBundle = {
  format: "agent-canvas-fleet-backup";
  version: 1;
  exportedAt: string;
  coordinatorHostId: string;
  complete: boolean;
  hosts: FleetBackupHostBundle[];
  failures: FleetBackupFailure[];
};

export type ExportBackupResponse = AgentCanvasBackupBundle | AgentCanvasFleetBackupBundle;

export type ImportBackupRequest = {
  bundle: AgentCanvasBackupBundle | AgentCanvasFleetBackupBundle;
  mode?: "merge";
};

export type BackupImportTableResult = {
  imported: number;
  skipped: number;
};

export type ImportBackupResponse = {
  ok: true;
  mode: "merge";
  importedAt: string;
  tables: Record<BackupTableName, BackupImportTableResult>;
  managedAssets?: { skills: BackupImportTableResult; mcps?: BackupImportTableResult };
};

export type FleetBackupImportHostResult = {
  hostId: string;
  hostName: string;
  result: ImportBackupResponse;
};

export type FleetBackupImportResponse = {
  ok: boolean;
  mode: "merge";
  scope: "fleet";
  importedAt: string;
  complete: boolean;
  hosts: FleetBackupImportHostResult[];
  failures: FleetBackupFailure[];
};

export type ImportBackupResult = ImportBackupResponse | FleetBackupImportResponse;

export type ScheduledBackupTrigger = "manual" | "schedule" | "retry";
export type ScheduledBackupStatus = "complete" | "partial" | "failed";

export type ScheduledBackupConfig = {
  enabled: boolean;
  scope: BackupScope;
  intervalHours: number;
  destinationDir: string;
  retention: {
    maxBackups: number;
    maxAgeDays: number;
  };
};

export type UpdateScheduledBackupConfigRequest = Partial<
  Omit<ScheduledBackupConfig, "retention">
> & {
  retention?: Partial<ScheduledBackupConfig["retention"]>;
};

export type ScheduledBackupIntegrity = {
  algorithm: "sha256";
  payloadSha256: string;
  payloadBytes: number;
};

export type ScheduledBackupRecord = {
  id: string;
  trigger: ScheduledBackupTrigger;
  retryOf?: string;
  status: ScheduledBackupStatus;
  scope: BackupScope;
  startedAt: string;
  completedAt: string;
  destinationDir: string;
  fileName?: string;
  hostCount: number;
  failures: FleetBackupFailure[];
  integrity?: ScheduledBackupIntegrity;
  error?: string;
};

export type ScheduledBackupStateResponse = {
  config: ScheduledBackupConfig;
  policy: BackupPolicyManifest;
  running: boolean;
  nextRunAt?: string;
  history: ScheduledBackupRecord[];
};

export type ScheduledBackupValidationResponse = {
  backupId: string;
  valid: boolean;
  compatible: boolean;
  errors: string[];
  integrity?: ScheduledBackupIntegrity;
};

export type ScheduledBackupRestoreResponse = {
  validation: ScheduledBackupValidationResponse;
  result: ImportBackupResult;
};

export type ScheduledBackupArtifact = {
  format: "agent-canvas-scheduled-backup";
  version: 1;
  backupId: string;
  createdAt: string;
  policy: BackupPolicyManifest;
  integrity: ScheduledBackupIntegrity;
  bundle: ExportBackupResponse;
};
