import type {
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasRecord,
  ComposeCanvasContextResponse,
} from "./canvas";
import type { DaemonReleaseMetadata, FleetFailure, HostRecord } from "./host";
import type {
  FilesystemContextRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  WorkspaceCleanupOperation,
} from "./projects";
import type { PreviewEnvironment } from "./preview";
import type { GitHubPullRequestRecord, SessionPullRequestRecord } from "./pull-requests";
import type { ProviderInstanceRecord, ProviderTransport, RuntimeEvent } from "./provider-runtime";
import type { RuntimeAdapter } from "./runtime";
import type { SecretsSnapshotResponse } from "./secrets";
import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionLaunchOperation,
  SessionRelocationOperation,
  SessionUsageRecord,
} from "./sessions";

export * from "./canvas";
export * from "./deployment";
export * from "./automations";
export * from "./backup";
export * from "./context-enabled-work";
export * from "./credential-backends";
export * from "./external-data";
export * from "./file-import";
export * from "./image-edit";
export * from "./integrations";
export * from "./integration-authorizations";
export * from "./integration-credential-inputs";
export * from "./human-control";
export * from "./runtime";
export * from "./host";
export * from "./library";
export * from "./preview";
export * from "./projects";
export * from "./pull-requests";
export * from "./provider-runtime";
export * from "./codex-runtime";
export * from "./claude-runtime";
export * from "./provider-continuation";
export * from "./claude-profile-status";
export * from "./runtime-observation";
export * from "./session-discovery";
export * from "./secrets";
export * from "./secret-environments";
export * from "./project-environment-management";
export * from "./sessions";
export * from "./api-routes-speech";
// The runtime-event stream filter contract (grammar + matcher) shared by the
// daemon broadcaster, the control-side EventSource client, and the fleet
// re-broadcaster.
export * from "./api-routes-events";
export * from "./workflow-api";
export * from "./workflow-authoring";
export * from "./workflow-authoring-proposal";
export * from "./workflow-selected-authoring";
export * from "./workflow-control";
export * from "./workflow-external-event-catalog";
export * from "./workflow-execution";
export * from "./workflow-execution-profiles";
export * from "./workflow-attention";
export * from "./workflow-improvement";
export * from "./workflow-extraction";
export * from "./api-routes-workflow-extraction";
export * from "./api-routes-workflow-improvement";
export * from "./workflow-json-schema";
export * from "./workflow-triggers";
export * from "./workflow-herald-admission";
export * from "./workflow-herald-management";
export * from "./generic-webhook-trigger-v3";
export * from "./api-routes-workflow-herald";
export * from "./api-routes-workflow-execution";
export * from "./api-routes-workflow-external-events";
export * from "./workflow-domain";
export {
  workflowDraftMutationSchema,
  workflowExecutableDocumentV5Schema,
} from "./schemas/workflow-authoring";
export * from "./workflow-pr-readiness";

export type SnapshotResponse = {
  /**
   * Fleet-read outcome. Present only on the fleet-scope response (`GET
   * /api/snapshot`), which is served to the local control UI. The
   * `?scope=local` response — the only snapshot shape paired daemons of
   * possibly different versions exchange — stays byte-identical and omits
   * both fields. `partial` is true when at least one paired host could not be
   * reached, so the UI can say "this view is incomplete" instead of silently
   * dropping that machine's rows.
   */
  partial?: boolean;
  failures?: FleetFailure[];
  host?: HostRecord;
  hosts?: HostRecord[];
  contexts: FilesystemContextRecord[];
  projects?: ProjectRecord[];
  deployments?: ProjectDeploymentRecord[];
  secrets?: SecretsSnapshotResponse;
  sessions: SessionRecord[];
  sessionLaunches?: SessionLaunchOperation[];
  workspaceCleanups?: WorkspaceCleanupOperation[];
  events: NormalizedEventRecord[];
  usage?: SessionUsageRecord[];
  attention?: AttentionItemRecord[];
  canvases?: CanvasRecord[];
  canvasNodes: CanvasGraphNodeRecord[];
  canvasLinks?: CanvasLinkRecord[];
  canvasFrames?: CanvasFrameRecord[];
  // The enabled provider instances (the "catalog of harnesses" the composer
  // profile picker selects from). Carried on the initial snapshot so the client
  // has the registry on first load; instances are static this slice, so there is
  // no SSE delta for them — `GET /api/provider-instances` serves the same list.
  providerInstances?: ProviderInstanceRecord[];
  pullRequests?: GitHubPullRequestRecord[];
  sessionPullRequests?: SessionPullRequestRecord[];
};

export type BootstrapResponse = {
  version: 1;
  scope: "local" | "fleet";
  generatedAt: string;
  partial: boolean;
  freshness: Array<{
    hostId: string;
    state: "fresh" | "stale" | "missing";
    observedAt?: string;
    error?: string;
  }>;
  failures: FleetFailure[];
  truncated: {
    contexts: boolean;
    projects: boolean;
    deployments: boolean;
    sessions: boolean;
    attention: boolean;
    canvases: boolean;
  };
  hosts: HostRecord[];
  contexts: FilesystemContextRecord[];
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
  sessions: SessionRecord[];
  sessionLaunches?: SessionLaunchOperation[];
  workspaceCleanups?: WorkspaceCleanupOperation[];
  events: NormalizedEventRecord[];
  attention: AttentionItemRecord[];
  canvases: CanvasRecord[];
  providerInstances: ProviderInstanceRecord[];
  pullRequests?: GitHubPullRequestRecord[];
  sessionPullRequests?: SessionPullRequestRecord[];
};

// The provider instances served by GET /api/provider-instances. The default
// (no query) returns ENABLED instances only — the profile catalog the composer
// picker selects from, mirrored on the snapshot's `providerInstances`.
// `?scope=all` returns EVERY instance (enabled + disabled), which the settings
// management panel needs so a disabled profile can be re-enabled.
export type ProviderInstancesResponse = {
  instances: ProviderInstanceRecord[];
};

// Create a new custom provider instance (profile / harness). `id` must be a
// unique lowercase-dashes slug; `transport` must be valid for `kind`
// (`isValidTransportForKind`). `hostId` defaults to the local daemon host.
export type CreateProviderInstanceRequest = {
  id: string;
  kind: RuntimeAdapter;
  transport: ProviderTransport;
  label: string;
  config?: Record<string, unknown>;
  enabled?: boolean;
  hostId?: string;
};

// Patch an existing instance. Every field is optional; the instance's `id` and
// `kind` are immutable (routing keys). Editing a seeded default is allowed.
export type UpdateProviderInstanceRequest = {
  label?: string;
  transport?: ProviderTransport;
  config?: Record<string, unknown>;
  enabled?: boolean;
};

// Create/update return the touched record plus the full instance list (all
// instances, enabled + disabled) so the client refreshes its catalog in one hop.
export type ProviderInstanceMutationResponse = {
  instance: ProviderInstanceRecord;
  instances: ProviderInstanceRecord[];
};

export type DeleteProviderInstanceResponse = {
  ok: boolean;
  deletedInstanceId?: string;
  instances: ProviderInstanceRecord[];
};

// Transport envelope for the persisted RuntimeEvent stream. `sequence` is
// monotonic within one session and is assigned by the daemon after the provider
// emits the canonical event. Keeping it outside RuntimeEvent preserves the
// provider-neutral event contract while giving reconnect/replay an exact cursor.
export type SequencedRuntimeEvent = {
  sequence: number;
  event: RuntimeEvent;
};

// Sequence-aware backfill of the bounded per-session RuntimeEvent buffer,
// ordered oldest->newest. `reset` tells the client that its requested cursor was
// absent or fell outside retention, so the returned window replaces the base;
// otherwise the items incrementally extend the client's current window.
export type RuntimeEventsResponse = {
  events: SequencedRuntimeEvent[];
  lastSequence: number;
  reset: boolean;
  /** Authoritative lifecycle at lastSequence, independent of token retention. */
  approvals?: import("./provider-runtime").ApprovalLifecycleRecord[];
};

export type SseDelta =
  | { kind: "deployment_access_changed" }
  | { kind: "hello"; timestamp: string }
  | { kind: "work_updated"; hostId: string }
  | { kind: "event"; event: NormalizedEventRecord }
  // The raw, canonical ProviderRuntime event stream, broadcast IN ADDITION to the
  // coarse `event` (NormalizedEventRecord) projection. Clients fold this into the
  // rich per-session timeline view-model; the NormalizedEventRecord path is
  // unchanged and remains the source of the events list / attention.
  | { kind: "runtime_event"; event: RuntimeEvent; sequence: number }
  | {
      kind: "session_activity";
      sessionId: string;
      hostId: string;
      placementEpoch: number;
      summary: import("./sessions").RuntimeSessionSummary;
    }
  | { kind: "usage"; usage: SessionUsageRecord }
  | { kind: "session_status"; session: SessionRecord }
  | { kind: "session_launch"; operation: SessionLaunchOperation }
  | { kind: "session_relocation"; operation: SessionRelocationOperation }
  | { kind: "workspace_cleanup"; operation: WorkspaceCleanupOperation }
  | { kind: "session_deleted"; sessionId: string }
  | { kind: "host_status"; host: HostRecord }
  | { kind: "attention"; item: AttentionItemRecord }
  | {
      kind: "pull_request";
      pullRequest: GitHubPullRequestRecord;
      associations: SessionPullRequestRecord[];
    }
  | { kind: "preview"; environment: PreviewEnvironment }
  /**
   * A bridged remote host's event stream was re-established after a gap.
   *
   * The controller's own connection to the browser never dropped, so the client
   * has no way to notice that one host's deltas went missing for a while. This
   * says so, and the client reloads rather than trusting what it has.
   *
   * Safe across mixed versions in both directions: an older client falls off
   * the end of its delta switch and ignores it, and an older daemon simply
   * never sends one.
   */
  | { kind: "resync"; hostId: string }
  | { kind: "canvas"; canvasId: string };

export type RegisterHostRequest = {
  address: string;
  user: string;
  auth: { kind: "key"; keyPathOrValue: string } | { kind: "password"; value: string };
  pairingToken?: string;
  trust?: Partial<HostTrustSettings>;
};

export type RegisterHostResponse = {
  host: HostRecord;
};

export type SshAuthRequest =
  | { kind: "key"; keyPathOrValue: string }
  | { kind: "password"; value: string };

export type BootstrapHostRequest = {
  address: string;
  sshUser: string;
  sshPort?: number;
  sshAuth: SshAuthRequest;
  daemonPort?: number;
  installDir?: string;
  trust?: Partial<HostTrustSettings>;
};

export type BootstrapHostResponse = {
  host: HostRecord;
  release: DaemonReleaseMetadata;
};

export type UpdateHostDaemonRequest = {
  sshUser: string;
  sshPort?: number;
  sshAuth: SshAuthRequest;
  daemonPort?: number;
  installDir?: string;
  trust?: Partial<HostTrustSettings>;
};

export type UpdateHostDaemonResponse = {
  host: HostRecord;
  release: DaemonReleaseMetadata;
};

export type UpdateHostRequest = {
  address?: string;
  trust?: Partial<HostTrustSettings>;
};

export type UpdateHostResponse = {
  host: HostRecord;
};

export type TestConnectionResponse = {
  ok: boolean;
  detail?: string;
};

export type HostTrustSettings = {
  publicKey: string;
  pairedAt: string;
  approvedRoots: string[];
  allowedRuntimeAdapters: RuntimeAdapter[];
  terminalPermission: boolean;
  readOnly: boolean;
  allowedSourceSensitivities: import("./external-data").SourceSensitivity[];
};

export type DaemonIdentityResponse = {
  host: HostRecord;
  publicKey: string;
};

export type CreatePairingTokenResponse = {
  token: string;
  expiresAt: string;
};

export type CompletePairingRequest = {
  token: string;
  host: HostRecord;
  publicKey: string;
  proof: string;
  trust?: Partial<HostTrustSettings>;
};

export type CompletePairingResponse = {
  host: HostRecord;
  publicKey: string;
  proof: string;
  trust: HostTrustSettings;
};

export type PairHostRequest = {
  token: string;
  trust?: Partial<HostTrustSettings>;
};

export type ResolveAttentionRequest = {
  itemId: string;
  /** The record shown by the control app, checked again before applying its answer. */
  expectedTarget?: {
    hostId: string;
    sessionId: string | null;
    nodeId: string | null;
    type: string;
    createdAt: string;
    title: string;
    body?: string;
    suggestedActions?: string[];
  };
  answer?: string;
};

export type RunCanvasNodeResponse = {
  node: CanvasNodeRecord;
  session?: SessionRecord;
  sessionNode?: CanvasNodeRecord;
  generatedNodes?: CanvasNodeRecord[];
  composed: ComposeCanvasContextResponse;
  warnings: string[];
};
export * from "./work";
export * from "./conversation";
export * from "./code-review";
export * from "./workflow-primitives";
export * from "./api-routes-workflow-primitives";
export * from "./workflow-primitives-document";
export * from "./workflow-handler-authoring";
export * from "./workflow-handler-result";
export * from "./workflow-script-check";
export * from "./source-control";
export * from "./workflow-primitives-deployment";
export * from "./workflow-trigger-setup";
export * from "./claude-subscriptions";

export * from "./maestro";
