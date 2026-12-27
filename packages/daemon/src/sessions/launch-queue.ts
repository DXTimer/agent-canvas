import { createHash, randomUUID } from "node:crypto";
import type { SchemaDatabase } from "../db/migrations";
import {
  sessionRuntimeMode,
  type SessionAllocationResponse,
  type SessionLaunchOperation,
  type SessionLaunchPhase,
  type SseDelta,
  type StartSessionRequest,
  type StartSessionResponse,
} from "@agent-canvas/shared";
import { getSession as getStoredSession } from "./store";
import { httpError } from "../http";
import type { SessionStartRuntimeOptions } from "./local-session-lifecycle-types";
import {
  getSessionLaunch,
  getSessionLaunchByIdempotencyKey,
  insertSessionLaunch,
  listSessionLaunches,
  recoverInterruptedSessionLaunches,
  updateSessionLaunch,
  type SessionLaunchDatabase,
  type StoredSessionLaunch,
} from "./launch-store";
import {
  isProviderLaunchExpectation,
  type ProviderLaunchExpectation,
} from "./provider-runtime/provider-launch-expectation";
import {
  DAEMON_SESSION_LAUNCH_AUTHORITY,
  type DaemonSessionLaunchAuthority,
} from "./session-launch-authority";

export type SessionLaunchProgress = {
  phase: Extract<
    SessionLaunchPhase,
    "resolving_context" | "naming_session" | "provisioning_worktree" | "starting_runtime"
  >;
  message: string;
};

export type SessionLaunchRuntimeOptions = {
  prepareRuntime?: SessionStartRuntimeOptions["prepareRuntime"];
  reservedSessionId: string;
  daemonLaunchAuthority: DaemonSessionLaunchAuthority;
  providerLaunchExpectation?: ProviderLaunchExpectation;
  signal: AbortSignal;
  onProgress: (progress: SessionLaunchProgress) => void;
};

type SessionLaunchManagerOptions = {
  prepareRuntime?: SessionStartRuntimeOptions["prepareRuntime"];
  db: SessionLaunchDatabase & Pick<SchemaDatabase, "exec">;
  localHostId: string;
  now: () => string;
  createSession: (
    request: StartSessionRequest,
    options: SessionLaunchRuntimeOptions,
  ) => Promise<StartSessionResponse>;
  /**
   * Asks the host that would own the session whether the reserved id is still
   * allocatable. Routed to the local store for a local launch and to the target
   * daemon for a remote one — a local-only lookup silently never fires on the
   * remote path, which is what let retries collide on insert.
   */
  resolveAllocation: (
    launch: Pick<StoredSessionLaunch, "hostId" | "reservedSessionId" | "request">,
    signal: AbortSignal,
  ) => Promise<SessionAllocationResponse>;
  cleanupCanceledSession?: (session: StartSessionResponse["session"]) => Promise<void>;
  emitDelta: (delta: SseDelta) => void;
  repositoryKeyForRequest?: (request: StartSessionRequest, hostId: string) => string;
  maxActivePerHost?: number;
};

const TERMINAL_PHASES = new Set<SessionLaunchPhase>(["ready", "failed", "canceled"]);

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]),
  );
}

function requestHash(request: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(stableValue(request)))
    .digest("hex");
}

function publicOperation(
  launch: StoredSessionLaunch,
  queuePosition?: number,
): SessionLaunchOperation {
  return {
    id: launch.id,
    deploymentJobId: launch.request.deploymentJobId,
    idempotencyKey: launch.idempotencyKey,
    hostId: launch.hostId,
    projectId: launch.request.projectId,
    contextId: launch.request.contextId,
    prompt: launch.request.prompt,
    repositoryKey: launch.repositoryKey,
    reservedSessionId: launch.reservedSessionId,
    phase: launch.phase,
    message: launch.message,
    queuePosition,
    sessionId: launch.sessionId,
    effectiveRuntimeMode: launch.effectiveRuntimeMode,
    error: launch.error,
    attempt: launch.attempt,
    createdAt: launch.createdAt,
    updatedAt: launch.updatedAt,
    completedAt: launch.completedAt,
  };
}

function operationError(error: unknown) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isAbort(error: unknown) {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof Error && /abort/iu.test(error.message))
  );
}

export function createSessionLaunchManager({
  db,
  localHostId,
  now,
  createSession,
  resolveAllocation,
  cleanupCanceledSession,
  emitDelta,
  repositoryKeyForRequest,
  maxActivePerHost = 2,
  prepareRuntime,
}: SessionLaunchManagerOptions) {
  const active = new Map<string, AbortController>();
  const activeRepositories = new Set<string>();
  const activeByHost = new Map<string, number>();
  let pumpScheduled = false;

  const queuePosition = (target: StoredSessionLaunch) => {
    if (target.phase !== "queued") return undefined;
    const lane = listSessionLaunches(db).filter(
      (candidate) =>
        candidate.phase === "queued" &&
        candidate.repositoryKey === target.repositoryKey &&
        (candidate.createdAt < target.createdAt ||
          (candidate.createdAt === target.createdAt && candidate.id <= target.id)),
    );
    return lane.length;
  };

  const expose = (launch: StoredSessionLaunch) => publicOperation(launch, queuePosition(launch));

  const emit = (launch: StoredSessionLaunch) => {
    emitDelta({ kind: "session_launch", operation: expose(launch) });
  };

  const update = (
    id: string,
    change: Omit<Parameters<typeof updateSessionLaunch>[2], "updatedAt">,
  ) => {
    const launch = updateSessionLaunch(db, id, { ...change, updatedAt: now() });
    if (launch) emit(launch);
    return launch;
  };

  const schedulePump = () => {
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      pump();
    });
  };

  const finishActive = (launch: StoredSessionLaunch) => {
    active.delete(launch.id);
    activeRepositories.delete(launch.repositoryKey);
    const hostCount = Math.max(0, (activeByHost.get(launch.hostId) ?? 1) - 1);
    if (hostCount) activeByHost.set(launch.hostId, hostCount);
    else activeByHost.delete(launch.hostId);
    schedulePump();
  };

  const run = async (launch: StoredSessionLaunch) => {
    const abortController = new AbortController();
    active.set(launch.id, abortController);
    activeRepositories.add(launch.repositoryKey);
    activeByHost.set(launch.hostId, (activeByHost.get(launch.hostId) ?? 0) + 1);
    const attempt = launch.attempt + 1;
    update(launch.id, {
      phase: "resolving_context",
      message: "Resolving project context…",
      attempt,
      error: null,
      completedAt: null,
    });

    try {
      if (launch.legacyAmbiguousPinnedEnvelope) {
        throw new Error(
          "This launch uses an ambiguous legacy workflow-provider envelope and cannot be trusted after restart; re-enqueue the workflow execution to create a verified launch pin.",
        );
      }
      const allocation = await resolveAllocation(launch, abortController.signal);
      if (allocation.verdict === "refused") {
        // The host said no and said why. Surface its words rather than letting
        // the attempt run on and fail deeper with a status line for a message.
        throw httpError(409, allocation.reason ?? "The host refused the session allocation.");
      }
      const existing = allocation.verdict === "occupied" ? allocation.session : undefined;
      if (existing) {
        if (["starting", "running", "needs_attention", "finished"].includes(existing.status)) {
          update(launch.id, {
            phase: "ready",
            message: "Session ready.",
            sessionId: existing.id,
            effectiveRuntimeMode: sessionRuntimeMode(existing.launchOptions),
            cancelRequested: false,
            completedAt: now(),
          });
          return;
        }
        await cleanupCanceledSession?.(existing);
      }
      const response = await createSession(
        { ...launch.request, reservedSessionId: launch.reservedSessionId },
        {
          reservedSessionId: launch.reservedSessionId,
          prepareRuntime,
          daemonLaunchAuthority: DAEMON_SESSION_LAUNCH_AUTHORITY,
          providerLaunchExpectation: launch.providerLaunchExpectation,
          signal: abortController.signal,
          onProgress: (progress) => {
            if (!abortController.signal.aborted) {
              update(launch.id, {
                phase: progress.phase,
                message: progress.message,
              });
            }
          },
        },
      );
      const current = getSessionLaunch(db, launch.id);
      if (abortController.signal.aborted || current?.cancelRequested) {
        let cleanupError: string | undefined;
        try {
          await cleanupCanceledSession?.(response.session);
        } catch (error) {
          cleanupError = operationError(error);
        }
        update(launch.id, {
          phase: "canceled",
          message: cleanupError
            ? "Launch canceled, but workspace cleanup needs attention."
            : "Launch canceled and cleaned up.",
          sessionId: cleanupError ? response.session.id : null,
          error: cleanupError ?? null,
          cancelRequested: false,
          completedAt: now(),
        });
      } else {
        update(launch.id, {
          phase: "ready",
          message: "Session ready.",
          sessionId: response.session.id,
          effectiveRuntimeMode: sessionRuntimeMode(response.session.launchOptions),
          cancelRequested: false,
          completedAt: now(),
        });
      }
    } catch (error) {
      const current = getSessionLaunch(db, launch.id);
      const canceled = abortController.signal.aborted || current?.cancelRequested || isAbort(error);
      let cleanupError: string | undefined;
      if (canceled) {
        const prepared = getStoredSession(db, launch.reservedSessionId);
        if (prepared) {
          try {
            await cleanupCanceledSession?.(prepared);
          } catch (failure) {
            cleanupError = operationError(failure);
          }
        }
      }
      update(launch.id, {
        phase: canceled ? "canceled" : "failed",
        message: canceled ? "Launch canceled." : "Session launch failed.",
        error: canceled ? (cleanupError ?? null) : operationError(error),
        cancelRequested: false,
        completedAt: now(),
      });
    } finally {
      finishActive(launch);
    }
  };

  const pump = () => {
    const queued = listSessionLaunches(db).filter((launch) => launch.phase === "queued");
    for (const launch of queued) {
      if (activeRepositories.has(launch.repositoryKey)) continue;
      if ((activeByHost.get(launch.hostId) ?? 0) >= maxActivePerHost) continue;
      void run(launch);
    }
    for (const launch of queued) emit(launch);
  };

  const enqueueResolved = (
    idempotencyKey: string,
    rawRequest: StartSessionRequest,
    providerLaunchExpectation?: ProviderLaunchExpectation,
  ) => {
    const normalizedKey = idempotencyKey.trim();
    if (!normalizedKey || normalizedKey.length > 200) {
      throw httpError(400, "Session launch idempotencyKey must be between 1 and 200 characters.");
    }
    const request = { ...rawRequest };
    delete request.reservedSessionId;
    const hash = providerLaunchExpectation
      ? requestHash({ request, providerLaunchExpectation })
      : requestHash(request);
    const duplicate = getSessionLaunchByIdempotencyKey(db, normalizedKey);
    if (duplicate) {
      if (duplicate.requestHash !== hash) {
        throw httpError(409, "Session launch idempotency key was reused with a different request.");
      }
      return expose(duplicate);
    }
    const timestamp = now();
    const hostId = request.hostId || localHostId;
    const repositoryKey =
      repositoryKeyForRequest?.(request, hostId) ??
      `${hostId}:${request.projectId || request.contextId || "workspace"}`;
    const launch: StoredSessionLaunch = {
      id: randomUUID(),
      idempotencyKey: normalizedKey,
      requestHash: hash,
      request,
      providerLaunchExpectation,
      hostId,
      repositoryKey,
      reservedSessionId: randomUUID(),
      phase: "queued",
      message: "Queued for session launch.",
      attempt: 0,
      cancelRequested: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    insertSessionLaunch(db, launch);
    emit(launch);
    schedulePump();
    return expose(launch);
  };

  const enqueue = (idempotencyKey: string, request: StartSessionRequest) => {
    if (request.workflowExtraction || request.workflowAuthoring) {
      throw httpError(400, "Workflow authoring launch purpose is daemon-owned.");
    }
    return enqueueResolved(idempotencyKey, request);
  };

  const enqueueWorkflowAuthoring = (idempotencyKey: string, request: StartSessionRequest) => {
    if (!request.workflowAuthoring || request.workflowExtraction) {
      throw httpError(400, "Workflow proposal launch purpose is required.");
    }
    return enqueueResolved(idempotencyKey, request);
  };

  const enqueueWorkflowExtraction = (idempotencyKey: string, request: StartSessionRequest) => {
    if (!request.workflowExtraction || request.workflowAuthoring) {
      throw httpError(400, "Workflow extraction launch purpose is required.");
    }
    return enqueueResolved(idempotencyKey, request);
  };

  const enqueuePinned = (
    idempotencyKey: string,
    request: StartSessionRequest,
    providerLaunchExpectation: ProviderLaunchExpectation,
  ) => {
    if (request.workflowExtraction || request.workflowAuthoring) {
      throw httpError(400, "Workflow authoring launch purpose is daemon-owned.");
    }
    if (!isProviderLaunchExpectation(providerLaunchExpectation)) {
      throw httpError(400, "Workflow provider launch expectation is invalid.");
    }
    return enqueueResolved(idempotencyKey, request, providerLaunchExpectation);
  };

  const cancel = (id: string) => {
    const launch = getSessionLaunch(db, id);
    if (!launch) throw httpError(404, `Unknown session launch: ${id}`);
    if (TERMINAL_PHASES.has(launch.phase)) return expose(launch);
    if (launch.phase === "queued") {
      const canceled = update(launch.id, {
        phase: "canceled",
        message: "Launch canceled.",
        cancelRequested: false,
        completedAt: now(),
      });
      schedulePump();
      return expose(canceled!);
    }
    const canceling = update(launch.id, {
      phase: "canceling",
      message: "Canceling launch and cleaning up…",
      cancelRequested: true,
    });
    active.get(id)?.abort();
    return expose(canceling!);
  };

  const retry = (id: string) => {
    const launch = getSessionLaunch(db, id);
    if (!launch) throw httpError(404, `Unknown session launch: ${id}`);
    if (launch.phase !== "failed" && launch.phase !== "canceled") {
      throw httpError(409, "Only failed or canceled session launches can be retried.");
    }
    const retried = update(launch.id, {
      phase: "queued",
      message: "Queued for retry.",
      error: null,
      cancelRequested: false,
      completedAt: null,
    });
    schedulePump();
    return expose(retried!);
  };

  recoverInterruptedSessionLaunches(db, now());
  schedulePump();

  return {
    enqueue,
    enqueueWorkflowAuthoring,
    enqueueWorkflowExtraction,
    enqueuePinned,
    cancel,
    retry,
    get: (id: string) => {
      const launch = getSessionLaunch(db, id);
      if (!launch) throw httpError(404, `Unknown session launch: ${id}`);
      return expose(launch);
    },
    list: () => listSessionLaunches(db).map(expose),
    listActive: () =>
      listSessionLaunches(db)
        .filter((launch) => !TERMINAL_PHASES.has(launch.phase))
        .map(expose),
  };
}
