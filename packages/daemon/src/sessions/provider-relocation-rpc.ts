import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type {
  FilesystemContextRecord,
  HostRecord,
  ProviderInstanceRecord,
  SessionRecord,
  SessionRelocationOperation,
} from "@agent-canvas/shared";
import { appendSessionWorkspaceCopy, sessionPlacement } from "@agent-canvas/shared";
import { hostDaemonAddress } from "../hosts/records";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
  SessionRelocationCheckpointTransfer,
  SessionRelocationProviderResult,
  SessionRelocationTargetDescriptor,
} from "./relocation-adapters";
import type {
  createConversationRelocation,
  ConversationRelocationTransfer,
} from "./conversation-relocation";
import { CONVERSATION_RELOCATION_CAPABILITY } from "./conversation-relocation";
import type { WorkspaceTransferPrepared } from "./workspace-transfer";

const PROVIDER_RPC_TIMEOUT_MS = 5 * 60_000;
const SAFE_OPERATION_ID = /^[a-zA-Z0-9._-]{1,200}$/u;

export type ProviderRelocationContextRequest = {
  operation: SessionRelocationOperation;
  session: SessionRecord;
  target: SessionRelocationTargetDescriptor;
  targetWorkspacePath: string;
  conversationRequired?: boolean;
};

/**
 * Copy only durable, provider-neutral session metadata across the wire. In
 * particular, RuntimeAttachment describes a host-local live process/socket and
 * must never become relocation payload.
 */
function portableSession(
  session: SessionRecord,
  targetWorkspacePath: string,
  sourceContext?: FilesystemContextRecord,
): SessionRecord {
  const {
    runtimeAttachment: _runtimeAttachment,
    transport: _derivedTransport,
    ...durable
  } = session;
  const sourceSnapshot =
    durable.contextSnapshot ??
    (sourceContext
      ? {
          contextId: sourceContext.id,
          label: sourceContext.label,
          path: sourceContext.path,
          type: sourceContext.type,
          repoRoot: sourceContext.repo?.root,
          repoRemote: sourceContext.repo?.remote,
          branch: sourceContext.repo?.branch,
        }
      : undefined);
  const workspaceCopies = sourceContext
    ? appendSessionWorkspaceCopy(sourceSnapshot?.workspaceCopies, {
        contextId: sourceContext.id,
        hostId: sourceContext.hostId,
        path: sourceContext.path,
        type: sourceContext.type,
        managedBy: sourceContext.managedBy,
        ownerSessionId: sourceContext.ownerSessionId,
        createdFromContextId: sourceContext.createdFromContextId,
        createdAt: sourceContext.createdAt,
      })
    : sourceSnapshot?.workspaceCopies;
  return {
    ...durable,
    contextSnapshot: sourceSnapshot
      ? {
          ...sourceSnapshot,
          path: targetWorkspacePath,
          repoRoot: sourceSnapshot.repoRoot ? targetWorkspacePath : undefined,
          workspaceCopies,
        }
      : undefined,
  };
}

export type ProviderRelocationStageRequest = ProviderRelocationContextRequest & {
  checkpoint: SessionRelocationCheckpointTransfer;
  conversation?: ConversationRelocationTransfer;
};

export type ProviderRelocationPreflightResponse = {
  ready: true;
  conversationVersion?: 1;
  target: SessionRelocationTargetDescriptor;
};

export type ProviderRelocationImportResponse = {
  importRef: string;
} & SessionRelocationProviderResult;

export type ProviderRelocationValidationResponse = {
  validationRef?: string;
} & SessionRelocationProviderResult;

export type ProviderRelocationActivationResponse = {
  adapterSessionId?: string;
};

type TargetStageState =
  | "preflight"
  | "imported"
  | "validated"
  | "committed"
  | "activated"
  | "rolled_back";

type TargetStageRecord = {
  version: 1;
  identityHash: string;
  operation: SessionRelocationOperation;
  session: SessionRecord;
  requestedTarget: SessionRelocationTargetDescriptor;
  resolvedTarget: SessionRelocationTargetDescriptor;
  targetFingerprint?: string;
  targetWorkspacePath: string;
  stagedWorkspacePath?: string;
  checkpointSha256?: string;
  conversationRequired?: boolean;
  conversationDigest?: string;
  state: TargetStageState;
  importResult?: ProviderRelocationImportResponse;
  validationResult?: ProviderRelocationValidationResponse;
  activationResult?: ProviderRelocationActivationResponse;
  createdAt: string;
  updatedAt: string;
};

export function createRemoteSessionCheckpointRelocator({
  local,
  listHosts,
  fetchSignedJson,
  targetFor,
  targetWorkspacePathFor,
  sourceContextFor,
  conversation,
  maxRemoteAttempts = 3,
  retryDelayMs = 100,
}: {
  conversation?: Pick<
    ReturnType<typeof createConversationRelocation>,
    "required" | "preflight" | "exportSidecar" | "cleanupSource"
  >;
  local: SessionCheckpointRelocator;
  listHosts: () => HostRecord[];
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  targetFor: (context: SessionRelocationAdapterContext) => SessionRelocationTargetDescriptor;
  targetWorkspacePathFor: (context: SessionRelocationAdapterContext) => string | Promise<string>;
  sourceContextFor?: (context: SessionRelocationAdapterContext) => FilesystemContextRecord;
  maxRemoteAttempts?: number;
  retryDelayMs?: number;
}): SessionCheckpointRelocator {
  if (!Number.isSafeInteger(maxRemoteAttempts) || maxRemoteAttempts < 1) {
    throw new Error("Provider relocation remote attempts must be positive.");
  }
  const targetHost = (context: SessionRelocationAdapterContext) => {
    const host = listHosts().find((candidate) => candidate.id === context.operation.targetHostId);
    if (!host)
      throw new Error(`Unknown provider relocation target: ${context.operation.targetHostId}`);
    return host;
  };
  const request = async <T>(
    context: SessionRelocationAdapterContext,
    action: "preflight" | "stage" | "validate" | "activate" | "rollback",
    method: "POST" | "DELETE",
    extra: Record<string, unknown> = {},
  ) => {
    const host = targetHost(context);
    const url = `${hostDaemonAddress(host)}/api/session-relocations/${encodeURIComponent(context.operation.id)}/provider/${action}`;
    const targetWorkspacePath = await targetWorkspacePathFor(context);
    const body: ProviderRelocationContextRequest & Record<string, unknown> = {
      operation: context.operation,
      session: portableSession(context.session, targetWorkspacePath, sourceContextFor?.(context)),
      target: targetFor(context),
      targetWorkspacePath,
      conversationRequired: conversation?.required(context) || undefined,
      ...extra,
    };
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRemoteAttempts; attempt += 1) {
      try {
        return await fetchSignedJson<T>(host, url, PROVIDER_RPC_TIMEOUT_MS, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: context.signal,
        });
      } catch (error) {
        lastError = error;
        if (
          attempt === maxRemoteAttempts ||
          context.signal.aborted ||
          !retryableRemoteError(error)
        ) {
          throw error;
        }
        await abortableDelay(retryDelayMs * attempt, context.signal);
      }
    }
    throw lastError;
  };

  return {
    preflight: async (context) => {
      await conversation?.preflight(context);
      const required = conversation?.required(context);
      if (
        required &&
        !targetHost(context).capabilities.some(
          (capability) =>
            capability.id === CONVERSATION_RELOCATION_CAPABILITY && capability.available,
        )
      )
        throw new Error(
          "Target host cannot preserve structured conversation history. Upgrade it before relocation.",
        );
      await local.preflight(context);
      const response = await request<ProviderRelocationPreflightResponse>(
        context,
        "preflight",
        "POST",
      );
      if (required && response.conversationVersion !== 1)
        throw new Error("Target host did not confirm the conversation relocation protocol.");
    },
    quiesce: (context) => local.quiesce(context),
    snapshot: (context) => local.snapshot(context),
    exportCheckpoint: local.exportCheckpoint
      ? (context) => local.exportCheckpoint!(context)
      : undefined,
    stageCheckpoint: local.stageCheckpoint
      ? (context, transfer) => local.stageCheckpoint!(context, transfer)
      : undefined,
    importCheckpoint: async (context) => {
      if (!local.exportCheckpoint) {
        throw new Error("Provider adapter cannot export a cross-host checkpoint.");
      }
      const checkpoint = await local.exportCheckpoint(context);
      const sidecar = conversation?.required(context)
        ? await conversation.exportSidecar(context)
        : undefined;
      try {
        return await request<ProviderRelocationImportResponse>(context, "stage", "POST", {
          checkpoint,
          conversation: sidecar?.transfer,
        });
      } finally {
        sidecar?.release();
      }
    },
    validate: (context) =>
      request<ProviderRelocationValidationResponse>(context, "validate", "POST"),
    activateTarget: (context) =>
      request<ProviderRelocationActivationResponse>(context, "activate", "POST"),
    rollbackTarget: async (context) => {
      await request<{ rolledBack: true }>(context, "rollback", "DELETE");
    },
    resumeSource: (context) => local.resumeSource(context),
    cleanupSource: async (context) => {
      await local.cleanupSource(context);
      await conversation?.cleanupSource(context);
    },
  };
}

export function createProviderRelocationTargetService({
  localHostId,
  root,
  now,
  adapterFor,
  resolveTarget,
  assertTargetPathApproved,
  workspaceStatus,
  registerRuntime,
  prepareOwnership,
  finalizeOwnership,
  conversation,
  targetFingerprint,
}: {
  targetFingerprint?: (target: SessionRelocationTargetDescriptor) => string;
  conversation?: Pick<
    ReturnType<typeof createConversationRelocation>,
    "preflight" | "stage" | "activate" | "rollback"
  >;
  localHostId: string;
  root: string;
  now: () => string;
  adapterFor: (target: SessionRelocationTargetDescriptor) => SessionCheckpointRelocator;
  resolveTarget: (
    requested: SessionRelocationTargetDescriptor,
    session: SessionRecord,
  ) => SessionRelocationTargetDescriptor;
  assertTargetPathApproved: (path: string) => void | Promise<void>;
  workspaceStatus: (operationId: string) => Promise<WorkspaceTransferPrepared | undefined>;
  registerRuntime: (input: {
    operation: SessionRelocationOperation;
    session: SessionRecord;
    target: SessionRelocationTargetDescriptor;
    workspacePath: string;
  }) => void;
  prepareOwnership: (input: {
    operation: SessionRelocationOperation;
    session: SessionRecord;
    target: SessionRelocationTargetDescriptor;
    workspacePath: string;
  }) => void | Promise<void>;
  finalizeOwnership: (input: {
    operation: SessionRelocationOperation;
    session: SessionRecord;
    target: SessionRelocationTargetDescriptor;
    workspacePath: string;
    adapterSessionId?: string;
  }) => void | Promise<void>;
}) {
  const reservedProfiles = new Map<string, string>();
  const reserve = (record: TargetStageRecord) => {
    if (
      record.resolvedTarget.providerInstanceId &&
      record.state !== "activated" &&
      record.state !== "rolled_back"
    )
      reservedProfiles.set(record.operation.id, record.resolvedTarget.providerInstanceId);
    else reservedProfiles.delete(record.operation.id);
  };
  const operationSegment = (operationId: string) =>
    createHash("sha256").update(operationId).digest("hex");
  const recordPath = (operationId: string) => {
    assertOperationId(operationId);
    return join(root, "operations", `${operationSegment(operationId)}.json`);
  };
  const preflightPath = (operationId: string) =>
    join(root, "preflight", operationSegment(operationId));
  const load = async (operationId: string): Promise<TargetStageRecord | undefined> => {
    try {
      const parsed = JSON.parse(
        await readFile(recordPath(operationId), "utf8"),
      ) as TargetStageRecord;
      if (parsed.version !== 1 || parsed.operation.id !== operationId) {
        throw new Error("Provider relocation target record is invalid.");
      }
      return parsed;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  };
  const save = async (record: TargetStageRecord) => {
    const path = recordPath(record.operation.id);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    await rename(temporary, path);
    reserve(record);
  };

  const contextFor = (record: TargetStageRecord, signal?: AbortSignal) =>
    ({
      operation: record.operation,
      session: record.session,
      signal: signal ?? new AbortController().signal,
    }) satisfies SessionRelocationAdapterContext;

  const assertCallerAndRequest = (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => {
    const { operation, session } = request;
    if (session.runtimeAttachment !== undefined) {
      throw new Error("Provider relocation payload contains host-local live process state.");
    }
    assertOperationId(operation.id);
    if (
      signedSourceHostId !== operation.sourceHostId ||
      operation.targetHostId !== localHostId ||
      session.id !== operation.sessionId ||
      operation.targetPlacementEpoch !== operation.basePlacementEpoch + 1 ||
      !Number.isSafeInteger(operation.basePlacementEpoch) ||
      operation.basePlacementEpoch < 0 ||
      !isAbsolute(request.targetWorkspacePath)
    ) {
      throw new Error("Provider relocation request does not match the signed source or target.");
    }
    const placement = sessionPlacement(session);
    if (operation.phase === "committing") {
      if (
        placement.ownerHostId !== localHostId ||
        placement.epoch !== operation.targetPlacementEpoch
      ) {
        throw new Error("Provider activation has no committed target placement proof.");
      }
    } else if (
      placement.ownerHostId !== operation.sourceHostId ||
      placement.epoch !== operation.basePlacementEpoch
    ) {
      throw new Error("Provider staging source placement is stale.");
    }
  };

  const requireRecord = async (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
  ) => {
    assertCallerAndRequest(request, signedSourceHostId);
    const record = await load(request.operation.id);
    if (!record || record.identityHash !== identityHash(request)) {
      throw new Error("Provider relocation target preflight record is unavailable or mismatched.");
    }
    if (targetFingerprint && record.targetFingerprint !== targetFingerprint(record.resolvedTarget))
      throw new Error("Relocation target provider configuration changed after preflight.");
    record.operation = request.operation;
    record.session = request.session;
    record.updatedAt = now();
    return record;
  };

  const preflight = async (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<ProviderRelocationPreflightResponse> => {
    assertCallerAndRequest(request, signedSourceHostId);
    if (request.operation.phase !== "preflight") {
      throw new Error("Provider target preflight requires the preflight phase.");
    }
    if (request.conversationRequired && !conversation)
      throw new Error("Conversation relocation is unsupported on this target.");
    await conversation?.preflight({
      operation: request.operation,
      session: request.session,
      signal: signal ?? new AbortController().signal,
    });
    await assertTargetPathApproved(request.targetWorkspacePath);
    const resolvedTarget = resolveTarget(request.target, request.session);
    const existing = await load(request.operation.id);
    const hash = identityHash(request);
    if (existing && existing.identityHash !== hash) {
      throw new Error("Provider target preflight conflicts with existing staged state.");
    }
    const timestamp = now();
    const record: TargetStageRecord = existing ?? {
      version: 1,
      identityHash: hash,
      operation: request.operation,
      session: request.session,
      requestedTarget: request.target,
      resolvedTarget,
      targetFingerprint: targetFingerprint?.(resolvedTarget),
      targetWorkspacePath: request.targetWorkspacePath,
      conversationRequired: request.conversationRequired,
      state: "preflight",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (record.state === "rolled_back") {
      record.targetFingerprint = targetFingerprint?.(resolvedTarget);
      record.state = "preflight";
      record.importResult = undefined;
      record.validationResult = undefined;
      record.activationResult = undefined;
      record.checkpointSha256 = undefined;
    }
    if (targetFingerprint && record.targetFingerprint !== targetFingerprint(resolvedTarget))
      throw new Error("Relocation target provider configuration changed after preflight.");
    record.operation = request.operation;
    record.session = request.session;
    record.resolvedTarget = resolvedTarget;
    record.updatedAt = timestamp;
    reserve(record);
    const privatePreflightPath = preflightPath(record.operation.id);
    await mkdir(privatePreflightPath, { recursive: true, mode: 0o700 });
    registerRuntime({
      operation: record.operation,
      session: record.session,
      target: resolvedTarget,
      workspacePath: privatePreflightPath,
    });
    try {
      await adapterFor(resolvedTarget).preflightTarget?.(contextFor(record, signal));
      if (targetFingerprint && record.targetFingerprint !== targetFingerprint(resolvedTarget))
        throw new Error("Relocation target provider configuration changed during preflight.");
    } catch (error) {
      if (!existing) reservedProfiles.delete(record.operation.id);
      throw error;
    } finally {
      await rm(privatePreflightPath, { recursive: true, force: true });
    }
    await save(record);
    return {
      ready: true,
      target: resolvedTarget,
      ...(conversation ? { conversationVersion: 1 as const } : {}),
    };
  };

  const stage = async (
    request: ProviderRelocationStageRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<ProviderRelocationImportResponse> => {
    const record = await requireRecord(request, signedSourceHostId);
    if (request.operation.phase !== "importing") {
      throw new Error("Provider checkpoint staging requires the importing phase.");
    }
    const workspace = await workspaceStatus(request.operation.id);
    if (!workspace || workspace.targetPath !== record.targetWorkspacePath || workspace.activated) {
      throw new Error("Provider checkpoint staging has no matching inactive workspace.");
    }
    record.stagedWorkspacePath = workspace.stagedPath;
    registerRuntime({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath: workspace.stagedPath,
    });
    const adapter = adapterFor(record.resolvedTarget);
    if (!adapter.stageCheckpoint) {
      throw new Error("Target provider adapter cannot stage a cross-host checkpoint.");
    }
    const context = contextFor(record, signal);
    if (record.conversationRequired) {
      if (!conversation || !request.conversation)
        throw new Error("Required conversation sidecar is missing.");
      if (
        record.conversationDigest &&
        record.conversationDigest !== request.conversation.manifest.sha256
      )
        throw new Error("Conversation sidecar changed across retry.");
      await conversation.stage(context, request.conversation, workspace.stagedPath);
      record.conversationDigest = request.conversation.manifest.sha256;
    } else if (request.conversation) throw new Error("Unexpected conversation sidecar.");
    await adapter.stageCheckpoint(context, request.checkpoint);
    const imported = await adapter.importCheckpoint(context);
    if (!imported.importRef) throw new Error("Target provider import returned no reference.");
    if (record.importResult && JSON.stringify(record.importResult) !== JSON.stringify(imported)) {
      throw new Error("Target provider import changed across an idempotent retry.");
    }
    record.checkpointSha256 = request.checkpoint.payloadSha256;
    record.importResult = imported;
    record.state = "imported";
    record.updatedAt = now();
    await save(record);
    return imported;
  };

  const validate = async (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<ProviderRelocationValidationResponse> => {
    const record = await requireRecord(request, signedSourceHostId);
    if (request.operation.phase !== "validating" || !record.importResult) {
      throw new Error("Provider target validation requires an imported checkpoint.");
    }
    const workspace = await workspaceStatus(request.operation.id);
    if (!workspace || workspace.activated || workspace.targetPath !== record.targetWorkspacePath) {
      throw new Error("Provider target validation workspace is unavailable or already active.");
    }
    registerRuntime({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath: workspace.stagedPath,
    });
    const result =
      (await adapterFor(record.resolvedTarget).validate(contextFor(record, signal))) ?? {};
    if (
      record.validationResult &&
      JSON.stringify(record.validationResult) !== JSON.stringify(result)
    ) {
      throw new Error("Target provider validation changed across an idempotent retry.");
    }
    record.validationResult = result;
    record.state = "validated";
    record.updatedAt = now();
    await save(record);
    return result;
  };

  const activate = async (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<ProviderRelocationActivationResponse> => {
    const record = await requireRecord(request, signedSourceHostId);
    if (request.operation.phase !== "committing" || !record.validationResult) {
      throw new Error("Provider target activation requires committed validated state.");
    }
    const workspace = await workspaceStatus(request.operation.id);
    if (!workspace?.activated || workspace.targetPath !== record.targetWorkspacePath) {
      throw new Error("Provider target activation requires the committed workspace.");
    }
    registerRuntime({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath: workspace.targetPath,
    });
    await prepareOwnership({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath: workspace.targetPath,
    });
    if (record.conversationRequired) {
      if (!conversation || !record.conversationDigest)
        throw new Error("Required conversation sidecar has not been staged.");
      await conversation.activate(contextFor(record, signal));
    }
    record.state = "committed";
    record.updatedAt = now();
    await save(record);
    const activation =
      record.activationResult ??
      (await adapterFor(record.resolvedTarget).activateTarget(contextFor(record, signal))) ??
      {};
    await finalizeOwnership({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath: workspace.targetPath,
      adapterSessionId: activation.adapterSessionId,
    });
    record.activationResult = activation;
    record.state = "activated";
    record.updatedAt = now();
    await save(record);
    await adapterFor(record.resolvedTarget).cleanupTarget?.(contextFor(record, signal));
    return activation;
  };

  const rollback = async (
    request: ProviderRelocationContextRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ) => {
    const record = await requireRecord(request, signedSourceHostId);
    if (request.operation.phase !== "rolling_back") {
      throw new Error("Provider target rollback requires the rolling_back phase.");
    }
    if (record.state === "committed" || record.state === "activated") {
      throw new Error("Committed provider target state cannot be rolled back.");
    }
    const workspace = await workspaceStatus(request.operation.id);
    registerRuntime({
      operation: record.operation,
      session: record.session,
      target: record.resolvedTarget,
      workspacePath:
        workspace?.stagedPath ?? record.stagedWorkspacePath ?? dirname(record.targetWorkspacePath),
    });
    const adapter = adapterFor(record.resolvedTarget);
    const context = contextFor(record, signal);
    if (record.conversationRequired) await conversation?.rollback(context);
    await adapter.rollbackTarget(context);
    // On the target daemon, the received checkpoint is stored in the adapter's
    // source-shaped repository so import code can validate the same schema. It
    // is still target staging and must be removed with the rolled-back import.
    await adapter.cleanupSource(context);
    record.state = "rolled_back";
    record.updatedAt = now();
    await save(record);
    return { rolledBack: true as const };
  };

  const inspect = (operationId: string) => load(operationId);

  const recoverReservations = async () => {
    const files = await readdir(join(root, "operations")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const record = JSON.parse(
        await readFile(join(root, "operations", file), "utf8"),
      ) as TargetStageRecord;
      if (
        record.version !== 1 ||
        recordPath(record.operation.id) !== join(root, "operations", file)
      )
        throw new Error("Invalid target relocation reservation record.");
      reserve(record);
    }
  };
  return {
    preflight,
    stage,
    validate,
    activate,
    rollback,
    inspect,
    recoverReservations,
    isProviderReserved: (instanceId: string) => [...reservedProfiles.values()].includes(instanceId),
  };
}

function identityHash(request: ProviderRelocationContextRequest) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        conversationRequired: request.conversationRequired === true,
        operationId: request.operation.id,
        sessionId: request.operation.sessionId,
        sourceHostId: request.operation.sourceHostId,
        targetHostId: request.operation.targetHostId,
        basePlacementEpoch: request.operation.basePlacementEpoch,
        targetPlacementEpoch: request.operation.targetPlacementEpoch,
        targetWorkspacePath: request.targetWorkspacePath,
        target: request.target,
      }),
    )
    .digest("hex");
}

function assertOperationId(operationId: string) {
  if (!SAFE_OPERATION_ID.test(operationId)) {
    throw new Error("Provider relocation operation id is invalid.");
  }
}

function isMissing(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function retryableRemoteError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = Number(message.match(/^(\d{3})\b/u)?.[1]);
  return (
    !Number.isFinite(status) || status === 408 || status === 425 || status === 429 || status >= 500
  );
}

function abortableDelay(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Relocation aborted."));
  return new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      resolvePromise();
    };
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Relocation aborted."));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function providerInstanceDescriptor(
  instance: ProviderInstanceRecord,
): SessionRelocationTargetDescriptor {
  return { transport: instance.transport, providerInstanceId: instance.id };
}
