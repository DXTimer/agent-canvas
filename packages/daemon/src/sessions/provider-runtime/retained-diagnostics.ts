import type { ProviderCatalog } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../../db/migrations";

export type ProviderLifecycleFailure = {
  instanceId: string;
  occurrenceId: string;
  at: string;
  operation: "catalog" | "runtime";
  name: string;
};
export type RetainedProviderDiagnostics = {
  lifecycleFailures: number;
  lastLifecycleFailure: { at: string; operation: string; name: string };
  recentOccurrences: string[];
};

export function migrateProviderDiagnostics(db: SchemaDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_runtime_diagnostics (
    instance_id TEXT PRIMARY KEY, record_json TEXT NOT NULL
  )`);
}

export function retainedProviderDiagnostics(
  db: SchemaDatabase,
  instanceId: string,
): RetainedProviderDiagnostics | undefined {
  const row = db
    .prepare("SELECT record_json FROM provider_runtime_diagnostics WHERE instance_id = ?")
    .get(instanceId) as { record_json: string } | undefined;
  return row ? (JSON.parse(row.record_json) as RetainedProviderDiagnostics) : undefined;
}

/** Fixed-size metadata only. No error messages, environment, paths, prompts or provider payloads. */
export function recordProviderLifecycleFailure(
  db: SchemaDatabase,
  failure: ProviderLifecycleFailure,
) {
  const previous = retainedProviderDiagnostics(db, failure.instanceId);
  if (previous?.recentOccurrences.includes(failure.occurrenceId)) return;
  const allowed = [
    "Error",
    "TypeError",
    "SyntaxError",
    "TimeoutError",
    "AbortError",
    "ProviderError",
  ];
  const record: RetainedProviderDiagnostics = {
    lifecycleFailures: Math.min(Number.MAX_SAFE_INTEGER, (previous?.lifecycleFailures ?? 0) + 1),
    lastLifecycleFailure: {
      at: failure.at,
      operation: failure.operation === "catalog" ? "catalog" : "runtime",
      name: allowed.includes(failure.name) ? failure.name : "ProviderError",
    },
    recentOccurrences: [...(previous?.recentOccurrences ?? []), failure.occurrenceId].slice(-20),
  };
  db.prepare(
    `INSERT INTO provider_runtime_diagnostics(instance_id, record_json) VALUES (?, ?)
    ON CONFLICT(instance_id) DO UPDATE SET record_json = excluded.record_json`,
  ).run(failure.instanceId, JSON.stringify(record));
}

export function withRetainedProviderDiagnostics(
  catalog: ProviderCatalog,
  retained?: RetainedProviderDiagnostics,
): ProviderCatalog {
  if (!retained) return catalog;
  const live = catalog.metadata?.protocolDiagnostics;
  return {
    ...catalog,
    metadata: {
      ...catalog.metadata,
      protocolDiagnostics: {
        ...(live && typeof live === "object" ? live : {}),
        lifecycleFailures: retained.lifecycleFailures,
        lastLifecycleFailure: retained.lastLifecycleFailure,
      },
    },
  };
}
