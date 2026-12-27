import { randomUUID } from "node:crypto";
import type {
  CanvasNodeRecord,
  FilesystemContextRecord,
  HostRecord,
  SessionLaunchOptions,
  SessionRecord,
  StartSessionRequest,
  StartSessionResponse,
  SessionLibraryOverlay,
} from "@agent-canvas/shared";
import {
  deriveSessionTitle,
  SESSION_RUNTIME_MODES,
  defaultNewSessionInstanceIdForKind,
  isValidTransportForKind,
  type ProviderTransport,
} from "@agent-canvas/shared";
import { createSessionCanvasNode } from "../canvas/session-nodes";
import { ensureDefaultCanvas } from "../canvas/store";
import { httpError } from "../http";
import type {
  RuntimeAdapterDispatch,
  SessionLifecycleDatabase,
  SessionStartRuntimeOptions,
} from "./local-session-lifecycle-types";
import type { ProviderService } from "./provider-runtime/provider-service";
import { assertDaemonOwnedSessionLaunchRequest } from "./session-launch-authority";
import { normalizeSessionIdentity } from "./session-identity";

type CreateLocalSessionStartActionOptions = {
  db: SessionLifecycleDatabase;
  localHostId: string;
  defaultCanvasId: string;
  now: () => string;
  runtimeAdapters: () => RuntimeAdapterDispatch;
  providerService: () => ProviderService;
  assertLocalWritable: (action: string) => void;
  assertRuntimeAllowed: (host: HostRecord, adapter: StartSessionRequest["runtimeAdapter"]) => void;
  upsertHost: () => HostRecord;
  insertSession: (session: SessionRecord) => void;
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
  createWorktreeContext: (
    baseContext: FilesystemContextRecord,
    request: StartSessionRequest,
    sessionId: string,
    title: string,
    signal?: AbortSignal,
  ) => Promise<FilesystemContextRecord>;
  resolveLocalSessionContext: (request: StartSessionRequest) => Promise<FilesystemContextRecord>;
  cleanupCreatedContext?: (context: FilesystemContextRecord) => Promise<void>;
  resolveLibraryOverlay?: (
    overlay: SessionLibraryOverlay | undefined,
  ) => SessionLibraryOverlay | undefined;
  prepareLibraryOverlay?: (
    session: SessionRecord,
    request: StartSessionRequest,
  ) =>
    | void
    | (() => void)
    | { rollback: () => void; orchestrationCapabilityId: string }
    | Promise<void | (() => void) | { rollback: () => void; orchestrationCapabilityId: string }>;
  beforeProviderStart?: (input: {
    session: SessionRecord;
    request: StartSessionRequest;
    orchestrationCapabilityId?: string;
  }) => void | Promise<void>;
};

export function normalizeLaunchOptions(
  options?: SessionLaunchOptions,
): SessionLaunchOptions | undefined {
  const normalized: SessionLaunchOptions = {};
  if (options?.model !== undefined && typeof options.model !== "string") {
    throw httpError(400, "Session model must be a string.");
  }
  if (options?.model?.trim()) normalized.model = options.model.trim();
  if (options?.runtimeMode !== undefined && !SESSION_RUNTIME_MODES.includes(options.runtimeMode)) {
    throw httpError(400, `Unknown session runtime mode: ${String(options.runtimeMode)}`);
  }
  if (options?.runtimeMode && SESSION_RUNTIME_MODES.includes(options.runtimeMode)) {
    normalized.runtimeMode = options.runtimeMode;
  }
  if (options?.bypassPermissions) normalized.bypassPermissions = true;
  if (typeof options?.networkAccess === "boolean") normalized.networkAccess = options.networkAccess;
  if (options?.claudeChrome) normalized.claudeChrome = true;
  if (options?.libraryOverlay) normalized.libraryOverlay = options.libraryOverlay;
  return Object.keys(normalized).length ? normalized : undefined;
}

export function createLocalSessionStartAction({
  db,
  localHostId,
  defaultCanvasId,
  now,
  providerService,
  assertLocalWritable,
  assertRuntimeAllowed,
  upsertHost,
  insertSession,
  listCanvasNodes,
  emitCanvasDelta,
  createWorktreeContext,
  resolveLocalSessionContext,
  cleanupCreatedContext,
  resolveLibraryOverlay,
  prepareLibraryOverlay,
  beforeProviderStart,
}: CreateLocalSessionStartActionOptions) {
  return async function createLocalSession(
    request: StartSessionRequest,
    runtimeOptions: SessionStartRuntimeOptions = {},
  ): Promise<StartSessionResponse> {
    assertDaemonOwnedSessionLaunchRequest(request, runtimeOptions);
    assertLocalWritable("Session start");
    throwIfAborted(runtimeOptions.signal);
    runtimeOptions.onProgress?.({
      phase: "resolving_context",
      message: "Resolving the session context…",
    });
    request = {
      ...request,
      providerInstanceId:
        request.providerInstanceId ?? defaultNewSessionInstanceIdForKind(request.runtimeAdapter),
    };
    const instance = db
      .prepare("SELECT kind, transport, enabled FROM provider_instances WHERE id = ?")
      .get<{
        kind: string;
        transport: ProviderTransport;
        enabled: number;
      }>(request.providerInstanceId);
    if (
      !instance ||
      !instance.enabled ||
      instance.kind !== request.runtimeAdapter ||
      !isValidTransportForKind(request.runtimeAdapter, instance.transport)
    )
      throw httpError(
        400,
        `No enabled supported provider profile '${request.providerInstanceId}' for ${request.runtimeAdapter}.`,
      );
    const context = await resolveLocalSessionContext(request);
    throwIfAborted(runtimeOptions.signal);
    assertRuntimeAllowed(upsertHost(), request.runtimeAdapter);

    const createdAt = now();
    const sessionId = runtimeOptions.reservedSessionId ?? request.reservedSessionId ?? randomUUID();
    const explicitTitle = request.title?.trim();
    let identity = normalizeSessionIdentity(
      explicitTitle ? { title: explicitTitle, worktreeSlug: explicitTitle } : undefined,
      request.prompt,
    );
    if (!explicitTitle && !request.deploymentJobId) {
      runtimeOptions.onProgress?.({
        phase: "naming_session",
        message: "Synthesizing a concise session name…",
      });
      try {
        identity =
          (await providerService().synthesizeSessionIdentity(
            request,
            context,
            runtimeOptions.signal,
          )) ?? identity;
      } catch (error) {
        if (runtimeOptions.signal?.aborted || isAbortError(error)) throw error;
        runtimeOptions.onProgress?.({
          phase: "naming_session",
          message: "Provider naming unavailable; using a local fallback.",
        });
      }
    }
    const title = identity.title || deriveSessionTitle(request.prompt);
    let sessionContext = context;
    if (request.worktree?.create) {
      runtimeOptions.onProgress?.({
        phase: "provisioning_worktree",
        message: "Creating and preparing the managed worktree...",
      });
      try {
        sessionContext = await createWorktreeContext(
          context,
          {
            ...request,
            worktree: {
              ...request.worktree,
              branch: request.worktree.branch ?? identity.worktreeSlug,
            },
          },
          sessionId,
          title,
          runtimeOptions.signal,
        );
      } catch (cause) {
        if (runtimeOptions.signal?.aborted || isAbortError(cause)) throw cause;
        throw new Error(
          `provisioning_worktree: ${cause instanceof Error ? cause.message : String(cause)} No provider was started. Check the repository, approved paths and worktree setup before retrying the launch.`,
          { cause },
        );
      }
    }
    if (runtimeOptions.signal?.aborted) {
      if (sessionContext !== context) await cleanupCreatedContext?.(sessionContext);
      throwIfAborted(runtimeOptions.signal);
    }
    runtimeOptions.onProgress?.({
      phase: "starting_runtime",
      message: "Starting the agent runtime…",
    });
    const launchOptions = normalizeLaunchOptions(request.launchOptions);
    const resolvedOverlay = resolveLibraryOverlay
      ? resolveLibraryOverlay(launchOptions?.libraryOverlay)
      : launchOptions?.libraryOverlay;
    if (launchOptions) launchOptions.libraryOverlay = resolvedOverlay;
    const session: SessionRecord = {
      id: sessionId,
      hostId: localHostId,
      contextId: sessionContext.id,
      runtimeAdapter: request.runtimeAdapter,
      status: "created",
      title,
      prompt: request.prompt,
      contextMode: resolveSessionContextMode(request),
      contextPackageId: request.contextPackageId,
      launchOptions,
      createdAt,
      updatedAt: createdAt,
    };

    const preparedOverlay = await prepareLibraryOverlay?.(session, request);
    const rollbackOverlay =
      typeof preparedOverlay === "function" ? preparedOverlay : preparedOverlay?.rollback;
    const orchestrationCapabilityId =
      typeof preparedOverlay === "object" ? preparedOverlay.orchestrationCapabilityId : undefined;
    try {
      ensureDefaultCanvas(db, defaultCanvasId, createdAt);
      const preparation = await runtimeOptions.prepareRuntime?.(
        session,
        sessionContext,
        runtimeOptions.signal,
      );
      if (!preparation) insertSession(session);
      await beforeProviderStart?.({ session, request, orchestrationCapabilityId });

      const node = createSessionCanvasNode({
        db,
        defaultCanvasId,
        session,
        sourceCanvas: request.sourceCanvas,
        liveCapabilities: request.liveCapabilities,
        listCanvasNodes,
        emitCanvasDelta,
      });
      throwIfAborted(runtimeOptions.signal);
      await preparation?.start();
      throwIfAborted(runtimeOptions.signal);
      let dispatched = false;
      try {
        const binding = providerService().start(
          session,
          sessionContext,
          request,
          runtimeOptions.providerLaunchExpectation,
        );
        dispatched = true;
        await preparation?.confirm(binding);
      } catch (cause) {
        if (preparation)
          throw new Error(
            dispatched
              ? "starting_runtime: Startup confirmation failed; startup is unconfirmed. Inspect the worker's native session and reports before recovery."
              : "starting_runtime: Provider dispatch failed; startup is unconfirmed. Check provider availability and inspect the worker before recovery.",
            { cause },
          );
        throw cause;
      }

      return { session: { ...session, status: "starting" }, node };
    } catch (error) {
      rollbackOverlay?.();
      throw error;
    }
  };
}

function throwIfAborted(signal?: AbortSignal) {
  if (!signal?.aborted) return;
  const error = new Error("Session launch was canceled.");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

export function resolveSessionContextMode(request: StartSessionRequest) {
  const hasPinned = Boolean(request.contextPackageId);
  const hasLive = Boolean(request.liveCapabilities?.length);
  const mode =
    request.contextMode ?? (hasPinned && hasLive ? "hybrid" : hasLive ? "live" : "pinned");
  if (mode === "pinned" && hasLive)
    throw httpError(400, "Pinned context cannot request live capabilities.");
  if (mode === "live" && hasPinned)
    throw httpError(400, "Live context cannot include a pinned package; select hybrid mode.");
  if (mode === "hybrid" && (!hasPinned || !hasLive)) {
    throw httpError(400, "Hybrid context requires both a pinned package and live capabilities.");
  }
  return mode;
}
