import type {
  SessionLaunchOperation,
  SessionLaunchPhase,
  StartSessionRequest,
} from "@agent-canvas/shared";
import {
  isProviderLaunchExpectation,
  type ProviderLaunchExpectation,
} from "./provider-runtime/provider-launch-expectation";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type SessionLaunchDatabase = {
  prepare(sql: string): Statement;
};

export type StoredSessionLaunch = SessionLaunchOperation & {
  requestHash: string;
  request: StartSessionRequest;
  providerLaunchExpectation?: ProviderLaunchExpectation;
  legacyAmbiguousPinnedEnvelope?: boolean;
  cancelRequested: boolean;
};

type PinnedLaunchEnvelope = {
  request: StartSessionRequest;
  providerLaunchExpectation?: ProviderLaunchExpectation;
};

const LAUNCH_ENVELOPE_PREFIX = "agent-canvas-launch-envelope-v1:";

/** SQL projection for readers that must scope launches before pagination. */
export function sessionLaunchRequestJsonSql(
  column: "l.request_json" | "latest.request_json" | "request_json",
) {
  return `CASE WHEN substr(${column}, 1, ${LAUNCH_ENVELOPE_PREFIX.length}) = '${LAUNCH_ENVELOPE_PREFIX}'
    THEN json_extract(substr(${column}, ${LAUNCH_ENVELOPE_PREFIX.length + 1}), '$.request')
    ELSE ${column} END`;
}

function requestPayload(row: Record<string, unknown>): {
  request: StartSessionRequest;
  providerLaunchExpectation?: ProviderLaunchExpectation;
  legacyAmbiguousPinnedEnvelope?: boolean;
} {
  const serialized = String(row.request_json);
  if (!serialized.startsWith(LAUNCH_ENVELOPE_PREFIX)) {
    const legacy = JSON.parse(serialized) as StartSessionRequest & {
      __agentCanvasPinnedLaunch?: unknown;
      request?: unknown;
      providerLaunchExpectation?: unknown;
    };
    return {
      request: legacy,
      legacyAmbiguousPinnedEnvelope:
        legacy.__agentCanvasPinnedLaunch === 1 &&
        Boolean(legacy.request) &&
        Boolean(legacy.providerLaunchExpectation),
    };
  }
  const parsed = JSON.parse(
    serialized.slice(LAUNCH_ENVELOPE_PREFIX.length),
  ) as PinnedLaunchEnvelope;
  if (!parsed.request || typeof parsed.request !== "object" || Array.isArray(parsed.request)) {
    throw new Error("Stored session launch envelope has an invalid request.");
  }
  if (
    parsed.providerLaunchExpectation !== undefined &&
    !isProviderLaunchExpectation(parsed.providerLaunchExpectation)
  ) {
    throw new Error("Stored session launch envelope has an invalid provider expectation.");
  }
  return {
    request: parsed.request,
    providerLaunchExpectation: parsed.providerLaunchExpectation,
  };
}

function fromRow(row: Record<string, unknown>): StoredSessionLaunch {
  const payload = requestPayload(row);
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    requestHash: String(row.request_hash),
    request: payload.request,
    providerLaunchExpectation: payload.providerLaunchExpectation,
    legacyAmbiguousPinnedEnvelope: payload.legacyAmbiguousPinnedEnvelope,
    hostId: String(row.host_id),
    repositoryKey: String(row.repository_key),
    reservedSessionId: String(row.reserved_session_id),
    phase: String(row.phase) as SessionLaunchPhase,
    message: String(row.message),
    sessionId: row.session_id ? String(row.session_id) : undefined,
    effectiveRuntimeMode: row.effective_runtime_mode
      ? (String(row.effective_runtime_mode) as SessionLaunchOperation["effectiveRuntimeMode"])
      : undefined,
    error: row.error ? String(row.error) : undefined,
    attempt: Number(row.attempt),
    cancelRequested: Boolean(row.cancel_requested),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
  };
}

export function listSessionLaunches(db: SessionLaunchDatabase): StoredSessionLaunch[] {
  return db
    .prepare("SELECT * FROM session_launch_operations ORDER BY created_at ASC, id ASC")
    .all()
    .map((row) => row as Record<string, unknown>)
    .map(fromRow);
}

export function listActiveSessionLaunches(db: SessionLaunchDatabase): StoredSessionLaunch[] {
  return db
    .prepare(
      `SELECT * FROM session_launch_operations
       WHERE phase NOT IN ('ready', 'failed', 'canceled')
       ORDER BY created_at ASC, id ASC`,
    )
    .all()
    .map((row) => row as Record<string, unknown>)
    .map(fromRow);
}

export function getSessionLaunch(
  db: SessionLaunchDatabase,
  id: string,
): StoredSessionLaunch | undefined {
  const row = db.prepare("SELECT * FROM session_launch_operations WHERE id = ? LIMIT 1").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? fromRow(row) : undefined;
}

export function getSessionLaunchByIdempotencyKey(
  db: SessionLaunchDatabase,
  key: string,
): StoredSessionLaunch | undefined {
  const row = db
    .prepare("SELECT * FROM session_launch_operations WHERE idempotency_key = ? LIMIT 1")
    .get(key) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function insertSessionLaunch(db: SessionLaunchDatabase, launch: StoredSessionLaunch) {
  if (
    launch.providerLaunchExpectation !== undefined &&
    !isProviderLaunchExpectation(launch.providerLaunchExpectation)
  ) {
    throw new Error("Session launch provider expectation is invalid.");
  }
  const requestPayload: PinnedLaunchEnvelope = {
    request: launch.request,
    providerLaunchExpectation: launch.providerLaunchExpectation,
  };
  db.prepare(
    `INSERT INTO session_launch_operations (
       id, idempotency_key, request_hash, request_json, host_id, repository_key,
       reserved_session_id, phase, message, session_id, effective_runtime_mode, error, attempt,
       cancel_requested, created_at, updated_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    launch.id,
    launch.idempotencyKey,
    launch.requestHash,
    `${LAUNCH_ENVELOPE_PREFIX}${JSON.stringify(requestPayload)}`,
    launch.hostId,
    launch.repositoryKey,
    launch.reservedSessionId,
    launch.phase,
    launch.message,
    launch.sessionId ?? null,
    launch.effectiveRuntimeMode ?? null,
    launch.error ?? null,
    launch.attempt,
    launch.cancelRequested ? 1 : 0,
    launch.createdAt,
    launch.updatedAt,
    launch.completedAt ?? null,
  );
}

export function updateSessionLaunch(
  db: SessionLaunchDatabase,
  id: string,
  update: {
    phase?: SessionLaunchPhase;
    message?: string;
    sessionId?: string | null;
    effectiveRuntimeMode?: SessionLaunchOperation["effectiveRuntimeMode"] | null;
    error?: string | null;
    attempt?: number;
    cancelRequested?: boolean;
    updatedAt: string;
    completedAt?: string | null;
  },
) {
  const current = getSessionLaunch(db, id);
  if (!current) return undefined;
  db.prepare(
    `UPDATE session_launch_operations SET
       phase = ?, message = ?, session_id = ?, effective_runtime_mode = ?, error = ?, attempt = ?,
       cancel_requested = ?, updated_at = ?, completed_at = ?
     WHERE id = ?`,
  ).run(
    update.phase ?? current.phase,
    update.message ?? current.message,
    update.sessionId === undefined ? (current.sessionId ?? null) : update.sessionId,
    update.effectiveRuntimeMode === undefined
      ? (current.effectiveRuntimeMode ?? null)
      : update.effectiveRuntimeMode,
    update.error === undefined ? (current.error ?? null) : update.error,
    update.attempt ?? current.attempt,
    update.cancelRequested === undefined
      ? current.cancelRequested
        ? 1
        : 0
      : update.cancelRequested
        ? 1
        : 0,
    update.updatedAt,
    update.completedAt === undefined ? (current.completedAt ?? null) : update.completedAt,
    id,
  );
  return getSessionLaunch(db, id);
}

export function recoverInterruptedSessionLaunches(db: SessionLaunchDatabase, timestamp: string) {
  db.prepare(
    `UPDATE session_launch_operations
     SET phase = 'queued', message = 'Recovered after daemon restart.', updated_at = ?,
         cancel_requested = 0
     WHERE phase IN ('resolving_context', 'naming_session', 'provisioning_worktree', 'starting_runtime')`,
  ).run(timestamp);
  db.prepare(
    `UPDATE session_launch_operations
     SET phase = 'canceled',
         message = 'Cancellation recovered after daemon restart. Retry to reconcile any partial workspace.',
         updated_at = ?, completed_at = ?, cancel_requested = 0
     WHERE phase = 'canceling'`,
  ).run(timestamp, timestamp);
}
