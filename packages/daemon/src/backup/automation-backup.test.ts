import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateAutomations } from "../db/automations-migration";
import { createAutomationStore } from "../automations/store";
import { createBackupActions } from "./actions";

test("portable backup retains automation settings and history without replaying dispatch or cleanup", () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  const at = "2026-10-03T00:00:00.000Z";
  try {
    for (const db of [source, target]) {
      initializeDaemonDatabase(db);
      migrateAutomations(db);
    }
    const store = createAutomationStore(source);
    const definition = store.save({
      id: "a",
      hostId: "source",
      status: "active",
      revision: 1,
      starts: 2,
      name: "Check",
      prompt: "Check",
      target: {
        kind: "job",
        contextId: "c",
        providerInstanceId: "p",
        runtimeAdapter: "codex-cli",
        workspace: "existing",
        inputOptions: { reasoningEffort: "high", serviceTier: "priority" },
      },
      schedule: { kind: "interval", everyMs: 60000, anchorAt: at },
      nextRunAt: at,
      createdAt: at,
      updatedAt: at,
    });
    const run = store.reserveManual(definition.id, at);
    store.saveRun({
      ...run,
      state: "running",
      cleanup: { state: "queued", operationId: "original-cleanup" },
    });
    let clock = at;
    const actions = (db: Database, host: string) =>
      createBackupActions({
        db,
        localHostId: host,
        daemonVersion: "test",
        now: () => clock,
        assertLocalWritable: () => {},
      });
    const bundle = actions(source, "source").exportBackup();
    expect(bundle.tables.automations).toHaveLength(1);
    expect(bundle.tables.automation_runs).toHaveLength(1);
    actions(target, "target").importBackup({ bundle });
    const restored = createAutomationStore(target);
    expect(restored.get("a")).toMatchObject({
      status: "paused",
      hostId: "target",
      target: definition.target,
      starts: 2,
    });
    expect(restored.get("a").pauseReason).toContain("Restored from backup");
    expect(restored.run(run.id)).toMatchObject({
      state: "cancelled",
      cleanup: { state: "retained" },
    });
    expect(restored.runs(undefined, true)).toEqual([]);
    expect(restored.pendingCleanups()).toEqual([]);
    restored.reserveDue("2026-10-03T00:10:00.000Z");
    expect(restored.runs()).toHaveLength(1);
    clock = "2026-10-03T00:20:00.000Z";
    actions(target, "target").importBackup({ bundle });
    expect(restored.runs()).toHaveLength(1);
    const invalid = structuredClone(bundle);
    invalid.tables.automations[0]!.definition_json = "{}";
    expect(() => actions(target, "target").importBackup({ bundle: invalid })).toThrow(
      "Invalid automation backup",
    );
    const legacy = structuredClone(bundle);
    delete (legacy.tables as Partial<typeof legacy.tables>).automations;
    delete (legacy.tables as Partial<typeof legacy.tables>).automation_runs;
    expect(() => actions(target, "target").importBackup({ bundle: legacy })).not.toThrow();
  } finally {
    source.close();
    target.close();
  }
});

test("clean restore refuses active automation prechecks before changing portable state", () => {
  const db = new Database(":memory:");
  const at = "2026-10-03T00:00:00.000Z";
  try {
    initializeDaemonDatabase(db);
    migrateAutomations(db);
    const store = createAutomationStore(db);
    const definition = store.save({
      id: "active-check",
      hostId: "local",
      status: "paused",
      revision: 1,
      starts: 0,
      name: "Check",
      prompt: "Check",
      target: {
        kind: "job",
        contextId: "c",
        providerInstanceId: "p",
        runtimeAdapter: "codex-cli",
        workspace: "existing",
      },
      schedule: { kind: "interval", everyMs: 60000, anchorAt: at },
      createdAt: at,
      updatedAt: at,
    });
    const run = store.reserveManual(definition.id, at);
    store.saveRun({ ...run, state: "prechecking" });
    const actions = createBackupActions({
      db,
      localHostId: "local",
      daemonVersion: "test",
      now: () => at,
      assertLocalWritable: () => {},
    });
    expect(() => actions.clearPortableState()).toThrow("finish active runs");
    expect(() => actions.replacePortableState(actions.exportBackup())).toThrow(
      "finish active runs",
    );
    expect(store.get(definition.id).id).toBe(definition.id);
    expect(store.run(run.id).state).toBe("prechecking");
  } finally {
    db.close();
  }
});
