import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDaemonConnection } from "../db/busy-timeout";
import { initializeDaemonDatabase } from "../db/schema";
import { installSlowStatementLog, type SlowStatementReport } from "../db/slow-statement-log";
import { createWorkflowPrimitivesStore } from "./primitives-store";

async function fixture(disableSchedule = false) {
  const directory = mkdtempSync(join(tmpdir(), "canvas-schedule-lock-"));
  const path = join(directory, "db.sqlite");
  const db = openDaemonConnection(path, { create: true });
  initializeDaemonDatabase(db);
  if (disableSchedule)
    db.prepare(
      "INSERT INTO workflow_primitive_schedules (workflow_id,id,definition_json,enabled,next_at,attempt) VALUES ('test','poll','{}',1,?,0)",
    ).run("2000-01-01T00:00:00.000Z");
  const signal = new Int32Array(new SharedArrayBuffer(8));
  const holder = new Worker(
    new URL("./primitives-contention.worker-fixture.ts", import.meta.url).href,
  );
  const held = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  holder.onmessage = (event) => (event.data === "held" ? held.resolve() : released.resolve());
  holder.onerror = (error) => {
    held.reject(error);
    released.reject(error);
  };
  holder.postMessage({
    path,
    signal: signal.buffer,
    holdMs: disableSchedule ? 150 : 1_000,
    disableSchedule,
  });
  await held.promise;
  return {
    db,
    signal,
    released: released.promise,
    close: async () => {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      await released.promise;
      await holder.terminate();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("an empty schedule poll finishes while another real database worker owns the write lock", async () => {
  const h = await fixture();
  try {
    const store = createWorkflowPrimitivesStore({ db: h.db });
    expect(store.claimSchedule(60_000, "local")).toBeUndefined();
    // The holder stays locked until cleanup explicitly wakes it. A write-lock
    // acquisition here would only return after its timeout and release.
    expect(Atomics.load(h.signal, 1)).toBe(0);
    expect(h.db.inTransaction).toBe(false);
  } finally {
    await h.close();
  }
});

test("a due schedule disabled by another writer is rechecked after acquiring the lock", async () => {
  const h = await fixture(true);
  const reports: SlowStatementReport[] = [];
  installSlowStatementLog(h.db, { thresholdMs: 25, onSlow: (report) => reports.push(report) });
  try {
    const store = createWorkflowPrimitivesStore({ db: h.db });
    expect(store.claimSchedule(60_000, "local")).toBeUndefined();
    expect(
      h.db.prepare("SELECT enabled,fence,attempt FROM workflow_primitive_schedules").get(),
    ).toEqual({ enabled: 0, fence: null, attempt: 0 });
    expect(
      h.db.prepare("SELECT COUNT(*) AS count FROM workflow_primitive_schedule_attempts").get(),
    ).toEqual({ count: 0 });
    const wait = reports.find(
      (report) => report.method === "exec" && report.sql === "BEGIN IMMEDIATE",
    );
    expect(wait).toBeDefined();
    expect(wait?.callers?.some((caller) => caller.includes("primitives-store.ts"))).toBe(true);
  } finally {
    await h.close();
  }
});
