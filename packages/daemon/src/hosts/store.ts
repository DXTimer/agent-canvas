import type { HostRecord } from "@agent-canvas/shared";
import { hostRecordFromRow } from "./records";

type HostStoreStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type HostStoreDatabase = {
  prepare(sql: string): HostStoreStatement;
};

export function persistHost(
  db: HostStoreDatabase,
  host: HostRecord,
  defaultReachableVia: HostRecord["reachableVia"],
) {
  db.prepare(
    `
    INSERT INTO hosts (id, name, address, daemon_version, capabilities_json, last_seen, status, reachable_via, resources_json, pairing_json, release_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      address = excluded.address,
      daemon_version = excluded.daemon_version,
      capabilities_json = excluded.capabilities_json,
      last_seen = excluded.last_seen,
      status = excluded.status,
      reachable_via = excluded.reachable_via,
      resources_json = excluded.resources_json,
      pairing_json = excluded.pairing_json,
      release_json = excluded.release_json
  `,
  ).run(
    host.id,
    host.name,
    host.address,
    host.daemonVersion,
    JSON.stringify(host.capabilities),
    host.lastSeen,
    host.status,
    host.reachableVia ?? defaultReachableVia,
    JSON.stringify(host.resources ?? null),
    JSON.stringify(host.pairing ?? null),
    JSON.stringify(host.release ?? null),
  );
}

export function listHosts(db: HostStoreDatabase, localHostId: string): HostRecord[] {
  return db
    .prepare("SELECT * FROM hosts ORDER BY id = ? DESC, name ASC")
    .all(localHostId)
    .map((row) => hostRecordFromRow(row as Record<string, unknown>));
}

/**
 * One host by id.
 *
 * A narrow read for the paths that hold a single host and need it fresh, rather
 * than the whole table plus a per-host trust normalization. The event-stream
 * bridge asks this once per bridged `host_status` frame, per bridge, per open
 * connection, which is exactly the frequency at which reading the fleet to
 * answer a question about one machine stops being free.
 */
export function readHost(db: HostStoreDatabase, id: string): HostRecord | undefined {
  const row = db.prepare("SELECT * FROM hosts WHERE id = ? LIMIT 1").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? hostRecordFromRow(row) : undefined;
}

export function deleteHost(db: HostStoreDatabase, id: string) {
  db.prepare("DELETE FROM hosts WHERE id = ?").run(id);
  db.prepare("DELETE FROM trusted_daemons WHERE host_id = ?").run(id);
}
