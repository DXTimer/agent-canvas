import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ContentBearingBackupResult,
  ContentBearingRestoreResult,
  ImportBackupResponse,
} from "@agent-canvas/shared";
import { createContentBackupRouteActions } from "./content-backup-route-actions";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tmpArchive() {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-content-backup-"));
  roots.push(root);
  const archivePath = join(root, "archive.aec");
  writeFileSync(archivePath, "not-a-real-archive");
  return { root, archivePath };
}

function actions(overrides: Partial<Parameters<typeof createContentBackupRouteActions>[0]> = {}) {
  const restoreCompletions: number[] = [];
  const contentBearingBackup = {
    exportArchive: async (): Promise<ContentBearingBackupResult> => ({
      archivePath: "unused",
      manifest: {} as ContentBearingBackupResult["manifest"],
      encryptedBytes: 1,
    }),
    restoreArchive: async (): Promise<ContentBearingRestoreResult> => ({
      mode: "merge",
      archiveId: "archive-1",
      restoredBlobCount: 0,
      reusedBlobCount: 0,
      metadata: {
        ok: true,
        mode: "merge",
        importedAt: "2026-08-21T00:00:00.000Z",
        tables: {},
      } as ImportBackupResponse,
    }),
  };
  return {
    restoreCompletions,
    actions: createContentBackupRouteActions({
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      contentBearingBackup,
      onRestoreComplete: () => {
        restoreCompletions.push(1);
      },
      ...overrides,
    }),
  };
}

describe("createContentBackupRouteActions", () => {
  test("exportContentBackup delegates to the archive service and never runs onRestoreComplete", async () => {
    const { archivePath } = tmpArchive();
    const { actions: a, restoreCompletions } = actions();
    const result = await a.exportContentBackup({ archivePath, passphrase: "secret" });
    expect(result.encryptedBytes).toBe(1);
    expect(restoreCompletions).toHaveLength(0);
  });

  test("restoreContentBackup runs onRestoreComplete exactly once after a successful restore", async () => {
    const { archivePath } = tmpArchive();
    const { actions: a, restoreCompletions } = actions();
    const result = await a.restoreContentBackup({ archivePath, passphrase: "secret" });
    expect(result.mode).toBe("merge");
    expect(restoreCompletions).toEqual([1]);
  });

  test("restoreContentBackup rejects a clean restore without explicit confirmation", async () => {
    const { archivePath } = tmpArchive();
    const { actions: a, restoreCompletions } = actions();
    await expect(
      a.restoreContentBackup({ archivePath, passphrase: "secret", mode: "clean" }),
    ).rejects.toThrow("explicit destructive confirmation");
    expect(restoreCompletions).toHaveLength(0);
  });

  test("restoreContentBackup rejects a symlinked source file", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-content-backup-"));
    roots.push(root);
    const realArchive = join(root, "real.aec");
    writeFileSync(realArchive, "not-a-real-archive");
    const linkDir = join(root, "link-parent");
    mkdirSync(linkDir);
    const symlinkPath = join(linkDir, "archive.aec");
    symlinkSync(realArchive, symlinkPath);
    const { actions: a, restoreCompletions } = actions();
    await expect(
      a.restoreContentBackup({ archivePath: symlinkPath, passphrase: "secret" }),
    ).rejects.toThrow("regular, non-symlink file");
    expect(restoreCompletions).toHaveLength(0);
  });
});
