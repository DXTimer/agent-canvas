import { randomUUID } from "node:crypto";
import {
  defaultInstanceIdForDriver,
  RELOCATED_WORKSPACE_CONTEXT_TYPE,
  sessionPlacement,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type ProviderTransport,
  type SessionRecord,
} from "@agent-canvas/shared";
import { providerInstanceDescriptor } from "./provider-relocation-rpc";
import type {
  SessionRelocationAdapterContext,
  SessionRelocationTargetDescriptor,
} from "./relocation-adapters";
import { verifyLocalClaudeTranscript } from "./claude-session-relocator";
import type { ProviderService } from "./provider-runtime/provider-service";
import {
  getProviderInstance,
  getProviderSessionBinding,
  listProviderInstances,
  type SessionStoreDatabase,
} from "./store";
import type { LiveTerminalBackend } from "../terminal/backends";

export type RelocationTargetRuntime = {
  target: SessionRelocationTargetDescriptor;
  instance: ProviderInstanceRecord;
  context: FilesystemContextRecord;
};

export type RelocationRuntimeRegistryDeps = {
  db: SessionStoreDatabase;
  hostId: string;
  now: () => string;
  stableId: (seed: string) => string;
  listContexts: () => FilesystemContextRecord[];
  isSupportedProviderInstance: (instance: ProviderInstanceRecord) => boolean;
  getStoredSession: (db: SessionStoreDatabase, sessionId: string) => SessionRecord | undefined;
  liveTerminalSessions: Map<string, LiveTerminalBackend>;
  updateSessionAdapterSessionId: (sessionId: string, adapterSessionId: string) => void;
  waitForAdapterSessionId: (
    sessionId: string,
    previousAdapterSessionId?: string,
  ) => Promise<string>;
  providerService: Pick<ProviderService, "start" | "resume">;
  prepareRuntime?: (session: SessionRecord, instance: ProviderInstanceRecord) => Promise<void>;
  awaitNativeReadiness?: (session: SessionRecord, signal: AbortSignal) => Promise<void>;
};

/**
 * Owns the relocation runtime's mutable, per-operation state
 * (`relocationTargetRuntimes` / `relocationRuntimeStarted`) — verbatim
 * extraction from index.ts. This is a SINGLE instance-level Map/Set created
 * once inside this factory call and closed over by every returned function,
 * so state set through one method (e.g. `setTargetRuntime`) is visible to
 * every other method on the same registry instance (risk row 9).
 */
export function createRelocationRuntimeRegistry({
  db,
  hostId,
  now,
  stableId,
  listContexts,
  isSupportedProviderInstance,
  getStoredSession,
  liveTerminalSessions,
  updateSessionAdapterSessionId,
  waitForAdapterSessionId,
  providerService,
  awaitNativeReadiness,
  prepareRuntime,
}: RelocationRuntimeRegistryDeps) {
  const relocationTargetRuntimes = new Map<string, RelocationTargetRuntime>();
  const relocationRuntimeStarted = new Set<string>();

  function sourceRelocationContext(context: SessionRelocationAdapterContext) {
    const filesystemContext = listContexts().find(
      (candidate) => candidate.id === context.session.contextId && candidate.hostId === hostId,
    );
    if (!filesystemContext) throw new Error("Session source filesystem context is unavailable.");
    return filesystemContext;
  }

  function sourceRelocationInstance(context: SessionRelocationAdapterContext) {
    const binding = getProviderSessionBinding(db, context.session.id);
    const instanceId =
      binding?.providerInstanceId ?? defaultInstanceIdForDriver(context.session.runtimeAdapter);
    const found = getProviderInstance(db, instanceId);
    const instance = found?.enabled ? found : undefined;
    if (!instance || !isSupportedProviderInstance(instance)) {
      throw new Error(`Session provider instance ${instanceId} is unavailable.`);
    }
    return instance;
  }

  function targetRelocationRuntime(context: SessionRelocationAdapterContext) {
    const runtime = relocationTargetRuntimes.get(context.operation.id);
    if (!runtime) throw new Error("Provider relocation target runtime is unavailable.");
    return runtime;
  }

  function endpointRelocationContext(
    context: SessionRelocationAdapterContext,
    endpointHostId: string,
  ) {
    if (endpointHostId === context.operation.sourceHostId && endpointHostId === hostId) {
      return sourceRelocationContext(context);
    }
    if (endpointHostId === context.operation.targetHostId && endpointHostId === hostId) {
      return targetRelocationRuntime(context).context;
    }
    return undefined;
  }

  function endpointRelocationInstance(
    context: SessionRelocationAdapterContext,
    endpointHostId: string,
  ) {
    if (endpointHostId === context.operation.sourceHostId && endpointHostId === hostId) {
      return sourceRelocationInstance(context);
    }
    if (endpointHostId === context.operation.targetHostId && endpointHostId === hostId) {
      return targetRelocationRuntime(context).instance;
    }
    return undefined;
  }

  function relocationContextRecord(
    operationId: string,
    session: SessionRecord,
    workspacePath: string,
  ): FilesystemContextRecord {
    const snapshot = session.contextSnapshot;
    const timestamp = now();
    return {
      id: stableId(`relocated-context:${hostId}:${session.id}:${operationId}`),
      hostId,
      path: workspacePath,
      type: RELOCATED_WORKSPACE_CONTEXT_TYPE,
      label: snapshot?.label ?? session.title,
      repo:
        snapshot?.repoRemote || snapshot?.branch || snapshot?.repoRoot
          ? {
              root: workspacePath,
              remote: snapshot.repoRemote,
              branch: snapshot.branch,
              isWorktree: false,
            }
          : undefined,
      ownerSessionId: session.id,
      createdFromContextId: session.contextId,
      managedBy: "agent-canvas",
      cleanupPolicy: "retain",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
  }

  function resolveRelocationTarget(
    requested: SessionRelocationTargetDescriptor,
    session: SessionRecord,
  ) {
    const candidates = listProviderInstances(db).filter(
      (instance) =>
        instance.enabled &&
        instance.kind === session.runtimeAdapter &&
        isSupportedProviderInstance(instance),
    );
    const sameInstance = candidates.find(
      (instance) =>
        instance.id === requested.providerInstanceId && instance.transport === requested.transport,
    );
    const preferences: ProviderTransport[] =
      session.runtimeAdapter === "claude-code"
        ? [requested.transport, "claude-sdk", "claude-pty"]
        : [requested.transport, "codex-app-server", "codex-pty"];
    const selected =
      sameInstance ??
      preferences.flatMap((transport) =>
        candidates.filter((instance) => instance.transport === transport),
      )[0] ??
      sameInstance;
    if (!selected) {
      throw new Error(
        `No enabled target-local provider can relocate ${session.runtimeAdapter} via ${requested.transport}.`,
      );
    }
    return providerInstanceDescriptor(selected);
  }

  function adapterSessionTransport(context: SessionRelocationAdapterContext) {
    return sourceRelocationInstance(context).transport;
  }

  async function activateRelocatedProvider(
    context: SessionRelocationAdapterContext,
    prompt: string,
    adapterSessionId?: string,
    resumeExisting = false,
  ) {
    const runtime = targetRelocationRuntime(context);
    let targetSession = getStoredSession(db, context.session.id);
    if (!targetSession) throw new Error("Relocated target session ownership was not prepared.");
    const placement = sessionPlacement(targetSession);
    if (
      targetSession.hostId !== hostId ||
      placement.ownerHostId !== hostId ||
      placement.epoch !== context.operation.targetPlacementEpoch
    ) {
      throw new Error("Relocated target session placement is stale or conflicted.");
    }
    const existingAdapterSessionId = targetSession.adapterSessionId;
    if (
      existingAdapterSessionId &&
      adapterSessionId &&
      existingAdapterSessionId !== adapterSessionId
    ) {
      throw new Error("Relocated provider returned a conflicting native session identity.");
    }
    const allocatedReplaySessionId =
      !adapterSessionId && !existingAdapterSessionId && runtime.instance.transport === "claude-pty"
        ? randomUUID()
        : undefined;
    const effectiveAdapterSessionId =
      adapterSessionId ?? existingAdapterSessionId ?? allocatedReplaySessionId;
    if (
      effectiveAdapterSessionId &&
      (relocationRuntimeStarted.has(context.operation.id) ||
        liveTerminalSessions.has(targetSession.id))
    ) {
      await awaitNativeReadiness?.(targetSession, context.signal);
      return effectiveAdapterSessionId;
    }
    if (adapterSessionId || allocatedReplaySessionId) {
      updateSessionAdapterSessionId(targetSession.id, effectiveAdapterSessionId!);
      targetSession = getStoredSession(db, targetSession.id)!;
    }
    await prepareRuntime?.(targetSession, runtime.instance);
    if (resumeExisting && effectiveAdapterSessionId) {
      await providerService.resume(targetSession, runtime.context, runtime.instance.id);
    } else if (
      existingAdapterSessionId &&
      !adapterSessionId &&
      runtime.instance.transport === "claude-pty"
    ) {
      try {
        await verifyLocalClaudeTranscript(existingAdapterSessionId, runtime.context);
        await providerService.resume(targetSession, runtime.context, runtime.instance.id);
      } catch {
        providerService.start(targetSession, runtime.context, {
          runtimeAdapter: targetSession.runtimeAdapter,
          prompt,
          mode: "real",
          launchOptions: targetSession.launchOptions,
          providerInstanceId: runtime.instance.id,
        });
      }
    } else {
      providerService.start(targetSession, runtime.context, {
        runtimeAdapter: targetSession.runtimeAdapter,
        prompt: adapterSessionId ? "" : prompt,
        mode: "real",
        launchOptions: targetSession.launchOptions,
        providerInstanceId: runtime.instance.id,
      });
    }
    relocationRuntimeStarted.add(context.operation.id);
    await awaitNativeReadiness?.(targetSession, context.signal);
    if (effectiveAdapterSessionId) return effectiveAdapterSessionId;
    return waitForAdapterSessionId(targetSession.id, context.session.adapterSessionId);
  }

  function relocationTargetPath(context: SessionRelocationAdapterContext) {
    return context.operation.targetWorkspacePath ?? sourceRelocationContext(context).path;
  }

  return {
    sourceRelocationContext,
    sourceRelocationInstance,
    targetRelocationRuntime,
    endpointRelocationContext,
    endpointRelocationInstance,
    relocationContextRecord,
    resolveRelocationTarget,
    adapterSessionTransport,
    activateRelocatedProvider,
    relocationTargetPath,
    /** Raw accessors for wiring outside the functions above (registerRuntime/finalizeOwnership). */
    getTargetRuntime: (operationId: string) => relocationTargetRuntimes.get(operationId),
    setTargetRuntime: (operationId: string, runtime: RelocationTargetRuntime) =>
      relocationTargetRuntimes.set(operationId, runtime),
    hasRuntimeStarted: (operationId: string) => relocationRuntimeStarted.has(operationId),
  };
}
