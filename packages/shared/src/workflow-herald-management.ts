import type { WorkflowExternalEventTriggerDefinition } from "./workflow-authoring";
import type { HeraldAssertionKeyPin, HeraldQueueIdentity } from "./workflow-herald-admission";
import type { WorkflowTriggerDispatch } from "./workflow-triggers";

export type HeraldManagementConfigurationState = "absent" | "incomplete" | "configured";
export type HeraldManagementConnectionState =
  | "unchecked"
  | "checking"
  | "passed"
  | "failed"
  | "stale";
export type HeraldManagementReceptionState =
  | "disabled"
  | "enabled"
  | "receiving"
  | "backing_off"
  | "blocked";
export type HeraldManagementObservedOperation =
  | "unknown"
  | "polling"
  | "admitted"
  | "acked"
  | "failed";

export type HeraldManagementCheck = {
  sourceRevision: number;
  state: Exclude<HeraldManagementConnectionState, "checking">;
  observedAt?: string;
  queueDepth?: number;
  dlqDepth?: number;
  serviceInstanceId?: string;
  audience?: string;
  ringRevision?: number;
  capabilities: Readonly<Record<string, boolean>>;
  diagnostic?: string;
};

export type WorkflowHeraldSourceSummary = {
  id: string;
  /** Human-readable source label retained for legacy callers. */
  label: string;
  integrationId: string;
  repositoryId: string;
  endpointName: string;
  customerId: string;
  status: "active" | "disabled";
  sourceRevision: number;
  configuration: HeraldManagementConfigurationState;
  connection: HeraldManagementConnectionState;
  reception: HeraldManagementReceptionState;
  observedOperation: HeraldManagementObservedOperation;
  readiness: "ready" | "not_ready" | "unknown";
  route?: {
    bindingId: string;
    workflowId: string;
    workflowVersion: number;
    workflowDigest: string;
    triggerId: string;
  };
  updatedAt: string;
};

export type WorkflowHeraldSourceDetail = WorkflowHeraldSourceSummary & {
  config?: {
    dataUrl: string;
    endpointName: string;
    pinnedServiceInstanceId: string;
    pinnedAudience: string;
    pinnedRingRevision: number;
    pinnedAssertionKeyIds: readonly string[];
  };
  queue: {
    serviceInstanceId: string;
    customerId: string;
    endpointName: string;
    incarnation: string;
  };
  authorization: {
    bindingId: string;
    revision: number;
    status: "active" | "revoked" | "missing";
  };
  check?: HeraldManagementCheck;
  observed: {
    lastPollAt?: string;
    lastAdmissionAt?: string;
    lastAckAt?: string;
    pendingSettlementCount: number;
    oldestPendingSettlementAt?: string;
    quarantineCount: number;
  };
  recentEvents: readonly HeraldManagementEventEvidence[];
};

export type HeraldManagementEventEvidence = {
  inboxId: string;
  messageId: string;
  admittedAt: string;
  decision: string;
  assertionId: string;
  factId: string;
  dispatches: readonly Pick<
    WorkflowTriggerDispatch,
    "id" | "workflowId" | "workflowVersion" | "status" | "runId"
  >[];
};

export type WorkflowHeraldSourcesResponse = { sources: readonly WorkflowHeraldSourceSummary[] };
export type WorkflowHeraldSourceResponse = { source: WorkflowHeraldSourceDetail };

/** Local operator bootstrap input; authority and ownership are daemon-derived. */
export type BootstrapWorkflowHeraldSourceRequest = {
  /** Selected integration instance id; retained as immutable source identity. */
  integrationId: string;
  queue: HeraldQueueIdentity;
  repositoryId: string;
  dataUrl: string;
  credentialRefSelector: string;
  pinnedServiceInstanceId: string;
  pinnedAudience: string;
  pinnedRingRevision: number;
  pinnedAssertionKeys: readonly HeraldAssertionKeyPin[];
};

export type UpdateWorkflowHeraldSourceConfigRequest = {
  expectedSourceRevision: number;
  dataUrl: string;
  credentialRefSelector: string;
  pinnedServiceInstanceId: string;
  pinnedAudience: string;
  pinnedRingRevision: number;
  pinnedAssertionKeys: readonly { kid: string; keyVersion: number; publicKey: string }[];
};

export type SetWorkflowHeraldSourceStatusRequest = {
  expectedSourceRevision: number;
  status: "active" | "disabled";
};

export type BindWorkflowHeraldSourceRequest = {
  expectedSourceRevision: number;
  workflowId: string;
  workflowVersion: number;
  triggerId: string;
  inputMapping: readonly {
    /** Event contract field ids are authorable and contract-specific. */
    fieldId: string;
    inputId: string;
  }[];
};

export type BindWorkflowHeraldSourceResponse = {
  source: WorkflowHeraldSourceDetail;
  bindingId: string;
};

export type WorkflowHeraldManagementErrorCode =
  | "source_unknown"
  | "source_bootstrap_conflict"
  | "source_revision_conflict"
  | "source_not_disabled"
  | "source_not_ready"
  | "invalid_configuration"
  | "binding_conflict"
  | "workflow_version_unknown"
  | "unsupported_trigger";

export type WorkflowHeraldManagementTriggerProjection = {
  trigger: WorkflowExternalEventTriggerDefinition;
  sourceId: string;
  readiness: "ready" | "not_ready" | "unknown";
};
