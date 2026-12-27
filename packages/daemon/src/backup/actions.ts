import { validatePortableWorkflowHandlerAuthoring } from "./workflow-handler-authoring-validation";
import { samePortableConversationItem } from "./conversation-history-identity";
import { retainToolOutput, assertToolOutputReference } from "../sessions/conversation-tool-output";
import {
  conversationEventFromRow,
  retainedConversationEvent,
  retainConversationEvent,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "../sessions/conversation-history-policy";
import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutionRepeatProjectionIssue,
  workflowExecutableDigest,
  type AgentCanvasBackupBundle,
  type BackupImportTableResult,
  type BackupManagedMcpDefinition,
  type BackupManagedSkillAsset,
  type BackupRow,
  type BackupScalar,
  type BackupTableName,
  type ImportBackupResponse,
  type WorkflowEvaluationExecutionSelection,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import {
  workflowExtractionDirectivesSchema,
  workflowExtractionSourcePlanSchema,
} from "@agent-canvas/shared/schemas/workflow-extraction";
import {
  workflowAuthoredExecutableDocumentSchema,
  workflowExecutableDocumentSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring";
import { workflowEvaluationExpectationSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import {
  existsSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { httpError } from "../http";
import {
  managedSkillAssetPath,
  readManagedSkillPayload,
  writeManagedSkillPayload,
} from "../library/managed-skill-files";
import { listManagedSkills } from "../library/managed-skill-store";
import { listMcpDefinitions, persistMcpDefinition } from "../library/mcp-registry-store";
import { migrateMcpDefinitionSecrets } from "../library/mcp-secret-migration";
import {
  definitionFromPortableMcpPayload,
  portableMcpPayload,
} from "../library/mcp-portable-payload";
import { rebuildUsageRollups } from "../usage/rollup-store";
import { AGENT_CANVAS_BACKUP_POLICY, BACKUP_INCLUDED_DATABASE_TABLES } from "./policy";
import { WORKFLOW_PRIMITIVE_BACKUP_TABLES } from "./workflow-primitives-tables";
import { MAESTRO_BACKUP_TABLES, validateMaestroBackup, importMaestroRow } from "./maestro-tables";
import {
  AUTOMATION_BACKUP_TABLES,
  validateAutomationBackup,
  importAutomationRow,
} from "./automation-tables";
import { WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES } from "./workflow-handler-authoring-tables";
import {
  CONVERSATION_HISTORY_BACKUP_TABLES,
  portableConversationHistory,
} from "./conversation-history-tables";
import { preparedEnvironmentSeal } from "../workflow/evaluation-comparison-service";
import {
  validateWorkflowPreparedSnapshot,
  workflowEvaluationSealDigest,
} from "../workflow/evaluation-environment-seal";
import type { WorkflowPreparedSnapshot } from "../workflow/scheduler";
import {
  validateWorkflowInvocationChildRunRow,
  validateWorkflowInvocationReservationRow,
  validateWorkflowInvocationRootPacksRow,
  workflowInvocationChildProvenance,
  type WorkflowInvocationReservation,
} from "../workflow/invocation-store";
import {
  isWorkflowSchemaV4Marker,
  selectWorkflowBranchOutcome,
  validateWorkflowBranchJoinContract,
  workflowBranchJoinCanonicalDigest,
  type WorkflowBranchScalar,
  type WorkflowExecutableDocumentV4,
  type WorkflowExecutableStepV4,
  type WorkflowJoinCandidateStatus,
} from "../../../shared/src/workflow-branch-join-contract";

export const AGENT_CANVAS_BACKUP_FORMAT = "agent-canvas-portable-backup";
export const AGENT_CANVAS_BACKUP_VERSION = 1;

type BackupStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type BackupDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): BackupStatement;
};

type BackupTableSpec = {
  name: BackupTableName;
  columns: readonly string[];
  keyColumns: readonly string[];
  optionalColumns?: readonly string[];
  whereSql?: string;
};

const BACKUP_TABLES: readonly BackupTableSpec[] = [
  ...MAESTRO_BACKUP_TABLES,
  ...WORKFLOW_PRIMITIVE_BACKUP_TABLES,
  ...CONVERSATION_HISTORY_BACKUP_TABLES,
  ...AUTOMATION_BACKUP_TABLES,
  {
    name: "filesystem_contexts",
    columns: [
      "id",
      "host_id",
      "path",
      "type",
      "label",
      "repo_json",
      "owner_session_id",
      "created_from_context_id",
      "managed_by",
      "cleanup_policy",
      "created_at",
      "last_used_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "sessions",
    columns: [
      "id",
      "host_id",
      "context_id",
      "runtime_adapter",
      "role",
      "status",
      "title",
      "prompt",
      "context_mode",
      "context_package_id",
      "launch_options_json",
      "adapter_session_id",
      "parent_session_id",
      "adapter_parent_session_id",
      "forked_at",
      "disposition",
      "disposition_at",
      "context_snapshot_json",
      "created_at",
      "updated_at",
      "stopped_at",
      "runtime_state_json",
      "runtime_summary_json",
    ],
    optionalColumns: ["runtime_state_json", "runtime_summary_json", "role"],
    keyColumns: ["id"],
  },
  {
    name: "github_pull_requests",
    columns: [
      "id",
      "github_host",
      "repository_id",
      "repository_node_id",
      "repository_full_name",
      "number",
      "node_id",
      "url",
      "title",
      "author_login",
      "state",
      "is_draft",
      "head_ref",
      "head_sha",
      "base_ref",
      "created_at",
      "updated_at",
      "closed_at",
      "merged_at",
      "last_synced_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "session_pull_requests",
    columns: [
      "session_id",
      "pull_request_id",
      "attribution",
      "evidence_source",
      "provider_instance_id",
      "provider_kind",
      "tool_call_id",
      "first_detected_at",
      "confirmed_at",
    ],
    keyColumns: ["session_id", "pull_request_id"],
  },
  {
    name: "github_pull_request_status_history",
    columns: ["id", "pull_request_id", "previous_state", "state", "observed_at"],
    keyColumns: ["id"],
  },
  {
    name: "events",
    columns: ["id", "session_id", "type", "level", "summary", "body", "timestamp", "raw_ref"],
    keyColumns: ["id"],
  },
  {
    name: "runtime_events",
    columns: ["session_id", "seq", "event_json", "timestamp"],
    keyColumns: ["session_id", "seq"],
  },
  {
    name: "session_usage",
    columns: [
      "id",
      "session_id",
      "host_id",
      "runtime_adapter",
      "session_title",
      "session_status",
      "source",
      "scope",
      "input_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "cache_write_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
      "total_cost_usd",
      "duration_ms",
      "num_turns",
      "service_tier",
      "model",
      "metadata_json",
      "timestamp",
      "raw_ref",
    ],
    keyColumns: ["id"],
  },
  {
    name: "attention_items",
    columns: [
      "id",
      "host_id",
      "session_id",
      "node_id",
      "type",
      "severity",
      "title",
      "body",
      "suggested_actions_json",
      "created_at",
      "resolved_at",
      "state",
    ],
    keyColumns: ["id"],
  },
  {
    name: "canvases",
    columns: ["id", "title", "created_at", "updated_at", "revision"],
    keyColumns: ["id"],
  },
  {
    name: "objects",
    columns: [
      "id",
      "kind",
      "title",
      "referenced_record_kind",
      "referenced_record_id",
      "content_json",
      "metadata_json",
      "status",
      "created_by",
      "created_at",
      "updated_at",
      "archived_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "relations",
    columns: [
      "id",
      "source_object_id",
      "target_object_id",
      "kind",
      "status",
      "origin",
      "created_by",
      "created_at",
      "updated_at",
      "rationale",
      "metadata_json",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_relation_tombstones",
    columns: ["relation_id", "source_item_id", "prior_status", "archived_at"],
    keyColumns: ["relation_id"],
  },
  {
    name: "source_presentation_tombstones",
    columns: ["presentation_id", "source_item_id", "archived_at"],
    keyColumns: ["presentation_id"],
  },
  {
    name: "presentations",
    columns: [
      "id",
      "canvas_id",
      "object_id",
      "kind",
      "shape_type",
      "x",
      "y",
      "width",
      "height",
      "rotation",
      "parent_presentation_id",
      "stacking_index",
      "title",
      "color",
      "metadata_json",
      "status",
      "created_by",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "edge_presentations",
    columns: [
      "id",
      "canvas_id",
      "relation_id",
      "source_presentation_id",
      "target_presentation_id",
      "port",
      "style",
      "routing",
      "arrow_props_json",
      "status",
      "created_by",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workspaces",
    columns: [
      "id",
      "title",
      "objective",
      "status",
      "instructions",
      "context_policy_json",
      "permissions_json",
      "default_agent_policy_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "context_packages",
    columns: ["id", "scope_json", "objective", "package_json", "token_estimate", "created_at"],
    keyColumns: ["id"],
  },
  {
    name: "agent_tasks",
    columns: [
      "id",
      "workspace_id",
      "scope_json",
      "objective",
      "status",
      "context_package_id",
      "agent_kind",
      "permissions_json",
      "diagnostic",
      "created_by",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "proposals",
    columns: [
      "id",
      "agent_task_id",
      "status",
      "summary",
      "object_patches_json",
      "relation_patches_json",
      "membership_patches_json",
      "presentation_hints_json",
      "patch_results_json",
      "created_at",
      "reviewed_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "library_setups",
    columns: [
      "id",
      "name",
      "host_id",
      "harness",
      "scope",
      "project_path",
      "context_id",
      "items_json",
      "applied_items_json",
      "status",
      "last_applied_at",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "library_presets",
    columns: [
      "id",
      "owner_host_id",
      "name",
      "color",
      "desc",
      "items_json",
      "target_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "data_connections",
    columns: [
      "id",
      "kind",
      "label",
      "connector_host_id",
      "non_secret_config_json",
      "credential_binding_ref",
      "sync_policy_json",
      "status",
      "last_checked_at",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_items",
    columns: [
      "id",
      "connection_id",
      "external_id",
      "external_url",
      "kind",
      "title",
      "current_revision_id",
      "state",
      "first_seen_at",
      "last_seen_at",
      "deleted_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_revisions",
    columns: [
      "id",
      "source_item_id",
      "external_revision",
      "source_updated_at",
      "metadata_json",
      "content_manifest_json",
      "content_hash",
      "trust_level",
      "sensitivity",
      "captured_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_revision_resources",
    columns: [
      "id",
      "source_revision_id",
      "blob_sha256",
      "role",
      "file_name",
      "relative_path",
      "declared_media_type",
      "detected_media_type",
      "size_bytes",
      "ordinal",
      "availability",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_image_edits",
    columns: [
      "source_revision_id",
      "source_item_id",
      "parent_revision_id",
      "save_mode",
      "document_base_revision_id",
      "base_resource_id",
      "flattened_resource_id",
      "edit_document_blob_sha256",
      "edit_document_media_type",
      "edit_document_schema_version",
      "editor_version",
      "actor_kind",
      "actor_id",
      "correlation_id",
      "created_at",
    ],
    keyColumns: ["source_revision_id"],
  },
  {
    name: "source_derivations",
    columns: [
      "id",
      "source_revision_id",
      "processor",
      "processor_version",
      "configuration_hash",
      "input_manifest_hash",
      "state",
      "durability",
      "started_at",
      "finished_at",
      "error_code",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "source_derived_resources",
    columns: [
      "id",
      "source_derivation_id",
      "blob_sha256",
      "role",
      "media_type",
      "file_name",
      "size_bytes",
      "ordinal",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "content_blobs",
    columns: ["sha256", "size_bytes", "media_type", "storage_class", "created_at", "verified_at"],
    keyColumns: ["sha256"],
  },
  {
    name: "context_package_resources",
    columns: [
      "id",
      "context_package_id",
      "source_item_id",
      "source_revision_id",
      "blob_sha256",
      "role",
      "path_hint",
      "required",
      "delivery",
      "trust_level",
      "sensitivity",
      "inclusion_reason",
    ],
    keyColumns: ["id"],
  },
  {
    name: "external_data_audit",
    columns: [
      "id",
      "action",
      "actor_kind",
      "actor_id",
      "connection_id",
      "source_item_id",
      "source_revision_id",
      "context_package_id",
      "materialization_id",
      "source_host_id",
      "target_host_id",
      "bytes",
      "outcome",
      "policy_decision",
      "detail_json",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "context_work_templates",
    columns: [
      "id",
      "title",
      "objective",
      "prompt",
      "runtime_adapter",
      "provider_instance_id",
      "runtime_host_id",
      "filesystem_context_id",
      "project_id",
      "context_mode",
      "context_package_id",
      "context_selection_json",
      "live_capabilities_json",
      "created_by",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "context_work_runs",
    columns: [
      "id",
      "template_id",
      "parent_run_id",
      "reproduction_of_run_id",
      "form",
      "status",
      "objective",
      "prompt",
      "runtime_adapter",
      "provider_instance_id",
      "runtime_host_id",
      "filesystem_context_id",
      "project_id",
      "context_mode",
      "context_package_id",
      "context_selection_json",
      "live_capabilities_json",
      "capability_grant_ids_json",
      "session_ids_json",
      "route_snapshot_json",
      "runtime_snapshot_json",
      "output_ids_json",
      "diagnostic",
      "created_by",
      "created_at",
      "updated_at",
      "completed_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "context_work_continuations",
    columns: [
      "id",
      "run_id",
      "session_id",
      "text_sha256",
      "previous_context_package_id",
      "next_context_package_id",
      "created_by",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "context_work_outputs",
    columns: [
      "id",
      "run_id",
      "session_id",
      "kind",
      "title",
      "content_ref",
      "content_sha256",
      "metadata_json",
      "promoted_source_item_id",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "integration_definitions",
    columns: [
      "id",
      "provider_key",
      "label",
      "description",
      "version",
      "source",
      "config_schema_json",
      "ui_hints_json",
      "capability_profiles_json",
      "authorization_profiles_json",
      "routes_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "integration_instances",
    columns: [
      "id",
      "definition_id",
      "definition_version",
      "label",
      "host_id",
      "non_secret_config_json",
      "legacy_resource_refs_json",
      "status",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "integration_setup_plans",
    columns: [
      "id",
      "objective",
      "definition_id",
      "definition_version",
      "instance_label",
      "host_id",
      "route_id",
      "route_kind",
      "capability_profile_ids_json",
      "authorization_profile_ids_json",
      "non_secret_config_json",
      "request_surface",
      "status",
      "blockers_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "integration_authorization_requirements",
    columns: [
      "id",
      "setup_plan_id",
      "authorization_profile_id",
      "method",
      "risk",
      "fields_json",
      "scopes_json",
      "host_id",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "integration_authorization_requests",
    columns: [
      "id",
      "setup_plan_id",
      "requirement_ids_json",
      "request_surface",
      "state",
      "expires_at",
      "created_at",
      "updated_at",
      "cancelled_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_records",
    columns: [
      "id",
      "title",
      "description",
      "active_version",
      "created_by_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_drafts",
    columns: [
      "workflow_id",
      "schema_version",
      "revision",
      "layout_revision",
      "executable_json",
      "layout_json",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["workflow_id"],
  },
  {
    name: "workflow_versions",
    columns: [
      "workflow_id",
      "version",
      "schema_version",
      "digest",
      "source_draft_revision",
      "executable_json",
      "activated_by_json",
      "activated_at",
    ],
    keyColumns: ["workflow_id", "version"],
  },
  {
    name: "workflow_execution_profiles",
    columns: [
      "id",
      "version",
      "title",
      "provider_instance_id",
      "provider_transport",
      "provider_config_digest",
      "runtime_adapter",
      "runtime_mode",
      "model",
      "digest",
      "created_by_json",
      "created_at",
    ],
    keyColumns: ["id", "version"],
  },
  {
    name: "workflow_execution_runs",
    columns: [
      "id",
      "workflow_id",
      "workflow_version",
      "workflow_digest",
      "status",
      "version_snapshot_json",
      "resolved_executions_json",
      "resolved_action_executions_json",
      "trigger_provenance_json",
      "inputs_json",
      "outputs_json",
      "started_by_json",
      "created_at",
      "updated_at",
      "completed_at",
      "cancelled_at",
      "cancellation_reason",
      "cancelled_by_json",
    ],
    keyColumns: ["id"],
    optionalColumns: ["resolved_action_executions_json", "trigger_provenance_json"],
  },
  {
    name: "workflow_execution_steps",
    columns: [
      "run_id",
      "step_id",
      "ordinal",
      "kind",
      "status",
      "attempt",
      "inputs_json",
      "outputs_json",
      "summary",
      "error",
      "started_at",
      "completed_at",
      "updated_at",
    ],
    keyColumns: ["run_id", "step_id"],
  },
  {
    name: "workflow_step_completion_orders",
    columns: ["run_id", "step_id", "completion_order", "completed_at"],
    keyColumns: ["run_id", "step_id"],
  },
  {
    name: "workflow_branch_selections",
    columns: [
      "run_id",
      "branch_step_id",
      "decision_kind",
      "selection_fence",
      "cancellation_fence",
      "outcome_id",
      "source_value_json",
      "source_value_digest",
      "decision_json",
      "decision_digest",
      "imported_inert",
      "created_at",
    ],
    keyColumns: ["run_id", "branch_step_id"],
  },
  {
    name: "workflow_branch_join_decisions",
    columns: [
      "run_id",
      "join_step_id",
      "decision_kind",
      "selection_fence",
      "cancellation_fence",
      "winner_step_id",
      "durable_order",
      "selected_outcome_id",
      "selector_step_id",
      "selector_snapshot_json",
      "selected_routes_json",
      "selected_predecessor_ids_json",
      "selected_binding_ids_json",
      "declared_predecessor_ids_json",
      "predecessor_snapshot_json",
      "decision_json",
      "decision_digest",
      "imported_inert",
      "created_at",
    ],
    keyColumns: ["run_id", "join_step_id"],
  },
  {
    name: "workflow_execution_attempts",
    columns: [
      "id",
      "run_id",
      "step_id",
      "attempt",
      "attempt_fence",
      "effect_id",
      "status",
      "execution_json",
      "executor_id",
      "result_digest",
      "result_json",
      "error",
      "failure_json",
      "started_at",
      "updated_at",
      "completed_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_recovery_events",
    columns: [
      "id",
      "idempotency_key",
      "request_digest",
      "run_id",
      "step_id",
      "attempt_id",
      "attempt",
      "effect_id",
      "expected_attempt_fence",
      "action",
      "outcome",
      "actor_json",
      "reason",
      "receipt_json",
      "receipt_digest",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_decisions",
    columns: [
      "id",
      "run_id",
      "step_id",
      "status",
      "question",
      "input_schema_json",
      "outcomes_json",
      "selected_outcome_id",
      "response_json",
      "decided_by_json",
      "reason",
      "requested_at",
      "resolved_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_evidence",
    columns: [
      "id",
      "run_id",
      "step_id",
      "attempt",
      "kind",
      "state",
      "value_json",
      "applicability_json",
      "observed_at",
      "invalidated_at",
      "invalidation_reason",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_artifacts",
    columns: [
      "id",
      "run_id",
      "step_id",
      "attempt",
      "kind",
      "name",
      "media_type",
      "uri",
      "content",
      "digest",
      "applicability_json",
      "created_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_improvement_source_snapshots",
    columns: [
      "id",
      "digest",
      "sources_json",
      "facts_json",
      "summary",
      "created_by_json",
      "created_at",
      "provenance_state",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_improvement_proposals",
    columns: [
      "id",
      "workflow_id",
      "base_draft_revision",
      "base_layout_revision",
      "base_version",
      "base_executable_digest",
      "base_draft_executable_json",
      "base_draft_executable_digest",
      "proposed_executable_digest",
      "proposed_executable_json",
      "source_snapshot_ids_json",
      "mutations_json",
      "structural_diff_json",
      "rationale",
      "created_by_json",
      "created_at",
      "provenance_state",
    ],
    keyColumns: ["id"],
    optionalColumns: ["base_draft_executable_json", "base_draft_executable_digest"],
  },
  {
    name: "workflow_evaluation_cases",
    columns: [
      "id",
      "workflow_id",
      "revision",
      "title",
      "inputs_json",
      "expected_json",
      "source_snapshot_ids_json",
      "created_by_json",
      "created_at",
      "provenance_state",
    ],
    keyColumns: ["id", "revision"],
  },
  {
    name: "workflow_extraction_jobs",
    columns: [
      "id",
      "idempotency_key",
      "request_digest",
      "target_workflow_id",
      "authoring_context_id",
      "launch_idempotency_key",
      "state",
      "generation",
      "source_plan_json",
      "directives_json",
      "requested_by_json",
      "authoring_session_id",
      "launch_operation_id",
      "orchestration_capability_id",
      "source_snapshot_id",
      "source_snapshot_digest",
      "submission_idempotency_key",
      "submission_digest",
      "initial_executable_digest",
      "last_error",
      "created_at",
      "updated_at",
      "completed_at",
    ],
    keyColumns: ["id"],
    whereSql: "state = 'submitted'",
  },
  {
    name: "workflow_extraction_provenance",
    columns: [
      "extraction_id",
      "workflow_id",
      "source_snapshot_id",
      "source_snapshot_digest",
      "source_plan_json",
      "directives_json",
      "initial_executable_json",
      "initial_executable_digest",
      "evaluation_cases_json",
      "rationale",
      "created_by_json",
      "created_at",
      "provenance_state",
    ],
    keyColumns: ["extraction_id"],
    whereSql: `EXISTS (
      SELECT 1 FROM workflow_extraction_jobs AS extraction
      WHERE extraction.id = workflow_extraction_provenance.extraction_id
        AND extraction.state = 'submitted'
    )`,
  },
  {
    name: "workflow_invocation_root_packs",
    columns: [
      "root_run_id",
      "closure_digest",
      "closure_json",
      "resolution_digest",
      "resolution_json",
      "created_at",
    ],
    keyColumns: ["root_run_id"],
  },
  {
    name: "workflow_invocations",
    columns: [
      "id",
      "root_run_id",
      "parent_run_id",
      "parent_step_id",
      "invocation_index",
      "target_workflow_id",
      "target_workflow_version",
      "target_workflow_digest",
      "input_digest",
      "input_json",
      "child_version_digest",
      "child_version_json",
      "child_resolution_digest",
      "child_resolution_json",
      "reservation_digest",
      "status",
      "claim_generation",
      "claim_fence",
      "lease_owner",
      "lease_expires_at",
      "child_run_id",
      "result_digest",
      "result_json",
      "error",
      "cancellation_reason",
      "created_at",
      "updated_at",
      "completed_at",
      "cancelled_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_repeats",
    columns: [
      "id",
      "root_run_id",
      "run_id",
      "step_id",
      "controller_digest",
      "root_closure_digest",
      "root_resolution_digest",
      "target_json",
      "step_inputs_json",
      "step_inputs_digest",
      "input_bindings_json",
      "output_bindings_json",
      "predicate_output_id",
      "predicate_value_json",
      "max_iterations",
      "started_iterations",
      "completed_iterations",
      "active_invocation_id",
      "status",
      "terminal_reason",
      "on_exhausted",
      "on_timeout",
      "output_digest",
      "final_invocation_id",
      "resume_state",
      "opened_at",
      "deadline_at",
      "updated_at",
      "completed_at",
      "cancelled_at",
      "interrupted_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_execution_repeat_results",
    columns: [
      "repeat_id",
      "iteration",
      "invocation_id",
      "child_run_id",
      "child_result_digest",
      "predicate_value_json",
      "predicate_value_digest",
      "predicate_matched",
      "mapped_output_digest",
      "outcome",
      "completed_at",
    ],
    keyColumns: ["repeat_id", "iteration"],
  },
  {
    name: "workflow_execution_external_waits",
    columns: [
      "id",
      "root_run_id",
      "run_id",
      "step_id",
      "controller_digest",
      "event_capability_id",
      "event_contract_version",
      "integration_id",
      "ingress_definition_id",
      "ingress_definition_version",
      "ingress_binding_digest",
      "predicates_json",
      "correlation_kind",
      "correlation_key_json",
      "correlation_key_digest",
      "subject_field_id",
      "applicability_json",
      "output_bindings_json",
      "status",
      "terminal_reason",
      "on_timeout",
      "not_before_at",
      "deadline_at",
      "matched_receipt_id",
      "matched_fact_id",
      "matched_fact_digest",
      "matched_observed_at",
      "matched_accepted_at",
      "output_json",
      "output_digest",
      "resume_state",
      "opened_at",
      "updated_at",
      "resolved_at",
      "cancelled_at",
      "interrupted_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_evaluation_attempts",
    columns: [
      "id",
      "proposal_id",
      "executable_digest",
      "case_id",
      "case_revision",
      "mode",
      "attempt_identity",
      "provider_instance_id",
      "harness",
      "status",
      "outcome_json",
      "metrics_json",
      "artifact_ids_json",
      "missing_evidence_json",
      "evaluator_id",
      "evaluator_version",
      "observation_digest",
      "evaluator_result_digest",
      "evaluation_job_id",
      "observed_at",
      "provenance_state",
    ],
    keyColumns: ["id"],
    optionalColumns: ["evaluation_job_id"],
  },
  {
    name: "workflow_evaluation_jobs",
    columns: [
      "id",
      "idempotency_key",
      "request_digest",
      "proposal_id",
      "executable_digest",
      "case_id",
      "case_revision",
      "mode",
      "state",
      "evaluator_id",
      "evaluator_version",
      "source_run_id",
      "run_id",
      "execution_selection_json",
      "isolation_context_id",
      "candidate_executable_json",
      "candidate_executable_digest",
      "inputs_digest",
      "observation_digest",
      "evaluator_result_json",
      "evaluator_result_digest",
      "evaluation_attempt_id",
      "limitations_json",
      "created_by_json",
      "created_at",
      "updated_at",
      "completed_at",
      "comparison_id",
      "comparison_subject",
      "subject_version",
    ],
    keyColumns: ["id"],
    whereSql: `state IN ('completed', 'failed', 'inconclusive')
      AND id IN (
        SELECT CASE
          WHEN workflow_evaluation_jobs.comparison_subject = 'baseline'
            THEN comparison.baseline_job_id
          ELSE comparison.candidate_job_id
        END
        FROM workflow_evaluation_comparisons AS comparison
        JOIN workflow_evaluation_jobs AS baseline
          ON baseline.id = comparison.baseline_job_id
          AND baseline.comparison_id = comparison.id
          AND baseline.comparison_subject = 'baseline'
          AND baseline.state IN ('completed', 'failed', 'inconclusive')
        JOIN workflow_evaluation_jobs AS candidate
          ON candidate.id = comparison.candidate_job_id
          AND candidate.comparison_id = comparison.id
          AND candidate.comparison_subject = 'candidate'
          AND candidate.state IN ('completed', 'failed', 'inconclusive')
        WHERE comparison.id = workflow_evaluation_jobs.comparison_id
          AND workflow_evaluation_jobs.comparison_subject IN ('baseline', 'candidate')
          AND comparison.state IN ('completed', 'failed', 'inconclusive')
      )`,
  },
  {
    name: "workflow_evaluation_comparisons",
    columns: [
      "id",
      "idempotency_key",
      "request_digest",
      "workflow_id",
      "proposal_id",
      "baseline_executable_digest",
      "candidate_executable_digest",
      "case_id",
      "case_revision",
      "inputs_digest",
      "evaluator_id",
      "evaluator_version",
      "mode",
      "execution_selection_json",
      "baseline_source_run_id",
      "candidate_source_run_id",
      "baseline_job_id",
      "candidate_job_id",
      "state",
      "limitations_json",
      "created_by_json",
      "created_at",
      "updated_at",
      "completed_at",
      "provenance_state",
      "baseline_prepared_snapshot_json",
      "baseline_prepared_snapshot_digest",
      "candidate_prepared_snapshot_json",
      "candidate_prepared_snapshot_digest",
      "common_environment_digest",
      "declared_differences_json",
    ],
    optionalColumns: [
      "baseline_prepared_snapshot_json",
      "baseline_prepared_snapshot_digest",
      "candidate_prepared_snapshot_json",
      "candidate_prepared_snapshot_digest",
      "common_environment_digest",
      "declared_differences_json",
    ],
    keyColumns: ["id"],
    whereSql: `state IN ('completed', 'failed', 'inconclusive')
      AND EXISTS (
        SELECT 1 FROM workflow_evaluation_jobs AS baseline
        WHERE baseline.id = workflow_evaluation_comparisons.baseline_job_id
          AND baseline.comparison_id = workflow_evaluation_comparisons.id
          AND baseline.comparison_subject = 'baseline'
          AND baseline.state IN ('completed', 'failed', 'inconclusive')
      )
      AND EXISTS (
        SELECT 1 FROM workflow_evaluation_jobs AS candidate
        WHERE candidate.id = workflow_evaluation_comparisons.candidate_job_id
          AND candidate.comparison_id = workflow_evaluation_comparisons.id
          AND candidate.comparison_subject = 'candidate'
          AND candidate.state IN ('completed', 'failed', 'inconclusive')
      )`,
  },
  {
    name: "workflow_version_selections",
    columns: ["workflow_id", "sequence", "version", "reason", "actor_json", "selected_at"],
    keyColumns: ["workflow_id", "sequence"],
  },
  {
    name: "workflow_draft_mutations",
    columns: [
      "workflow_id",
      "sequence",
      "base_revision",
      "result_revision",
      "base_layout_revision",
      "result_layout_revision",
      "idempotency_key",
      "actor_json",
      "mutations_json",
      "request_json",
      "before_json",
      "after_json",
      "created_at",
    ],
    keyColumns: ["workflow_id", "sequence"],
  },
  {
    name: "workflow_procedure_definitions",
    columns: [
      "procedure_id",
      "version",
      "digest",
      "title",
      "description",
      "definition_json",
      "created_at",
    ],
    keyColumns: ["procedure_id", "version"],
  },
  {
    name: "workflow_workstreams",
    columns: [
      "id",
      "title",
      "subject_kind",
      "subject_id",
      "status",
      "active",
      "created_at",
      "updated_at",
      "closed_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_procedure_runs",
    columns: [
      "id",
      "workstream_id",
      "procedure_id",
      "procedure_version",
      "procedure_digest",
      "subject_kind",
      "subject_id",
      "opening_head_sha",
      "head_sha",
      "status",
      "active",
      "revision",
      "terminal_reason",
      "created_at",
      "updated_at",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_step_runs",
    columns: [
      "run_id",
      "step_id",
      "ordinal",
      "kind",
      "status",
      "attempts_json",
      "eligible_at",
      "timer_id",
      "decision_request_id",
      "updated_at",
    ],
    keyColumns: ["run_id", "step_id"],
  },
  {
    name: "workflow_signals",
    columns: [
      "run_id",
      "sequence",
      "signal_key",
      "type",
      "source",
      "source_event_id",
      "delivered_by",
      "observed_at",
      "recorded_at",
      "signal_json",
    ],
    keyColumns: ["run_id", "sequence"],
  },
  {
    name: "workflow_evidence",
    columns: [
      "id",
      "run_id",
      "ordinal",
      "kind",
      "scope_kind",
      "scope_head_sha",
      "state",
      "produced_by_step_id",
      "produced_by_signal_key",
      "observed_at",
      "invalidated_at",
      "invalidation_reason",
      "detail_json",
    ],
    keyColumns: ["id"],
  },
  {
    name: "workflow_decisions",
    columns: [
      "id",
      "run_id",
      "ordinal",
      "step_id",
      "question",
      "options_json",
      "status",
      "head_sha",
      "requested_at",
      "resolved_at",
      "selected_option_id",
      "decided_by",
      "note",
    ],
    keyColumns: ["id"],
  },
  ...WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES,
];

export const backupIncludedTableNames = () => BACKUP_TABLES.map((table) => table.name);

const BACKUP_TABLE_NAMES = new Set(BACKUP_TABLES.map((table) => table.name));
const BACKUP_OPTIONAL_NEW_TABLES = new Set<BackupTableName>([
  ...MAESTRO_BACKUP_TABLES.map((table) => table.name),
  ...AUTOMATION_BACKUP_TABLES.map((table) => table.name),
  ...WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES.map((table) => table.name),
  ...WORKFLOW_PRIMITIVE_BACKUP_TABLES.map((table) => table.name),
  ...CONVERSATION_HISTORY_BACKUP_TABLES.map((table) => table.name),
  "github_pull_requests",
  "session_pull_requests",
  "github_pull_request_status_history",
  "source_relation_tombstones",
  "source_presentation_tombstones",
  "data_connections",
  "source_items",
  "source_revisions",
  "source_revision_resources",
  "source_image_edits",
  "source_derivations",
  "source_derived_resources",
  "content_blobs",
  "context_package_resources",
  "external_data_audit",
  "integration_definitions",
  "integration_instances",
  "integration_setup_plans",
  "integration_authorization_requirements",
  "integration_authorization_requests",
  "context_work_templates",
  "context_work_runs",
  "context_work_continuations",
  "context_work_outputs",
  "workflow_records",
  "workflow_drafts",
  "workflow_versions",
  "workflow_execution_profiles",
  "workflow_version_selections",
  "workflow_draft_mutations",
  "workflow_execution_runs",
  "workflow_execution_steps",
  "workflow_step_completion_orders",
  "workflow_branch_selections",
  "workflow_branch_join_decisions",
  "workflow_execution_attempts",
  "workflow_execution_recovery_events",
  "workflow_execution_decisions",
  "workflow_execution_evidence",
  "workflow_execution_artifacts",
  "workflow_improvement_source_snapshots",
  "workflow_improvement_proposals",
  "workflow_evaluation_cases",
  "workflow_evaluation_attempts",
  "workflow_evaluation_jobs",
  "workflow_evaluation_comparisons",
  "workflow_extraction_jobs",
  "workflow_extraction_provenance",
  "workflow_invocation_root_packs",
  "workflow_invocations",
  "workflow_execution_repeats",
  "workflow_execution_repeat_results",
  "workflow_execution_external_waits",
  "workflow_procedure_definitions",
  "workflow_workstreams",
  "workflow_procedure_runs",
  "workflow_step_runs",
  "workflow_signals",
  "workflow_evidence",
  "workflow_decisions",
]);
const MAX_IMPORT_ROWS = 250_000;
const MAX_MANAGED_SKILLS = 10_000;
const MAX_MANAGED_MCPS = 10_000;
const MAX_MANAGED_ASSET_BYTES = 512 * 1024 * 1024;
const ACTIVE_SESSION_STATUSES = new Set(["created", "starting", "running", "needs_attention"]);

export type LocalImportBackupRequest = {
  bundle: AgentCanvasBackupBundle;
  mode?: "merge";
};

export function createBackupActions({
  db,
  localHostId,
  daemonVersion,
  now,
  assertLocalWritable,
  dataDir,
}: {
  db: BackupDatabase;
  localHostId: string;
  daemonVersion: string;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  dataDir?: string;
}) {
  reconcilePortableAssetSwaps();

  const tableExists = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

  const exportTable = (table: BackupTableSpec) => {
    if (!tableExists(table.name)) {
      if (BACKUP_OPTIONAL_NEW_TABLES.has(table.name)) return [];
      throw new Error(`Backup source is missing required table ${table.name}.`);
    }
    if (table.name === "conversation_items")
      return db
        .prepare(
          `SELECT item.session_id, item.item_key, item.first_sequence, item.last_sequence,
        ${CONVERSATION_EVENT_COLUMNS} FROM conversation_items item ${CONVERSATION_REPLY_JOIN}`,
        )
        .all()
        .map((value) => {
          const row = value as { event_json: string; assistant_text_snapshot?: unknown };
          return exportRow(table, {
            ...row,
            event_json: JSON.stringify(conversationEventFromRow(row)),
          });
        });
    if (
      table.name === "workflow_evaluation_jobs" &&
      !tableExists("workflow_evaluation_comparisons")
    ) {
      return [];
    }
    const available = new Set(
      (db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    const optional = new Set(table.optionalColumns ?? []);
    const selections = table.columns.map((column) => {
      if (available.has(column)) return column;
      if (optional.has(column)) return `NULL AS ${column}`;
      throw new Error(`Backup source is missing required column ${table.name}.${column}.`);
    });
    return db
      .prepare(
        `SELECT ${selections.join(", ")} FROM ${table.name}${table.whereSql ? ` WHERE ${table.whereSql}` : ""}`,
      )
      .all()
      .map((row) => exportRow(table, row));
  };

  const exportBackup = (): AgentCanvasBackupBundle => {
    assertLocalWritable("Backup export");
    migrateMcpDefinitionSecrets(db);
    const tables = Object.fromEntries(
      BACKUP_TABLES.map((table) => [table.name, exportTable(table)]),
    ) as Record<BackupTableName, BackupRow[]>;
    sanitizePortableSourceLocators(tables);
    sanitizePortableEvaluationAttemptLinks(tables);

    const managedAssets = {
      skills: dataDir
        ? listManagedSkills(db).map(
            (asset): BackupManagedSkillAsset => ({
              id: asset.id,
              skillId: asset.skillId,
              name: asset.name,
              desc: asset.desc,
              revision: asset.revision,
              ownerHostId: asset.ownerHostId,
              sourceVariantIds: asset.sourceVariantIds,
              createdAt: asset.createdAt,
              updatedAt: asset.updatedAt,
              files: readManagedSkillPayload(dataDir, asset).files,
            }),
          )
        : [],
      mcps: listMcpDefinitions(db).map(
        (definition) => portableMcpPayload(definition).definition as BackupManagedMcpDefinition,
      ),
    };

    return {
      format: AGENT_CANVAS_BACKUP_FORMAT,
      version: AGENT_CANVAS_BACKUP_VERSION,
      exportedAt: now(),
      source: { hostId: localHostId, daemonVersion },
      policy: AGENT_CANVAS_BACKUP_POLICY,
      excluded: ["secrets", "host-trust", "provider-credentials", "runtime-processes"],
      tables,
      managedAssets,
    };
  };

  const importBackupInternal = (
    request: LocalImportBackupRequest,
    {
      transactionOpen = false,
      importedAssetDirs = [],
    }: { transactionOpen?: boolean; importedAssetDirs?: string[] } = {},
  ): ImportBackupResponse => {
    assertLocalWritable("Backup import");
    const importedAt = now();
    const bundle = validateBundle(request, importedAt);
    const results = {} as Record<BackupTableName, BackupImportTableResult>;
    const managedSkillResult: BackupImportTableResult = { imported: 0, skipped: 0 };
    const managedMcpResult: BackupImportTableResult = { imported: 0, skipped: 0 };

    if (!transactionOpen) db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of BACKUP_TABLES) {
        let imported = 0;
        const rows = bundle.tables[table.name];
        if (!rows.length) {
          results[table.name] = { imported: 0, skipped: 0 };
          continue;
        }
        const statement = db.prepare(insertSql(table));
        for (const sourceRow of rows) {
          const row = portableImportRow(
            table,
            sourceRow,
            bundle.source.hostId,
            localHostId,
            importedAt,
            bundle.exportedAt,
          );
          const values = table.columns.map((column) => row[column]);
          const keyValues = table.keyColumns.map((column) => row[column]);
          if (table.name === "source_revision_resources") {
            const projectedId = legacyProjectedResourceId(
              String(row.source_revision_id),
              Number(row.ordinal),
            );
            const ordinalRow = db
              .prepare(
                "SELECT * FROM source_revision_resources WHERE source_revision_id = ? AND ordinal = ?",
              )
              .get(row.source_revision_id, row.ordinal) as Record<string, unknown> | undefined;
            if (
              ordinalRow &&
              String(ordinalRow.id) === projectedId &&
              !backupRowsEqual(table, ordinalRow, row)
            ) {
              db.prepare(
                "DELETE FROM source_revision_resources WHERE id = ? AND source_revision_id = ? AND ordinal = ?",
              ).run(ordinalRow.id, row.source_revision_id, row.ordinal);
            } else if (ordinalRow && String(ordinalRow.id) !== String(row.id)) {
              throw httpError(
                409,
                `Backup identity collision in source_revision_resources for ${String(
                  row.source_revision_id,
                )} ordinal ${String(row.ordinal)}.`,
              );
            }
          }
          assertCompatibleBackupIdentity(db, table, row);
          statement.run(...values, ...(table.name === "runtime_events" ? keyValues : []));
          const changes = db.prepare("SELECT changes() AS count").get() as
            | { count?: unknown }
            | undefined;
          const inserted = Number(changes?.count ?? 0);
          imported += inserted;
        }
        results[table.name] = { imported, skipped: rows.length - imported };
      }
      // All message rows are now present. Compact imported final replies without
      // exposing storage references in the portable format or replaying events.
      for (const incoming of bundle.tables.conversation_items ?? []) {
        const candidate = JSON.parse(
          String(incoming.event_json),
        ) as import("@agent-canvas/shared").RuntimeEvent;
        if (
          retainConversationEvent(candidate) &&
          candidate.type !== "turn_finished" &&
          candidate.type !== "tool_call"
        )
          continue;
        const stored = db
          .prepare(
            "SELECT event_json FROM conversation_items WHERE session_id = ? AND item_key = ?",
          )
          .get(incoming.session_id, incoming.item_key) as { event_json: string } | undefined;
        if (!stored) continue;
        const event = JSON.parse(stored.event_json) as import("@agent-canvas/shared").RuntimeEvent;
        if (!retainConversationEvent(event)) {
          db.prepare("DELETE FROM conversation_items WHERE session_id = ? AND item_key = ?").run(
            incoming.session_id,
            incoming.item_key,
          );
          continue;
        }
        const retained =
          event.type === "tool_call"
            ? {
                ...event,
                ...retainToolOutput(
                  db,
                  String(incoming.item_key),
                  undefined,
                  { ...event, outputMode: "snapshot" },
                  Number(incoming.last_sequence),
                ),
              }
            : retainedConversationEvent(db, event);
        if (retained.type === "tool_call")
          assertToolOutputReference(
            db,
            String(incoming.session_id),
            String(incoming.item_key),
            retained,
          );
        if (retained === event) continue;
        const retainedJson = JSON.stringify(retained);
        if (retainedJson !== stored.event_json)
          db.prepare(
            "UPDATE conversation_items SET event_json = ? WHERE session_id = ? AND item_key = ?",
          ).run(retainedJson, incoming.session_id, incoming.item_key);
      }
      const skills = bundle.managedAssets?.skills ?? [];
      if (skills.length && !dataDir) {
        throw httpError(500, "Managed asset storage is unavailable for backup import.");
      }
      for (const asset of skills) {
        const ownerHostId =
          asset.ownerHostId === bundle.source.hostId ? localHostId : asset.ownerHostId;
        const existing = db
          .prepare(
            "SELECT id FROM library_managed_skills WHERE id = ? OR (owner_host_id = ? AND skill_id = ?)",
          )
          .get(asset.id, ownerHostId, asset.skillId);
        if (existing) {
          managedSkillResult.skipped += 1;
          continue;
        }
        writeManagedSkillPayload({
          dataDir: dataDir!,
          assetId: asset.id,
          replace: false,
          payload: { name: asset.name, desc: asset.desc, files: asset.files },
        });
        importedAssetDirs.push(managedSkillAssetPath(dataDir!, asset.id));
        db.prepare(
          `INSERT INTO library_managed_skills (
            id, skill_id, name, desc, revision, files_json, owner_host_id,
            source_variant_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          asset.id,
          asset.skillId,
          asset.name,
          asset.desc,
          asset.revision,
          JSON.stringify(asset.files.map((file) => file.path)),
          ownerHostId,
          JSON.stringify(asset.sourceVariantIds),
          asset.createdAt,
          asset.updatedAt,
        );
        managedSkillResult.imported += 1;
      }
      for (const asset of bundle.managedAssets?.mcps ?? []) {
        const existing = db
          .prepare("SELECT id FROM library_mcp_definitions WHERE id = ?")
          .get(asset.id);
        if (existing) {
          managedMcpResult.skipped += 1;
          continue;
        }
        persistMcpDefinition(db, definitionFromPortableMcpPayload({ definition: asset }));
        managedMcpResult.imported += 1;
      }
      rebuildUsageRollups(db);
      if (!transactionOpen) db.exec("COMMIT");
    } catch (error) {
      if (!transactionOpen) {
        db.exec("ROLLBACK");
        for (const path of importedAssetDirs) {
          if (existsSync(path)) rmSync(path, { recursive: true, force: true });
        }
      }
      throw error;
    }

    return {
      ok: true,
      mode: "merge",
      importedAt,
      tables: results,
      managedAssets: { skills: managedSkillResult, mcps: managedMcpResult },
    };
  };
  const importBackup = (request: LocalImportBackupRequest): ImportBackupResponse =>
    importBackupInternal(request);

  const importBackupAtomically = (
    request: LocalImportBackupRequest,
    beforeCommit: () => void,
  ): ImportBackupResponse => {
    const importedAssetDirs: string[] = [];
    let committed = false;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = importBackupInternal(request, {
        transactionOpen: true,
        importedAssetDirs,
      });
      beforeCommit();
      db.exec("COMMIT");
      committed = true;
      return result;
    } catch (error) {
      if (!committed) {
        db.exec("ROLLBACK");
        for (const path of importedAssetDirs) {
          if (existsSync(path)) rmSync(path, { recursive: true, force: true });
        }
      }
      throw error;
    }
  };

  const clearPortableState = () => {
    assertLocalWritable("Clean content backup restore");
    assertPortableStateIdle();

    const managedSkillPaths = dataDir
      ? listManagedSkills(db)
          .map((asset) => managedSkillAssetPath(dataDir, asset.id))
          .filter((path) => existsSync(path))
      : [];
    const trashRoot = dataDir ? join(dataDir, "backup-restore-staging", randomUUID()) : undefined;
    const moved = managedSkillPaths.map((source, index) => ({
      source,
      target: join(trashRoot!, String(index)),
    }));
    try {
      if (moved.length) {
        mkdirSync(trashRoot!, { recursive: true, mode: 0o700 });
        for (const entry of moved) renameSync(entry.source, entry.target);
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        clearPortableDatabaseRows();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      for (const entry of [...moved].reverse()) {
        if (existsSync(entry.target) && !existsSync(entry.source)) {
          renameSync(entry.target, entry.source);
        }
      }
      if (trashRoot && existsSync(trashRoot)) rmSync(trashRoot, { recursive: true, force: true });
      throw error;
    }
    if (trashRoot && existsSync(trashRoot)) rmSync(trashRoot, { recursive: true, force: true });
  };

  const replacePortableState = (
    bundle: AgentCanvasBackupBundle,
    beforeCommit: () => void = () => undefined,
  ) => {
    assertLocalWritable("Clean content backup restore");
    assertPortableStateIdle();
    // Validate the full envelope before moving any managed asset.
    validateBundle({ bundle, mode: "merge" }, now());
    const swap = preparePortableAssetSwap();
    const importedAssetDirs: string[] = [];
    let transactionCommitted = false;
    let result: ImportBackupResponse;
    db.exec("BEGIN IMMEDIATE");
    try {
      clearPortableDatabaseRows();
      result = importBackupInternal(
        { bundle, mode: "merge" },
        { transactionOpen: true, importedAssetDirs },
      );
      beforeCommit();
      db.prepare("INSERT INTO canvas_schema_migrations (id, applied_at) VALUES (?, ?)").run(
        swap.markerId,
        now(),
      );
      db.exec("COMMIT");
      transactionCommitted = true;
    } catch (error) {
      if (!transactionCommitted) {
        db.exec("ROLLBACK");
        for (const path of importedAssetDirs) {
          if (existsSync(path)) rmSync(path, { recursive: true, force: true });
        }
        rollbackPortableAssetSwap(swap);
      }
      throw error;
    }
    if (swap.root) {
      try {
        rmSync(swap.root, { recursive: true, force: true });
        syncDirectory(dirname(swap.root));
        db.prepare("DELETE FROM canvas_schema_migrations WHERE id = ?").run(swap.markerId);
      } catch {
        // The committed marker and journal deliberately remain. Startup
        // reconciliation will finish cleanup without rolling back committed
        // metadata or replacing the newly imported assets.
      }
    } else {
      db.prepare("DELETE FROM canvas_schema_migrations WHERE id = ?").run(swap.markerId);
    }
    return result!;
  };

  function assertPortableStateIdle() {
    if (
      tableExists("automation_runs") &&
      db
        .prepare(
          "SELECT id FROM automation_runs WHERE state IN ('queued','prechecking','dispatching','running') LIMIT 1",
        )
        .get()
    ) {
      throw httpError(
        409,
        "Pause automations and finish active runs before replacing portable backup state.",
      );
    }
    const active = db
      .prepare(
        `SELECT id FROM sessions
         WHERE status IN (${[...ACTIVE_SESSION_STATUSES].map(() => "?").join(", ")})
         LIMIT 1`,
      )
      .get(...ACTIVE_SESSION_STATUSES);
    if (active) {
      throw httpError(409, "Stop active sessions before replacing portable backup state.");
    }
    const activeImport = db
      .prepare(
        "SELECT id FROM file_imports WHERE state IN ('created','receiving','paused','received','finalizing','processing') LIMIT 1",
      )
      .get();
    if (activeImport) {
      throw httpError(409, "Finish or cancel active file imports before replacing portable state.");
    }
  }

  function clearPortableDatabaseRows() {
    // Durable workflow procedure definitions are immutable to ordinary code: the
    // schema refuses both UPDATE and DELETE. A clean restore is the one
    // sanctioned exception, and it announces itself with a marker written and
    // removed inside this same transaction, so the escape hatch cannot outlive
    // the clearing or be reused by anything else.
    db.prepare(
      `INSERT OR REPLACE INTO workflow_restore_markers (id, created_at) VALUES (?, ?)`,
    ).run("portable-clean-restore", now());
    try {
      for (const table of CLEAN_RESTORE_TRANSIENT_TABLES) {
        // Keep clean restore compatible with databases created before optional
        // producer migrations are installed.
        if (!tableExists(table)) continue;
        db.prepare(`DELETE FROM ${table}`).run();
      }
      for (const table of [...BACKUP_TABLES].reverse()) {
        if (!tableExists(table.name)) continue;
        // CAS inventory is not portable user state. Preserve old unreferenced
        // blobs and replicas so normal reachability-based GC can collect them
        // without racing a concurrent immutable install after restore commits.
        if (table.name === "content_blobs") continue;
        db.prepare(`DELETE FROM ${table.name}`).run();
      }
      for (const table of CLEAN_RESTORE_MANAGED_ASSET_TABLES) {
        db.prepare(`DELETE FROM ${table}`).run();
      }
    } finally {
      db.prepare(`DELETE FROM workflow_restore_markers WHERE id = ?`).run("portable-clean-restore");
    }
  }

  type PortableAssetSwap = {
    root?: string;
    markerId: string;
    entries: Array<{ source: string; target: string }>;
  };

  function preparePortableAssetSwap(): PortableAssetSwap {
    const markerId = `backup-restore-commit:${randomUUID()}`;
    if (!dataDir) return { markerId, entries: [] };
    const paths = listManagedSkills(db)
      .map((asset) => managedSkillAssetPath(dataDir, asset.id))
      .filter((path) => existsSync(path));
    const root = join(dataDir, "backup-restore-staging", randomUUID());
    const entries = paths.map((source, index) => ({
      source,
      target: join(root, "previous", String(index)),
    }));
    mkdirSync(root, { recursive: true, mode: 0o700 });
    syncDirectory(dirname(root));
    writeFileSync(join(root, "journal.json"), JSON.stringify({ version: 1, markerId, entries }), {
      mode: 0o600,
      flag: "wx",
    });
    syncPath(join(root, "journal.json"));
    syncDirectory(root);
    try {
      for (const entry of entries) {
        mkdirSync(dirname(entry.target), { recursive: true, mode: 0o700 });
        syncDirectory(dirname(entry.target));
        renameSync(entry.source, entry.target);
        syncDirectory(dirname(entry.source));
        syncDirectory(dirname(entry.target));
      }
    } catch (error) {
      rollbackPortableAssetSwap({ root, markerId, entries });
      throw error;
    }
    return { root, markerId, entries };
  }

  function rollbackPortableAssetSwap(swap: PortableAssetSwap) {
    for (const entry of [...swap.entries].reverse()) {
      if (!existsSync(entry.target)) continue;
      if (existsSync(entry.source)) rmSync(entry.source, { recursive: true, force: true });
      mkdirSync(dirname(entry.source), { recursive: true, mode: 0o700 });
      renameSync(entry.target, entry.source);
      syncDirectory(dirname(entry.source));
      syncDirectory(dirname(entry.target));
    }
    if (swap.root && existsSync(swap.root)) {
      rmSync(swap.root, { recursive: true, force: true });
      syncDirectory(dirname(swap.root));
    }
  }

  function reconcilePortableAssetSwaps() {
    if (!dataDir) return;
    const root = join(dataDir, "backup-restore-staging");
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) {
      const workRoot = join(root, name);
      const journalPath = join(workRoot, "journal.json");
      if (!existsSync(journalPath)) continue;
      let swap: PortableAssetSwap;
      try {
        const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as PortableAssetSwap & {
          version?: unknown;
        };
        if (
          parsed.version !== 1 ||
          typeof parsed.markerId !== "string" ||
          !Array.isArray(parsed.entries)
        ) {
          continue;
        }
        swap = { root: workRoot, markerId: parsed.markerId, entries: parsed.entries };
      } catch {
        continue;
      }
      const committed = db
        .prepare("SELECT 1 FROM canvas_schema_migrations WHERE id = ?")
        .get(swap.markerId);
      if (committed) {
        rmSync(workRoot, { recursive: true, force: true });
        syncDirectory(dirname(workRoot));
        db.prepare("DELETE FROM canvas_schema_migrations WHERE id = ?").run(swap.markerId);
      } else {
        rollbackPortableAssetSwap(swap);
      }
    }
  }

  function syncPath(path: string) {
    const descriptor = openSync(path, "r");
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }

  function syncDirectory(path: string) {
    const descriptor = openSync(path, "r");
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }

  return {
    exportBackup,
    importBackup,
    importBackupAtomically,
    clearPortableState,
    replacePortableState,
  };
}

const CLEAN_RESTORE_TRANSIENT_TABLES = [
  "conversation_event_receipts",
  "conversation_operations",
  "conversation_relocation_imports",
  "provider_runtime_diagnostics",
  "workflow_authoring_session_bindings",
  // Generic Webhook Trigger v3 state is host-owned and excluded from portable
  // backup. Delete children before their referenced release and manifest rows.
  "canvas_trigger_consumer_leases",
  "canvas_trigger_dispatch_deliveries",
  "canvas_trigger_dispatches",
  "canvas_trigger_settlements",
  "canvas_trigger_quarantines",
  "canvas_trigger_evidence",
  "canvas_trigger_inbox",
  "canvas_trigger_release_lifecycle",
  "canvas_trigger_bindings",
  "canvas_trigger_releases",
  "canvas_trigger_sources",
  "canvas_trigger_policy_artifacts",
  "canvas_trigger_output_contracts",
  "canvas_trigger_idempotency",
  "canvas_trigger_manifests",
  // Executable workflow effects belong to the runs being cleared. Leaving them
  // would strand mutations owed by runs that no longer exist, and would let an
  // imported history appear to owe work on the importing machine.
  "workflow_effect_outbox",
  "workflow_trigger_receipt_ingress_authority",
  "workflow_trigger_dispatches",
  "workflow_trigger_deliveries",
  "workflow_trigger_receipts",
  "workflow_github_trigger_reconciliation",
  "workflow_herald_poller_leases",
  "workflow_herald_quarantines",
  "workflow_herald_source_checks",
  "workflow_herald_settlement_attempts",
  "workflow_herald_inbox",
  "workflow_herald_route_bindings",
  "workflow_herald_sources",
  "workflow_trigger_preparations",
  "workflow_trigger_activations",
  "session_usage_daily_rollups",
  "file_import_parts",
  "file_imports",
  "ingestion_jobs",
  "materializations",
  "source_origin_bindings",
  "content_holds",
  "canvas_document_mutations",
  "session_relocation_operations",
] as const;

const CLEAN_RESTORE_MANAGED_ASSET_TABLES = [
  "library_skill_translation_links",
  "library_skill_translations",
  "library_skill_variants",
  "library_managed_skills",
  "library_mcp_activations",
  "library_mcp_secret_bindings",
  "library_mcp_variants",
  "library_mcp_definitions",
] as const;

function legacyProjectedResourceId(sourceRevisionId: string, ordinal: number) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw httpError(400, "Backup source resource ordinal is invalid.");
  }
  return `resource:${sourceRevisionId}:${String(ordinal).padStart(6, "0")}`;
}

function exportRow(table: BackupTableSpec, value: unknown): BackupRow {
  if (!isRecord(value)) throw new Error(`Unexpected ${table.name} row shape.`);
  const normalized = { ...value };
  if (CONVERSATION_HISTORY_BACKUP_TABLES.some((entry) => entry.name === table.name)) {
    for (const column of ["event_json", "record_json", "response_json"]) {
      if (typeof normalized[column] === "string")
        normalized[column] = JSON.stringify(
          portableConversationHistory(JSON.parse(normalized[column])),
        );
    }
    // Model/skill catalogs and native launch pointers are host capabilities, not history.
    if (table.name === "conversation_state") {
      normalized.active_turn_id = null;
      normalized.catalog_json = null;
    }
    if (table.name === "workflow_authoring_proposals") {
      normalized.session_id = null;
      normalized.launch_operation_id = null;
    }
  }
  return Object.fromEntries(
    table.columns.map((column) => {
      // Raw diagnostic files are intentionally outside the portable contract;
      // do not leave a restored record pointing at a source-machine path.
      const scalar =
        table.name === "data_connections" && column === "credential_binding_ref"
          ? null
          : table.name === "workflow_execution_artifacts" && column === "uri"
            ? sanitizePortableLocatorValue(normalized[column] as BackupScalar)
            : table.name === "data_connections" && column === "status"
              ? "disabled"
              : table.name === "data_connections" && column === "last_checked_at"
                ? null
                : column === "raw_ref"
                  ? null
                  : table.name === "context_work_runs" && column === "capability_grant_ids_json"
                    ? "[]"
                    : normalized[column];
      if (!isBackupScalar(scalar)) {
        throw new Error(`Unexpected non-scalar ${table.name}.${column} value.`);
      }
      return [column, scalar];
    }),
  );
}

function sanitizePortableSourceLocators(tables: Record<BackupTableName, BackupRow[]>) {
  const localConnectionIds = new Set(
    tables.data_connections
      .filter((row) => row.kind === "local-files")
      .map((row) => String(row.id)),
  );
  for (const connection of tables.data_connections) {
    if (!localConnectionIds.has(String(connection.id))) continue;
    connection.non_secret_config_json = sanitizePortableLocatorJson(
      connection.non_secret_config_json,
    );
  }
  const localSourceIds = new Set<string>();
  for (const source of tables.source_items) {
    if (!localConnectionIds.has(String(source.connection_id))) continue;
    localSourceIds.add(String(source.id));
    source.external_id = `portable-source:${String(source.id)}`;
    source.external_url = sanitizePortableLocatorValue(source.external_url);
  }
  for (const revision of tables.source_revisions) {
    if (!localSourceIds.has(String(revision.source_item_id))) continue;
    revision.metadata_json = sanitizePortableLocatorJson(revision.metadata_json);
  }
}

function sanitizePortableEvaluationAttemptLinks(tables: Record<BackupTableName, BackupRow[]>) {
  const portableJobIds = new Set(tables.workflow_evaluation_jobs.map((job) => String(job.id)));
  for (const attempt of tables.workflow_evaluation_attempts) {
    if (
      typeof attempt.evaluation_job_id === "string" &&
      !portableJobIds.has(attempt.evaluation_job_id)
    ) {
      attempt.evaluation_job_id = null;
    }
  }
}

function sanitizePortableLocatorJson(value: BackupScalar): BackupScalar {
  if (typeof value !== "string") return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return sanitizePortableLocatorValue(value);
  }
  return JSON.stringify(sanitizePortableLocatorTree(parsed));
}

function sanitizePortableLocatorTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizePortableLocatorTree);
  if (!isRecord(value)) {
    return typeof value === "string" ? sanitizePortableLocatorValue(value) : value;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:source_?path|absolute_?path|locator_?ref|bookmark|origin_?locator|root)$/i.test(key)) {
      continue;
    }
    sanitized[key] = sanitizePortableLocatorTree(child);
  }
  return sanitized;
}

function sanitizePortableLocatorValue(value: BackupScalar): BackupScalar {
  if (typeof value !== "string") return value;
  if (
    value.startsWith("file://") ||
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("\\\\")
  ) {
    return null;
  }
  return value;
}

function validateBundle(
  request: LocalImportBackupRequest,
  importedAt: string,
): AgentCanvasBackupBundle {
  if (!isRecord(request) || (request.mode && request.mode !== "merge")) {
    throw httpError(400, "Backup imports support merge mode only.");
  }
  const bundle = request.bundle;
  if (!isRecord(bundle)) throw httpError(400, "A backup bundle is required.");
  if (bundle.format !== AGENT_CANVAS_BACKUP_FORMAT) {
    throw httpError(400, "Unsupported backup format.");
  }
  if (bundle.version !== AGENT_CANVAS_BACKUP_VERSION) {
    throw httpError(400, `Unsupported backup version: ${String(bundle.version)}.`);
  }
  if (!isRecord(bundle.source) || typeof bundle.source.hostId !== "string") {
    throw httpError(400, "Backup source metadata is invalid.");
  }
  if (!isRecord(bundle.tables)) throw httpError(400, "Backup tables are missing.");

  const unknownTables = Object.keys(bundle.tables).filter(
    (name) => !BACKUP_TABLE_NAMES.has(name as BackupTableName),
  );
  if (unknownTables.length) {
    throw httpError(400, `Backup contains unknown tables: ${unknownTables.join(", ")}.`);
  }

  let rowCount = 0;
  const normalizedTables = { ...bundle.tables } as Record<string, unknown>;
  for (const table of BACKUP_TABLES) {
    const rows =
      bundle.tables[table.name] ?? (BACKUP_OPTIONAL_NEW_TABLES.has(table.name) ? [] : undefined);
    if (!Array.isArray(rows)) throw httpError(400, `Backup table is missing: ${table.name}.`);
    normalizedTables[table.name] = rows;
    rowCount += rows.length;
    if (rowCount > MAX_IMPORT_ROWS) {
      throw httpError(413, `Backup exceeds the ${MAX_IMPORT_ROWS} row import limit.`);
    }
    for (const row of rows) validateRow(table, row);
  }
  validatePortableEvaluationComparisons(normalizedTables);
  validateAutomationBackup(normalizedTables);
  validateMaestroBackup(normalizedTables);
  validatePortableWorkflowExtractions(normalizedTables);
  validatePortableWorkflowInvocations(normalizedTables);
  validatePortableWorkflowControls(normalizedTables);
  validatePortableWorkflowBranchJoins(normalizedTables);
  try {
    validatePortableWorkflowHandlerAuthoring(normalizedTables);
  } catch (error) {
    throw httpError(
      400,
      `Invalid workflow authoring backup: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (bundle.managedAssets !== undefined) {
    if (
      !isRecord(bundle.managedAssets) ||
      !Array.isArray(bundle.managedAssets.skills) ||
      (bundle.managedAssets.mcps !== undefined && !Array.isArray(bundle.managedAssets.mcps))
    ) {
      throw httpError(400, "Backup managed assets are invalid.");
    }
    if (bundle.managedAssets.skills.length > MAX_MANAGED_SKILLS) {
      throw httpError(413, `Backup exceeds the ${MAX_MANAGED_SKILLS} managed skill limit.`);
    }
    let encodedBytes = 0;
    for (const asset of bundle.managedAssets.skills) {
      validateManagedSkillAsset(asset);
      for (const file of asset.files) encodedBytes += file.content.length;
      if (encodedBytes > Math.ceil((MAX_MANAGED_ASSET_BYTES * 4) / 3)) {
        throw httpError(413, "Backup managed skill payloads exceed the import size limit.");
      }
    }
    const mcps = bundle.managedAssets.mcps ?? [];
    if (mcps.length > MAX_MANAGED_MCPS) {
      throw httpError(413, `Backup exceeds the ${MAX_MANAGED_MCPS} managed MCP limit.`);
    }
    for (const asset of mcps) validateManagedMcpDefinition(asset);
  }

  return {
    ...(bundle as unknown as AgentCanvasBackupBundle),
    tables: normalizedTables as AgentCanvasBackupBundle["tables"],
    exportedAt: typeof bundle.exportedAt === "string" ? bundle.exportedAt : importedAt,
    policy:
      isRecord(bundle.policy) && bundle.policy.id === AGENT_CANVAS_BACKUP_POLICY.id
        ? (bundle.policy as unknown as AgentCanvasBackupBundle["policy"])
        : AGENT_CANVAS_BACKUP_POLICY,
  };
}

function validatePortableWorkflowInvocations(tables: Record<string, unknown>) {
  const roots = (tables.workflow_invocation_root_packs ?? []) as BackupRow[];
  const invocations = (tables.workflow_invocations ?? []) as BackupRow[];
  const runs = (tables.workflow_execution_runs ?? []) as BackupRow[];
  const steps = (tables.workflow_execution_steps ?? []) as BackupRow[];
  const attempts = (tables.workflow_execution_attempts ?? []) as BackupRow[];
  const recoveryEvents = (tables.workflow_execution_recovery_events ?? []) as BackupRow[];
  const rootsById = new Map<string, BackupRow>();
  const runsById = new Map(runs.map((run) => [String(run.id), run]));
  const stepsById = new Map(
    steps.map((step) => [`${String(step.run_id)}\0${String(step.step_id)}`, step]),
  );
  const attemptsById = new Map(attempts.map((attempt) => [String(attempt.id), attempt]));
  const invocationIds = new Set<string>();
  const reservationsById = new Map<string, WorkflowInvocationReservation>();
  const reservationsByChildRunId = new Map<string, WorkflowInvocationReservation>();

  const invalid = (message: string, error?: unknown): never => {
    const detail = error instanceof Error ? ` ${error.message}` : "";
    throw httpError(400, `${message}${detail}`);
  };

  if (
    runsById.size !== runs.length ||
    stepsById.size !== steps.length ||
    attemptsById.size !== attempts.length
  ) {
    invalid("Portable workflow execution identity rows must be unique.");
  }
  for (const row of roots) {
    const rootId = (() => {
      try {
        return validateWorkflowInvocationRootPacksRow(row).rootRunId;
      } catch (error) {
        return invalid("Portable workflow invocation root packs are invalid.", error);
      }
    })();
    if (rootsById.has(rootId)) {
      invalid(`Portable workflow invocation root pack ${rootId} is duplicated.`);
    }
    if (!runsById.has(rootId)) {
      invalid(`Portable workflow invocation root pack ${rootId} has no root run.`);
    }
    rootsById.set(rootId, row);
  }

  for (const row of invocations) {
    const reservation: WorkflowInvocationReservation = (() => {
      try {
        return validateWorkflowInvocationReservationRow(row);
      } catch (error) {
        return invalid("Portable workflow invocation reservation is invalid.", error);
      }
    })();
    if (invocationIds.has(reservation.id)) {
      invalid(`Portable workflow invocation ${reservation.id} is duplicated.`);
    }
    invocationIds.add(reservation.id);
    reservationsById.set(reservation.id, reservation);
    if (reservation.childRunId) {
      if (reservationsByChildRunId.has(reservation.childRunId)) {
        invalid(`Portable workflow invocation child ${reservation.childRunId} is duplicated.`);
      }
      reservationsByChildRunId.set(reservation.childRunId, reservation);
    }
  }

  const validateParentStep = (reservation: WorkflowInvocationReservation): void => {
    const parentRun =
      runsById.get(reservation.parentRunId) ??
      invalid(`Portable workflow invocation ${reservation.id} has invalid parent run lineage.`);
    const parentStep =
      stepsById.get(`${reservation.parentRunId}\0${reservation.parentStepId}`) ??
      invalid(`Portable workflow invocation ${reservation.id} has invalid parent step lineage.`);
    const version = parsePortableJson(
      parentRun.version_snapshot_json,
      `workflow invocation ${reservation.id} parent version`,
    ) as WorkflowExecutionVersionSnapshot;
    const executable = workflowExecutableDocumentSchema.safeParse(
      isRecord(version) ? version.executable : undefined,
    );
    if (
      !isRecord(version) ||
      typeof parentRun.version_snapshot_json !== "string" ||
      canonicalWorkflowJson(version) !== parentRun.version_snapshot_json ||
      canonicalWorkflowJson(Object.keys(version).sort()) !==
        canonicalWorkflowJson(
          [
            "digest",
            "executable",
            "executableSnapshot",
            "sourceDraftRevision",
            "version",
            "workflowId",
          ].sort(),
        ) ||
      typeof version.workflowId !== "string" ||
      !version.workflowId ||
      !Number.isSafeInteger(version.version) ||
      version.version < 1 ||
      typeof version.digest !== "string" ||
      !version.digest ||
      !Number.isSafeInteger(version.sourceDraftRevision) ||
      version.sourceDraftRevision < 0 ||
      typeof version.executableSnapshot !== "string" ||
      !executable.success ||
      canonicalWorkflowJson(version.executable) !== version.executableSnapshot ||
      workflowExecutableDigest(version.executable) !== version.digest ||
      parentRun.workflow_id !== version.workflowId ||
      parentRun.workflow_version !== version.version ||
      parentRun.workflow_digest !== version.digest
    ) {
      invalid(`Portable workflow invocation ${reservation.id} has an invalid parent snapshot.`);
    }
    const definition = version.executable.steps.find(
      (candidate) => isRecord(candidate) && candidate.id === reservation.parentStepId,
    );
    if (
      !isRecord(definition) ||
      (definition.kind !== "invoke" && definition.kind !== "repeat") ||
      parentStep.kind !== definition.kind ||
      canonicalWorkflowJson(definition.target) !== canonicalWorkflowJson(reservation.target) ||
      (definition.kind === "invoke" && reservation.invocationIndex !== 0) ||
      (definition.kind === "repeat" &&
        (reservation.invocationIndex < 1 ||
          !Number.isSafeInteger(definition.maxIterations) ||
          reservation.invocationIndex > definition.maxIterations))
    ) {
      invalid(`Portable workflow invocation ${reservation.id} has an invalid parent control step.`);
    }
  };

  const validateRootAncestry = (reservation: WorkflowInvocationReservation): void => {
    const visited = new Set<string>();
    let runId = reservation.parentRunId;
    while (runId !== reservation.rootRunId) {
      if (visited.has(runId)) {
        invalid(`Portable workflow invocation ${reservation.id} has cyclic parent ancestry.`);
      }
      visited.add(runId);
      const parent =
        reservationsByChildRunId.get(runId) ??
        invalid(`Portable workflow invocation ${reservation.id} has an orphaned parent run.`);
      if (parent.rootRunId !== reservation.rootRunId) {
        invalid(`Portable workflow invocation ${reservation.id} escapes its sealed root ancestry.`);
      }
      runId = parent.parentRunId;
    }
  };

  for (const reservation of reservationsById.values()) {
    if (!rootsById.has(reservation.rootRunId) || !runsById.has(reservation.rootRunId)) {
      invalid(`Portable workflow invocation ${reservation.id} has no exact root pack and run.`);
    }
    validateRootAncestry(reservation);
    validateParentStep(reservation);
    if (!reservation.childRunId) continue;
    const childRow =
      runsById.get(reservation.childRunId) ??
      invalid(`Portable workflow invocation ${reservation.id} has no persisted child run.`);
    if (!("resolved_action_executions_json" in childRow)) {
      const resolution = JSON.parse(reservation.childResolutionJson) as {
        resolvedActions: unknown;
      };
      childRow.resolved_action_executions_json = canonicalWorkflowJson(resolution.resolvedActions);
    }
    if (!("trigger_provenance_json" in childRow)) {
      childRow.trigger_provenance_json = canonicalWorkflowJson(
        workflowInvocationChildProvenance(reservation),
      );
    }
    const child = (() => {
      try {
        return validateWorkflowInvocationChildRunRow(reservation, childRow);
      } catch (error) {
        return invalid(
          `Portable workflow invocation ${reservation.id} has an invalid child run.`,
          error,
        );
      }
    })();
    if (reservation.status === "succeeded" || reservation.status === "failed") {
      const expectedResult = canonicalWorkflowJson({
        status: child.status,
        outputs: child.outputs,
      });
      if (
        child.status !== reservation.status ||
        !child.completedAt ||
        reservation.resultJson !== expectedResult
      ) {
        invalid(`Portable workflow invocation ${reservation.id} has inconsistent terminal state.`);
      }
    }
  }

  for (const run of runs) {
    if (!("resolved_action_executions_json" in run)) {
      run.resolved_action_executions_json = "{}";
    }
    if (!("trigger_provenance_json" in run)) {
      run.trigger_provenance_json = null;
    }
    if (typeof run.trigger_provenance_json !== "string") continue;
    const provenance = parsePortableJson(
      run.trigger_provenance_json,
      `workflow run ${String(run.id)} trigger provenance`,
    );
    if (!isRecord(provenance) || provenance.kind !== "workflow_invocation") continue;
    const reservation =
      typeof provenance.reservationId === "string"
        ? reservationsById.get(provenance.reservationId)
        : undefined;
    if (!reservation || reservation.childRunId !== run.id) {
      invalid(`Portable workflow invocation child run ${String(run.id)} is orphaned.`);
    }
  }

  const recoveryIds = new Set<string>();
  const recoveryKeys = new Set<string>();
  for (const event of recoveryEvents) {
    const id = typeof event.id === "string" ? event.id : "";
    const key = typeof event.idempotency_key === "string" ? event.idempotency_key : "";
    const requestDigest = typeof event.request_digest === "string" ? event.request_digest : "";
    if (!id || !key || !requestDigest || recoveryIds.has(id) || recoveryKeys.has(key)) {
      invalid("Portable workflow recovery event identity is invalid or duplicated.");
    }
    recoveryIds.add(id);
    recoveryKeys.add(key);
    const attempt = attemptsById.get(String(event.attempt_id));
    if (
      !attempt ||
      !runsById.has(String(event.run_id)) ||
      !stepsById.has(`${String(event.run_id)}\0${String(event.step_id)}`) ||
      attempt.run_id !== event.run_id ||
      attempt.step_id !== event.step_id ||
      attempt.attempt !== event.attempt ||
      attempt.effect_id !== event.effect_id ||
      attempt.attempt_fence !== event.expected_attempt_fence
    ) {
      invalid(`Portable workflow recovery event ${id} has invalid attempt lineage.`);
    }
    const actor = parsePortableJson(event.actor_json, "workflow recovery actor");
    if (
      !isRecord(actor) ||
      typeof actor.kind !== "string" ||
      !actor.kind ||
      typeof actor.id !== "string" ||
      !actor.id ||
      canonicalWorkflowJson(actor) !== event.actor_json
    ) {
      invalid(`Portable workflow recovery event ${id} has invalid actor bytes.`);
    }
    const hasReceipt = typeof event.receipt_json === "string";
    if (hasReceipt !== (typeof event.receipt_digest === "string")) {
      invalid(`Portable workflow recovery event ${id} has a partial receipt.`);
    }
    if (hasReceipt) {
      const receipt = parsePortableJson(event.receipt_json, "workflow recovery receipt");
      if (
        canonicalWorkflowJson(receipt) !== event.receipt_json ||
        portableWorkflowDigest(receipt) !== event.receipt_digest
      ) {
        invalid(`Portable workflow recovery event ${id} has invalid receipt bytes or digest.`);
      }
    }
  }
}

function validatePortableWorkflowBranchJoins(tables: Record<string, unknown>) {
  const runs = (tables.workflow_execution_runs ?? []) as BackupRow[];
  const steps = (tables.workflow_execution_steps ?? []) as BackupRow[];
  const completionOrders = (tables.workflow_step_completion_orders ?? []) as BackupRow[];
  const branchRows = (tables.workflow_branch_selections ?? []) as BackupRow[];
  const joinRows = (tables.workflow_branch_join_decisions ?? []) as BackupRow[];
  if (!completionOrders.length && !branchRows.length && !joinRows.length) return;

  const invalid = (message: string): never => {
    throw httpError(400, message);
  };
  const text = (row: BackupRow, field: string): string => {
    const value = row[field];
    return typeof value === "string" && value.length > 0
      ? value
      : invalid(`Portable workflow branch/join ${field} is invalid.`);
  };
  const integer = (row: BackupRow, field: string, minimum = 0): number => {
    const value = row[field];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
      ? value
      : invalid(`Portable workflow branch/join ${field} is invalid.`);
  };
  const timestamp = (value: unknown, label: string): string => {
    if (
      typeof value !== "string" ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString() !== value
    ) {
      invalid(`Portable workflow branch/join ${label} is not a canonical timestamp.`);
    }
    return value as string;
  };
  const json = (value: unknown, label: string): unknown => {
    const scalar = isBackupScalar(value)
      ? value
      : invalid(`Portable workflow branch/join ${label} is not scalar JSON.`);
    const parsed = parsePortableJson(scalar, `workflow branch/join ${label}`);
    if (typeof value !== "string" || canonicalWorkflowJson(parsed) !== value) {
      invalid(`Portable workflow branch/join ${label} is not canonical JSON.`);
    }
    return parsed;
  };
  const exactKeys = (
    value: Record<string, unknown>,
    expected: readonly string[],
    label: string,
  ) => {
    if (
      canonicalWorkflowJson(Object.keys(value).sort()) !==
      canonicalWorkflowJson([...expected].sort())
    ) {
      invalid(`Portable workflow branch/join ${label} has an incompatible shape.`);
    }
  };
  const stringArray = (value: unknown, label: string): string[] => {
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string" && item.length > 0) ||
      new Set(value).size !== value.length
    ) {
      invalid(`Portable workflow branch/join ${label} must contain unique identifiers.`);
    }
    return value as string[];
  };
  const keyed = (rows: BackupRow[], keyFor: (row: BackupRow) => string, label: string) => {
    const result = new Map<string, BackupRow>();
    for (const row of rows) {
      const key = keyFor(row);
      if (result.has(key))
        invalid(`Portable workflow branch/join ${label} identity is duplicated.`);
      result.set(key, row);
    }
    return result;
  };

  const runsById = keyed(runs, (row) => String(row.id), "run");
  const stepsById = keyed(steps, (row) => `${String(row.run_id)}\0${String(row.step_id)}`, "step");
  const ordersByStep = keyed(
    completionOrders,
    (row) => `${String(row.run_id)}\0${String(row.step_id)}`,
    "completion order",
  );
  const orderKeys = new Set<string>();
  for (const row of completionOrders) {
    const runId = text(row, "run_id");
    const stepId = text(row, "step_id");
    const order = integer(row, "completion_order", 1);
    const orderKey = `${runId}\0${order}`;
    if (orderKeys.has(orderKey)) {
      invalid(
        `Portable workflow branch/join completion order ${order} is duplicated for ${runId}.`,
      );
    }
    orderKeys.add(orderKey);
    if (!runsById.has(runId)) {
      invalid(`Portable workflow branch/join completion order has no run ${runId}.`);
    }
    const step =
      stepsById.get(`${runId}\0${stepId}`) ??
      invalid(`Portable workflow branch/join completion order has no step ${runId}/${stepId}.`);
    const completedAt = timestamp(row.completed_at, "completion timestamp");
    if (
      step.status !== "succeeded" ||
      (step.completed_at !== completedAt &&
        !(step.completed_at === null && step.updated_at === completedAt))
    ) {
      invalid(`Portable workflow branch/join completion order disagrees with ${runId}/${stepId}.`);
    }
  }

  type RunContext = {
    row: BackupRow;
    executable: WorkflowExecutableDocumentV4;
  };
  const contexts = new Map<string, RunContext>();
  const contextFor = (runId: string): RunContext => {
    const cached = contexts.get(runId);
    if (cached) return cached;
    const row =
      runsById.get(runId) ?? invalid(`Portable workflow branch/join decision has no run ${runId}.`);
    const source = text(row, "version_snapshot_json");
    const snapshot = json(source, `run ${runId} snapshot`);
    const parsed = workflowAuthoredExecutableDocumentSchema.safeParse(
      isRecord(snapshot) ? snapshot.executable : undefined,
    );
    if (isRecord(snapshot)) {
      exactKeys(
        snapshot,
        [
          "workflowId",
          "version",
          "digest",
          "sourceDraftRevision",
          "executableSnapshot",
          "executable",
        ],
        `run ${runId} snapshot`,
      );
    }
    if (
      !isRecord(snapshot) ||
      !parsed.success ||
      !isWorkflowSchemaV4Marker(parsed.data) ||
      validateWorkflowBranchJoinContract(parsed.data as WorkflowExecutableDocumentV4).length > 0 ||
      typeof snapshot.workflowId !== "string" ||
      !Number.isSafeInteger(snapshot.version) ||
      !Number.isSafeInteger(snapshot.sourceDraftRevision) ||
      Number(snapshot.sourceDraftRevision) < 0 ||
      typeof snapshot.digest !== "string" ||
      typeof snapshot.executableSnapshot !== "string" ||
      snapshot.workflowId !== row.workflow_id ||
      snapshot.version !== row.workflow_version ||
      snapshot.digest !== row.workflow_digest ||
      snapshot.executableSnapshot !== canonicalWorkflowJson(parsed.data) ||
      workflowExecutableDigest(
        parsed.data as unknown as Parameters<typeof workflowExecutableDigest>[0],
      ) !== snapshot.digest
    ) {
      invalid(`Portable workflow branch/join run ${runId} has an invalid pinned snapshot.`);
    }
    const context = { row, executable: parsed.data as WorkflowExecutableDocumentV4 };
    contexts.set(runId, context);
    return context;
  };
  const stepFor = (runId: string, stepId: string, expectedKind?: string) => {
    const row =
      stepsById.get(`${runId}\0${stepId}`) ??
      invalid(`Portable workflow branch/join decision has no step ${runId}/${stepId}.`);
    const definition =
      contextFor(runId).executable.steps.find((step) => step.id === stepId) ??
      invalid(`Portable workflow branch/join step ${runId}/${stepId} is absent from its snapshot.`);
    if (expectedKind !== undefined && definition.kind !== expectedKind) {
      invalid(`Portable workflow branch/join step ${runId}/${stepId} disagrees with its snapshot.`);
    }
    if (row.kind !== definition.kind) {
      invalid(`Portable workflow branch/join step ${runId}/${stepId} has an invalid kind.`);
    }
    return { row, definition };
  };
  const decisionPayload = (row: BackupRow, label: string): Record<string, unknown> => {
    const value = json(row.decision_json, `${label} decision`);
    const recordValue = isRecord(value)
      ? value
      : invalid(`Portable workflow branch/join ${label} decision is invalid.`);
    if (workflowBranchJoinCanonicalDigest(recordValue) !== row.decision_digest) {
      invalid(`Portable workflow branch/join ${label} decision digest is invalid.`);
    }
    if (row.imported_inert !== 0 && row.imported_inert !== 1) {
      invalid(`Portable workflow branch/join ${label} imported-inert marker is invalid.`);
    }
    return recordValue;
  };

  const branchPayloads = new Map<string, { row: BackupRow; value: Record<string, unknown> }>();
  for (const row of branchRows) {
    const runId = text(row, "run_id");
    const stepId = text(row, "branch_step_id");
    const key = `${runId}\0${stepId}`;
    if (branchPayloads.has(key)) invalid("Portable workflow branch selection is duplicated.");
    const { row: step, definition } = stepFor(runId, stepId, "branch");
    const branchDefinition = definition as Extract<WorkflowExecutableStepV4, { kind: "branch" }>;
    const value = decisionPayload(row, `branch ${runId}/${stepId}`);
    if (
      value.runId !== runId ||
      value.branchStepId !== stepId ||
      value.state !== row.decision_kind
    ) {
      invalid(`Portable workflow branch ${runId}/${stepId} identity is invalid.`);
    }
    if (value.state === "selected") {
      exactKeys(
        value,
        [
          "state",
          "runId",
          "branchStepId",
          "outcomeId",
          "sourceValue",
          "sourceValueDigest",
          "selectionFence",
          "selectedAt",
        ],
        "branch selection",
      );
      if (
        typeof value.outcomeId !== "string" ||
        value.outcomeId.length === 0 ||
        !branchDefinition.outcomes.some((outcome) => outcome.id === value.outcomeId) ||
        typeof value.selectionFence !== "string" ||
        value.selectionFence.length === 0 ||
        typeof value.sourceValueDigest !== "string" ||
        !(
          value.sourceValue === null ||
          typeof value.sourceValue === "string" ||
          typeof value.sourceValue === "boolean" ||
          (typeof value.sourceValue === "number" && Number.isFinite(value.sourceValue))
        ) ||
        workflowBranchJoinCanonicalDigest(value.sourceValue) !== value.sourceValueDigest ||
        row.selection_fence !== value.selectionFence ||
        row.cancellation_fence !== null ||
        row.outcome_id !== value.outcomeId ||
        row.source_value_json !== canonicalWorkflowJson(value.sourceValue) ||
        row.source_value_digest !== value.sourceValueDigest ||
        row.created_at !== value.selectedAt ||
        step.status !== "succeeded"
      ) {
        invalid(`Portable workflow branch ${runId}/${stepId} selection is inconsistent.`);
      }
      const sourceValue = (() => {
        if (branchDefinition.source.kind === "workflow_input") {
          const inputs = json(contextFor(runId).row.inputs_json, `run ${runId} inputs`);
          if (
            !isRecord(inputs) ||
            !Object.prototype.hasOwnProperty.call(inputs, branchDefinition.source.inputId)
          ) {
            return invalid(
              `Portable workflow branch ${runId}/${stepId} has no authoritative input source.`,
            );
          }
          return inputs[branchDefinition.source.inputId];
        }
        const source =
          stepsById.get(`${runId}\0${branchDefinition.source.stepId}`) ??
          invalid(
            `Portable workflow branch ${runId}/${stepId} has no authoritative producer step.`,
          );
        const outputs = json(
          source.outputs_json,
          `step ${runId}/${branchDefinition.source.stepId} outputs`,
        );
        if (
          source.status !== "succeeded" ||
          !isRecord(outputs) ||
          !Object.prototype.hasOwnProperty.call(outputs, branchDefinition.source.outputId)
        ) {
          return invalid(
            `Portable workflow branch ${runId}/${stepId} has no authoritative producer output.`,
          );
        }
        return outputs[branchDefinition.source.outputId];
      })();
      if (
        !(
          sourceValue === null ||
          typeof sourceValue === "string" ||
          typeof sourceValue === "boolean" ||
          (typeof sourceValue === "number" && Number.isFinite(sourceValue))
        ) ||
        canonicalWorkflowJson(sourceValue) !== canonicalWorkflowJson(value.sourceValue)
      ) {
        invalid(`Portable workflow branch ${runId}/${stepId} source audit is inconsistent.`);
      }
      const recomputed = selectWorkflowBranchOutcome(
        branchDefinition,
        sourceValue as WorkflowBranchScalar,
      );
      if (recomputed.state !== "selected" || recomputed.outcomeId !== value.outcomeId) {
        invalid(`Portable workflow branch ${runId}/${stepId} outcome audit is inconsistent.`);
      }
      timestamp(value.selectedAt, "branch selection timestamp");
    } else if (value.state === "cancelled") {
      exactKeys(
        value,
        ["state", "runId", "branchStepId", "cancellationFence", "cancelledAt"],
        "branch cancellation",
      );
      if (
        typeof value.cancellationFence !== "string" ||
        value.cancellationFence.length === 0 ||
        row.selection_fence !== null ||
        row.cancellation_fence !== value.cancellationFence ||
        row.outcome_id !== null ||
        row.source_value_json !== null ||
        row.source_value_digest !== null ||
        row.created_at !== value.cancelledAt ||
        contextFor(runId).row.status !== "cancelled"
      ) {
        invalid(`Portable workflow branch ${runId}/${stepId} cancellation is inconsistent.`);
      }
      timestamp(value.cancelledAt, "branch cancellation timestamp");
    } else {
      invalid(`Portable workflow branch ${runId}/${stepId} state is invalid.`);
    }
    branchPayloads.set(key, { row, value });
  }

  const joinPayloads = new Map<string, { row: BackupRow; value: Record<string, unknown> }>();
  for (const row of joinRows) {
    const runId = text(row, "run_id");
    const stepId = text(row, "join_step_id");
    const key = `${runId}\0${stepId}`;
    if (joinPayloads.has(key)) invalid("Portable workflow branch/join decision is duplicated.");
    const { definition } = stepFor(runId, stepId);
    if (definition.kind === "branch" || definition.dependencyJoin.kind === "all") {
      invalid(`Portable workflow join ${runId}/${stepId} does not name an ANY/SELECTED join.`);
    }
    const value = decisionPayload(row, `join ${runId}/${stepId}`);
    if (value.runId !== runId || value.joinStepId !== stepId) {
      invalid(`Portable workflow join ${runId}/${stepId} identity is invalid.`);
    }
    joinPayloads.set(key, { row, value });
  }

  const candidateStatus = (row: BackupRow | undefined): WorkflowJoinCandidateStatus => {
    if (!row) return "unknown_completion";
    if (row.status === "succeeded") return "succeeded";
    if (row.status === "failed") return "failed";
    if (row.status === "skipped") return "skipped";
    if (row.status === "cancelled") return "cancelled";
    if (row.status === "needs_attention") return "unknown_completion";
    return "pending";
  };
  const expectedBindingIds = (
    executable: WorkflowExecutableDocumentV4,
    predecessorIds: readonly string[],
    joinStepId: string,
  ) =>
    executable.dataBindings
      .filter(
        (binding) =>
          binding.source.kind === "step_output" &&
          predecessorIds.includes(binding.source.stepId) &&
          binding.target.kind === "step_input" &&
          binding.target.stepId === joinStepId,
      )
      .map((binding) => binding.id);

  for (const { row, value } of joinPayloads.values()) {
    const runId = text(row, "run_id");
    const stepId = text(row, "join_step_id");
    const context = contextFor(runId);
    const definition =
      context.executable.steps.find((step) => step.id === stepId) ??
      invalid(`Portable workflow join ${runId}/${stepId} is absent from its snapshot.`);
    if (value.state === "cancelled") {
      exactKeys(
        value,
        ["state", "runId", "joinStepId", "cancellationFence", "cancelledAt"],
        "join cancellation",
      );
      if (
        row.decision_kind !== "cancelled" ||
        typeof value.cancellationFence !== "string" ||
        value.cancellationFence.length === 0 ||
        row.selection_fence !== null ||
        row.cancellation_fence !== value.cancellationFence ||
        row.winner_step_id !== null ||
        row.durable_order !== null ||
        row.selected_outcome_id !== null ||
        row.selector_step_id !== null ||
        row.selector_snapshot_json !== null ||
        row.selected_routes_json !== null ||
        row.selected_predecessor_ids_json !== null ||
        row.selected_binding_ids_json !== "[]" ||
        row.declared_predecessor_ids_json !== "[]" ||
        row.predecessor_snapshot_json !== "[]" ||
        row.created_at !== value.cancelledAt ||
        context.row.status !== "cancelled"
      ) {
        invalid(`Portable workflow join ${runId}/${stepId} cancellation is inconsistent.`);
      }
      timestamp(value.cancelledAt, "join cancellation timestamp");
      continue;
    }
    const selection =
      value.state === "selected" && isRecord(value.selection)
        ? value.selection
        : invalid(`Portable workflow join ${runId}/${stepId} state is invalid.`);
    const joinKind = selection.joinKind;
    if (joinKind !== "any" && joinKind !== "selected") {
      invalid(`Portable workflow join ${runId}/${stepId} kind is invalid.`);
    }
    exactKeys(
      value,
      joinKind === "any"
        ? [
            "state",
            "runId",
            "joinStepId",
            "selection",
            "declaredPredecessorStepIds",
            "predecessorSnapshot",
          ]
        : [
            "state",
            "runId",
            "joinStepId",
            "selection",
            "selectorSnapshot",
            "selectedRoutes",
            "declaredPredecessorStepIds",
            "predecessorSnapshot",
          ],
      "join selection",
    );
    const declared = stringArray(value.declaredPredecessorStepIds, "declared predecessors");
    const expectedDeclared = definition.dependsOn.map((edge) => edge.stepId);
    if (canonicalWorkflowJson(declared) !== canonicalWorkflowJson(expectedDeclared)) {
      invalid(`Portable workflow join ${runId}/${stepId} predecessor identity is invalid.`);
    }
    const predecessorValues = Array.isArray(value.predecessorSnapshot)
      ? value.predecessorSnapshot
      : invalid(`Portable workflow join ${runId}/${stepId} predecessor snapshot is invalid.`);
    const predecessors = predecessorValues.map((candidate) => {
      const item = isRecord(candidate)
        ? candidate
        : invalid("Portable workflow branch/join predecessor is invalid.");
      exactKeys(
        item,
        item.durableOrder === undefined
          ? ["stepId", "status", "selectedBindingIds"]
          : ["stepId", "status", "durableOrder", "selectedBindingIds"],
        "predecessor snapshot",
      );
      if (
        typeof item.stepId !== "string" ||
        !["pending", "succeeded", "failed", "skipped", "cancelled", "unknown_completion"].includes(
          String(item.status),
        )
      ) {
        invalid(`Portable workflow join ${runId}/${stepId} predecessor status is invalid.`);
      }
      stringArray(item.selectedBindingIds, "predecessor bindings");
      if (
        canonicalWorkflowJson(item.selectedBindingIds) !==
        canonicalWorkflowJson(expectedBindingIds(context.executable, [String(item.stepId)], stepId))
      ) {
        invalid(`Portable workflow join ${runId}/${stepId} predecessor bindings are invalid.`);
      }
      return item;
    });
    if (
      canonicalWorkflowJson(predecessors.map((item) => item.stepId)) !==
      canonicalWorkflowJson(declared)
    ) {
      invalid(`Portable workflow join ${runId}/${stepId} predecessor snapshot is incomplete.`);
    }
    const selectedBindingIds = stringArray(selection.selectedBindingIds, "selected bindings");
    if (
      selection.joinStepId !== stepId ||
      typeof selection.selectionFence !== "string" ||
      selection.selectionFence.length === 0 ||
      row.selection_fence !== selection.selectionFence ||
      row.cancellation_fence !== null ||
      row.selected_binding_ids_json !== canonicalWorkflowJson(selectedBindingIds) ||
      row.declared_predecessor_ids_json !== canonicalWorkflowJson(declared) ||
      row.predecessor_snapshot_json !== canonicalWorkflowJson(predecessors) ||
      row.created_at !== selection.selectedAt
    ) {
      invalid(`Portable workflow join ${runId}/${stepId} audit columns are inconsistent.`);
    }
    timestamp(selection.selectedAt, "join selection timestamp");

    for (const predecessor of predecessors) {
      const source =
        stepsById.get(`${runId}\0${String(predecessor.stepId)}`) ??
        invalid(`Portable workflow join ${runId}/${stepId} has a missing predecessor step.`);
      if (predecessor.status === "succeeded") {
        const order = ordersByStep.get(`${runId}\0${String(predecessor.stepId)}`);
        if (
          source.status !== "succeeded" ||
          !order ||
          predecessor.durableOrder !== order.completion_order
        ) {
          invalid(`Portable workflow join ${runId}/${stepId} predecessor order is inconsistent.`);
        }
      } else if (
        row.imported_inert === 0 &&
        definition.dependsOn.find((edge) => edge.stepId === predecessor.stepId)?.availability
          .kind === "always" &&
        predecessor.status !== candidateStatus(source)
      ) {
        invalid(`Portable workflow join ${runId}/${stepId} predecessor status is inconsistent.`);
      }
    }

    if (joinKind === "any") {
      exactKeys(
        selection,
        [
          "joinStepId",
          "joinKind",
          "winnerStepId",
          "durableOrder",
          "selectedBindingIds",
          "selectionFence",
          "selectedAt",
        ],
        "ANY selection",
      );
      const winner = predecessors.find((item) => item.stepId === selection.winnerStepId);
      const successful = predecessors.filter((item) => item.status === "succeeded");
      const earliest = successful.reduce<Record<string, unknown> | undefined>(
        (current, item) =>
          !current || Number(item.durableOrder) < Number(current.durableOrder) ? item : current,
        undefined,
      );
      if (
        definition.dependencyJoin.kind !== "any" ||
        row.decision_kind !== "any" ||
        typeof selection.winnerStepId !== "string" ||
        !winner ||
        winner.status !== "succeeded" ||
        !earliest ||
        earliest.stepId !== selection.winnerStepId ||
        selection.durableOrder !== winner.durableOrder ||
        row.winner_step_id !== selection.winnerStepId ||
        row.durable_order !== selection.durableOrder ||
        row.selected_outcome_id !== null ||
        row.selector_step_id !== null ||
        row.selector_snapshot_json !== null ||
        row.selected_routes_json !== null ||
        row.selected_predecessor_ids_json !== null ||
        canonicalWorkflowJson(selectedBindingIds) !==
          canonicalWorkflowJson(
            expectedBindingIds(context.executable, [selection.winnerStepId], stepId),
          )
      ) {
        invalid(`Portable workflow ANY join ${runId}/${stepId} selection is inconsistent.`);
      }
      continue;
    }

    exactKeys(
      selection,
      [
        "joinStepId",
        "joinKind",
        "selectedOutcomeId",
        "selectedPredecessorStepIds",
        "selectedBindingIds",
        "selectionFence",
        "selectedAt",
      ],
      "SELECTED selection",
    );
    if (definition.dependencyJoin.kind !== "selected" || row.decision_kind !== "selected") {
      invalid(`Portable workflow SELECTED join ${runId}/${stepId} shape is invalid.`);
    }
    const selectedJoin =
      definition.dependencyJoin.kind === "selected"
        ? definition.dependencyJoin
        : invalid(`Portable workflow SELECTED join ${runId}/${stepId} contract is invalid.`);
    const selectorSnapshot = isRecord(value.selectorSnapshot)
      ? value.selectorSnapshot
      : invalid(`Portable workflow SELECTED join ${runId}/${stepId} selector is invalid.`);
    const selectedRoutes = Array.isArray(value.selectedRoutes)
      ? value.selectedRoutes
      : invalid(`Portable workflow SELECTED join ${runId}/${stepId} routes are invalid.`);
    const selectedPredecessors = stringArray(
      selection.selectedPredecessorStepIds,
      "selected predecessors",
    );
    const route = selectedJoin.routes.find(
      (candidate) => candidate.outcomeId === selection.selectedOutcomeId,
    );
    const selectorStepId = selectedJoin.selector.stepId;
    const selectorKind = selectedJoin.selector.kind;
    const selectorOutcome =
      selectorKind === "branch_outcome"
        ? branchPayloads.get(`${runId}\0${selectorStepId}`)?.value.outcomeId
        : ((tables.workflow_execution_decisions ?? []) as BackupRow[]).find(
            (candidate) =>
              candidate.run_id === runId &&
              candidate.step_id === selectorStepId &&
              candidate.status === "resolved",
          )?.selected_outcome_id;
    const selectorExecution = stepsById.get(`${runId}\0${selectorStepId}`);
    if (
      typeof selection.selectedOutcomeId !== "string" ||
      !route ||
      canonicalWorkflowJson(selectedPredecessors) !==
        canonicalWorkflowJson(route.predecessorStepIds) ||
      selectorSnapshot.stepId !== selectorStepId ||
      selectorSnapshot.status !== "succeeded" ||
      selectorSnapshot.outcomeId !== selection.selectedOutcomeId ||
      selectorOutcome !== selection.selectedOutcomeId ||
      selectorExecution?.status !== "succeeded" ||
      canonicalWorkflowJson(selectedRoutes) !== canonicalWorkflowJson(selectedJoin.routes) ||
      row.winner_step_id !== null ||
      row.durable_order !== null ||
      row.selected_outcome_id !== selection.selectedOutcomeId ||
      row.selector_step_id !== selectorStepId ||
      row.selector_snapshot_json !== canonicalWorkflowJson(selectorSnapshot) ||
      row.selected_routes_json !== canonicalWorkflowJson(selectedRoutes) ||
      row.selected_predecessor_ids_json !== canonicalWorkflowJson(selectedPredecessors) ||
      selectedPredecessors.some(
        (id) => predecessors.find((item) => item.stepId === id)?.status !== "succeeded",
      ) ||
      canonicalWorkflowJson(selectedBindingIds) !==
        canonicalWorkflowJson(expectedBindingIds(context.executable, selectedPredecessors, stepId))
    ) {
      invalid(`Portable workflow SELECTED join ${runId}/${stepId} selection is inconsistent.`);
    }
  }
}

function validatePortableWorkflowControls(tables: Record<string, unknown>) {
  const repeats = (tables.workflow_execution_repeats ?? []) as BackupRow[];
  const results = (tables.workflow_execution_repeat_results ?? []) as BackupRow[];
  const waits = (tables.workflow_execution_external_waits ?? []) as BackupRow[];
  const runs = (tables.workflow_execution_runs ?? []) as BackupRow[];
  const steps = (tables.workflow_execution_steps ?? []) as BackupRow[];
  const rootPacks = (tables.workflow_invocation_root_packs ?? []) as BackupRow[];
  const invocations = (tables.workflow_invocations ?? []) as BackupRow[];
  const runsById = new Map(runs.map((row) => [String(row.id), row]));
  const stepsById = new Map(
    steps.map((row) => [`${String(row.run_id)}\0${String(row.step_id)}`, row]),
  );
  const rootPacksById = new Map(rootPacks.map((row) => [String(row.root_run_id), row]));
  const invocationsById = new Map(invocations.map((row) => [String(row.id), row]));
  const repeatsById = new Map<string, BackupRow>();
  const repeatStepIds = new Set<string>();
  const waitIds = new Set<string>();
  const waitStepIds = new Set<string>();

  const invalid = (message: string): never => {
    throw httpError(400, message);
  };
  const text = (row: BackupRow, field: string): string => {
    const value = row[field];
    return typeof value === "string" && value.length > 0
      ? value
      : invalid(`Portable workflow control ${field} is invalid.`);
  };
  const integer = (row: BackupRow, field: string, minimum = 0): number => {
    const value = row[field];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
      ? value
      : invalid(`Portable workflow control ${field} is invalid.`);
  };
  const json = (row: BackupRow, field: string): unknown => {
    const source = text(row, field);
    const value = parsePortableJson(source, `workflow control ${field}`);
    if (canonicalWorkflowJson(value) !== source) {
      invalid(`Portable workflow control ${field} is not canonical JSON.`);
    }
    return value;
  };
  const timestamp = (row: BackupRow, field: string, nullable = false): string | null => {
    const value = row[field];
    if (nullable && value === null) return null;
    if (
      typeof value !== "string" ||
      !value ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString() !== value
    ) {
      invalid(`Portable workflow control ${field} is not a canonical timestamp.`);
    }
    return value as string;
  };
  const stableControlId = (
    kind: "repeat" | "wait",
    rootRunId: string,
    runId: string,
    stepId: string,
  ) =>
    `workflow-${kind}-${createHash("sha256")
      .update(canonicalWorkflowJson({ rootRunId, runId, stepId }))
      .digest("hex")
      .slice(0, 16)}`;
  const validateResumeState = (row: BackupRow) => {
    const state = text(row, "resume_state");
    if (
      (state === "eligible" && row.interrupted_at !== null) ||
      (state === "imported_interrupted" && timestamp(row, "interrupted_at", true) === null) ||
      !["eligible", "imported_interrupted"].includes(state)
    ) {
      invalid("Portable workflow control resume state is invalid.");
    }
  };
  const validateLineage = (row: BackupRow, expectedKind: "repeat" | "external_wait") => {
    const rootRunId = text(row, "root_run_id");
    const runId = text(row, "run_id");
    const stepId = text(row, "step_id");
    const step = stepsById.get(`${runId}\0${stepId}`);
    if (!runsById.has(rootRunId) || !runsById.has(runId) || !step || step.kind !== expectedKind) {
      invalid(`Portable workflow ${expectedKind} controller has invalid run or step lineage.`);
    }
    return { rootRunId, runId, stepId };
  };

  for (const row of repeats) {
    const { rootRunId, runId, stepId } = validateLineage(row, "repeat");
    const id = text(row, "id");
    const stepKey = `${runId}\0${stepId}`;
    if (
      repeatsById.has(id) ||
      repeatStepIds.has(stepKey) ||
      id !== stableControlId("repeat", rootRunId, runId, stepId)
    ) {
      invalid(`Portable workflow repeat ${id} has invalid or duplicated identity.`);
    }
    repeatsById.set(id, row);
    repeatStepIds.add(stepKey);
    const pack = rootPacksById.get(rootRunId);
    if (
      !pack ||
      pack.closure_digest !== row.root_closure_digest ||
      pack.resolution_digest !== row.root_resolution_digest
    ) {
      invalid(`Portable workflow repeat ${id} has no exact root pack.`);
    }
    const target = json(row, "target_json");
    const stepInputs = json(row, "step_inputs_json");
    const inputBindings = json(row, "input_bindings_json");
    const outputBindings = json(row, "output_bindings_json");
    const predicateValue = json(row, "predicate_value_json");
    if (row.step_inputs_digest !== workflowCanonicalDigest(stepInputs)) {
      invalid(`Portable workflow repeat ${id} has invalid step input bytes or digest.`);
    }
    const maxIterations = integer(row, "max_iterations", 1);
    const started = integer(row, "started_iterations");
    const completed = integer(row, "completed_iterations");
    if (completed > started || started > maxIterations) {
      invalid(`Portable workflow repeat ${id} has invalid iteration counters.`);
    }
    const activeInvocationId = row.active_invocation_id;
    if (
      (activeInvocationId === null && started !== completed) ||
      (typeof activeInvocationId === "string" && started !== completed + 1) ||
      (activeInvocationId !== null && typeof activeInvocationId !== "string")
    ) {
      invalid(`Portable workflow repeat ${id} has invalid active invocation state.`);
    }
    const status = text(row, "status");
    if (
      ![
        "running",
        "succeeded",
        "failed",
        "exhausted",
        "timed_out",
        "cancelled",
        "needs_attention",
      ].includes(status) ||
      !["fail", "needs_attention"].includes(text(row, "on_exhausted")) ||
      !["fail", "needs_attention"].includes(text(row, "on_timeout"))
    ) {
      invalid(`Portable workflow repeat ${id} has invalid policy or status.`);
    }
    timestamp(row, "opened_at");
    timestamp(row, "deadline_at");
    timestamp(row, "updated_at");
    timestamp(row, "completed_at", true);
    timestamp(row, "cancelled_at", true);
    validateResumeState(row);
    const immutable = {
      rootRunId,
      runId,
      stepId,
      rootClosureDigest: text(row, "root_closure_digest"),
      rootResolutionDigest: text(row, "root_resolution_digest"),
      target,
      stepInputsDigest: text(row, "step_inputs_digest"),
      stepInputsJson: text(row, "step_inputs_json"),
      inputBindings,
      outputBindings,
      until: { outputId: text(row, "predicate_output_id"), value: predicateValue },
      maxIterations,
      onExhausted: row.on_exhausted,
      onTimeout: row.on_timeout,
      openedAt: row.opened_at,
      deadlineAt: row.deadline_at,
    };
    if (row.controller_digest !== workflowCanonicalDigest(immutable)) {
      invalid(`Portable workflow repeat ${id} has invalid controller bytes or digest.`);
    }
  }

  const resultKeys = new Set<string>();
  const resultInvocationIds = new Set<string>();
  const resultChildRunIds = new Set<string>();
  const resultsByRepeat = new Map<string, BackupRow[]>();
  for (const row of results) {
    const repeatId = text(row, "repeat_id");
    const repeat = repeatsById.get(repeatId);
    const iteration = integer(row, "iteration", 1);
    const invocationId = text(row, "invocation_id");
    const childRunId = text(row, "child_run_id");
    text(row, "child_result_digest");
    const key = `${repeatId}\0${iteration}`;
    if (!repeat) {
      invalid(`Portable workflow repeat result ${repeatId}/${iteration} has no controller.`);
    }
    const repeatRow = repeat as BackupRow;
    if (
      resultKeys.has(key) ||
      resultInvocationIds.has(invocationId) ||
      resultChildRunIds.has(childRunId)
    ) {
      invalid("Portable workflow repeat result has invalid or duplicated identity.");
    }
    resultKeys.add(key);
    resultInvocationIds.add(invocationId);
    resultChildRunIds.add(childRunId);
    const invocation = invocationsById.get(invocationId);
    if (!invocation) {
      invalid(`Portable workflow repeat result ${repeatId}/${iteration} has no invocation.`);
    }
    const invocationRow = invocation as BackupRow;
    if (
      invocationRow.root_run_id !== repeatRow.root_run_id ||
      invocationRow.parent_run_id !== repeatRow.run_id ||
      invocationRow.parent_step_id !== repeatRow.step_id ||
      invocationRow.invocation_index !== iteration ||
      invocationRow.child_run_id !== childRunId
    ) {
      invalid(`Portable workflow repeat result ${repeatId}/${iteration} has invalid lineage.`);
    }
    const outcome = text(row, "outcome");
    const invocationResult =
      typeof invocationRow.result_json === "string"
        ? parsePortableJson(invocationRow.result_json, `workflow invocation ${invocationId} result`)
        : undefined;
    const invocationOutputs =
      isRecord(invocationResult) && isRecord(invocationResult.outputs)
        ? invocationResult.outputs
        : undefined;
    if (outcome === "continue" || outcome === "matched") {
      const predicateValue = json(row, "predicate_value_json");
      const outputBindings = json(repeatRow, "output_bindings_json");
      if (!Array.isArray(outputBindings)) {
        invalid(`Portable workflow repeat ${repeatId} has invalid output bindings.`);
      }
      const bindingRows = outputBindings as unknown[];
      const mappedOutputs: Record<string, unknown> = {};
      for (const binding of bindingRows) {
        const workflowOutputId = isRecord(binding) ? binding.workflowOutputId : undefined;
        const stepOutputId = isRecord(binding) ? binding.stepOutputId : undefined;
        if (
          typeof workflowOutputId !== "string" ||
          !workflowOutputId ||
          typeof stepOutputId !== "string" ||
          !stepOutputId ||
          !invocationOutputs ||
          !Object.hasOwn(invocationOutputs, workflowOutputId) ||
          Object.hasOwn(mappedOutputs, stepOutputId)
        ) {
          invalid(
            `Portable workflow repeat result ${repeatId}/${iteration} has invalid output proof.`,
          );
        }
        mappedOutputs[stepOutputId as string] = (invocationOutputs as Record<string, unknown>)[
          workflowOutputId as string
        ];
      }
      const predicateOutputId = text(repeatRow, "predicate_output_id");
      const expectedMatched =
        String(row.predicate_value_json) === String(repeatRow.predicate_value_json);
      if (
        invocationRow.status !== "succeeded" ||
        invocationRow.result_digest !== row.child_result_digest ||
        !isRecord(invocationResult) ||
        invocationResult.status !== "succeeded" ||
        !invocationOutputs ||
        !Object.hasOwn(invocationOutputs, predicateOutputId) ||
        canonicalWorkflowJson(invocationOutputs[predicateOutputId]) !== row.predicate_value_json ||
        row.predicate_value_digest !== workflowCanonicalDigest(predicateValue) ||
        row.predicate_matched !== (expectedMatched ? 1 : 0) ||
        (outcome === "matched") !== expectedMatched ||
        row.mapped_output_digest !== workflowCanonicalDigest(mappedOutputs)
      ) {
        invalid(`Portable workflow repeat result ${repeatId}/${iteration} is inconsistent.`);
      }
    } else {
      if (
        !["failed", "child_cancelled"].includes(outcome) ||
        row.predicate_value_json !== null ||
        row.predicate_value_digest !== null ||
        row.predicate_matched !== null ||
        row.mapped_output_digest !== null ||
        (outcome === "failed" &&
          (invocationRow.status !== "failed" ||
            invocationRow.result_digest !== row.child_result_digest ||
            !isRecord(invocationResult) ||
            invocationResult.status !== "failed")) ||
        (outcome === "child_cancelled" && invocationRow.status !== "cancelled")
      ) {
        invalid(`Portable workflow repeat result ${repeatId}/${iteration} is inconsistent.`);
      }
    }
    timestamp(row, "completed_at");
    const grouped = resultsByRepeat.get(repeatId) ?? [];
    grouped.push(row);
    resultsByRepeat.set(repeatId, grouped);
  }
  for (const [id, repeat] of repeatsById) {
    const completed = Number(repeat.completed_iterations);
    const rows = (resultsByRepeat.get(id) ?? []).sort(
      (left, right) => Number(left.iteration) - Number(right.iteration),
    );
    if (rows.length !== completed || rows.some((row, index) => row.iteration !== index + 1)) {
      invalid(`Portable workflow repeat ${id} has an incomplete result ledger.`);
    }
    const projectionIssue = workflowExecutionRepeatProjectionIssue({
      runId: String(repeat.run_id),
      stepId: String(repeat.step_id),
      status: repeat.status as
        | "running"
        | "succeeded"
        | "failed"
        | "exhausted"
        | "timed_out"
        | "cancelled"
        | "needs_attention",
      startedIterations: Number(repeat.started_iterations),
      completedIterations: completed,
      maxIterations: Number(repeat.max_iterations),
      iterations: rows.map((row) => ({
        iteration: Number(row.iteration),
        invocationId: String(row.invocation_id),
        childRunId: String(row.child_run_id),
        childResultDigest: String(row.child_result_digest),
        stop:
          row.outcome === "continue" || row.outcome === "matched"
            ? {
                kind: "evaluated" as const,
                valueJson: String(row.predicate_value_json),
                valueDigest: String(row.predicate_value_digest),
                matched: row.outcome === "matched",
              }
            : {
                kind: "not_evaluated" as const,
                reason:
                  row.outcome === "failed"
                    ? ("child_failed" as const)
                    : ("child_cancelled" as const),
              },
        completedAt: String(row.completed_at),
      })),
      deadlineAt: String(repeat.deadline_at),
    });
    if (projectionIssue) {
      invalid(`Portable workflow repeat ${id} is inconsistent: ${projectionIssue}`);
    }
    const optionalText = (field: string): string | null => {
      const value = repeat[field];
      if (value === null) return null;
      return typeof value === "string" && value.length > 0
        ? value
        : invalid(`Portable workflow repeat ${id} has invalid ${field}.`);
    };
    const status = String(repeat.status);
    const terminalReason = optionalText("terminal_reason");
    const outputDigest = optionalText("output_digest");
    const finalInvocationId = optionalText("final_invocation_id");
    const completedAt = optionalText("completed_at");
    const cancelledAt = optionalText("cancelled_at");
    const activeInvocationId = optionalText("active_invocation_id");
    const updatedAt = String(repeat.updated_at);
    const last = rows.at(-1);
    const lifecycleInvalid = (() => {
      if (status === "running") {
        return Boolean(
          terminalReason || outputDigest || finalInvocationId || completedAt || cancelledAt,
        );
      }
      if (status === "succeeded") {
        return Boolean(
          activeInvocationId ||
          terminalReason ||
          !outputDigest ||
          !finalInvocationId ||
          !completedAt ||
          cancelledAt ||
          last?.outcome !== "matched" ||
          last.invocation_id !== finalInvocationId ||
          last.mapped_output_digest !== outputDigest ||
          last.completed_at !== completedAt ||
          updatedAt !== completedAt,
        );
      }
      if (status === "failed") {
        return Boolean(
          activeInvocationId ||
          !["child_failed", "child_cancelled"].includes(terminalReason ?? "") ||
          outputDigest ||
          finalInvocationId ||
          !completedAt ||
          cancelledAt ||
          (last?.outcome !== "failed" && last?.outcome !== "child_cancelled") ||
          (last?.outcome === "failed" && terminalReason !== "child_failed") ||
          (last?.outcome === "child_cancelled" && terminalReason !== "child_cancelled") ||
          last?.completed_at !== completedAt ||
          updatedAt !== completedAt,
        );
      }
      if (status === "exhausted") {
        return Boolean(
          activeInvocationId ||
          terminalReason !== "repeat_exhausted" ||
          outputDigest ||
          finalInvocationId ||
          !completedAt ||
          cancelledAt ||
          last?.outcome !== "continue" ||
          last.completed_at !== completedAt ||
          updatedAt !== completedAt,
        );
      }
      if (status === "timed_out") {
        return Boolean(
          terminalReason !== "control_timeout" ||
          outputDigest ||
          finalInvocationId ||
          !completedAt ||
          cancelledAt ||
          updatedAt !== completedAt,
        );
      }
      if (status === "cancelled") {
        return Boolean(
          !terminalReason ||
          outputDigest ||
          finalInvocationId ||
          !completedAt ||
          !cancelledAt ||
          completedAt !== cancelledAt ||
          updatedAt !== cancelledAt,
        );
      }
      if (status === "needs_attention") {
        return Boolean(
          !["repeat_exhausted", "control_timeout", "child_unknown_completion"].includes(
            terminalReason ?? "",
          ) ||
          outputDigest ||
          finalInvocationId ||
          completedAt ||
          cancelledAt ||
          (terminalReason === "child_unknown_completion" && !activeInvocationId) ||
          (terminalReason === "repeat_exhausted" &&
            (activeInvocationId ||
              repeat.started_iterations !== repeat.max_iterations ||
              repeat.completed_iterations !== repeat.max_iterations ||
              last?.outcome !== "continue")),
        );
      }
      return true;
    })();
    if (lifecycleInvalid) {
      invalid(`Portable workflow repeat ${id} has lifecycle fields inconsistent with ${status}.`);
    }
    if (typeof repeat.active_invocation_id === "string") {
      const active = invocationsById.get(repeat.active_invocation_id);
      if (
        !active ||
        active.root_run_id !== repeat.root_run_id ||
        active.parent_run_id !== repeat.run_id ||
        active.parent_step_id !== repeat.step_id ||
        active.invocation_index !== repeat.started_iterations
      ) {
        invalid(`Portable workflow repeat ${id} has invalid active invocation lineage.`);
      }
    }
    if (typeof repeat.final_invocation_id === "string") {
      const final = rows.at(-1);
      if (
        !final ||
        final.invocation_id !== repeat.final_invocation_id ||
        final.outcome !== "matched"
      ) {
        invalid(`Portable workflow repeat ${id} has invalid final invocation evidence.`);
      }
    }
  }

  for (const row of waits) {
    const { rootRunId, runId, stepId } = validateLineage(row, "external_wait");
    const id = text(row, "id");
    const stepKey = `${runId}\0${stepId}`;
    if (
      waitIds.has(id) ||
      waitStepIds.has(stepKey) ||
      id !== stableControlId("wait", rootRunId, runId, stepId)
    ) {
      invalid(`Portable workflow external wait ${id} has invalid or duplicated identity.`);
    }
    waitIds.add(id);
    waitStepIds.add(stepKey);
    const predicates = json(row, "predicates_json");
    const correlationValue = json(row, "correlation_key_json");
    const applicability = json(row, "applicability_json");
    const outputBindings = json(row, "output_bindings_json");
    const correlationKind = text(row, "correlation_kind");
    if (
      !["fact", "subject"].includes(correlationKind) ||
      row.correlation_key_digest !== workflowCanonicalDigest(correlationValue) ||
      (correlationKind === "fact" && row.subject_field_id !== null) ||
      (correlationKind === "subject" &&
        (typeof row.subject_field_id !== "string" || !row.subject_field_id))
    ) {
      invalid(`Portable workflow external wait ${id} has invalid correlation evidence.`);
    }
    integer(row, "event_contract_version", 1);
    integer(row, "ingress_definition_version", 1);
    const status = text(row, "status");
    if (
      !["open", "matched", "timed_out", "cancelled", "needs_attention"].includes(status) ||
      !["fail", "needs_attention"].includes(text(row, "on_timeout"))
    ) {
      invalid(`Portable workflow external wait ${id} has invalid policy or status.`);
    }
    timestamp(row, "not_before_at");
    timestamp(row, "deadline_at");
    timestamp(row, "opened_at");
    timestamp(row, "updated_at");
    const resolvedAt = timestamp(row, "resolved_at", true);
    const cancelledAt = timestamp(row, "cancelled_at", true);
    validateResumeState(row);
    const matchedFields = [
      "matched_receipt_id",
      "matched_fact_id",
      "matched_fact_digest",
      "matched_observed_at",
      "matched_accepted_at",
      "output_json",
      "output_digest",
    ];
    if (status === "matched") {
      if (
        matchedFields.some((field) => typeof row[field] !== "string" || !row[field]) ||
        !resolvedAt
      ) {
        invalid(`Portable workflow external wait ${id} has incomplete match evidence.`);
      }
      timestamp(row, "matched_observed_at");
      timestamp(row, "matched_accepted_at");
      const output = json(row, "output_json");
      if (row.output_digest !== workflowCanonicalDigest(output) || cancelledAt) {
        invalid(`Portable workflow external wait ${id} has invalid matched output evidence.`);
      }
    } else if (matchedFields.some((field) => row[field] !== null)) {
      invalid(`Portable workflow external wait ${id} carries unexpected match evidence.`);
    }
    if (
      (status === "open" && (resolvedAt || cancelledAt)) ||
      (["timed_out", "needs_attention"].includes(status) && (!resolvedAt || cancelledAt)) ||
      (status === "cancelled" && (!resolvedAt || !cancelledAt))
    ) {
      invalid(`Portable workflow external wait ${id} has inconsistent terminal state.`);
    }
    const immutable = {
      rootRunId,
      runId,
      stepId,
      eventContract: {
        capabilityId: text(row, "event_capability_id"),
        version: row.event_contract_version,
      },
      integrationId: text(row, "integration_id"),
      ingressAuthority: {
        definitionId: text(row, "ingress_definition_id"),
        definitionVersion: row.ingress_definition_version,
        bindingDigest: text(row, "ingress_binding_digest"),
      },
      predicates,
      correlation: {
        kind: correlationKind,
        keyJson: row.correlation_key_json,
        keyDigest: row.correlation_key_digest,
      },
      ...(correlationKind === "subject" ? { subjectFieldId: row.subject_field_id } : {}),
      applicability,
      outputBindings,
      onTimeout: row.on_timeout,
      notBeforeAt: row.not_before_at,
      deadlineAt: row.deadline_at,
      openedAt: row.opened_at,
    };
    if (row.controller_digest !== workflowCanonicalDigest(immutable)) {
      invalid(`Portable workflow external wait ${id} has invalid controller bytes or digest.`);
    }
  }
}

function validatePortableEvaluationComparisons(tables: Record<string, unknown>) {
  const terminal = new Set(["completed", "failed", "inconclusive"]);
  const jobs = (tables.workflow_evaluation_jobs ?? []) as BackupRow[];
  const comparisons = (tables.workflow_evaluation_comparisons ?? []) as BackupRow[];
  const proposals = (tables.workflow_improvement_proposals ?? []) as BackupRow[];
  const cases = (tables.workflow_evaluation_cases ?? []) as BackupRow[];
  const attempts = (tables.workflow_evaluation_attempts ?? []) as BackupRow[];
  const jobsById = new Map(jobs.map((job) => [String(job.id), job]));
  const comparisonsById = new Map(
    comparisons.map((comparison) => [String(comparison.id), comparison]),
  );
  const proposalsById = new Map(proposals.map((proposal) => [String(proposal.id), proposal]));
  const casesById = new Map(
    cases.map((evaluationCase) => [
      `${String(evaluationCase.id)}@${String(evaluationCase.revision)}`,
      evaluationCase,
    ]),
  );
  const attemptsById = new Map(attempts.map((attempt) => [String(attempt.id), attempt]));
  const expectedJobIds = new Set(
    comparisons.flatMap((comparison) => [
      String(comparison.baseline_job_id),
      String(comparison.candidate_job_id),
    ]),
  );
  if (
    jobsById.size !== jobs.length ||
    comparisonsById.size !== comparisons.length ||
    expectedJobIds.size !== jobs.length ||
    jobs.some((job) => !expectedJobIds.has(String(job.id)))
  ) {
    throw httpError(400, "Portable comparisons must contain exactly two distinct linked jobs.");
  }
  for (const job of jobs) {
    const comparison = comparisonsById.get(String(job.comparison_id));
    const expectedJobId =
      job.comparison_subject === "baseline"
        ? comparison?.baseline_job_id
        : comparison?.candidate_job_id;
    if (
      !terminal.has(String(job.state)) ||
      typeof job.comparison_id !== "string" ||
      !comparison ||
      !["baseline", "candidate"].includes(String(job.comparison_subject)) ||
      job.id !== expectedJobId
    ) {
      throw httpError(
        400,
        "Portable workflow evaluation jobs must be terminal members of an exported comparison.",
      );
    }
  }
  for (const comparison of comparisons) {
    const environmentSealValues = [
      comparison.baseline_prepared_snapshot_json,
      comparison.baseline_prepared_snapshot_digest,
      comparison.candidate_prepared_snapshot_json,
      comparison.candidate_prepared_snapshot_digest,
      comparison.common_environment_digest,
      comparison.declared_differences_json,
    ];
    const environmentSealCount = environmentSealValues.filter(
      (value) => typeof value === "string" && value.length > 0,
    ).length;
    if (environmentSealCount !== 0 && environmentSealCount !== environmentSealValues.length) {
      throw httpError(
        400,
        "Portable workflow evaluation comparison has a partial environment seal.",
      );
    }
    const baseline = jobsById.get(String(comparison.baseline_job_id));
    const candidate = jobsById.get(String(comparison.candidate_job_id));
    const proposal = proposalsById.get(String(comparison.proposal_id));
    const evaluationCase = casesById.get(
      `${String(comparison.case_id)}@${String(comparison.case_revision)}`,
    );
    const shared = (job: BackupRow) =>
      job.comparison_id === comparison.id &&
      job.proposal_id === comparison.proposal_id &&
      job.case_id === comparison.case_id &&
      job.case_revision === comparison.case_revision &&
      job.inputs_digest === comparison.inputs_digest &&
      job.evaluator_id === comparison.evaluator_id &&
      job.evaluator_version === comparison.evaluator_version &&
      job.mode === comparison.mode &&
      job.execution_selection_json === comparison.execution_selection_json &&
      terminal.has(String(job.state));
    const expectedState =
      baseline?.state === "failed" || candidate?.state === "failed"
        ? "failed"
        : baseline?.state === "inconclusive" || candidate?.state === "inconclusive"
          ? "inconclusive"
          : "completed";
    if (
      !terminal.has(String(comparison.state)) ||
      comparison.state !== expectedState ||
      !["computed", "restored"].includes(String(comparison.provenance_state)) ||
      !proposal ||
      proposal.workflow_id !== comparison.workflow_id ||
      proposal.base_draft_executable_digest !== comparison.baseline_executable_digest ||
      proposal.proposed_executable_digest !== comparison.candidate_executable_digest ||
      !evaluationCase ||
      evaluationCase.workflow_id !== comparison.workflow_id ||
      !baseline ||
      !candidate ||
      baseline.comparison_subject !== "baseline" ||
      candidate.comparison_subject !== "candidate" ||
      baseline.executable_digest !== comparison.baseline_executable_digest ||
      candidate.executable_digest !== comparison.candidate_executable_digest ||
      !shared(baseline) ||
      !shared(candidate)
    ) {
      throw httpError(
        400,
        "Portable workflow evaluation comparison is orphaned, crossed, nonterminal, or envelope-inconsistent.",
      );
    }
    if (environmentSealCount === environmentSealValues.length) {
      try {
        if (!baseline || !candidate || !proposal || !evaluationCase) {
          throw new Error("Environment seal is missing its subject envelope.");
        }
        if (!["isolated", "real_provider"].includes(String(comparison.mode))) {
          throw new Error("Recorded replay cannot claim a prepared execution environment.");
        }
        const executionJson = String(comparison.execution_selection_json ?? "");
        const inputsJson = String(evaluationCase.inputs_json ?? "");
        const execution = JSON.parse(executionJson) as WorkflowEvaluationExecutionSelection;
        const inputs = JSON.parse(inputsJson) as Record<string, unknown>;
        if (
          executionJson !== canonicalWorkflowJson(execution) ||
          inputsJson !== canonicalWorkflowJson(inputs) ||
          comparison.inputs_digest !== workflowEvaluationSealDigest(inputs)
        ) {
          throw new Error("Environment seal inputs or execution selection are not canonical.");
        }
        const subject = (
          job: BackupRow,
        ): {
          version: WorkflowExecutionVersionSnapshot;
          prepared: WorkflowPreparedSnapshot;
        } => {
          const executableJson = String(job.candidate_executable_json ?? "");
          const executable = JSON.parse(
            executableJson,
          ) as WorkflowExecutionVersionSnapshot["executable"];
          const versionNumber = Number(job.subject_version);
          if (
            executableJson !== canonicalWorkflowJson(executable) ||
            workflowExecutableDigest(executable) !== job.executable_digest ||
            !Number.isSafeInteger(versionNumber) ||
            versionNumber < 1
          ) {
            throw new Error("Environment seal subject executable or version is invalid.");
          }
          const version: WorkflowExecutionVersionSnapshot = {
            workflowId: String(comparison.workflow_id),
            version: versionNumber,
            digest: String(job.executable_digest),
            sourceDraftRevision: Number(proposal.base_draft_revision),
            executableSnapshot: executableJson,
            executable,
          };
          const baselineSubject = job.comparison_subject === "baseline";
          const snapshotJson = String(
            baselineSubject
              ? comparison.baseline_prepared_snapshot_json
              : comparison.candidate_prepared_snapshot_json,
          );
          const snapshotDigest = String(
            baselineSubject
              ? comparison.baseline_prepared_snapshot_digest
              : comparison.candidate_prepared_snapshot_digest,
          );
          const prepared = JSON.parse(snapshotJson) as WorkflowPreparedSnapshot;
          validateWorkflowPreparedSnapshot({
            request: {
              workflowId: version.workflowId,
              version: version.version,
              inputs,
              execution,
            },
            version,
            prepared,
            snapshotJson,
            snapshotDigest,
            evaluationMode: comparison.mode as "isolated" | "real_provider",
          });
          return { version, prepared };
        };
        const baselineSubject = subject(baseline);
        const candidateSubject = subject(candidate);
        const recomputed = preparedEnvironmentSeal(execution, [baselineSubject, candidateSubject]);
        const declaredJson = String(comparison.declared_differences_json);
        const declared = JSON.parse(declaredJson) as unknown;
        if (
          declaredJson !== canonicalWorkflowJson(declared) ||
          canonicalWorkflowJson(declared) !==
            canonicalWorkflowJson(recomputed.declaredDifferences) ||
          comparison.common_environment_digest !== recomputed.commonEnvironmentDigest
        ) {
          throw new Error("Environment seal common claim does not match its prepared subjects.");
        }
      } catch (error) {
        throw httpError(
          400,
          `Portable workflow evaluation environment seal is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  for (const job of jobs) {
    if (job.evaluation_attempt_id == null) continue;
    const attempt = attemptsById.get(String(job.evaluation_attempt_id));
    const evaluatorConsistent =
      (attempt?.evaluator_id === null && attempt.evaluator_version === null) ||
      (attempt?.evaluator_id === job.evaluator_id &&
        attempt.evaluator_version === job.evaluator_version);
    if (
      !attempt ||
      attempt.evaluation_job_id !== job.id ||
      attempt.proposal_id !== job.proposal_id ||
      attempt.executable_digest !== job.executable_digest ||
      attempt.case_id !== job.case_id ||
      attempt.case_revision !== job.case_revision ||
      attempt.mode !== job.mode ||
      !evaluatorConsistent
    ) {
      throw httpError(400, "Portable comparison job has an inconsistent evaluation receipt.");
    }
  }
  for (const attempt of attempts) {
    if (attempt.evaluation_job_id == null) continue;
    const job = jobsById.get(String(attempt.evaluation_job_id));
    if (!job || job.evaluation_attempt_id !== attempt.id) {
      throw httpError(400, "Portable evaluation receipt has an inconsistent comparison job link.");
    }
  }
}

function parsePortableJson(value: BackupScalar, field: string): unknown {
  if (typeof value !== "string") throw httpError(400, `Portable ${field} must be JSON text.`);
  try {
    return JSON.parse(value);
  } catch {
    throw httpError(400, `Portable ${field} is malformed JSON.`);
  }
}

function portableWorkflowDigest(value: unknown) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function portableExtractionSourceRoot(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.kind !== "string") return undefined;
  if ((value.kind === "session" || value.kind === "event") && typeof value.sessionId === "string") {
    return `session:${value.sessionId}`;
  }
  if (
    (value.kind === "workflow_run" || value.kind === "artifact") &&
    typeof value.runId === "string"
  ) {
    return `workflow_run:${value.runId}`;
  }
  return undefined;
}

function validatePortableWorkflowExtractions(tables: Record<string, unknown>) {
  const jobs = (tables.workflow_extraction_jobs ?? []) as BackupRow[];
  const provenance = (tables.workflow_extraction_provenance ?? []) as BackupRow[];
  const workflows = new Map(
    ((tables.workflow_records ?? []) as BackupRow[]).map((row) => [String(row.id), row]),
  );
  const drafts = new Map(
    ((tables.workflow_drafts ?? []) as BackupRow[]).map((row) => [String(row.workflow_id), row]),
  );
  const snapshots = new Map(
    ((tables.workflow_improvement_source_snapshots ?? []) as BackupRow[]).map((row) => [
      String(row.id),
      row,
    ]),
  );
  const cases = new Map(
    ((tables.workflow_evaluation_cases ?? []) as BackupRow[]).map((row) => [
      `${String(row.id)}@${String(row.revision)}`,
      row,
    ]),
  );
  const jobsById = new Map(jobs.map((row) => [String(row.id), row]));
  const provenanceByExtraction = new Map(provenance.map((row) => [String(row.extraction_id), row]));
  if (jobsById.size !== jobs.length || provenanceByExtraction.size !== provenance.length) {
    throw httpError(400, "Portable workflow extraction identities must be unique.");
  }
  for (const job of jobs) {
    const id = String(job.id);
    const target = String(job.target_workflow_id);
    const record = provenanceByExtraction.get(id);
    if (
      job.state !== "submitted" ||
      job.generation !== 3 ||
      typeof job.authoring_context_id !== "string" ||
      !job.authoring_context_id ||
      job.launch_idempotency_key !== `workflow-extraction:${id}` ||
      typeof job.authoring_session_id !== "string" ||
      !job.authoring_session_id ||
      typeof job.launch_operation_id !== "string" ||
      !job.launch_operation_id ||
      typeof job.orchestration_capability_id !== "string" ||
      !job.orchestration_capability_id ||
      typeof job.submission_idempotency_key !== "string" ||
      !job.submission_idempotency_key ||
      typeof job.submission_digest !== "string" ||
      !job.submission_digest ||
      typeof job.completed_at !== "string" ||
      !job.completed_at ||
      !record ||
      !["computed", "restored"].includes(String(record.provenance_state)) ||
      record.workflow_id !== target ||
      record.source_snapshot_id !== job.source_snapshot_id ||
      record.source_snapshot_digest !== job.source_snapshot_digest ||
      record.initial_executable_digest !== job.initial_executable_digest ||
      record.source_plan_json !== job.source_plan_json ||
      record.directives_json !== job.directives_json ||
      !workflows.has(target) ||
      !drafts.has(target)
    ) {
      throw httpError(
        400,
        "Portable workflow extraction is active, orphaned, or envelope-inconsistent.",
      );
    }
    const snapshot = snapshots.get(String(job.source_snapshot_id));
    if (
      !snapshot ||
      snapshot.digest !== job.source_snapshot_digest ||
      snapshot.provenance_state !== "resolved"
    ) {
      throw httpError(400, "Portable workflow extraction source provenance is incomplete.");
    }
    const sourcePlan = parsePortableJson(job.source_plan_json, "workflow extraction source plan");
    const directives = parsePortableJson(job.directives_json, "workflow extraction directives");
    const requestedBy = parsePortableJson(job.requested_by_json, "workflow extraction requester");
    const sourcePlanResult = workflowExtractionSourcePlanSchema.safeParse(sourcePlan);
    const directivesResult = workflowExtractionDirectivesSchema.safeParse(directives);
    if (
      !sourcePlanResult.success ||
      !directivesResult.success ||
      !isRecord(requestedBy) ||
      !["human", "agent", "system"].includes(String(requestedBy.kind)) ||
      typeof requestedBy.id !== "string" ||
      !requestedBy.id ||
      canonicalWorkflowJson(sourcePlan) !== job.source_plan_json ||
      canonicalWorkflowJson(directives) !== job.directives_json ||
      canonicalWorkflowJson(requestedBy) !== job.requested_by_json ||
      portableWorkflowDigest({
        targetWorkflowId: target,
        authoringContextId: job.authoring_context_id,
        sourcePlan: sourcePlanResult.data,
        directives: directivesResult.data,
        actor: requestedBy,
      }) !== job.request_digest
    ) {
      throw httpError(400, "Portable workflow extraction plan is invalid or noncanonical.");
    }
    const snapshotSources = parsePortableJson(
      snapshot.sources_json,
      "workflow extraction snapshot sources",
    );
    const snapshotFacts = parsePortableJson(
      snapshot.facts_json,
      "workflow extraction snapshot facts",
    );
    const snapshotCreator = parsePortableJson(
      snapshot.created_by_json,
      "workflow extraction snapshot creator",
    );
    const provenanceCreator = parsePortableJson(
      record.created_by_json,
      "workflow extraction provenance creator",
    );
    const expectedRoots = new Set(
      sourcePlanResult.data.included.map((selection) =>
        selection.kind === "session"
          ? `session:${selection.sessionId}`
          : `workflow_run:${selection.runId}`,
      ),
    );
    const actualRoots = Array.isArray(snapshotSources)
      ? new Set(snapshotSources.map(portableExtractionSourceRoot))
      : new Set<undefined>();
    if (
      !Array.isArray(snapshotSources) ||
      !Array.isArray(snapshotFacts) ||
      !isRecord(snapshotCreator) ||
      snapshotCreator.kind !== "agent" ||
      snapshotCreator.id !== job.authoring_session_id ||
      canonicalWorkflowJson(snapshotSources) !== snapshot.sources_json ||
      canonicalWorkflowJson(snapshotFacts) !== snapshot.facts_json ||
      canonicalWorkflowJson(snapshotCreator) !== snapshot.created_by_json ||
      canonicalWorkflowJson(provenanceCreator) !== record.created_by_json ||
      record.created_by_json !== snapshot.created_by_json ||
      portableWorkflowDigest({
        sources: snapshotSources,
        facts: snapshotFacts,
        summary: snapshot.summary,
        createdBy: snapshotCreator,
      }) !== snapshot.digest ||
      actualRoots.has(undefined) ||
      expectedRoots.size !== actualRoots.size ||
      [...expectedRoots].some((root) => !actualRoots.has(root))
    ) {
      throw httpError(400, "Portable workflow extraction source provenance is inconsistent.");
    }
    const initialExecutable = parsePortableJson(
      record.initial_executable_json,
      "workflow extraction executable",
    );
    const initialExecutableResult = workflowExecutableDocumentSchema.safeParse(initialExecutable);
    if (
      !initialExecutableResult.success ||
      canonicalWorkflowJson(initialExecutable) !== record.initial_executable_json ||
      workflowExecutableDigest(initialExecutableResult.data) !== record.initial_executable_digest
    ) {
      throw httpError(400, "Portable workflow extraction executable provenance is invalid.");
    }
    const caseRefs = parsePortableJson(
      record.evaluation_cases_json,
      "workflow extraction evaluation cases",
    );
    if (
      !Array.isArray(caseRefs) ||
      caseRefs.length < 1 ||
      canonicalWorkflowJson(caseRefs) !== record.evaluation_cases_json
    ) {
      throw httpError(400, "Portable workflow extraction has no evaluation cases.");
    }
    const seenCases = new Set<string>();
    for (const reference of caseRefs) {
      if (!isRecord(reference) || typeof reference.id !== "string" || reference.revision !== 1) {
        throw httpError(400, "Portable workflow extraction evaluation case reference is invalid.");
      }
      const caseKey = `${reference.id}@${reference.revision}`;
      if (seenCases.has(caseKey)) {
        throw httpError(400, "Portable workflow extraction evaluation cases must be unique.");
      }
      seenCases.add(caseKey);
      const evaluationCase = cases.get(`${reference.id}@${reference.revision}`);
      if (
        !evaluationCase ||
        evaluationCase.id !== reference.id ||
        evaluationCase.revision !== 1 ||
        reference.id.length < 1 ||
        reference.id.length > 200 ||
        typeof evaluationCase.title !== "string" ||
        evaluationCase.title.trim() !== evaluationCase.title ||
        evaluationCase.title.length < 1 ||
        evaluationCase.title.length > 500 ||
        evaluationCase.provenance_state !== "validated" ||
        evaluationCase.workflow_id !== target ||
        evaluationCase.source_snapshot_ids_json !==
          canonicalWorkflowJson([String(job.source_snapshot_id)]) ||
        evaluationCase.created_by_json !== record.created_by_json
      ) {
        throw httpError(400, "Portable workflow extraction evaluation case is orphaned.");
      }
      const inputs = parsePortableJson(
        evaluationCase.inputs_json,
        "workflow extraction evaluation case inputs",
      );
      const expected = parsePortableJson(
        evaluationCase.expected_json,
        "workflow extraction evaluation case expectation",
      );
      if (
        !isRecord(inputs) ||
        canonicalWorkflowJson(inputs) !== evaluationCase.inputs_json ||
        !workflowEvaluationExpectationSchema.safeParse(expected).success ||
        canonicalWorkflowJson(expected) !== evaluationCase.expected_json
      ) {
        throw httpError(400, "Portable workflow extraction evaluation case is invalid.");
      }
    }
  }
  for (const record of provenance) {
    if (!jobsById.has(String(record.extraction_id))) {
      throw httpError(400, "Portable workflow extraction provenance is orphaned.");
    }
  }
}

function validateManagedMcpDefinition(value: unknown): asserts value is BackupManagedMcpDefinition {
  if (!isRecord(value)) throw httpError(400, "Backup contains an invalid managed MCP definition.");
  try {
    definitionFromPortableMcpPayload({
      definition: value as unknown as BackupManagedMcpDefinition,
    });
  } catch (error) {
    throw httpError(
      400,
      `Backup managed MCP definition is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateManagedSkillAsset(value: unknown): asserts value is BackupManagedSkillAsset {
  if (!isRecord(value)) throw httpError(400, "Backup contains an invalid managed skill.");
  for (const key of [
    "id",
    "skillId",
    "name",
    "desc",
    "revision",
    "ownerHostId",
    "createdAt",
    "updatedAt",
  ]) {
    if (typeof value[key] !== "string" || !value[key]) {
      throw httpError(400, `Backup managed skill ${key} is invalid.`);
    }
  }
  if (
    !Array.isArray(value.sourceVariantIds) ||
    !value.sourceVariantIds.every((id) => typeof id === "string")
  ) {
    throw httpError(400, "Backup managed skill source variants are invalid.");
  }
  if (!Array.isArray(value.files) || !value.files.length) {
    throw httpError(400, "Backup managed skill files are missing.");
  }
  for (const file of value.files) {
    if (
      !isRecord(file) ||
      typeof file.path !== "string" ||
      !file.path ||
      typeof file.content !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content)
    ) {
      throw httpError(400, "Backup managed skill contains an invalid file payload.");
    }
  }
}

function validateRow(table: BackupTableSpec, value: unknown) {
  if (!isRecord(value)) throw httpError(400, `Backup table ${table.name} contains an invalid row.`);
  const expected = new Set(table.columns);
  const optional = new Set(table.optionalColumns ?? []);
  const unexpected = Object.keys(value).filter((column) => !expected.has(column));
  const missing = table.columns.filter((column) => !(column in value) && !optional.has(column));
  if (unexpected.length || missing.length) {
    throw httpError(400, `Backup table ${table.name} has an incompatible row shape.`);
  }
  for (const column of table.columns) {
    if (!(column in value) && optional.has(column)) continue;
    if (!isBackupScalar(value[column])) {
      throw httpError(400, `Backup value ${table.name}.${column} must be scalar.`);
    }
  }
  for (const keyColumn of table.keyColumns) {
    if (value[keyColumn] === null) {
      throw httpError(400, `Backup key ${table.name}.${keyColumn} cannot be null.`);
    }
  }
}

function portableImportRow(
  table: BackupTableSpec,
  source: BackupRow,
  sourceHostId: string,
  localHostId: string,
  importedAt: string,
  exportedAt: string,
) {
  const row = Object.fromEntries(
    table.columns.map((column) => [column, source[column] ?? null]),
  ) as BackupRow;
  // Restore transforms must be stable across repeated imports of the same
  // snapshot. Execution is cancelled as history at its capture time.
  importAutomationRow(table.name, row, sourceHostId, localHostId, exportedAt);
  importMaestroRow(table.name, row, sourceHostId, localHostId);
  if (CONVERSATION_HISTORY_BACKUP_TABLES.some((entry) => entry.name === table.name)) {
    for (const column of ["event_json", "record_json", "response_json"]) {
      if (typeof row[column] === "string")
        row[column] = JSON.stringify(portableConversationHistory(JSON.parse(row[column])));
    }
  }
  if (table.name === "conversation_state") {
    row.active_turn_id = null;
    row.catalog_json = null;
  }
  if (table.name === "conversation_submissions") {
    const record = JSON.parse(String(row.record_json)) as Record<string, unknown>;
    if (["queued", "dispatching", "delivery_unknown"].includes(String(record.state))) {
      record.state = "cancelled";
      record.error =
        "Restored as history; pending delivery was cancelled. Submit a new message to continue.";
      row.record_json = JSON.stringify(record);
    }
  }
  if (table.name === "workflow_authoring_proposals") {
    row.session_id = null;
    row.launch_operation_id = null;
    if (row.host_id === sourceHostId) row.host_id = localHostId;
  }
  if (
    (table.name === "filesystem_contexts" ||
      table.name === "sessions" ||
      table.name === "session_usage" ||
      table.name === "attention_items" ||
      table.name === "library_setups" ||
      table.name === "integration_instances" ||
      table.name === "integration_setup_plans" ||
      table.name === "integration_authorization_requirements") &&
    row.host_id === sourceHostId
  ) {
    row.host_id = localHostId;
  }
  if (table.name === "library_presets" && row.owner_host_id === sourceHostId) {
    row.owner_host_id = localHostId;
  }
  if (table.name === "data_connections") {
    if (row.connector_host_id === sourceHostId) row.connector_host_id = localHostId;
    row.credential_binding_ref = null;
    row.status = "disabled";
    row.last_checked_at = null;
  }
  if (table.name === "integration_instances") {
    // Authorization bindings and provider credentials are deliberately excluded
    // from portable backups. A restored instance must therefore advertise that
    // it needs attention instead of retaining the source host's configured state.
    row.status = "error";
  }
  if (table.name === "integration_setup_plans") {
    row.route_inventory_json = null;
    row.managed_cli_installation_json = null;
    if (row.route_kind === "managed_cli" || row.route_kind === "mcp") {
      const blockers = new Set(JSON.parse(String(row.blockers_json ?? "[]")) as string[]);
      blockers.add("software_missing");
      row.blockers_json = JSON.stringify([...blockers]);
    }
  }
  if (
    table.name === "source_items" &&
    (row.state === "ready_on_main" || row.state === "ready_on_host")
  ) {
    row.state = "missing";
  }
  if (table.name === "integration_authorization_requests" && row.state === "awaiting_user") {
    row.state = "expired";
    row.updated_at = importedAt;
  }
  if (table.name === "workflow_evaluation_comparisons") {
    row.provenance_state = "restored";
  }
  if (table.name === "workflow_extraction_provenance") {
    row.provenance_state = "restored";
  }
  if (table.name === "context_work_runs") {
    row.capability_grant_ids_json = "[]";
    row.provider_instance_id = null;
    row.runtime_host_id = null;
    row.filesystem_context_id = null;
    row.project_id = null;
    if (
      [
        "planning",
        "awaiting_context",
        "awaiting_authorization",
        "running",
        "needs_attention",
      ].includes(String(row.status))
    ) {
      row.status = "cancelled";
      row.updated_at = importedAt;
    }
  }
  if (table.name === "context_work_templates") {
    row.provider_instance_id = null;
    row.runtime_host_id = null;
    row.filesystem_context_id = null;
    row.project_id = null;
  }
  if (table.name === "sessions") {
    if (typeof row.runtime_summary_json === "string")
      row.runtime_summary_json = JSON.stringify({
        ...JSON.parse(row.runtime_summary_json),
        historyOnly: true,
      });
    row.disposition =
      row.disposition === "done" || row.disposition === "discarded"
        ? row.disposition
        : row.status === "archived"
          ? "done"
          : "open";
    if (ACTIVE_SESSION_STATUSES.has(String(row.status))) {
      row.status = "stopped";
      row.stopped_at = row.stopped_at ?? importedAt;
      row.updated_at = importedAt;
    }
  }
  if (
    table.name === "workflow_execution_runs" &&
    ["running", "waiting_human", "waiting_external", "waiting_child", "needs_attention"].includes(
      String(row.status),
    )
  ) {
    row.status = "cancelled";
    row.completed_at = importedAt;
    row.cancelled_at = importedAt;
    row.cancellation_reason = "Restored as historical state without live effects.";
    row.cancelled_by_json = JSON.stringify({ kind: "system", id: "portable-restore" });
    row.updated_at = importedAt;
  }
  if (
    table.name === "workflow_execution_steps" &&
    [
      "pending",
      "running",
      "waiting_human",
      "waiting_external",
      "waiting_child",
      "needs_attention",
    ].includes(String(row.status))
  ) {
    row.status = "cancelled";
    row.error = "Restored as historical state without live effects.";
    row.completed_at = importedAt;
    row.updated_at = importedAt;
  }
  if (
    table.name === "workflow_branch_selections" ||
    table.name === "workflow_branch_join_decisions"
  ) {
    row.imported_inert = 1;
  }
  if (table.name === "workflow_execution_attempts" && row.status === "running") {
    row.status = "cancelled";
    row.error = "Restored as historical state without a live executor.";
    row.completed_at = importedAt;
    row.updated_at = importedAt;
  }
  if (
    table.name === "workflow_invocations" &&
    ["reserved", "claimed", "child_attached"].includes(String(row.status))
  ) {
    row.status = "cancelled";
    row.lease_owner = null;
    row.lease_expires_at = null;
    row.result_digest = null;
    row.result_json = null;
    row.cancellation_reason = "Restored as historical state without a live invocation worker.";
    row.completed_at = importedAt;
    row.cancelled_at = importedAt;
    row.updated_at = importedAt;
  }
  if (
    table.name === "workflow_execution_repeats" &&
    ["running", "needs_attention"].includes(String(row.status)) &&
    row.resume_state !== "imported_interrupted"
  ) {
    row.resume_state = "imported_interrupted";
    row.interrupted_at = importedAt;
    row.updated_at = importedAt;
  }
  if (
    table.name === "workflow_execution_external_waits" &&
    ["open", "needs_attention"].includes(String(row.status)) &&
    row.resume_state !== "imported_interrupted"
  ) {
    row.resume_state = "imported_interrupted";
    row.interrupted_at = importedAt;
    row.updated_at = importedAt;
  }
  if (table.name === "workflow_execution_decisions" && row.status === "open") {
    row.status = "cancelled";
    row.reason = "Restored as historical state without a live run.";
    row.resolved_at = importedAt;
  }
  if (table.name === "workflow_primitive_definitions") row.active = 0;
  if (table.name === "workflow_primitive_deployments") {
    row.enabled = 0;
    row.owner_id = null;
  }
  if (table.name === "workflow_primitive_schedules") {
    row.enabled = 0;
    row.fence = null;
    row.lease_until = null;
  }
  if (table.name === "workflow_primitive_instances") {
    if (row.phase !== "succeeded" && row.phase !== "closed") row.phase = "paused";
    row.handler_lease_until = null;
    if (row.phase === "paused")
      row.diagnostic =
        "Restored inactive. Reconcile the recorded root and handler executions before explicitly resuming this entity.";
  }
  if (table.name === "workflow_script_executions") {
    if (["starting", "running", "cancel_requested"].includes(String(row.state)))
      row.state = "unknown_completion";
    row.process_identity_json = null;
  }
  if (table.name === "workflow_script_checks" && row.status === "running") {
    row.status = "blocked";
    row.result_json = JSON.stringify({
      diagnostic: "Restored inactive. Explicitly retry this isolated check.",
    });
  }
  if (
    ["workflow_primitive_schedule_attempts", "workflow_primitive_handler_attempts"].includes(
      table.name,
    ) &&
    ["running", "reserved"].includes(String(row.status))
  )
    row.status = "needs_attention";
  if (table.name === "attention_items" && row.state === "open") {
    row.state = "resolved";
    row.resolved_at = row.resolved_at ?? importedAt;
  }
  return row;
}

function insertSql(table: BackupTableSpec) {
  const placeholders = table.columns.map(() => "?").join(", ");
  if (table.name !== "runtime_events") {
    return `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT (${table.keyColumns.join(", ")}) DO NOTHING`;
  }
  const keyPredicate = table.keyColumns.map((column) => `${column} = ?`).join(" AND ");
  return `INSERT INTO ${table.name} (${table.columns.join(", ")}) SELECT ${placeholders} WHERE NOT EXISTS (SELECT 1 FROM ${table.name} WHERE ${keyPredicate})`;
}

const STRICT_IDENTITY_COLUMNS: Partial<Record<BackupTableName, readonly string[]>> = {
  ...Object.fromEntries(
    WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES.map((table) => [
      table.name,
      table.columns.filter(
        (column) =>
          table.name !== "workflow_script_checks" ||
          !["status", "result_json", "updated_at"].includes(column),
      ),
    ]),
  ),
  ...Object.fromEntries(
    WORKFLOW_PRIMITIVE_BACKUP_TABLES.map((table) => [
      table.name,
      table.columns.filter(
        (column) =>
          ![
            "active",
            "enabled",
            "owner_id",
            "diagnostic",
            "fence",
            "lease_until",
            "handler_fence",
            "handler_lease_until",
            "handler_through_sequence",
            "phase",
            "process_identity_json",
            "status",
            "state",
          ].includes(column),
      ),
    ]),
  ),
  data_connections: [
    "id",
    "kind",
    "label",
    "connector_host_id",
    "non_secret_config_json",
    "sync_policy_json",
  ],
  source_items: ["id", "connection_id", "kind", "title", "current_revision_id"],
  source_revisions: [
    "id",
    "source_item_id",
    "external_revision",
    "source_updated_at",
    "metadata_json",
    "content_manifest_json",
    "content_hash",
    "trust_level",
    "sensitivity",
    "captured_at",
  ],
  source_revision_resources: [
    "id",
    "source_revision_id",
    "blob_sha256",
    "role",
    "file_name",
    "relative_path",
    "declared_media_type",
    "detected_media_type",
    "size_bytes",
    "ordinal",
    "availability",
    "created_at",
  ],
  source_image_edits: [
    "source_revision_id",
    "source_item_id",
    "parent_revision_id",
    "save_mode",
    "document_base_revision_id",
    "base_resource_id",
    "flattened_resource_id",
    "edit_document_blob_sha256",
    "edit_document_media_type",
    "edit_document_schema_version",
    "editor_version",
    "actor_kind",
    "actor_id",
    "correlation_id",
    "created_at",
  ],
  source_derivations: [
    "id",
    "source_revision_id",
    "processor",
    "processor_version",
    "configuration_hash",
    "input_manifest_hash",
    "durability",
  ],
  source_derived_resources: [
    "id",
    "source_derivation_id",
    "blob_sha256",
    "role",
    "media_type",
    "file_name",
    "size_bytes",
    "ordinal",
  ],
  content_blobs: ["sha256", "size_bytes", "media_type", "storage_class"],
  workflow_invocation_root_packs: [
    "root_run_id",
    "closure_digest",
    "closure_json",
    "resolution_digest",
    "resolution_json",
    "created_at",
  ],
  workflow_invocations: [
    "id",
    "root_run_id",
    "parent_run_id",
    "parent_step_id",
    "invocation_index",
    "target_workflow_id",
    "target_workflow_version",
    "target_workflow_digest",
    "input_digest",
    "input_json",
    "child_version_digest",
    "child_version_json",
    "child_resolution_digest",
    "child_resolution_json",
    "reservation_digest",
    "status",
    "claim_generation",
    "claim_fence",
    "lease_owner",
    "lease_expires_at",
    "child_run_id",
    "result_digest",
    "result_json",
    "error",
    "cancellation_reason",
    "created_at",
    "updated_at",
    "completed_at",
    "cancelled_at",
  ],
  workflow_execution_repeats: [
    "id",
    "root_run_id",
    "run_id",
    "step_id",
    "controller_digest",
    "root_closure_digest",
    "root_resolution_digest",
    "target_json",
    "step_inputs_json",
    "step_inputs_digest",
    "input_bindings_json",
    "output_bindings_json",
    "predicate_output_id",
    "predicate_value_json",
    "max_iterations",
    "started_iterations",
    "completed_iterations",
    "active_invocation_id",
    "status",
    "terminal_reason",
    "on_exhausted",
    "on_timeout",
    "output_digest",
    "final_invocation_id",
    "resume_state",
    "opened_at",
    "deadline_at",
    "updated_at",
    "completed_at",
    "cancelled_at",
    "interrupted_at",
  ],
  workflow_execution_repeat_results: [
    "repeat_id",
    "iteration",
    "invocation_id",
    "child_run_id",
    "child_result_digest",
    "predicate_value_json",
    "predicate_value_digest",
    "predicate_matched",
    "mapped_output_digest",
    "outcome",
    "completed_at",
  ],
  workflow_execution_external_waits: [
    "id",
    "root_run_id",
    "run_id",
    "step_id",
    "controller_digest",
    "event_capability_id",
    "event_contract_version",
    "integration_id",
    "ingress_definition_id",
    "ingress_definition_version",
    "ingress_binding_digest",
    "predicates_json",
    "correlation_kind",
    "correlation_key_json",
    "correlation_key_digest",
    "subject_field_id",
    "applicability_json",
    "output_bindings_json",
    "status",
    "terminal_reason",
    "on_timeout",
    "not_before_at",
    "deadline_at",
    "matched_receipt_id",
    "matched_fact_id",
    "matched_fact_digest",
    "matched_observed_at",
    "matched_accepted_at",
    "output_json",
    "output_digest",
    "resume_state",
    "opened_at",
    "updated_at",
    "resolved_at",
    "cancelled_at",
    "interrupted_at",
  ],
  workflow_execution_recovery_events: [
    "id",
    "idempotency_key",
    "request_digest",
    "run_id",
    "step_id",
    "attempt_id",
    "attempt",
    "effect_id",
    "expected_attempt_fence",
    "action",
    "outcome",
    "actor_json",
    "reason",
    "receipt_json",
    "receipt_digest",
    "created_at",
  ],
};

const COMPATIBILITY_IGNORED_COLUMNS: Partial<Record<BackupTableName, readonly string[]>> = {
  attention_items: ["resolved_at"],
  // Built-in durable procedures (e.g. pull-request-readiness) are seeded on
  // every daemon at boot, so `created_at` records when THIS host happened to
  // seed them, not anything about the definition. The store already treats
  // `digest` as the identity — it no-ops on a matching digest and conflicts on
  // a differing one — so comparing `created_at` here rejected a restore onto
  // any daemon that had simply booted at a different time.
  workflow_procedure_definitions: ["created_at"],
  context_work_runs: ["updated_at"],
  integration_authorization_requests: ["updated_at"],
  sessions: ["stopped_at", "disposition_at", "updated_at"],
  workflow_evaluation_comparisons: ["provenance_state"],
  workflow_execution_repeats: ["resume_state", "updated_at", "interrupted_at"],
  workflow_execution_external_waits: ["resume_state", "updated_at", "interrupted_at"],
};

function assertCompatibleBackupIdentity(
  db: BackupDatabase,
  table: BackupTableSpec,
  incoming: BackupRow,
) {
  const ignored = new Set(COMPATIBILITY_IGNORED_COLUMNS[table.name] ?? []);
  const columns =
    STRICT_IDENTITY_COLUMNS[table.name] ?? table.columns.filter((column) => !ignored.has(column));
  const predicate = table.keyColumns.map((column) => `${column} = ?`).join(" AND ");
  const existing = db
    .prepare(`SELECT * FROM ${table.name} WHERE ${predicate}`)
    .get(...table.keyColumns.map((column) => incoming[column])) as
    | Record<string, unknown>
    | undefined;
  if (!existing) return;
  if (
    columns.every((column) =>
      table.name === "conversation_items" && column === "event_json"
        ? samePortableConversationItem(db, existing, incoming)
        : portableIdentityValue(db, table, existing, column) ===
          portableIdentityValue(db, table, incoming, column),
    )
  )
    return;
  throw httpError(
    409,
    `Backup identity collision in ${table.name} for ${table.keyColumns
      .map((column) => `${column}=${String(incoming[column])}`)
      .join(", ")}.`,
  );
}

function portableIdentityValue(
  db: BackupDatabase,
  table: BackupTableSpec,
  row: Record<string, unknown>,
  column: string,
) {
  if (
    table.name === "data_connections" &&
    row.kind === "local-files" &&
    column === "non_secret_config_json"
  ) {
    return sanitizePortableLocatorJson(isBackupScalar(row[column]) ? row[column] : null);
  }
  if (table.name === "source_revisions" && column === "metadata_json") {
    const local = db
      .prepare(
        `SELECT 1
         FROM source_items item
         JOIN data_connections connection ON connection.id = item.connection_id
         WHERE item.id = ? AND connection.kind = 'local-files'`,
      )
      .get(row.source_item_id);
    if (local) {
      return sanitizePortableLocatorJson(isBackupScalar(row[column]) ? row[column] : null);
    }
  }
  return row[column];
}

function backupRowsEqual(table: BackupTableSpec, left: Record<string, unknown>, right: BackupRow) {
  return table.columns.every((column) => left[column] === right[column]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBackupScalar(value: unknown): value is BackupScalar {
  return value === null || typeof value === "string" || typeof value === "number";
}

if (
  BACKUP_TABLES.length !== BACKUP_INCLUDED_DATABASE_TABLES.length ||
  BACKUP_TABLES.some((table, index) => table.name !== BACKUP_INCLUDED_DATABASE_TABLES[index])
) {
  throw new Error("Backup table serialization and policy classification are out of sync.");
}
