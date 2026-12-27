import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AutomationInput, SessionLaunchOperation } from "@agent-canvas/shared";
import { migrateAutomations } from "../db/automations-migration";
import { createAutomationStore } from "./store";
import { createAutomationService, type AutomationExecution } from "./service";

// Contract doubles cover scheduler decisions. Live harness acceptance is separate.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function fixture() {
  const db = new Database(":memory:");
  migrateAutomations(db);
  cleanups.push(() => db.close());
  const store = createAutomationStore(db);
  let timestamp = "2026-01-01T00:00:00.000Z";
  let ready = true;
  let submissions = 0;
  const launches = new Map<string, SessionLaunchOperation>();
  let uncertain = false;
  const execution: AutomationExecution = {
    validateTarget: async (target) => target,
    workspace: async () => process.cwd(),
    heartbeatReady: async () => ready,
    launch: async (run) => {
      const key = `automation:${run.id}`;
      let operation = launches.get(key);
      if (!operation) {
        operation = {
          id: key,
          idempotencyKey: key,
          hostId: "local",
          repositoryKey: "repo",
          reservedSessionId: `s_${run.id}`,
          phase: "ready",
          message: "Ready",
          attempt: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        launches.set(key, operation);
      }
      return operation;
    },
    getLaunch: (id) => launches.get(id)!,
    cancelLaunch: async () => {},
    submit: async () => {
      submissions++;
    },
    cancelSubmission: async () => {},
    reconcile: async () =>
      uncertain ? { state: "needs_attention", reason: "Unknown send" } : undefined,
  };
  const service = createAutomationService({
    store,
    hostId: "local",
    execution,
    now: () => timestamp,
  });
  cleanups.push(() => service.stop());
  service.start();
  const input: AutomationInput = {
    name: "Check",
    prompt: "Check things",
    target: { kind: "heartbeat", sessionId: "s" },
    schedule: { kind: "interval", everyMs: 60_000 },
  };
  const settle = async () => {
    await service.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  return {
    db,
    store,
    service,
    input,
    execution,
    launches,
    settle,
    advance: (at: string) => {
      timestamp = at;
    },
    busy: () => {
      ready = false;
    },
    idle: () => {
      ready = true;
    },
    uncertain: () => {
      uncertain = true;
    },
    submissions: () => submissions,
  };
}
test("busy heartbeats keep only the latest pending wake-up and pause cancels it", async () => {
  const f = fixture();
  const a = await f.service.create(f.input);
  f.busy();
  for (const minute of [1, 2, 3]) {
    f.advance(`2026-01-01T00:0${minute}:00.000Z`);
    await f.settle();
  }
  expect(f.store.runs(a.id).filter((run) => run.state === "queued")).toHaveLength(1);
  expect(f.submissions()).toBe(0);
  await f.service.pause(a.id);
  expect(f.store.runs(a.id).filter((run) => run.state === "queued")).toHaveLength(0);
  f.idle();
  f.service.runNow(a.id);
  await f.settle();
  expect(f.submissions()).toBe(1);
  expect(f.store.get(a.id).starts).toBe(1);
});
test("manual runs do not shift schedules; skipped real prechecks consume no attempts", async () => {
  const f = fixture();
  const a = await f.service.create({
    ...f.input,
    enabled: false,
    maxStarts: 1,
    precheck: { command: "exit 1" },
  });
  f.service.runNow(a.id);
  await f.settle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(f.store.runs(a.id)[0]?.state).toBe("skipped");
  expect(f.store.get(a.id).starts).toBe(0);
  expect(f.store.get(a.id).nextRunAt).toBe(a.nextRunAt);
  expect(f.submissions()).toBe(0);
});
test("interrupted prechecks fail once and surface attention without repeating the command", async () => {
  const f = fixture();
  const a = await f.service.create({ ...f.input, enabled: false });
  await f.service.stop();
  const run = f.store.reserveManual(a.id, "2026-01-01T00:00:00.000Z");
  f.store.saveRun({ ...run, state: "prechecking" });
  const notifications: string[] = [];
  f.execution.notify = async (run) => {
    notifications.push(run.id);
  };
  f.service.start();
  await f.settle();
  expect(f.store.run(run.id).state).toBe("failed");
  expect(f.store.run(run.id).reason).toContain("command was not repeated");
  expect(notifications).toEqual([run.id]);
  expect(f.submissions()).toBe(0);
  await f.service.stop();
  f.service.start();
  await f.settle();
  expect(notifications).toEqual([run.id]);
});
test("fresh overlap skips and uncertain heartbeat delivery pauses without another send", async () => {
  const f = fixture();
  const a = await f.service.create({
    ...f.input,
    target: {
      kind: "job",
      contextId: "c",
      providerInstanceId: "p",
      runtimeAdapter: "codex-cli",
      workspace: "existing",
    },
  });
  f.service.runNow(a.id);
  await f.settle();
  f.service.runNow(a.id);
  await f.settle();
  expect(f.launches.size).toBe(1);
  expect(f.store.runs(a.id).filter((r) => r.state === "skipped")).toHaveLength(1);
  const b = await f.service.create(f.input);
  f.service.runNow(b.id);
  await f.settle();
  f.uncertain();
  await f.settle();
  expect(f.store.get(b.id).status).toBe("paused");
  expect(f.submissions()).toBe(1);
  f.advance("2026-01-01T02:00:00.000Z");
  await f.settle();
  expect(f.submissions()).toBe(1);
});
test("edits change future occurrences and fixed heartbeat identity cannot change", async () => {
  const f = fixture();
  const a = await f.service.create(f.input);
  f.busy();
  const run = f.service.runNow(a.id);
  await f.settle();
  await f.service.edit(a.id, { ...f.input, prompt: "New prompt" }, 1);
  expect(f.store.run(run.id).definition.prompt).toBe("Check things");
  expect(f.store.get(a.id).revision).toBe(2);
  await expect(
    f.service.edit(a.id, { ...f.input, target: { kind: "heartbeat", sessionId: "other" } }),
  ).rejects.toThrow("cannot be changed");
  const native = await f.service.create({
    ...f.input,
    target: { kind: "heartbeat", sessionId: "s", nativeSessionId: "native-original" },
  });
  const changed = await f.service.edit(native.id, f.input);
  expect(changed.target.kind === "heartbeat" && changed.target.nativeSessionId).toBe(
    "native-original",
  );
  await expect(
    f.service.edit(native.id, {
      ...f.input,
      target: { kind: "heartbeat", sessionId: "s", nativeSessionId: "native-other" },
    }),
  ).rejects.toThrow("binding cannot be changed");
  await expect(
    f.service.edit(a.id, { ...f.input, schedule: { kind: "once", at: "2025-01-01T00:00:00Z" } }),
  ).rejects.toThrow("future");
  await expect(f.service.edit(a.id, f.input, 1)).rejects.toThrow("Reload");
});
test("full edits can remove optional prechecks, catchup, expiry and attempt limits", async () => {
  const f = fixture();
  const a = await f.service.create({
    ...f.input,
    enabled: false,
    precheck: { command: "exit 1" },
    missedRuns: { policy: "latest" },
    maxStarts: 1,
    expiresAt: "2026-01-02T00:00:00Z",
    notifications: "failures",
  });
  await f.service.edit(a.id, f.input, 1);
  const edited = f.store.get(a.id);
  for (const key of ["precheck", "missedRuns", "maxStarts", "expiresAt", "notifications"] as const)
    expect(edited[key]).toBeUndefined();
  const run = f.service.runNow(a.id);
  await f.settle();
  expect(f.store.run(run.id).state).toBe("running");
  expect(f.submissions()).toBe(1);
});
test("expiry ends future scheduling and report authority is the executing conversation", async () => {
  const f = fixture();
  const a = await f.service.create({ ...f.input, expiresAt: "2026-01-01T00:02:00.000Z" });
  const run = f.service.runNow(a.id);
  await f.settle();
  await expect(f.service.report({ runId: run.id, outcome: "no_change" }, "other")).rejects.toThrow(
    "executing conversation",
  );
  await f.service.report({ runId: run.id, outcome: "no_change" }, "s");
  expect(f.store.run(run.id).result?.outcome).toBe("no_change");
  f.advance("2026-01-01T00:02:00.000Z");
  await f.settle();
  expect(f.store.get(a.id).status).toBe("completed");
  expect(f.store.get(a.id).nextRunAt).toBeUndefined();
  expect(f.store.run(run.id).state).toBe("running");
});
test("pause during native reconnect cancels the occurrence before a prompt is admitted", async () => {
  const f = fixture();
  let release!: (ready: boolean) => void;
  f.execution.heartbeatReady = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const a = await f.service.create(f.input);
  f.advance("2026-01-01T00:01:00.000Z");
  await f.service.tick();
  await f.service.pause(a.id);
  release(true);
  await f.settle();
  expect(f.submissions()).toBe(0);
  expect(f.store.runs(a.id)[0]?.state).toBe("cancelled");
});
test("unavailable recovery pauses without retry and dispatch limits end future scheduling", async () => {
  const f = fixture();
  const a = await f.service.create({ ...f.input, maxStarts: 1 });
  f.service.runNow(a.id);
  await f.settle();
  f.execution.reconcile = async () => ({ state: "completed" });
  await f.settle();
  expect(f.store.get(a.id).status).toBe("completed");
  expect(f.store.get(a.id).nextRunAt).toBeUndefined();
  const b = await f.service.create(f.input);
  f.service.runNow(b.id);
  await f.settle();
  f.execution.reconcile = async () => {
    throw new Error("Native binding missing");
  };
  await f.settle();
  expect(f.store.get(b.id).status).toBe("paused");
  expect(f.store.runs(b.id)[0]?.state).toBe("needs_attention");
  expect(f.submissions()).toBe(2);
  await f.settle();
  expect(f.submissions()).toBe(2);
});
