import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import {
  sessionHasAuthoritativePlacement,
  sessionPlacement,
  type SessionRecord,
  type SessionRelocationOperation,
  type SessionRelocationPhase,
  type SseDelta,
  type StartSessionRelocationRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
  SessionWorkspaceRelocator,
} from "./relocation-adapters";
import {
  commitSessionRelocationPlacement,
  completeSessionRelocation,
  getActiveSessionRelocation,
  getSessionRelocation,
  getSessionRelocationByIdempotencyKey,
  insertSessionRelocation,
  listSessionRelocations,
  recordSessionRelocationCommitError,
  transitionSessionRelocation,
  type SessionRelocationDatabase,
  type StoredSessionRelocation,
} from "./relocation-store";

type SessionRelocationControllerOptions = {
  db: SessionRelocationDatabase;
  localHostId: string;
  now: () => string;
  getSession: (sessionId: string) => SessionRecord | undefined;
  targetHostExists: (hostId: string) => boolean;
  checkpoint?: SessionCheckpointRelocator;
  workspace?: SessionWorkspaceRelocator;
  /** Broadcast every durable operation transition to connected control surfaces. */
  emitDelta?: (delta: SseDelta) => void;
  /** Run immediately only when real adapters have been supplied. */
  autoRun?: boolean;
};

function normalizedRequest(request: StartSessionRelocationRequest) {
  return {
    idempotencyKey: String(request.idempotencyKey ?? "").trim(),
    sessionId: String(request.sessionId ?? "").trim(),
    targetHostId: String(request.targetHostId ?? "").trim(),
    targetWorkspacePath: request.targetWorkspacePath
      ? normalize(String(request.targetWorkspacePath).trim())
      : undefined,
    expectedPlacementEpoch: request.expectedPlacementEpoch,
  };
}

function requestHash(request: ReturnType<typeof normalizedRequest>) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sessionId: request.sessionId,
        targetHostId: request.targetHostId,
        targetWorkspacePath: request.targetWorkspacePath ?? null,
        expectedPlacementEpoch: request.expectedPlacementEpoch ?? null,
      }),
    )
    .digest("hex");
}

function messageForError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function publicOperation(operation: StoredSessionRelocation): SessionRelocationOperation {
  const { requestHash: _requestHash, ...result } = operation;
  return result;
}

function optionalRef(value: unknown, key: string) {
  if (!value || typeof value !== "object") return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function providerUpdate(
  operation: StoredSessionRelocation,
  result: {
    continuityMode?: SessionRelocationOperation["continuityMode"];
    providerMetadata?: Record<string, unknown>;
  } | void,
) {
  return {
    continuityMode: result?.continuityMode ?? operation.continuityMode ?? null,
    providerMetadata: result?.providerMetadata
      ? { ...(operation.providerMetadata ?? {}), ...result.providerMetadata }
      : operation.providerMetadata,
  };
}

export function createSessionRelocationController({
  db,
  localHostId,
  now,
  getSession,
  targetHostExists,
  checkpoint,
  workspace,
  emitDelta = () => undefined,
  autoRun = Boolean(checkpoint && workspace),
}: SessionRelocationControllerOptions) {
  const running = new Map<string, Promise<SessionRelocationOperation>>();

  const expose = (operation: StoredSessionRelocation) => publicOperation(operation);
  const emit = (operation: StoredSessionRelocation) => {
    emitDelta({ kind: "session_relocation", operation: expose(operation) });
    // Committing advances the durable placement fence before target activation.
    // Broadcast that authoritative read-model change with the operation so a
    // delayed/stale source-host snapshot cannot keep the control UI routed to
    // the old owner after a successful commit.
    if (operation.phase === "committing" || operation.phase === "completed") {
      const session = getSession(operation.sessionId);
      if (session) emitDelta({ kind: "session_status", session });
    }
    return operation;
  };
  const getStored = (id: string) => {
    const operation = getSessionRelocation(db, id);
    if (!operation) throw httpError(404, `Unknown session relocation: ${id}`);
    return operation;
  };
  const transition = (
    operation: StoredSessionRelocation,
    phase: SessionRelocationPhase,
    message: string,
    update: Omit<
      Parameters<typeof transitionSessionRelocation>[3],
      "phase" | "message" | "updatedAt"
    > = {},
  ) =>
    emit(
      transitionSessionRelocation(db, operation.id, operation.phase, {
        ...update,
        phase,
        message,
        updatedAt: now(),
      }),
    );

  const adapterContext = (
    operation: StoredSessionRelocation,
    signal: AbortSignal,
  ): SessionRelocationAdapterContext => {
    const session = getSession(operation.sessionId);
    if (!session) throw new Error(`Unknown source session: ${operation.sessionId}`);
    return { operation: expose(operation), session, signal };
  };

  const rollback = async (
    operation: StoredSessionRelocation,
    signal: AbortSignal,
    originalError: string,
  ) => {
    const errors: string[] = [];
    const invoke = async (label: string, action: () => Promise<void>) => {
      try {
        await action();
      } catch (error) {
        errors.push(`${label}: ${messageForError(error)}`);
      }
    };
    const context = adapterContext(operation, signal);
    await invoke("checkpoint target rollback", () => checkpoint!.rollbackTarget(context));
    await invoke("workspace target rollback", () => workspace!.rollbackTarget(context));
    await invoke("source resume", () => checkpoint!.resumeSource(context));
    await invoke("source checkpoint cleanup", () => checkpoint!.cleanupSource(context));
    return transition(operation, "failed", "Relocation failed; source ownership was retained.", {
      error: originalError,
      rollbackError: errors.length ? errors.join("; ") : null,
      completedAt: now(),
      rolledBackAt: errors.length ? null : now(),
    });
  };

  const execute = async (id: string): Promise<SessionRelocationOperation> => {
    if (!checkpoint || !workspace) {
      throw httpError(501, "Session relocation adapters are not configured on this daemon.");
    }
    const abortController = new AbortController();
    try {
      while (true) {
        let operation = getStored(id);
        if (operation.phase === "completed" || operation.phase === "failed") {
          return expose(operation);
        }
        if (operation.phase === "committing") {
          const context = adapterContext(operation, abortController.signal);
          try {
            await workspace.activateTarget(context);
            const activation = await checkpoint.activateTarget(context);
            await checkpoint.cleanupSource(context);
            operation = emit(
              completeSessionRelocation(db, operation.id, now(), activation?.adapterSessionId),
            );
          } catch (error) {
            operation = emit(
              recordSessionRelocationCommitError(
                db,
                operation.id,
                "Placement committed; target activation must be retried.",
                messageForError(error),
                now(),
              ),
            );
          }
          return expose(operation);
        }
        if (operation.phase === "rolling_back") {
          return expose(await rollback(operation, abortController.signal, operation.error ?? ""));
        }

        const context = adapterContext(operation, abortController.signal);
        switch (operation.phase) {
          case "preflight":
            await workspace.preflight(context);
            await checkpoint.preflight(context);
            transition(operation, "quiescing", "Quiescing the source session.", {
              attempt: operation.attempt + 1,
              error: null,
              rollbackError: null,
              failurePhase: null,
              completedAt: null,
              rolledBackAt: null,
            });
            break;
          case "quiescing": {
            const result = await checkpoint.quiesce(context);
            transition(operation, "snapshotting", "Creating a provider checkpoint.", {
              quiesceRef: optionalRef(result, "quiesceRef") ?? operation.quiesceRef ?? null,
            });
            break;
          }
          case "snapshotting": {
            const result = await checkpoint.snapshot(context);
            if (!result.checkpointRef) throw new Error("Checkpoint adapter returned no reference.");
            if (result.continuityMode !== "exact" && result.continuityMode !== "replay") {
              throw new Error("Checkpoint adapter returned no continuity mode.");
            }
            transition(operation, "transferring", "Transferring workspace state.", {
              checkpointRef: result.checkpointRef,
              ...providerUpdate(operation, result),
            });
            break;
          }
          case "transferring": {
            const result = await workspace.transfer(context);
            transition(operation, "importing", "Importing the staged session on the target.", {
              workspaceTransferRef:
                optionalRef(result, "workspaceTransferRef") ??
                operation.workspaceTransferRef ??
                null,
            });
            break;
          }
          case "importing": {
            const result = await checkpoint.importCheckpoint(context);
            if (!result.importRef)
              throw new Error("Checkpoint adapter returned no import reference.");
            transition(operation, "validating", "Validating the staged target session.", {
              importRef: result.importRef,
              ...providerUpdate(operation, result),
            });
            break;
          }
          case "validating": {
            const result = await checkpoint.validate(context);
            const validationRef =
              optionalRef(result, "validationRef") ?? operation.validationRef ?? null;
            operation = emit(
              commitSessionRelocationPlacement(
                db,
                operation.id,
                now(),
                validationRef ?? undefined,
                providerUpdate(operation, result),
              ),
            );
            break;
          }
          default:
            throw new Error(`Unexpected relocation phase ${operation.phase}.`);
        }
      }
    } catch (error) {
      let operation = getStored(id);
      if (operation.phase === "committing") {
        return expose(
          emit(
            recordSessionRelocationCommitError(
              db,
              operation.id,
              "Placement committed; target activation must be retried.",
              messageForError(error),
              now(),
            ),
          ),
        );
      }
      if (operation.phase === "failed" || operation.phase === "completed") {
        return expose(operation);
      }
      const failure = messageForError(error);
      if (operation.phase === "preflight") {
        return expose(
          transition(operation, "failed", "Relocation preflight failed.", {
            error: failure,
            failurePhase: "preflight",
            completedAt: now(),
          }),
        );
      }
      if (operation.phase !== "rolling_back") {
        operation = transition(operation, "rolling_back", "Rolling back staged target state.", {
          error: failure,
          failurePhase: operation.phase as StoredSessionRelocation["failurePhase"],
        });
      }
      return expose(await rollback(operation, abortController.signal, failure));
    }
  };

  const run = (id: string) => {
    const current = running.get(id);
    if (current) return current;
    const pending = execute(id).finally(() => running.delete(id));
    running.set(id, pending);
    return pending;
  };

  const start = (rawRequest: StartSessionRelocationRequest) => {
    const request = normalizedRequest(rawRequest);
    if (!request.idempotencyKey || request.idempotencyKey.length > 200) {
      throw httpError(400, "Relocation idempotencyKey must be between 1 and 200 characters.");
    }
    if (!request.sessionId) throw httpError(400, "A sessionId is required for relocation.");
    if (!request.targetHostId) throw httpError(400, "A targetHostId is required for relocation.");
    if (
      request.targetWorkspacePath !== undefined &&
      (!isAbsolute(request.targetWorkspacePath) ||
        request.targetWorkspacePath.length > 4_096 ||
        request.targetWorkspacePath.includes("\0"))
    ) {
      throw httpError(400, "targetWorkspacePath must be a bounded absolute path.");
    }
    if (
      request.expectedPlacementEpoch !== undefined &&
      (!Number.isSafeInteger(request.expectedPlacementEpoch) || request.expectedPlacementEpoch < 0)
    ) {
      throw httpError(400, "expectedPlacementEpoch must be a non-negative safe integer.");
    }

    const hash = requestHash(request);
    const duplicate = getSessionRelocationByIdempotencyKey(db, request.idempotencyKey);
    if (duplicate) {
      if (duplicate.requestHash !== hash) {
        throw httpError(409, "Relocation idempotency key was reused with a different request.");
      }
      return expose(duplicate);
    }

    const session = getSession(request.sessionId);
    if (!session) throw httpError(404, `Unknown session: ${request.sessionId}`);
    const placement = sessionPlacement(session);
    if (!sessionHasAuthoritativePlacement(session) || placement.ownerHostId !== localHostId) {
      throw httpError(409, "This daemon is not the authoritative owner of the session.");
    }
    if (
      request.expectedPlacementEpoch !== undefined &&
      request.expectedPlacementEpoch !== placement.epoch
    ) {
      throw httpError(409, "Session placement epoch is stale.");
    }
    if (request.targetHostId === placement.ownerHostId) {
      throw httpError(409, "The relocation target already owns this session.");
    }
    if (placement.epoch >= Number.MAX_SAFE_INTEGER) {
      throw httpError(409, "The session placement epoch cannot be advanced safely.");
    }
    if (!targetHostExists(request.targetHostId)) {
      throw httpError(404, `Unknown target host: ${request.targetHostId}`);
    }
    const active = getActiveSessionRelocation(db, session.id);
    if (active) throw httpError(409, `Session ${session.id} already has an active relocation.`);

    const timestamp = now();
    const operation: StoredSessionRelocation = {
      id: randomUUID(),
      idempotencyKey: request.idempotencyKey,
      requestHash: hash,
      sessionId: session.id,
      sourceHostId: placement.ownerHostId,
      targetHostId: request.targetHostId,
      targetWorkspacePath: request.targetWorkspacePath,
      basePlacementEpoch: placement.epoch,
      targetPlacementEpoch: placement.epoch + 1,
      phase: "preflight",
      message: "Relocation staged for preflight.",
      attempt: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    insertSessionRelocation(db, operation);
    emit(operation);
    if (autoRun) queueMicrotask(() => void run(operation.id));
    return expose(operation);
  };

  const retry = (id: string) => {
    const operation = getStored(id);
    if (operation.phase === "committing") {
      if (autoRun) queueMicrotask(() => void run(operation.id));
      return expose(operation);
    }
    if (operation.phase !== "failed") {
      throw httpError(409, "Only failed or committing session relocations can be retried.");
    }
    const session = getSession(operation.sessionId);
    const placement = session ? sessionPlacement(session) : undefined;
    if (
      !session ||
      !sessionHasAuthoritativePlacement(session) ||
      placement?.ownerHostId !== operation.sourceHostId ||
      placement.epoch !== operation.basePlacementEpoch
    ) {
      throw httpError(409, "Session placement changed; the failed relocation cannot be retried.");
    }
    const active = getActiveSessionRelocation(db, operation.sessionId);
    if (active && active.id !== operation.id) return expose(active);
    const retried = transition(operation, "preflight", "Relocation queued for retry.", {
      continuityMode: null,
      targetAdapterSessionId: null,
      quiesceRef: null,
      checkpointRef: null,
      workspaceTransferRef: null,
      importRef: null,
      validationRef: null,
      error: null,
      rollbackError: null,
      failurePhase: null,
      completedAt: null,
      rolledBackAt: null,
    });
    if (autoRun) queueMicrotask(() => void run(operation.id));
    return expose(retried);
  };

  if (autoRun) {
    for (const operation of listSessionRelocations(db)) {
      if (operation.phase !== "completed" && operation.phase !== "failed") {
        queueMicrotask(() => void run(operation.id));
      }
    }
  }

  return {
    start,
    run,
    retry,
    get: (id: string) => expose(getStored(id)),
    list: () => listSessionRelocations(db).map(expose),
  };
}
