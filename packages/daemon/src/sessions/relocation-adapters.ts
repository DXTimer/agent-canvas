import type {
  ProviderTransport,
  SessionContinuityMode,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";

/**
 * Every adapter method must be idempotent for `operation.id`. Persisted opaque
 * refs from earlier attempts are supplied on `operation` so implementations can
 * reuse or reconcile already-created artifacts after a daemon restart.
 */
export type SessionRelocationAdapterContext = {
  operation: SessionRelocationOperation;
  session: SessionRecord;
  signal: AbortSignal;
};

export type SessionRelocationProviderResult = {
  continuityMode?: SessionContinuityMode;
  /** Must contain provider/session evidence only; credentials are forbidden. */
  providerMetadata?: Record<string, unknown>;
};

/**
 * Credential-free, digest-bound provider state sent from the authoritative
 * source daemon to the target daemon. Implementations must include session
 * content only; provider configuration, auth, environment, and process state
 * are outside this contract.
 */
export type SessionRelocationCheckpointTransfer = {
  schemaVersion: 1;
  kind: "codex" | "claude";
  operationId: string;
  attempt: number;
  sourceHostId: string;
  targetHostId: string;
  targetPlacementEpoch: number;
  checkpointRef: string;
  continuityMode: SessionContinuityMode;
  payload: unknown;
  payloadSizeBytes: number;
  payloadSha256: string;
};

export type SessionRelocationTargetDescriptor = {
  transport: ProviderTransport;
  providerInstanceId?: string;
};

/** Provider/harness-specific checkpoint and restore boundary. */
export interface SessionCheckpointRelocator {
  preflight(context: SessionRelocationAdapterContext): Promise<void>;
  /** Validate the local target provider/capabilities without activating it. */
  preflightTarget?(context: SessionRelocationAdapterContext): Promise<void>;
  quiesce(context: SessionRelocationAdapterContext): Promise<{ quiesceRef?: string } | void>;
  snapshot(context: SessionRelocationAdapterContext): Promise<
    {
      checkpointRef: string;
      continuityMode: SessionContinuityMode;
    } & SessionRelocationProviderResult
  >;
  /** Serialize only the provider/session checkpoint selected by `checkpointRef`. */
  exportCheckpoint?(
    context: SessionRelocationAdapterContext,
  ): Promise<SessionRelocationCheckpointTransfer>;
  /** Persist and validate a signed checkpoint on the target before import. */
  stageCheckpoint?(
    context: SessionRelocationAdapterContext,
    transfer: SessionRelocationCheckpointTransfer,
  ): Promise<void>;
  importCheckpoint(
    context: SessionRelocationAdapterContext,
  ): Promise<{ importRef: string } & SessionRelocationProviderResult>;
  validate(
    context: SessionRelocationAdapterContext,
  ): Promise<({ validationRef?: string } & SessionRelocationProviderResult) | void>;
  /** Activate the staged target only after the authoritative placement CAS. */
  activateTarget(
    context: SessionRelocationAdapterContext,
  ): Promise<{ adapterSessionId?: string } | void>;
  rollbackTarget(context: SessionRelocationAdapterContext): Promise<void>;
  /** Remove target-side checkpoint/import artifacts without undoing activation. */
  cleanupTarget?(context: SessionRelocationAdapterContext): Promise<void>;
  resumeSource(context: SessionRelocationAdapterContext): Promise<void>;
  /** Remove source-side checkpoint staging after commit or rollback. */
  cleanupSource(context: SessionRelocationAdapterContext): Promise<void>;
}

/** Workspace-byte transport boundary; no snapshot engine is assumed here. */
export interface SessionWorkspaceRelocator {
  preflight(context: SessionRelocationAdapterContext): Promise<void>;
  transfer(
    context: SessionRelocationAdapterContext,
  ): Promise<{ workspaceTransferRef?: string } | void>;
  /** Atomically expose the verified target workspace only after placement CAS. */
  activateTarget(context: SessionRelocationAdapterContext): Promise<void>;
  rollbackTarget(context: SessionRelocationAdapterContext): Promise<void>;
}
