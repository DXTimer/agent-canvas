import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { HostRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { defaultTrustSettings, type TrustRecord } from "../auth/trust";
import { createHostRecordActions } from "./record-actions";
import { listHosts as listHostsFromStore } from "./store";

const LOCAL = "local-host-under-test";
const REMOTE = "remote-host";

const databases: Database[] = [];

afterEach(() => {
  while (databases.length) databases.pop()?.close();
});

function harness({ trust }: { trust?: TrustRecord } = {}) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  databases.push(db);
  let clock = 0;
  const now = () => `2026-08-31T00:00:${String(clock++).padStart(2, "0")}.000Z`;
  const local: HostRecord = {
    id: LOCAL,
    name: "local",
    address: "http://127.0.0.1:4127",
    daemonVersion: "0.1.0-test",
    capabilities: [],
    lastSeen: now(),
    status: "online",
    reachableVia: "local",
    resources: undefined,
    pairing: {
      state: "paired",
      lastSeen: now(),
      address: "http://127.0.0.1:4127",
      // The real `currentHost` builds this from `localTrustSettings`, so the
      // local record arrives carrying its own effective trust. Stubbing it
      // without would test a record the daemon never produces.
      ...(trust ? { publicKey: trust.publicKey, approvedRoots: trust.approvedRoots } : {}),
    },
  };
  const actions = createHostRecordActions({
    db,
    localHostId: LOCAL,
    daemonPublicKey: "public-key",
    // Fresh on every call, exactly like the real one: `lastSeen` moves, which
    // is the reason the old upsert wrote on every read.
    currentHost: () => ({ ...local, lastSeen: now() }),
    getTrustRecord: (hostId) => (hostId === LOCAL ? trust : undefined),
    persistTrustRecord: () => undefined,
    emitHostStatus: () => undefined,
    now,
  });
  return { db, actions };
}

function hostWrites(db: Database) {
  return (
    db.prepare("SELECT count(*) AS count FROM hosts WHERE id = ?").get(LOCAL) as { count: number }
  ).count;
}

test("listing hosts does not write", () => {
  const { db, actions } = harness();
  actions.upsertHost();
  const persisted = listHostsFromStore(db, LOCAL).find((host) => host.id === LOCAL);

  for (let i = 0; i < 5; i++) actions.listHosts();

  // The stored row is byte-for-byte the one boot wrote: no read touched it.
  expect(listHostsFromStore(db, LOCAL).find((host) => host.id === LOCAL)).toEqual(persisted!);
  expect(hostWrites(db)).toBe(1);
});

test("the local record a read returns is the one the write would have returned", () => {
  // The point of the change is that only the write disappears. Whatever a
  // caller could see before, it still sees.
  const trust: TrustRecord = {
    ...defaultTrustSettings("trusted-key", "2026-08-30T00:00:00.000Z"),
    hostId: LOCAL,
    updatedAt: "2026-08-30T00:00:00.000Z",
  };
  const { db, actions } = harness({ trust });

  const throughTheWrite = actions.normalizeStoredHostTrust(actions.upsertHost());
  const throughTheRead = actions.listHosts().find((host) => host.id === LOCAL)!;

  // `lastSeen` is the one field that legitimately differs — it is a clock read.
  expect({ ...throughTheRead, lastSeen: "pinned" }).toEqual({
    ...throughTheWrite,
    lastSeen: "pinned",
  });
  expect(throughTheRead.pairing?.publicKey).toBe("trusted-key");
  expect(hostWrites(db)).toBe(1);
});

test("a missing local row is repaired once, not on every read", () => {
  // The only thing the old write genuinely handled. It should not survive boot,
  // and if it does, one repair is the answer.
  const { db, actions } = harness();
  expect(hostWrites(db)).toBe(0);

  const first = actions.listHosts();
  expect(first.find((host) => host.id === LOCAL)).toBeDefined();
  expect(hostWrites(db)).toBe(1);

  actions.listHosts();
  actions.listHosts();
  expect(hostWrites(db)).toBe(1);
});

test("remote hosts are returned as stored", () => {
  const { actions } = harness();
  actions.upsertHost();
  actions.persistHost({
    id: REMOTE,
    name: "remote",
    address: "http://100.64.0.1:4127",
    daemonVersion: "0.1.0-test",
    capabilities: [],
    lastSeen: "2026-08-30T00:00:00.000Z",
    status: "online",
    pairing: {
      state: "paired",
      lastSeen: "2026-08-30T00:00:00.000Z",
      address: "http://100.64.0.1:4127",
      publicKey: "remote-key",
    },
  });

  const remote = actions.listHosts().find((host) => host.id === REMOTE)!;

  expect(remote.lastSeen).toBe("2026-08-30T00:00:00.000Z");
  expect(remote.pairing?.publicKey).toBe("remote-key");
});
