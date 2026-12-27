import type {
  CanvasNodeRecord,
  FilesystemContextRecord,
  ForkSessionRequest,
  ForkSessionResponse,
  HostRecord,
  NormalizedEventType,
  RuntimeAdapter,
  SessionRecord,
  SessionLibraryOverlay,
  SessionAllocationResponse,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { REMOTE_LAUNCH_DEADLINE_MS, superviseRemoteLaunch } from "./remote-launch-supervision";
import {
  createLocalSessionLifecycleActions,
  type RuntimeAdapterDispatch,
  type SessionLifecycleDatabase,
  type SessionStartRuntimeOptions,
} from "./local-session-lifecycle-actions";
import type { ProviderService } from "./provider-runtime/provider-service";
import { assertDaemonOwnedSessionLaunchRequest } from "./session-launch-authority";

export function createSessionLifecycleActions({
  db,
  localHostId,
  defaultCanvasId,
  now,
  runtimeAdapters,
  providerService,
  assertLocalWritable,
  assertHostWritable,
  assertRuntimeAllowed,
  upsertHost,
  listHosts,
  listContexts,
  getSession,
  insertSession,
  listCanvasNodes,
  emitCanvasDelta,
  recordEvent,
  updateSessionAdapterParentSessionId,
  createWorktreeContext,
  resolveLocalSessionContext,
  cleanupCreatedContext,
  resolveLibraryOverlay,
  prepareLibraryOverlay,
  beforeProviderStart,
  prepareForkLibraryOverlay,
  prepareLibraryAssets,
  prepareExternalContext,
  bindExternalContext,
  resolveRemoteSessionRequest,
  assertRemoteSessionContextApproved,
  fetchSignedJson,
  remoteHostForSession,
}: {
  db: SessionLifecycleDatabase;
  localHostId: string;
  defaultCanvasId: string;
  now: () => string;
  runtimeAdapters: () => RuntimeAdapterDispatch;
  providerService: () => ProviderService;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertRuntimeAllowed: (host: HostRecord, adapter: RuntimeAdapter) => void;
  upsertHost: () => HostRecord;
  listHosts: () => HostRecord[];
  listContexts: () => FilesystemContextRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  insertSession: (session: SessionRecord) => void;
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
  recordEvent: (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    options?: { level?: "info" | "warning" | "error"; body?: string; raw?: unknown },
  ) => unknown;
  updateSessionAdapterParentSessionId: (sessionId: string, adapterParentSessionId: string) => void;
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
  prepareLibraryOverlay?: NonNullable<
    Parameters<typeof createLocalSessionLifecycleActions>[0]["prepareLibraryOverlay"]
  >;
  beforeProviderStart?: NonNullable<
    Parameters<typeof createLocalSessionLifecycleActions>[0]["beforeProviderStart"]
  >;
  prepareForkLibraryOverlay?: (
    child: SessionRecord,
    parent: SessionRecord,
  ) => void | (() => void) | Promise<void | (() => void)>;
  prepareLibraryAssets?: (request: StartSessionRequest) => Promise<void>;
  prepareExternalContext?: (
    request: StartSessionRequest,
    targetHostId: string,
  ) => Promise<StartSessionRequest>;
  bindExternalContext?: (request: StartSessionRequest, sessionId: string) => void;
  resolveRemoteSessionRequest: (
    request: StartSessionRequest,
    targetHost: HostRecord,
  ) => Promise<StartSessionRequest>;
  assertRemoteSessionContextApproved: (
    request: StartSessionRequest,
    targetHost: HostRecord,
  ) => Promise<void>;
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
}) {
  const { createLocalSession, createLocalSessionFork } = createLocalSessionLifecycleActions({
    db,
    localHostId,
    defaultCanvasId,
    now,
    runtimeAdapters,
    providerService,
    assertLocalWritable,
    assertRuntimeAllowed,
    upsertHost,
    listContexts,
    getSession,
    insertSession,
    listCanvasNodes,
    emitCanvasDelta,
    recordEvent,
    updateSessionAdapterParentSessionId,
    createWorktreeContext,
    resolveLocalSessionContext,
    cleanupCreatedContext,
    resolveLibraryOverlay,
    prepareLibraryOverlay,
    beforeProviderStart,
    prepareForkLibraryOverlay,
  });

  const createSession = async (
    request: StartSessionRequest,
    runtimeOptions: SessionStartRuntimeOptions = {},
  ): Promise<StartSessionResponse> => {
    assertDaemonOwnedSessionLaunchRequest(request, runtimeOptions);
    if (runtimeOptions.signal?.aborted) throw abortedSessionLaunchError();
    await prepareLibraryAssets?.(request);
    if (runtimeOptions.signal?.aborted) throw abortedSessionLaunchError();
    if (request.hostId && request.hostId !== localHostId) {
      const targetHost = listHosts().find((candidate) => candidate.id === request.hostId);
      if (!targetHost) throw httpError(400, `Unknown host: ${request.hostId}`);
      if (targetHost.pairing?.state !== "paired") {
        throw httpError(400, `Host is not paired: ${request.hostId}`);
      }
      assertHostWritable(targetHost, "Session start");
      assertRuntimeAllowed(targetHost, request.runtimeAdapter);
      const remoteRequest = await resolveRemoteSessionRequest(request, targetHost);
      if (runtimeOptions.signal?.aborted) throw abortedSessionLaunchError();
      await assertRemoteSessionContextApproved(remoteRequest, targetHost);
      const preparedRequest = prepareExternalContext
        ? await prepareExternalContext(remoteRequest, targetHost.id)
        : remoteRequest;
      if (runtimeOptions.signal?.aborted) throw abortedSessionLaunchError();
      runtimeOptions.onProgress?.({
        phase: request.worktree?.create ? "provisioning_worktree" : "starting_runtime",
        message: request.worktree?.create
          ? "Provisioning the remote worktree with wt…"
          : "Starting the remote agent runtime…",
      });
      const reservedLaunchId =
        runtimeOptions.reservedSessionId ?? preparedRequest.reservedSessionId;
      // Not a fixed HTTP budget: the target is asked every 30s whether it is
      // still running this launch, and only a host that goes quiet, loses the
      // launch, or hangs past the global deadline ends the wait. See
      // `superviseRemoteLaunch`.
      return superviseRemoteLaunch<StartSessionResponse>({
        signal: runtimeOptions.signal,
        create: (signal) =>
          fetchSignedJson<StartSessionResponse>(
            targetHost,
            `${targetHost.address}/api/sessions`,
            REMOTE_LAUNCH_DEADLINE_MS + 30_000,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(preparedRequest),
              signal,
            },
          ),
        probe: (signal) =>
          fetchSignedJson<SessionAllocationResponse>(
            targetHost,
            `${targetHost.address}/api/sessions/allocations`,
            10_000,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                reservedSessionId: reservedLaunchId,
                runtimeAdapter: preparedRequest.runtimeAdapter,
              }),
              signal,
            },
          ),
        // The target names its own phases; forward only the ones this side
        // models, so an unknown phase from a newer daemon is ignored rather
        // than written into the launch record as a bogus value.
        onRemoteProgress: ({ phase, message }) => {
          if (isForwardablePhase(phase)) runtimeOptions.onProgress?.({ phase, message });
        },
      });
    }

    const preparedRequest = prepareExternalContext
      ? await prepareExternalContext(request, localHostId)
      : request;
    const response = await createLocalSession(preparedRequest, runtimeOptions);
    bindExternalContext?.(preparedRequest, response.session.id);
    return response;
  };

  const forkSession = async (
    parentSessionId: string,
    request: ForkSessionRequest,
  ): Promise<ForkSessionResponse> => {
    if (getSession(parentSessionId)) return createLocalSessionFork(parentSessionId, request);

    const remote = await remoteHostForSession(parentSessionId);
    if (!remote) throw httpError(404, `Unknown session: ${parentSessionId}`);
    assertHostWritable(remote, "Session fork");
    return fetchSignedJson<ForkSessionResponse>(
      remote,
      `${remote.address}/api/sessions/${encodeURIComponent(parentSessionId)}/forks`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
  };

  return {
    createLocalSession,
    createSession,
    createLocalSessionFork,
    forkSession,
  };
}

function abortedSessionLaunchError() {
  const error = new Error("Session launch was canceled.");
  error.name = "AbortError";
  return error;
}

const FORWARDABLE_PHASES = new Set([
  "resolving_context",
  "naming_session",
  "provisioning_worktree",
  "starting_runtime",
]);

function isForwardablePhase(
  phase: string,
): phase is "resolving_context" | "naming_session" | "provisioning_worktree" | "starting_runtime" {
  return FORWARDABLE_PHASES.has(phase);
}
