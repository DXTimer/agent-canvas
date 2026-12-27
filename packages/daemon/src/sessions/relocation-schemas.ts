/**
 * Trust-boundary schemas for the signed daemon-to-daemon relocation RPC legs
 * in `sessions/http-routes.ts` (issue #9 item 5(b) / U14): the four
 * workspace-transfer routes (`preflight`, `prepare`, `activate`, `cleanup`
 * — the latter two carry no body) and the five provider-relocation legs
 * (`stage`, `preflight`, `validate`, `activate`, `rollback`), all gated by
 * `requiredSignedHostId`. These bodies never cross into `packages/control`
 * (`api-routes-sessions.ts` notes this explicitly), so their request types
 * live in `sessions/workspace-transfer.ts` / `sessions/provider-relocation-rpc.ts`
 * rather than `@agent-canvas/shared` — and so do their schemas, here,
 * daemon-local, rather than under `packages/shared/src/schemas/` alongside
 * the rest of item 5(b): a shared-package schema cannot be typed against a
 * daemon-local request type without shared depending on daemon, which is the
 * wrong direction. This is a deliberate correction of the plan's stated file
 * layout (see the U14 write-up), not a scope reduction — every one of these
 * routes still gets a schema.
 *
 * All LOOSE (`z.looseObject`): a source and target daemon relocating a
 * session are exactly the "possibly different versions" pairing the wire-
 * compat rule protects, so an unrecognized field, or an unrecognized value
 * on an evolving discriminant (`phase`, `continuityMode`, `transport`,
 * checkpoint `kind`), must not fail validation here — it is typed
 * `z.string()` instead of a closed enum throughout. `session` — the full
 * `SessionRecord` carried by the provider-relocation legs — is intentionally
 * NOT modeled field-for-field: it is one of the largest, fastest-moving
 * types in the shared package (see `SessionRecord` in
 * `packages/shared/src/sessions.ts`), and re-deriving its shape here would
 * itself become exactly the kind of schema this unit's risk register warns
 * against (a schema that lags the type and starts rejecting valid fleet
 * traffic). Instead `sessionRecordSchema` proves only the handful of fields
 * this boundary actually depends on (`id`, `hostId`, `contextId`, required
 * scalars) and passes the rest through untouched.
 */
import { z } from "zod";
import type { SessionRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import type {
  PrepareWorkspaceTransferRequest,
  WorkspaceTransferPreflightRequest,
} from "./workspace-transfer";
import type {
  ProviderRelocationContextRequest,
  ProviderRelocationStageRequest,
} from "./provider-relocation-rpc";
import type {
  SessionRelocationCheckpointTransfer,
  SessionRelocationTargetDescriptor,
} from "./relocation-adapters";

export const sessionRelocationOperationSchema: z.ZodType<SessionRelocationOperation> =
  z.looseObject({
    id: z.string(),
    idempotencyKey: z.string(),
    sessionId: z.string(),
    sourceHostId: z.string(),
    targetHostId: z.string(),
    targetWorkspacePath: z.string().optional(),
    basePlacementEpoch: z.number(),
    targetPlacementEpoch: z.number(),
    phase: z.string(),
    message: z.string(),
    attempt: z.number(),
    targetAdapterSessionId: z.string().optional(),
    quiesceRef: z.string().optional(),
    checkpointRef: z.string().optional(),
    workspaceTransferRef: z.string().optional(),
    importRef: z.string().optional(),
    validationRef: z.string().optional(),
    continuityMode: z.string().optional(),
    providerMetadata: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
    rollbackError: z.string().optional(),
    failurePhase: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    committedAt: z.string().optional(),
    completedAt: z.string().optional(),
    rolledBackAt: z.string().optional(),
  }) as unknown as z.ZodType<SessionRelocationOperation>;

/**
 * Shallow, on-purpose: see the module doc comment. Validates only the
 * required scalar identity fields every relocation leg's handler reads or
 * logs; everything else — including every optional substructure
 * (`placement`, `launchOptions`, `runtimeAttachment`, `contextSnapshot`,
 * etc.) — passes through as `z.looseObject` extras.
 */
const sessionRecordSchema: z.ZodType<SessionRecord> = z.looseObject({
  id: z.string(),
  hostId: z.string(),
  contextId: z.string(),
  runtimeAdapter: z.string(),
  status: z.string(),
  title: z.string(),
  prompt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) as unknown as z.ZodType<SessionRecord>;

const sessionRelocationTargetDescriptorSchema: z.ZodType<SessionRelocationTargetDescriptor> =
  z.looseObject({
    transport: z.string(),
    providerInstanceId: z.string().optional(),
  }) as unknown as z.ZodType<SessionRelocationTargetDescriptor>;

const sessionRelocationCheckpointTransferSchema: z.ZodType<SessionRelocationCheckpointTransfer> =
  z.looseObject({
    schemaVersion: z.literal(1),
    kind: z.string(),
    operationId: z.string(),
    attempt: z.number(),
    sourceHostId: z.string(),
    targetHostId: z.string(),
    targetPlacementEpoch: z.number(),
    checkpointRef: z.string(),
    continuityMode: z.string(),
    payload: z.unknown(),
    payloadSizeBytes: z.number(),
    payloadSha256: z.string(),
  }) as unknown as z.ZodType<SessionRelocationCheckpointTransfer>;

export const workspaceTransferPreflightRequestSchema: z.ZodType<WorkspaceTransferPreflightRequest> =
  z.looseObject({
    sourceHostId: z.string(),
    targetHostId: z.string(),
    targetPath: z.string(),
    repositoryIdentity: z.string(),
  });

export const prepareWorkspaceTransferRequestSchema: z.ZodType<PrepareWorkspaceTransferRequest> =
  z.looseObject({
    sourceHostId: z.string(),
    sourceBaseUrl: z.string(),
    targetHostId: z.string(),
    targetPath: z.string(),
    capsuleRef: z.string(),
    manifestSha256: z.string(),
    manifestSizeBytes: z.number(),
    blobPlan: z.array(z.looseObject({ sha256: z.string(), sizeBytes: z.number() })),
    correlationId: z.string(),
  });

export const providerRelocationContextRequestSchema: z.ZodType<ProviderRelocationContextRequest> =
  z.looseObject({
    operation: sessionRelocationOperationSchema,
    session: sessionRecordSchema,
    target: sessionRelocationTargetDescriptorSchema,
    targetWorkspacePath: z.string(),
  });

export const providerRelocationStageRequestSchema: z.ZodType<ProviderRelocationStageRequest> =
  z.looseObject({
    operation: sessionRelocationOperationSchema,
    session: sessionRecordSchema,
    target: sessionRelocationTargetDescriptorSchema,
    targetWorkspacePath: z.string(),
    checkpoint: sessionRelocationCheckpointTransferSchema,
  });
