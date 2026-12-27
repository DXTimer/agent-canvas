import type { HostTrustSettings } from "@agent-canvas/shared";
import { trustFromRow } from "./trust";

type TrustStoreStatement = {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type TrustStoreDatabase = {
  prepare(sql: string): TrustStoreStatement;
};

export function getTrustRecord(db: TrustStoreDatabase, hostId: string) {
  const row = db.prepare("SELECT * FROM trusted_daemons WHERE host_id = ?").get(hostId) as
    | Record<string, unknown>
    | undefined;
  return row ? trustFromRow(row) : undefined;
}

export function persistTrustRecord(
  db: TrustStoreDatabase,
  hostId: string,
  settings: HostTrustSettings,
  updatedAt: string,
) {
  db.prepare(
    `
    INSERT INTO trusted_daemons (
      host_id,
      public_key_pem,
      paired_at,
      approved_roots_json,
      allowed_runtime_adapters_json,
      allowed_source_sensitivities_json,
      terminal_permission,
      read_only,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(host_id) DO UPDATE SET
      public_key_pem = excluded.public_key_pem,
      paired_at = excluded.paired_at,
      approved_roots_json = excluded.approved_roots_json,
      allowed_runtime_adapters_json = excluded.allowed_runtime_adapters_json,
      allowed_source_sensitivities_json = excluded.allowed_source_sensitivities_json,
      terminal_permission = excluded.terminal_permission,
      read_only = excluded.read_only,
      updated_at = excluded.updated_at
  `,
  ).run(
    hostId,
    settings.publicKey,
    settings.pairedAt,
    JSON.stringify(settings.approvedRoots),
    JSON.stringify(settings.allowedRuntimeAdapters),
    JSON.stringify(settings.allowedSourceSensitivities),
    settings.terminalPermission ? 1 : 0,
    settings.readOnly ? 1 : 0,
    updatedAt,
  );
}
