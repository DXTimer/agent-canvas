import type { BootstrapResponse } from "@agent-canvas/shared";

type CacheStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type BootstrapCacheDatabase = {
  prepare(sql: string): CacheStatement;
};

export type BootstrapCacheEntry = {
  hostId: string;
  bootstrap?: BootstrapResponse;
  observedAt?: string;
  lastAttemptAt: string;
  error?: string;
};

function parseBootstrap(value: unknown): BootstrapResponse | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value) as BootstrapResponse;
    return parsed?.version === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function listBootstrapCache(db: BootstrapCacheDatabase): BootstrapCacheEntry[] {
  return db
    .prepare(
      `
        SELECT host_id, bootstrap_json, observed_at, last_attempt_at, error
        FROM fleet_bootstrap_cache
      `,
    )
    .all()
    .map((value) => {
      const row = value as Record<string, unknown>;
      return {
        hostId: String(row.host_id),
        bootstrap: parseBootstrap(row.bootstrap_json),
        observedAt: row.observed_at ? String(row.observed_at) : undefined,
        lastAttemptAt: String(row.last_attempt_at),
        error: row.error ? String(row.error) : undefined,
      };
    });
}

/**
 * The statement, taking the row as it is stored.
 *
 * Split from {@link recordBootstrapSuccess} so the worker operation can carry
 * an already-serialized payload: a bootstrap response is the whole fleet view,
 * and structured-cloning that object across the thread boundary to stringify
 * it on the other side would copy it twice for no reason.
 */
export function recordBootstrapSuccessRow(
  db: BootstrapCacheDatabase,
  { hostId, bootstrapJson, observedAt }: BootstrapSuccessRow,
) {
  db.prepare(
    `
      INSERT INTO fleet_bootstrap_cache (
        host_id,
        bootstrap_json,
        observed_at,
        last_attempt_at,
        error
      )
      VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(host_id) DO UPDATE SET
        bootstrap_json = excluded.bootstrap_json,
        observed_at = excluded.observed_at,
        last_attempt_at = excluded.last_attempt_at,
        error = NULL
    `,
  ).run(hostId, bootstrapJson, observedAt, observedAt);
}

export type BootstrapSuccessRow = {
  hostId: string;
  bootstrapJson: string;
  observedAt: string;
};

export function recordBootstrapSuccess(
  db: BootstrapCacheDatabase,
  hostId: string,
  bootstrap: BootstrapResponse,
  observedAt: string,
) {
  recordBootstrapSuccessRow(db, {
    hostId,
    bootstrapJson: JSON.stringify(bootstrap),
    observedAt,
  });
}

export function recordBootstrapFailure(
  db: BootstrapCacheDatabase,
  hostId: string,
  attemptedAt: string,
  error: string,
) {
  db.prepare(
    `
      INSERT INTO fleet_bootstrap_cache (
        host_id,
        bootstrap_json,
        observed_at,
        last_attempt_at,
        error
      )
      VALUES (?, NULL, NULL, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        last_attempt_at = excluded.last_attempt_at,
        error = excluded.error
    `,
  ).run(hostId, attemptedAt, error);
}
