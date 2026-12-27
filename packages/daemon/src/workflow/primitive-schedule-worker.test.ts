import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowPrimitivesStore, primitiveDigest } from "./primitives-store";
import { createWorkflowPrimitiveScheduleWorker } from "./primitive-schedule-worker";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "workflow-poll-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  initializeDaemonDatabase(db);
  let at = "2026-09-22T00:00:00.000Z";
  const now = () => at;
  const store = createWorkflowPrimitivesStore({ db, now });
  const scripts = createWorkflowScriptRuntime({
    db,
    blobs: createContentStore({
      db,
      rootDir: join(directory, "content"),
      locationId: "local",
      now,
    }),
    dataDir: directory,
    now,
  });
  scripts.publishEnvironment({
    id: "bun",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "allow",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const script = await scripts.publish(
    "poll",
    `const {state, workflow} = await Bun.stdin.json(); const cursor = state.find(r => r.namespace === 'cursor');
    const commit = cursor ? {writes:[],emit:[]} : {writes:[{address:{workflowId:workflow.workflowId,scope:'workflow',namespace:'cursor',key:'repo'},expectedRevision:0,value:'sha-1'}],emit:[{workflowId:workflow.workflowId,key:'repo',eventId:'sha-1',type:'merged',payload:{sha:'sha-1'}}]};
    await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({commit}));`,
  );
  store.install(
    "release",
    1,
    {
      state: [{ namespace: "cursor", scope: "workflow", schema: { type: "string" } }],
      events: [{ type: "merged", schema: { type: "object" } }],
      admission: { kind: "start_or_signal", maxPendingEvents: 100 },
      schedules: [
        {
          id: "poll",
          timing: { kind: "interval", everyMs: 1000, firstAt: at },
          action: { kind: "script", script, environment: { id: "bun", version: 1 }, inputs: {} },
        },
      ],
    },
    true,
  );
  const worker = createWorkflowPrimitiveScheduleWorker({ store, scripts, ownerId: "local" });
  return {
    db,
    store,
    scripts,
    worker,
    advance: (value: string) => {
      at = value;
    },
  };
}
test("future, disabled and fenced schedules take no write transaction during polling", async () => {
  const { db, store, worker } = await fixture();
  const exec = db.exec.bind(db);
  const transactions: string[] = [];
  db.exec = (...args: Parameters<typeof db.exec>) => {
    transactions.push(args[0]);
    return exec(...args);
  };
  for (const update of [
    "UPDATE workflow_primitive_schedules SET next_at='2030-01-01T00:00:00.000Z'",
    "UPDATE workflow_primitive_schedules SET next_at='2000-01-01T00:00:00.000Z',enabled=0",
    "UPDATE workflow_primitive_schedules SET enabled=1,fence='already-claimed'",
  ]) {
    db.prepare(update).run();
    await worker.tick();
    expect(transactions).toEqual([]);
  }
  expect(() => store.claimSchedule(1)).toThrow("Invalid schedule lease.");
  exec("BEGIN IMMEDIATE");
  expect(() => store.claimSchedule()).toThrow(
    "Primitive operations require transaction ownership.",
  );
  exec("ROLLBACK");
});

test("a paused current deployment cannot borrow an older version's enabled schedule owner", async () => {
  const { db, store, worker } = await fixture();
  const declarations = store.definition("release").declarations;
  store.install("release", 2, declarations, true);
  const insert = db.prepare("INSERT INTO workflow_primitive_deployments VALUES(?,?,?,?,?,?,?,?)");
  insert.run("release", 1, "{}", "{}", "{}", "local", 1, "2026-09-22T00:00:00.000Z");
  insert.run("release", 2, "{}", "{}", "{}", "local", 0, "2026-09-22T00:00:00.000Z");
  await worker.tick();
  expect(store.listScheduleAttempts("release", "poll")).toHaveLength(0);
  db.prepare("UPDATE workflow_primitive_deployments SET enabled=1 WHERE version=2").run();
  await worker.tick();
  expect(store.listScheduleAttempts("release", "poll")).toHaveLength(1);
});
test("real polling commits its cursor and event together; empty polls create no new run", async () => {
  const { store, worker, advance } = await fixture();
  await Promise.all([worker.tick(), worker.tick()]);
  expect(store.listInstances("release")).toHaveLength(1);
  expect(store.listState("release")[0]?.value).toBe("sha-1");
  expect(store.listScheduleAttempts("release", "poll")).toHaveLength(1);
  advance("2026-09-25T00:00:00.000Z");
  await worker.tick();
  await worker.tick();
  expect(store.listScheduleAttempts("release", "poll")).toHaveLength(2);
  expect(store.listInstances("release")).toHaveLength(1);
  expect(store.listSchedules("release")[0]?.next_at).toBe("2026-09-25T00:00:01.000Z");
});
test("a newly enabled poll starts at enablement while existing catch-up progress survives activation", async () => {
  const { store, advance } = await fixture();
  const declarations = store.definition("release").declarations;
  advance("2026-09-25T12:00:00.000Z");
  store.install("enabled-later", 1, declarations, true);
  expect(store.listSchedules("enabled-later")[0]?.next_at).toBe("2026-09-25T12:00:00.000Z");
  advance("2026-09-28T12:00:00.000Z");
  store.install("enabled-later", 2, declarations, true);
  expect(store.listSchedules("enabled-later")[0]?.next_at).toBe("2026-09-25T12:00:00.000Z");
  const future = structuredClone(declarations);
  future.schedules[0]!.timing = {
    kind: "interval",
    everyMs: 1000,
    firstAt: "2026-10-01T00:00:00.000Z",
  };
  store.install("enabled-future", 1, future, true);
  expect(store.listSchedules("enabled-future")[0]?.next_at).toBe("2026-10-01T00:00:00.000Z");
});

test("real polling receives the durable enablement boundary after delayed activation and restart", async () => {
  const { db, store, scripts, advance } = await fixture();
  const actor = { kind: "human" as const, id: "operator" };
  store.setScheduleEnabled("release", "poll", false, actor);
  const script = await scripts.publish(
    "record-boundary",
    `
    const {workflow} = await Bun.stdin.json();
    await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({commit:{writes:[{
      address:{workflowId:workflow.workflowId,scope:'workflow',namespace:'boundary',key:'first'},
      expectedRevision:0,value:workflow
    }],emit:[]}}));
  `,
  );
  const declarations = structuredClone(store.definition("release").declarations);
  declarations.state = [{ namespace: "boundary", scope: "workflow", schema: { type: "object" } }];
  declarations.schedules[0]!.action = {
    kind: "script",
    script,
    environment: { id: "bun", version: 1 },
    inputs: { workflow: { enabledAt: "2000-01-01T00:00:00Z" } },
  };
  const enabledAt = "2026-09-25T12:00:00.000Z";
  advance(enabledAt);
  store.install("boundary", 1, declarations, true);
  advance("2026-09-28T12:00:00.000Z");
  store.install("boundary", 2, declarations, true);
  store.setScheduleEnabled("boundary", "poll", false, actor);
  store.setScheduleEnabled("boundary", "poll", true, actor);
  const restoredStore = createWorkflowPrimitivesStore({
    db,
    now: () => "2026-09-28T12:00:00.000Z",
  });
  const restartedWorker = createWorkflowPrimitiveScheduleWorker({
    store: restoredStore,
    scripts,
    ownerId: "local",
  });
  await restartedWorker.tick();
  expect(restoredStore.listState("boundary")[0]?.value).toMatchObject({
    enabledAt,
    dueAt: enabledAt,
  });
  expect(restoredStore.listSchedules("boundary")[0]?.enabled_at).toBe(enabledAt);
  expect(restoredStore.listScheduleAttempts("boundary", "poll")).toHaveLength(1);
});

test("restart applies a durable successful polling receipt after its lease expires", async () => {
  const { store, scripts, worker, advance } = await fixture();
  const claim = store.claimSchedule()!;
  const action = claim.schedule.action;
  if (action.kind !== "script") throw new Error("Expected polling script");
  const id = `schedule:${primitiveDigest([claim.workflowId, claim.schedule.id, claim.attempt]).slice(7)}`;
  expect(
    (
      await scripts.execute({
        id,
        attemptFence: claim.fence,
        script: action.script,
        environment: action.environment,
        inputs: { workflow: { workflowId: "release" }, state: [] },
      })
    ).status,
  ).toBe("succeeded");
  advance("2026-09-23T00:00:00.000Z");
  worker.reconcile();
  worker.reconcile();
  expect(store.listInstances("release")).toHaveLength(1);
  expect(store.listState("release")[0]?.revision).toBe(1);
  expect(store.pendingSchedules()).toHaveLength(0);
});

test("polling recovery is fenced, audited, and cannot clear a live attempt", async () => {
  const { store } = await fixture();
  const claim = store.claimSchedule()!;
  const actor = { kind: "human" as const, id: "operator" };
  expect(() => store.recoverSchedule("release", "poll", claim.fence, actor, "Reviewed")).toThrow(
    "still running",
  );
  store.failSchedule(claim, "Interrupted poll needs reconciliation");
  expect(store.listSchedules("release")[0]?.attempt_status).toBe("needs_attention");
  expect(() => store.recoverSchedule("release", "poll", "stale", actor, "Reviewed")).toThrow();
  expect(() => store.recoverSchedule("release", "poll", claim.fence, actor, "")).toThrow();
  store.recoverSchedule(
    "release",
    "poll",
    claim.fence,
    actor,
    "Confirmed no external effects need repair",
  );
  expect(store.pendingSchedules()).toHaveLength(0);
  expect(store.claimSchedule()).toBeUndefined();
  store.setScheduleEnabled("release", "poll", true, actor);
  expect(store.claimSchedule()?.attempt).toBe(2);
});
