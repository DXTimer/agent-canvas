import type {
  WorkflowActor,
  WorkflowCapabilityReference,
  WorkflowExternalEventTriggerDefinition,
  WorkflowTriggerRuntimePolicy,
} from "./workflow-authoring";
import type { WorkflowExecutionSelection } from "./workflow-execution";

/** A closed, versioned event shape installed by trusted integration code. */
export type WorkflowExternalEventContract = {
  capabilityId: string;
  version: number;
  fields: ReadonlyArray<{ id: string; schema: Record<string, unknown> }>;
  /** Stable subject identity usable by subject-correlated triggers. */
  subjectKeyField?: string;
  /** Trusted repository mapping; never derived from event-supplied paths. */
  repositorySubject?: {
    repositoryIdField: string;
  };
};

/** Credential-free identity of the trusted binding that authenticated an event. */
export type WorkflowExternalEventIngressAuthority = {
  definitionId: string;
  definitionVersion: number;
  bindingDigest: string;
};

/**
 * Provider-neutral input accepted only after an adapter authenticates the
 * caller and normalizes an allowlisted contract. Raw provider payloads do not
 * cross this boundary.
 */
export type AuthenticatedWorkflowExternalEvent = {
  contract: WorkflowCapabilityReference;
  integrationId: string;
  factId: string;
  deliveryId: string;
  transport: string;
  /** sha256 of the authenticated transport envelope, used only for collision refusal. */
  payloadDigest: `sha256:${string}`;
  fields: Readonly<Record<string, unknown>>;
  observedAt: string;
  actor: WorkflowActor & { kind: "system" };
  /**
   * New strict-wait-capable adapters supply this exact trusted binding identity.
   * Omission remains temporarily representable for compatibility, but such an
   * event can never satisfy a strict external wait.
   */
  ingressAuthority?: WorkflowExternalEventIngressAuthority;
};

export type WorkflowTriggerDispatchStatus =
  | "pending"
  | "leased"
  | "started"
  | "completed"
  | "ignored_active_subject"
  | "ignored_stale"
  | "failed";

export type WorkflowTriggerReceipt = {
  id: string;
  contract: WorkflowCapabilityReference;
  integrationId: string;
  factId: string;
  factDigest: `sha256:${string}`;
  fields: Readonly<Record<string, unknown>>;
  actor: WorkflowActor & { kind: "system" };
  observedAt: string;
  acceptedAt: string;
  /** Absent only on legacy receipts, which are ineligible for strict waits. */
  ingressAuthority?: WorkflowExternalEventIngressAuthority;
};

export type WorkflowTriggerDelivery = {
  integrationId: string;
  deliveryId: string;
  receiptId: string;
  transport: string;
  payloadDigest: `sha256:${string}`;
  receivedAt: string;
};

export type WorkflowTriggerDispatch = {
  id: string;
  receiptId: string;
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  triggerId: string;
  trigger: WorkflowExternalEventTriggerDefinition;
  inputs: Readonly<Record<string, unknown>>;
  runtimePolicy: WorkflowTriggerRuntimePolicy;
  correlation: { kind: "event" | "subject"; key: string };
  status: WorkflowTriggerDispatchStatus;
  runId: string;
  attempts: number;
  priorDispatchId?: string;
  priorRunId?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  availableAt: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

export type AcceptWorkflowExternalEventResult = {
  receipt: WorkflowTriggerReceipt;
  delivery: WorkflowTriggerDelivery;
  dispatches: readonly WorkflowTriggerDispatch[];
  duplicateFact: boolean;
  duplicateDelivery: boolean;
};

/** Input to the existing, trusted profile/context selection integration. */
export type ResolveWorkflowTriggerRuntimeInput = {
  policy: WorkflowTriggerRuntimePolicy;
  event: WorkflowTriggerReceipt;
  contract: WorkflowExternalEventContract;
};

export type StartWorkflowTriggerRunInput = {
  runId: string;
  workflowId: string;
  version: number;
  workflowDigest: string;
  inputs: Readonly<Record<string, unknown>>;
  selection: WorkflowExecutionSelection;
  dispatchLease: { owner: string; claimAttempt: number };
  startedBy: WorkflowActor & { kind: "system" };
  trigger: {
    dispatchId: string;
    receiptId: string;
    triggerId: string;
    contract: WorkflowCapabilityReference;
    integrationId: string;
    factId: string;
  };
};
