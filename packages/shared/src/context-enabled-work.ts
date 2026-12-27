/**
 * Slice 0 vocabulary for context-enabled work. These types freeze the API
 * boundary; they do not claim that actor authentication or user-presence
 * enforcement is implemented yet.
 */
import type { ResolvedCanvasContextScope } from "./canvas";
import type { ProviderTransport } from "./provider-runtime";
import type { RuntimeAdapter } from "./runtime";
export const CONTEXT_WORK_ACTOR_KINDS = [
  "human_control",
  "agent_session",
  "daemon_system",
  "remote_daemon",
] as const;

export type ContextWorkActorKind = (typeof CONTEXT_WORK_ACTOR_KINDS)[number];

export type ContextWorkAuthenticatedActor =
  | {
      kind: "human_control";
      principalId: string;
      authenticatedBy: "control_channel";
      hostId: string;
    }
  | {
      kind: "agent_session";
      principalId: string;
      authenticatedBy: "session_capability";
      hostId: string;
    }
  | {
      kind: "daemon_system";
      principalId: string;
      authenticatedBy: "system_process";
      hostId: string;
    }
  | {
      kind: "remote_daemon";
      principalId: string;
      authenticatedBy: "daemon_identity";
      hostId: string;
    };

export const AGENT_SESSION_ORCHESTRATION_OPERATIONS = [
  "maestro.coordinate",
  "work.read",
  "work.start",
  "work.continue",
  "work.rerun",
  "work.reproduce",
  "work.output",
  "source.discover",
  "source.capture",
  "source.request_write",
  "workflow.read",
  "workflow.create",
  "workflow.mutate",
  "automation.read",
  "automation.create",
  "automation.mutate",
  "automation.report",
  "workflow.authoring.read",
  "workflow.authoring.update",
  "workflow.extraction.context",
  "workflow.extraction.submit",
  "generic_webhook.read",
  "generic_webhook.write",
  "generic_webhook.test",
] as const;
export type AgentSessionOrchestrationOperation =
  (typeof AGENT_SESSION_ORCHESTRATION_OPERATIONS)[number];

export type AgentSessionOrchestrationCapabilityRecord = {
  id: string;
  sessionId: string;
  hostId: string;
  operations: AgentSessionOrchestrationOperation[];
  state: "active" | "expired" | "revoked";
  expiresAt: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
};

export const CONTEXT_WORK_PRIVILEGED_ACTIONS = [
  "fulfill_secret",
  "approve_ambient",
  "complete_oauth",
  "install_software",
  "reuse_binding",
  "replicate_binding",
  "issue_write_grant",
  "configure_credential_backend",
  "revoke_credential_backend",
  "manage_secret_access",
  "publish_project_environment",
] as const;

export type ContextWorkPrivilegedAction = (typeof CONTEXT_WORK_PRIVILEGED_ACTIONS)[number];

export const CONTEXT_WORK_ACCESS_ROUTES = ["native", "mcp", "managed_cli"] as const;
export type ContextWorkAccessRoute = (typeof CONTEXT_WORK_ACCESS_ROUTES)[number];

export const CONTEXT_WORK_CONTEXT_MODES = ["pinned", "live", "hybrid"] as const;
export type ContextWorkContextMode = (typeof CONTEXT_WORK_CONTEXT_MODES)[number];

export const CONTEXT_WORK_AUTHORIZATION_STATES = [
  "missing",
  "awaiting_user",
  "active",
  "invalid",
  "needs_reauthentication",
  "revoked",
] as const;
export type ContextWorkAuthorizationState = (typeof CONTEXT_WORK_AUTHORIZATION_STATES)[number];

export const CONTEXT_WORK_FORMS = [
  "one_off",
  "continued_conversation",
  "template_rerun",
  "exact_reproduction",
] as const;
export type ContextWorkForm = (typeof CONTEXT_WORK_FORMS)[number];

export type LiveContextCapabilityRequest = {
  integrationInstanceId: string;
  capabilityProfileIds: string[];
  /** Optional exact, already-authorized setup route used by reproduction. */
  setupPlanId?: string;
  /** Optional narrowing within the selected capability profiles. */
  operations?: Array<"discover" | "read" | "capture">;
  resourceScope?: Record<string, string>;
  ttlSeconds?: number;
};

export type LiveContextCapabilityOption = {
  hostId: string;
  request: LiveContextCapabilityRequest & { setupPlanId: string };
};

export type ContextCapabilityGrantRecord = {
  id: string;
  sessionId: string;
  hostId: string;
  integrationInstanceId: string;
  setupPlanId: string;
  routeKind: ContextWorkAccessRoute;
  capabilityProfileIds: string[];
  operations: Array<"discover" | "read" | "capture">;
  resourceScope: Record<string, string>;
  contextMode: Extract<ContextWorkContextMode, "live" | "hybrid">;
  state: "active" | "expired" | "revoked";
  expiresAt: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
};

export const CONTEXT_WORK_OUTPUT_KINDS = [
  "report",
  "conversation_decision",
  "canvas_artifact",
  "visualization",
  "dataset_snapshot",
  "plan",
  "code_change",
  "file_artifact",
] as const;
export type ContextWorkOutputKind = (typeof CONTEXT_WORK_OUTPUT_KINDS)[number];

export type ContextWorkTemplateRecord = {
  id: string;
  title: string;
  objective: string;
  prompt: string;
  runtimeAdapter: "claude-code" | "codex-cli";
  providerInstanceId?: string;
  /** Host on which the work session is intentionally placed. */
  runtimeHostId?: string;
  /** Concrete filesystem context used to launch the agent runtime. */
  filesystemContextId?: string;
  /** Project whose deployment should be resolved when no context is pinned. */
  projectId?: string;
  contextMode: ContextWorkContextMode;
  contextPackageId?: string;
  contextSelection?: ContextWorkContextSelection;
  liveCapabilities: LiveContextCapabilityRequest[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type ContextWorkRouteSnapshot = {
  integrationInstanceId: string;
  definitionId: string;
  definitionVersion: number;
  instanceConfigSha256: string;
  routeId: string;
  setupPlanId: string;
  routeKind: ContextWorkAccessRoute;
  routeInventorySha256?: string;
  routeInventoryVersion?: string;
  capabilityProfileIds: string[];
};

export type ContextWorkRuntimeSnapshot = {
  sessionId: string;
  providerInstanceId: string;
  providerKind: RuntimeAdapter;
  transport: ProviderTransport;
  providerConfigSha256: string;
  configuredModel?: string;
  /** Model selected by the provider runtime after thread/session creation. */
  reportedModel?: string;
  /** Provider namespace reported alongside the selected model. */
  modelProvider?: string;
  providerUpdatedAt: string;
};

export type ContextWorkRunRecord = {
  id: string;
  templateId?: string;
  parentRunId?: string;
  reproductionOfRunId?: string;
  form: ContextWorkForm;
  status:
    | "planning"
    | "awaiting_context"
    | "awaiting_authorization"
    | "running"
    | "needs_attention"
    | "completed"
    | "failed"
    | "cancelled"
    | "archived";
  objective: string;
  prompt: string;
  runtimeAdapter: "claude-code" | "codex-cli";
  providerInstanceId?: string;
  runtimeHostId?: string;
  filesystemContextId?: string;
  projectId?: string;
  contextMode: ContextWorkContextMode;
  contextPackageId?: string;
  contextSelection?: ContextWorkContextSelection;
  liveCapabilities: LiveContextCapabilityRequest[];
  capabilityGrantIds: string[];
  sessionIds: string[];
  routeSnapshot: ContextWorkRouteSnapshot[];
  runtimeSnapshot: ContextWorkRuntimeSnapshot[];
  outputIds: string[];
  diagnostic?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export const CONTEXT_WORK_DEPENDENCY_IMPACTS = [
  "live_context",
  "continuation",
  "rerun",
  "exact_reproduction",
] as const;
export type ContextWorkDependencyImpact = (typeof CONTEXT_WORK_DEPENDENCY_IMPACTS)[number];

export type ContextWorkDependencyIssue = {
  code:
    | "context_package_unavailable"
    | "integration_unavailable"
    | "integration_changed"
    | "route_changed"
    | "authorization_unavailable"
    | "route_provenance_incomplete"
    | "capability_grant_unavailable"
    | "runtime_provenance_incomplete"
    | "runtime_not_pinned"
    | "runtime_changed";
  message: string;
  impacts: ContextWorkDependencyImpact[];
  integrationInstanceId?: string;
  setupPlanId?: string;
  sessionId?: string;
};

export type ContextWorkDependencyHealthRecord = {
  runId: string;
  state: "ready" | "attention" | "blocked";
  issues: ContextWorkDependencyIssue[];
  checkedAt: string;
};

export type ContextWorkContinuationRecord = {
  id: string;
  runId: string;
  sessionId: string;
  textSha256: string;
  previousContextPackageId?: string;
  nextContextPackageId?: string;
  createdBy: string;
  createdAt: string;
};

export type ContextWorkOutputRecord = {
  id: string;
  runId: string;
  sessionId?: string;
  kind: ContextWorkOutputKind;
  title: string;
  contentRef: string;
  contentSha256: string;
  metadata: Record<string, unknown>;
  promotedSourceItemId?: string;
  createdAt: string;
};

export type CreateContextWorkTemplateRequest = Omit<
  ContextWorkTemplateRecord,
  "id" | "createdBy" | "createdAt" | "updatedAt"
>;

export type StartContextWorkRunRequest = {
  templateId?: string;
  objective?: string;
  prompt?: string;
  runtimeAdapter?: "claude-code" | "codex-cli";
  providerInstanceId?: string;
  runtimeHostId?: string;
  filesystemContextId?: string;
  projectId?: string;
  contextMode?: ContextWorkContextMode;
  contextPackageId?: string;
  contextSelection?: ContextWorkContextSelection;
  liveCapabilities?: LiveContextCapabilityRequest[];
};

export type CreateContextWorkOutputRequest = Pick<
  ContextWorkOutputRecord,
  "sessionId" | "kind" | "title" | "contentRef" | "contentSha256" | "metadata"
>;

export type ContinueContextWorkRunRequest = {
  text: string;
  contextMode?: ContextWorkContextMode;
  contextPackageId?: string;
  contextSelection?: ContextWorkContextSelection;
  liveCapabilities?: LiveContextCapabilityRequest[];
};

export type ContextWorkContextSelection = {
  selectedObjectIds: string[];
  canvasId?: string;
  scopeKind?: ResolvedCanvasContextScope["kind"];
  explicitExtraObjectIds?: string[];
  tokenBudget?: number;
};

export type PromoteContextWorkOutputRequest = {
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: "public" | "internal" | "confidential" | "restricted";
};
