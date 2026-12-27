import { randomUUID } from "node:crypto";
import type {
  EnqueueWorkspaceCleanupRequest,
  FilesystemContextRecord,
  SseDelta,
  WorkspaceCleanupOperation,
  WorkspaceCleanupPhase,
  WorkspaceCleanupResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { WorkspaceCleanupRuntimeOptions } from "./cleanup-actions";
import {
  getActiveWorkspaceCleanupForContext,
  getWorkspaceCleanup,
  getWorkspaceCleanupByIdempotencyKey,
  insertWorkspaceCleanup,
  listWorkspaceCleanups,
  recoverInterruptedWorkspaceCleanups,
  supersedeQueuedWorkspaceCleanup,
  updateWorkspaceCleanup,
  type StoredWorkspaceCleanup,
  type WorkspaceCleanupDatabase,
} from "./cleanup-store";

type WorkspaceCleanupManagerOptions = {
  db: WorkspaceCleanupDatabase;
  now: () => string;
  resolveContext: (contextId: string) => Promise<FilesystemContextRecord | undefined>;
  repositoryKeyForContext?: (context: FilesystemContextRecord) => string;
  cleanupContext: (
    contextId: string,
    options: WorkspaceCleanupRuntimeOptions,
  ) => Promise<WorkspaceCleanupResponse>;
  emitDelta: (delta: SseDelta) => void;
  markWorkspaceCopyRemoved?: (
    sessionId: string,
    contextId: string,
    removedAt: string,
  ) => void | Promise<void>;
  maxActivePerHost?: number;
  offlineRetryDelayMs?: number;
};

const TERMINAL_PHASES = new Set<WorkspaceCleanupPhase>(["cleaned", "failed", "canceled"]);

function publicOperation(
  operation: StoredWorkspaceCleanup,
  queuePosition?: number,
): WorkspaceCleanupOperation {
  return {
    id: operation.id,
    idempotencyKey: operation.idempotencyKey,
    contextId: operation.contextId,
    hostId: operation.hostId,
    repositoryKey: operation.repositoryKey,
    path: operation.path,
    phase: operation.phase,
    message: operation.message,
    queuePosition,
    removed: operation.removed,
    hooks: operation.hooks,
    error: operation.error,
    ownerSessionId: operation.ownerSessionId,
    cleanupIntent: operation.cleanupIntent,
    cleanupIntentId: operation.cleanupIntentId,
    discardChanges: operation.discardChanges,
    attempt: operation.attempt,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    completedAt: operation.completedAt,
    nextAttemptAt: operation.nextAttemptAt,
    supersedesOperationId: operation.supersedesOperationId,
    supersededByOperationId: operation.supersededByOperationId,
    lineageProjectedAt: operation.lineageProjectedAt,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown) {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof Error && /abort|cancel/iu.test(error.message))
  );
}

function isNotFound(error: unknown) {
  return Boolean(
    error && typeof error === "object" && "status" in error && Number(error.status) === 404,
  );
}

function isHostUnavailable(error: unknown) {
  const message = errorMessage(error);
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return /ECONNREFUSED|ConnectionRefused|ECONNRESET|ENOTFOUND|EHOSTUNREACH|fetch failed|network|offline|unable to connect|timed? ?out/iu.test(
    `${code} ${message}`,
  );
}

function isWaitingForSessionDeletion(error: unknown) {
  return Boolean(
    error &&
    typeof error === "object" &&
    "status" in error &&
    Number(error.status) === 409 &&
    /active sessions|mark every session/iu.test(errorMessage(error)),
  );
}

export function createWorkspaceCleanupManager({
  db,
  now,
  resolveContext,
  repositoryKeyForContext,
  cleanupContext,
  emitDelta,
  markWorkspaceCopyRemoved,
  maxActivePerHost = 2,
  offlineRetryDelayMs = 30_000,
}: WorkspaceCleanupManagerOptions) {
  const active = new Map<string, AbortController>();
  const activeRepositories = new Set<string>();
  const activeByHost = new Map<string, number>();
  let disposed = false;
  let pumpScheduled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let projectionTimer: ReturnType<typeof setTimeout> | undefined;

  const queuePosition = (target: StoredWorkspaceCleanup) => {
    if (target.phase !== "queued") return undefined;
    return listWorkspaceCleanups(db).filter(
      (candidate) =>
        candidate.phase === "queued" &&
        candidate.repositoryKey === target.repositoryKey &&
        (candidate.createdAt < target.createdAt ||
          (candidate.createdAt === target.createdAt && candidate.id <= target.id)),
    ).length;
  };

  const expose = (operation: StoredWorkspaceCleanup) =>
    publicOperation(operation, queuePosition(operation));

  const emit = (operation: StoredWorkspaceCleanup) => {
    if (disposed) return;
    emitDelta({ kind: "workspace_cleanup", operation: expose(operation) });
  };

  const projectRemovedCopy = async (operation: StoredWorkspaceCleanup, removedAt: string) => {
    if (disposed) return true;
    if (operation.lineageProjectedAt) return true;
    if (!operation.ownerSessionId) {
      update(operation.id, { lineageProjectedAt: removedAt });
      return true;
    }
    if (!markWorkspaceCopyRemoved) return false;
    try {
      await markWorkspaceCopyRemoved(operation.ownerSessionId, operation.contextId, removedAt);
      if (disposed) return true;
      update(operation.id, { lineageProjectedAt: removedAt });
      return true;
    } catch (error) {
      if (disposed) return true;
      // Delete cleanup is deliberately enqueued before the owning session is
      // deleted. Project the tombstone while that session still exists, but
      // treat an authoritative absence after deletion as terminal success.
      if (operation.cleanupIntent === "delete" && isNotFound(error)) {
        update(operation.id, { lineageProjectedAt: removedAt });
        return true;
      }
      return false;
    }
  };

  const scheduleProjectionRetry = () => {
    if (disposed) return;
    if (projectionTimer) clearTimeout(projectionTimer);
    projectionTimer = setTimeout(() => {
      projectionTimer = undefined;
      if (disposed) return;
      void reconcilePendingProjections();
    }, offlineRetryDelayMs);
    projectionTimer.unref?.();
  };

  const reconcilePendingProjections = async () => {
    if (disposed) return;
    const pending = listWorkspaceCleanups(db).filter(
      (operation) =>
        operation.phase === "cleaned" &&
        Boolean(operation.completedAt) &&
        !operation.lineageProjectedAt,
    );
    const results = await Promise.all(
      pending.map((operation) => projectRemovedCopy(operation, operation.completedAt!)),
    );
    if (disposed) return;
    if (results.some((projected) => !projected)) {
      scheduleProjectionRetry();
    }
  };

  const update = (
    id: string,
    change: Omit<Parameters<typeof updateWorkspaceCleanup>[2], "updatedAt">,
  ) => {
    if (disposed) return undefined;
    const operation = updateWorkspaceCleanup(db, id, { ...change, updatedAt: now() });
    if (operation) emit(operation);
    return operation;
  };

  const schedulePump = () => {
    if (disposed || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      if (disposed) return;
      pump();
    });
  };

  const scheduleRetryPump = (delayMs: number) => {
    if (disposed) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        if (disposed) return;
        schedulePump();
      },
      Math.max(1, delayMs),
    );
    retryTimer.unref?.();
  };

  const finishActive = (operation: StoredWorkspaceCleanup) => {
    active.delete(operation.id);
    activeRepositories.delete(operation.repositoryKey);
    const count = Math.max(0, (activeByHost.get(operation.hostId) ?? 1) - 1);
    if (count) activeByHost.set(operation.hostId, count);
    else activeByHost.delete(operation.hostId);
    if (!disposed) schedulePump();
  };

  const run = async (operation: StoredWorkspaceCleanup) => {
    if (disposed) return;
    const abortController = new AbortController();
    active.set(operation.id, abortController);
    activeRepositories.add(operation.repositoryKey);
    activeByHost.set(operation.hostId, (activeByHost.get(operation.hostId) ?? 0) + 1);
    const attempt = operation.attempt + 1;
    update(operation.id, {
      phase: "inspecting",
      message: "Checking workspace removal safety…",
      attempt,
      error: null,
      completedAt: null,
      nextAttemptAt: null,
    });

    try {
      const response = await cleanupContext(operation.contextId, {
        signal: abortController.signal,
        targetHostId: operation.hostId,
        ownerSessionId: operation.ownerSessionId,
        cleanupIntent: operation.cleanupIntent,
        discardChanges: operation.discardChanges,
        onProgress: (progress) => {
          if (!abortController.signal.aborted) {
            update(operation.id, {
              phase: progress.phase,
              message: progress.message,
            });
          }
        },
      });
      if (disposed) return;
      const current = getWorkspaceCleanup(db, operation.id);
      const canceled = abortController.signal.aborted || current?.cancelRequested;
      const completedAt = now();
      update(operation.id, {
        phase: canceled ? "canceled" : "cleaned",
        message: canceled ? "Workspace removal canceled." : "Workspace removed.",
        removed: response.removed,
        hooks: response.hooks,
        error: null,
        cancelRequested: false,
        completedAt,
      });
      if (!canceled && operation.ownerSessionId) {
        if (!(await projectRemovedCopy(operation, completedAt))) scheduleProjectionRetry();
      }
    } catch (error) {
      if (disposed) return;
      const current = getWorkspaceCleanup(db, operation.id);
      const canceled = abortController.signal.aborted || current?.cancelRequested || isAbort(error);
      const recoveredCompletion = attempt > 1 && isNotFound(error);
      const waitingForDeletion =
        operation.cleanupIntent === "delete" && isWaitingForSessionDeletion(error);
      const deferred =
        !canceled && !recoveredCompletion && (isHostUnavailable(error) || waitingForDeletion);
      const completedAt = now();
      update(operation.id, {
        phase: recoveredCompletion
          ? "cleaned"
          : canceled
            ? "canceled"
            : deferred
              ? "queued"
              : "failed",
        message: recoveredCompletion
          ? "Workspace removal recovered after daemon restart."
          : canceled
            ? "Workspace removal canceled. Retry to reconcile any partially removed workspace."
            : deferred
              ? waitingForDeletion
                ? "Workspace cleanup is waiting for session deletion."
                : "Workspace host is offline; removal will retry automatically."
              : "Workspace removal failed.",
        removed: recoveredCompletion ? false : null,
        hooks: recoveredCompletion ? [] : null,
        error: recoveredCompletion || canceled ? null : errorMessage(error),
        cancelRequested: false,
        completedAt: deferred ? null : completedAt,
        nextAttemptAt: deferred
          ? new Date(Date.now() + offlineRetryDelayMs * Math.min(attempt, 10)).toISOString()
          : null,
      });
      if (recoveredCompletion && operation.ownerSessionId) {
        if (!(await projectRemovedCopy(operation, completedAt))) scheduleProjectionRetry();
      }
    } finally {
      finishActive(operation);
    }
  };

  const pump = () => {
    if (disposed) return;
    const queued = listWorkspaceCleanups(db).filter((operation) => operation.phase === "queued");
    let nextDelay: number | undefined;
    for (const operation of queued) {
      if (operation.nextAttemptAt) {
        const delay = Date.parse(operation.nextAttemptAt) - Date.now();
        if (delay > 0) {
          nextDelay = nextDelay === undefined ? delay : Math.min(nextDelay, delay);
          continue;
        }
      }
      if (activeRepositories.has(operation.repositoryKey)) continue;
      if ((activeByHost.get(operation.hostId) ?? 0) >= maxActivePerHost) continue;
      void run(operation);
    }
    for (const operation of queued) emit(operation);
    if (nextDelay !== undefined) scheduleRetryPump(nextDelay);
  };

  const enqueue = async (
    idempotencyKey: string,
    contextId: string,
    request: Pick<
      EnqueueWorkspaceCleanupRequest,
      | "contextHint"
      | "ownerSessionId"
      | "cleanupIntent"
      | "cleanupIntentId"
      | "discardChanges"
      | "supersedeOperationId"
    > = {},
  ) => {
    const normalizedKey = idempotencyKey.trim();
    if (!normalizedKey || normalizedKey.length > 200) {
      throw httpError(
        400,
        "Workspace cleanup idempotencyKey must be between 1 and 200 characters.",
      );
    }
    const normalizedContextId = contextId.trim();
    if (!normalizedContextId) throw httpError(400, "A contextId is required for cleanup.");

    const duplicate = getWorkspaceCleanupByIdempotencyKey(db, normalizedKey);
    if (duplicate) {
      if (duplicate.contextId !== normalizedContextId) {
        throw httpError(409, "Workspace cleanup idempotency key was reused for another context.");
      }
      if (
        duplicate.ownerSessionId !== request.ownerSessionId ||
        duplicate.cleanupIntent !== request.cleanupIntent ||
        duplicate.cleanupIntentId !== request.cleanupIntentId ||
        Boolean(duplicate.discardChanges) !== Boolean(request.discardChanges) ||
        duplicate.supersedesOperationId !== request.supersedeOperationId
      ) {
        throw httpError(409, "Workspace cleanup idempotency key was reused for another request.");
      }
      return expose(duplicate);
    }
    const existing = getActiveWorkspaceCleanupForContext(db, normalizedContextId);
    if (existing) {
      const differentConfirmation =
        existing.ownerSessionId !== request.ownerSessionId ||
        existing.cleanupIntent !== request.cleanupIntent ||
        existing.cleanupIntentId !== request.cleanupIntentId ||
        Boolean(existing.discardChanges) !== Boolean(request.discardChanges);
      if (differentConfirmation && !request.supersedeOperationId) {
        throw httpError(409, "Workspace already has cleanup queued with different confirmation.");
      }
      if (!differentConfirmation) return expose(existing);
      if (request.supersedeOperationId !== existing.id) {
        throw httpError(409, "Workspace cleanup supersede target is stale or does not match.");
      }
      if (existing.phase !== "queued") {
        throw httpError(409, "Cancel the running workspace cleanup before superseding it.");
      }
    } else if (request.supersedeOperationId) {
      throw httpError(409, "Workspace cleanup supersede target is no longer active.");
    }

    if (request.contextHint && request.contextHint.contextId !== normalizedContextId) {
      throw httpError(400, "Workspace cleanup context hint does not match contextId.");
    }
    if (
      request.discardChanges &&
      request.cleanupIntent !== "discarded" &&
      request.cleanupIntent !== "delete"
    ) {
      throw httpError(400, "Discarding workspace changes requires discard or delete cleanup.");
    }
    if (request.cleanupIntent && !request.ownerSessionId) {
      throw httpError(400, "Lineage cleanup requires the owning session id.");
    }
    const resolvedContext = await resolveContext(normalizedContextId);
    if (request.cleanupIntent === "delete" && !resolvedContext) {
      throw httpError(
        503,
        "The workspace host must be online to validate ownership before delete cleanup.",
      );
    }
    const context =
      resolvedContext ??
      (request.contextHint
        ? {
            id: request.contextHint.contextId,
            hostId: request.contextHint.hostId,
            path: request.contextHint.path,
            type: request.contextHint.type,
            label: request.contextHint.path,
            managedBy: request.contextHint.managedBy,
            createdFromContextId: request.contextHint.createdFromContextId,
            ownerSessionId: request.ownerSessionId,
            createdAt: request.contextHint.createdAt ?? now(),
            lastUsedAt: request.contextHint.createdAt ?? now(),
          }
        : undefined);
    if (!context) throw httpError(404, `Unknown context: ${normalizedContextId}`);
    if (context.managedBy !== "agent-canvas") {
      throw httpError(409, "Only Agent Canvas managed contexts can be removed.");
    }
    if (context.type !== "repo_worktree" && context.type !== "controlled_workspace") {
      throw httpError(409, "Only managed worktrees and controlled workspaces can be removed.");
    }
    if (
      request.ownerSessionId &&
      (!context.ownerSessionId || context.ownerSessionId !== request.ownerSessionId)
    ) {
      throw httpError(409, "Managed workspace owner does not match the cleanup session.");
    }
    const timestamp = now();
    const operation: StoredWorkspaceCleanup = {
      id: randomUUID(),
      idempotencyKey: normalizedKey,
      contextId: context.id,
      hostId: context.hostId,
      repositoryKey:
        repositoryKeyForContext?.(context) ??
        `${context.hostId}:${context.repo?.remote ?? context.repo?.root ?? context.path}`,
      path: context.path,
      phase: "queued",
      message: "Queued for workspace removal.",
      ownerSessionId: request.ownerSessionId,
      cleanupIntent: request.cleanupIntent,
      cleanupIntentId: request.cleanupIntentId,
      discardChanges: Boolean(request.discardChanges),
      supersedesOperationId: request.supersedeOperationId,
      attempt: 0,
      cancelRequested: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (existing) {
      supersedeQueuedWorkspaceCleanup(db, existing.id, operation, timestamp);
      const superseded = getWorkspaceCleanup(db, existing.id);
      if (superseded) emit(superseded);
    } else {
      insertWorkspaceCleanup(db, operation);
    }
    emit(operation);
    schedulePump();
    return expose(operation);
  };

  const cancel = (id: string) => {
    const operation = getWorkspaceCleanup(db, id);
    if (!operation) throw httpError(404, `Unknown workspace cleanup: ${id}`);
    if (TERMINAL_PHASES.has(operation.phase)) return expose(operation);
    if (operation.phase === "queued") {
      const canceled = update(operation.id, {
        phase: "canceled",
        message: "Workspace removal canceled.",
        cancelRequested: false,
        completedAt: now(),
      });
      schedulePump();
      return expose(canceled!);
    }
    const canceling = update(operation.id, {
      phase: "canceling",
      message: "Canceling workspace removal…",
      cancelRequested: true,
    });
    active.get(id)?.abort();
    return expose(canceling!);
  };

  const retry = (id: string) => {
    const operation = getWorkspaceCleanup(db, id);
    if (!operation) throw httpError(404, `Unknown workspace cleanup: ${id}`);
    if (operation.phase !== "failed" && operation.phase !== "canceled") {
      throw httpError(409, "Only failed or canceled workspace cleanups can be retried.");
    }
    const existing = getActiveWorkspaceCleanupForContext(db, operation.contextId);
    if (existing && existing.id !== operation.id) return expose(existing);
    const retried = update(operation.id, {
      phase: "queued",
      message: "Queued for workspace removal retry.",
      removed: null,
      hooks: null,
      error: null,
      cancelRequested: false,
      completedAt: null,
      nextAttemptAt: null,
    });
    schedulePump();
    return expose(retried!);
  };

  recoverInterruptedWorkspaceCleanups(db, now());
  queueMicrotask(() => void reconcilePendingProjections());
  schedulePump();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (projectionTimer) clearTimeout(projectionTimer);
    retryTimer = undefined;
    projectionTimer = undefined;
    for (const controller of active.values()) controller.abort();
    active.clear();
    activeRepositories.clear();
    activeByHost.clear();
  };

  return {
    enqueue,
    cancel,
    retry,
    get: (id: string) => {
      const operation = getWorkspaceCleanup(db, id);
      if (!operation) throw httpError(404, `Unknown workspace cleanup: ${id}`);
      return expose(operation);
    },
    list: () => listWorkspaceCleanups(db).map(expose),
    dispose,
  };
}
