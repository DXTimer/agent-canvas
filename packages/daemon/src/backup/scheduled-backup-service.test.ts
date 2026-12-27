import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentCanvasFleetBackupBundle,
  ExportBackupResponse,
  FleetBackupFailure,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createBackupActions } from "./actions";
import { createScheduledBackupService } from "./scheduled-backup-service";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-scheduled-backup-"));
  roots.push(root);
  return root;
}

function localActions(hostId: string, now: () => string) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const actions = createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now,
    assertLocalWritable: () => undefined,
  });
  return { db, actions };
}

function service({
  root,
  now,
  exportBackup,
  importBackup,
  allowed = () => undefined,
}: {
  root: string;
  now: () => string;
  exportBackup: () => ExportBackupResponse | Promise<ExportBackupResponse>;
  importBackup: (
    request: Parameters<ReturnType<typeof localActions>["actions"]["importBackup"]>[0],
  ) => ReturnType<ReturnType<typeof localActions>["actions"]["importBackup"]>;
  allowed?: (path: string) => void;
}) {
  return createScheduledBackupService({
    dataDir: root,
    backupActions: {
      exportBackup: async () => exportBackup(),
      importBackup: async (request) => {
        if (request.bundle.format !== "agent-canvas-portable-backup") {
          throw new Error("Test expected a local bundle.");
        }
        return importBackup({ bundle: request.bundle, mode: request.mode });
      },
    },
    assertDestinationAllowed: allowed,
    now,
  });
}

describe("scheduled backup service", () => {
  test("persists schedule configuration and history across service restarts", async () => {
    const root = tempRoot();
    const timestamp = "2026-07-15T12:00:00.000Z";
    const local = localActions("host-a", () => timestamp);
    const checkedPaths: string[] = [];
    const destinationDir = join(root, "external-backups");
    const first = service({
      root,
      now: () => timestamp,
      exportBackup: local.actions.exportBackup,
      importBackup: local.actions.importBackup,
      allowed: (path) => checkedPaths.push(path),
    });

    await first.updateConfig({
      enabled: true,
      scope: "local",
      intervalHours: 6,
      destinationDir,
      retention: { maxBackups: 4, maxAgeDays: 45 },
    });
    const record = await first.runNow();
    const restarted = service({
      root,
      now: () => timestamp,
      exportBackup: local.actions.exportBackup,
      importBackup: local.actions.importBackup,
    });

    expect(checkedPaths).toEqual([destinationDir]);
    expect(record.status).toBe("complete");
    expect(restarted.state().config).toMatchObject({
      enabled: true,
      scope: "local",
      intervalHours: 6,
      destinationDir,
      retention: { maxBackups: 4, maxAgeDays: 45 },
    });
    expect(restarted.state().history.map((entry) => entry.id)).toEqual([record.id]);
  });

  test("writes atomically, validates integrity, restores, and detects corruption", async () => {
    const root = tempRoot();
    const timestamp = "2026-07-15T13:00:00.000Z";
    const local = localActions("host-a", () => timestamp);
    const scheduled = service({
      root,
      now: () => timestamp,
      exportBackup: local.actions.exportBackup,
      importBackup: local.actions.importBackup,
    });
    await scheduled.updateConfig({ scope: "local" });

    const record = await scheduled.runNow();
    const validation = await scheduled.validateBackup(record.id);
    const restored = await scheduled.restoreBackup(record.id);
    const files = readdirSync(record.destinationDir);

    expect(validation).toMatchObject({ valid: true, compatible: true, errors: [] });
    expect(restored.result).toMatchObject({ ok: true, mode: "merge" });
    expect(files).toEqual([String(record.fileName)]);
    expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);

    const artifactPath = join(record.destinationDir, String(record.fileName));
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
    artifact.bundle.source.hostId = "tampered-host";
    writeFileSync(artifactPath, JSON.stringify(artifact));

    const corrupted = await scheduled.validateBackup(record.id);
    expect(corrupted.valid).toBe(false);
    expect(corrupted.errors).toContain("Backup payload integrity check failed.");
    await expect(scheduled.restoreBackup(record.id)).rejects.toThrow("integrity check failed");
  });

  test("enforces count retention without removing the newest artifacts", async () => {
    const root = tempRoot();
    let hour = 0;
    const now = () => `2026-07-15T${String(hour).padStart(2, "0")}:00:00.000Z`;
    const local = localActions("host-a", now);
    const scheduled = service({
      root,
      now,
      exportBackup: local.actions.exportBackup,
      importBackup: local.actions.importBackup,
    });
    await scheduled.updateConfig({ scope: "local", retention: { maxBackups: 2, maxAgeDays: 30 } });

    const first = await scheduled.runNow();
    hour = 1;
    const second = await scheduled.runNow();
    hour = 2;
    const third = await scheduled.runNow();

    expect(scheduled.state().history.map((entry) => entry.id)).toEqual([third.id, second.id]);
    expect(readdirSync(third.destinationDir).sort()).toEqual(
      [String(second.fileName), String(third.fileName)].sort(),
    );
    expect(readdirSync(third.destinationDir)).not.toContain(String(first.fileName));
  });

  test("a retry merges newly reachable hosts without discarding prior successful exports", async () => {
    const root = tempRoot();
    let timestamp = "2026-07-15T16:00:00.000Z";
    const local = localActions("host-a", () => timestamp);
    const remote = localActions("host-b", () => timestamp);
    const unavailable: FleetBackupFailure = {
      hostId: "host-b",
      hostName: "Host B",
      error: "offline",
    };
    const partial: AgentCanvasFleetBackupBundle = {
      format: "agent-canvas-fleet-backup",
      version: 1,
      exportedAt: timestamp,
      coordinatorHostId: "host-a",
      complete: false,
      hosts: [{ hostId: "host-a", hostName: "Host A", bundle: local.actions.exportBackup() }],
      failures: [unavailable],
    };
    let exported: ExportBackupResponse = partial;
    const scheduled = createScheduledBackupService({
      dataDir: root,
      backupActions: {
        exportBackup: async () => exported,
        importBackup: async () => {
          throw new Error("not used");
        },
      },
      assertDestinationAllowed: () => undefined,
      now: () => timestamp,
    });

    const first = await scheduled.runNow();
    timestamp = "2026-07-15T17:00:00.000Z";
    exported = {
      ...partial,
      exportedAt: timestamp,
      complete: true,
      hosts: [
        partial.hosts[0],
        { hostId: "host-b", hostName: "Host B", bundle: remote.actions.exportBackup() },
      ],
      failures: [],
    };
    const retried = await scheduled.retryBackup(first.id);

    expect(first.status).toBe("partial");
    expect(retried).toMatchObject({ status: "complete", retryOf: first.id, hostCount: 2 });
    expect(scheduled.state().history).toHaveLength(2);
    expect(await scheduled.validateBackup(retried.id)).toMatchObject({ valid: true });
  });
});
