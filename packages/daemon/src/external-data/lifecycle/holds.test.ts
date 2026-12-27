import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../../db/worker/db-client";
import { initializeDaemonDatabase } from "../../db/schema";
import { createContentStore } from "../content-store";
import { createContentHolds, createMainConnectionContentHolds } from "./holds";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(label: string) {
  const root = await mkdtemp(join(tmpdir(), `agent-canvas-${label}-`));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let timestamp = "2026-07-29T00:00:00.000Z";
  const now = () => timestamp;
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-host",
    now,
  });
  const blob = await contentStore.putBytes(new TextEncoder().encode("held"), "text/plain");
  return { db, now, blob, setNow: (value: string) => (timestamp = value) };
}

/**
 * Both surfaces, one suite.
 *
 * There are two writers of `content_holds` — the worker operation the runtime
 * uses and the synchronous one backup restore needs inside its own transaction
 * — and the failure they invite is drift: an id derived differently, a
 * validation enforced on one path only, an upsert that becomes an insert.
 * Running the same assertions through both is what keeps them one thing.
 */
const surfaces = [
  {
    name: "worker",
    create: (db: Database, now: () => string) =>
      createContentHolds({ db, client: createLoopbackDbClient(db as never), now }),
  },
  {
    name: "main connection",
    create: (db: Database, now: () => string) => {
      const holds = createMainConnectionContentHolds({ db, now });
      // Adapted, not reimplemented: the synchronous surface is deliberately
      // synchronous, and awaiting a non-promise is exactly what makes one set
      // of assertions able to describe both.
      return {
        acquire: async (input: Parameters<typeof holds.acquire>[0]) => holds.acquire(input),
        release: async (id: string) => holds.release(id),
        get: holds.get,
        list: holds.list,
      };
    },
  },
] as const;

for (const surface of surfaces) {
  test(`${surface.name}: acquires idempotent durable holds and expiring leases`, async () => {
    const { db, now, blob, setNow } = await fixture("holds");
    const holds = surface.create(db, now);

    const first = await holds.acquire({
      blobSha256: blob.sha256,
      holderKind: "user",
      holderId: "user-1",
      reason: "Keep this source",
      durability: "durable",
    });
    const replay = await holds.acquire({
      blobSha256: blob.sha256,
      holderKind: "user",
      holderId: "user-1",
      reason: "Keep this source",
      durability: "durable",
    });
    const lease = await holds.acquire({
      blobSha256: blob.sha256,
      holderKind: "transfer",
      holderId: "transfer-1",
      reason: "Fleet transfer",
      durability: "lease",
      expiresAt: "2026-07-29T01:00:00.000Z",
    });

    expect(replay.id).toBe(first.id);
    expect(holds.list()).toHaveLength(2);
    await expect(
      holds.acquire({
        blobSha256: blob.sha256,
        holderKind: "backup",
        holderId: "backup-1",
        reason: "Invalid lease",
        durability: "lease",
        expiresAt: now(),
      }),
    ).rejects.toThrow("future expiry");
    await expect(
      holds.acquire({
        blobSha256: "0".repeat(64),
        holderKind: "user",
        holderId: "user-1",
        reason: "Unknown blob",
        durability: "durable",
      }),
    ).rejects.toThrow("unknown content blob");

    setNow("2026-07-29T02:00:00.000Z");
    expect(holds.list()).toEqual([first]);
    expect(await holds.release(lease.id)).toEqual({ id: lease.id, released: true });
    expect(holds.get(lease.id)).toBeUndefined();
    expect(await holds.release(first.id)).toEqual({ id: first.id, released: true });
    expect(holds.list()).toEqual([]);
  });
}

test("the expiry sweep releases only the leases that have run out", async () => {
  const { db, now, blob, setNow } = await fixture("holds-expiry");
  const holds = createContentHolds({ db, client: createLoopbackDbClient(db as never), now });

  const durable = await holds.acquire({
    blobSha256: blob.sha256,
    holderKind: "user",
    holderId: "user-1",
    reason: "Keep this source",
    durability: "durable",
  });
  await holds.acquire({
    blobSha256: blob.sha256,
    holderKind: "transfer",
    holderId: "transfer-1",
    reason: "Fleet transfer",
    durability: "lease",
    expiresAt: "2026-07-29T01:00:00.000Z",
  });

  setNow("2026-07-29T02:00:00.000Z");
  expect(await holds.releaseExpired()).toBe(1);
  expect(holds.list({ activeOnly: false })).toEqual([durable]);
});

test("withLease always releases after success or failure", async () => {
  const { db, now, blob } = await fixture("hold-scope");
  const holds = createContentHolds({ db, client: createLoopbackDbClient(db as never), now });
  const input = {
    blobSha256: blob.sha256,
    holderKind: "derivation" as const,
    holderId: "derivation-1",
    reason: "Processing",
    expiresAt: "2026-07-29T01:00:00.000Z",
  };

  await expect(
    holds.withLease(input, async () => {
      expect(holds.list()).toHaveLength(1);
      throw new Error("processor failed");
    }),
  ).rejects.toThrow("processor failed");
  expect(holds.list()).toEqual([]);
});
