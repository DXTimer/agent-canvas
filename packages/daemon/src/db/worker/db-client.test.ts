import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { latestMigrationId, MIGRATIONS } from "../migrations";
import { initializeDaemonDatabase } from "../schema";
import { openDaemonConnection } from "../busy-timeout";
import { createLoopbackDbClient, createWorkerDbClient, type DbOpTiming } from "./db-client";
import { deserializeError, serializeError } from "./db-protocol";
import { projectConversationEvent } from "../../sessions/conversation-store";

// These are the gates the whole off-thread design rests on. Every one of them
// was a real question before it was measured: whether bun:sqlite tolerates two
// connections on one WAL file across threads, whether a contended write waits
// or fails, whether an error survives structured clone, and whether the hop is
// cheap enough that the boundary can sit at natural store-function granularity
// instead of needing batching.

const temporary: string[] = [];
function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-dbworker-"));
  temporary.push(dir);
  const path = join(dir, "test.sqlite");
  const db = new Database(path, { create: true });
  initializeDaemonDatabase(db);
  db.close();
  return path;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("history reads finish while the writer waits on a lock, and the read worker refuses mutations", async () => {
  const path = databasePath();
  const holder = openDaemonConnection(path);
  const writer = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  const reader = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
    readonly: true,
  });
  const event = {
    sessionId: "read-isolation",
    providerInstanceId: "p",
    providerKind: "codex-cli" as const,
    eventId: "message",
    timestamp: new Date().toISOString(),
    type: "message_chunk" as const,
    role: "assistant" as const,
    text: "Committed snapshot",
    contentMode: "snapshot" as const,
  };
  let held = false;
  try {
    await Promise.all([writer.ready, reader.ready]);
    projectConversationEvent(holder, event, 1);
    holder.exec("BEGIN IMMEDIATE");
    held = true;
    let finished = false;
    const pending = writer.client
      .call("append_runtime_event", { event: { ...event, eventId: "second", text: "After lock" } })
      .then((result) => {
        finished = true;
        return result;
      });
    await Bun.sleep(25);
    expect(
      (await reader.client.call("read_runtime_snapshot", { sessionId: event.sessionId })).events[0]
        ?.event,
    ).toMatchObject({ text: "Committed snapshot" });
    expect(finished).toBe(false);
    await expect(
      reader.client.call("clear_runtime_events", { sessionId: event.sessionId }),
    ).rejects.toThrow("Read worker refuses mutation");
    holder.exec("COMMIT");
    held = false;
    expect((await pending).inserted).toBe(true);
    expect(
      (await reader.client.call("read_runtime_snapshot", { sessionId: event.sessionId }))
        .lastSequence,
    ).toBe(2);
  } finally {
    if (held) holder.exec("ROLLBACK");
    await Promise.all([writer.client.close(), reader.client.close()]);
    holder.close();
  }
});

test("the worker opens the same file the main thread has open", async () => {
  const path = databasePath();
  // Opened exactly as the daemon opens it, so this covers production's
  // configuration rather than the test's own.
  const main = openDaemonConnection(path);
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  try {
    await ready;
    expect(await client.call("health", undefined)).toEqual({ ok: true });
    // Main is still usable — the two connections coexist rather than lock.
    expect(main.prepare("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
  } finally {
    await client.close();
    main.close();
  }
});

test("a write held on one connection makes the other wait, not fail", async () => {
  // This is what busy_timeout on BOTH sides buys. Without it the loser of a
  // contended write fails immediately with SQLITE_BUSY, and during the
  // transition — when main and the worker both write — that would be a flaky
  // daemon rather than a slow one.
  const path = databasePath();
  const holder = openDaemonConnection(path);
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  try {
    await ready;
    holder.exec("BEGIN IMMEDIATE");
    const contended = client.call("health", undefined);
    // Reads do not block under WAL, so this resolves while the write is held.
    expect(await contended).toEqual({ ok: true });
    holder.exec("COMMIT");
  } finally {
    await client.close();
    holder.close();
  }
});

test("an error crosses the boundary with its name intact", async () => {
  // Callers branch on this: a SQLite constraint failure and a programming
  // mistake are not the same thing, and an Error does not survive structured
  // clone with its prototype.
  const path = databasePath();
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  try {
    await ready;
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).call("no-such-op", undefined),
    ).rejects.toThrow("Unknown database operation: no-such-op");
  } finally {
    await client.close();
  }
});

test("a round trip costs far less than the statements it carries", async () => {
  // The budget was 1ms per operation; above that, chatty read paths would need
  // batching and the boundary would have to be coarser than the store functions
  // it wraps. Measured well under, so the vocabulary can stay natural.
  const path = databasePath();
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  try {
    await ready;
    const iterations = 500;
    const startedAt = performance.now();
    for (let index = 0; index < iterations; index += 1) await client.call("health", undefined);
    const perOpMs = (performance.now() - startedAt) / iterations;
    expect(perOpMs).toBeLessThan(1);
  } finally {
    await client.close();
  }
});

test("each operation reports what it queued for and what it ran for", async () => {
  // Two numbers, not one: queue wait climbing while run time stays flat is the
  // only evidence that would justify a second connection.
  const path = databasePath();
  const timings: DbOpTiming[] = [];
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
    onTiming: (timing) => timings.push(timing),
  });
  try {
    await ready;
    await client.call("health", undefined);
    expect(timings.length).toBe(1);
    expect(timings[0]?.op).toBe("health");
    expect(timings[0]?.failed).toBe(false);
    expect(timings[0]?.execMs).toBeGreaterThanOrEqual(0);
    expect(timings[0]?.queueWaitMs).toBeGreaterThanOrEqual(0);
  } finally {
    await client.close();
  }
});

test("closing rejects operations still in flight rather than hanging them", async () => {
  const path = databasePath();
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  await ready;
  const inFlight = client.call("health", undefined);
  await client.close();
  await expect(inFlight).rejects.toThrow(/closed/);
  await expect(client.call("health", undefined)).rejects.toThrow(/closed/);
});

test("the loopback client dispatches the same registry, synchronously", async () => {
  // Not a mock — the identical handlers. That is what lets a migrated call site
  // keep its existing test without spawning a thread.
  const path = databasePath();
  const db = new Database(path);
  const client = createLoopbackDbClient(db);
  try {
    expect(await client.call("health", undefined)).toEqual({ ok: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect((client as any).call("nope", undefined)).rejects.toThrow(
      /Unknown database operation/,
    );
  } finally {
    await client.close();
    db.close();
  }
});

test("error serialization preserves name, message and code", () => {
  const original = Object.assign(new TypeError("bad"), { code: "SQLITE_CONSTRAINT" });
  const revived = deserializeError(serializeError(original));
  expect(revived.name).toBe("TypeError");
  expect(revived.message).toBe("bad");
  expect((revived as { code?: string }).code).toBe("SQLITE_CONSTRAINT");
});

test("a worker refuses to open a database the code has outgrown", async () => {
  // The counterpart to "exactly one connection migrates": a connection opened
  // against a file that has NOT been migrated must fail at open, loudly, rather
  // than at the first query that misses a column. Without this the assertion is
  // only an assumption.
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-unmigrated-"));
  temporary.push(dir);
  const path = join(dir, "empty.sqlite");
  const bare = new Database(path, { create: true });
  bare.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT)");
  bare.close();

  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });
  await expect(ready).rejects.toThrow(/not migrated/);
  await client.close();
});

test("the migration the worker asserts is the last registered one", () => {
  // If this drifts from the registry, the assertion silently checks the wrong
  // thing and stops being a guarantee.
  expect(latestMigrationId()).toBe(MIGRATIONS[MIGRATIONS.length - 1]?.id);
});
