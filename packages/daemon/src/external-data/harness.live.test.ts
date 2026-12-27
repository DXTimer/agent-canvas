import { expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createContentStore } from "./content-store";
import { createContextMaterializations } from "./materializations";

test.skipIf(process.env.AGENT_CANVAS_EXTERNAL_DATA_LIVE_HARNESS !== "1")(
  "an actual Codex harness consumes the exact pinned materialized revision",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-harness-"));
    try {
      const sourcePath = join(root, "provider-context.txt");
      const oldValue = "PINNED_CONTEXT_REVISION_7F2A";
      const newValue = "NEWER_SOURCE_REVISION_91BC";
      await writeFile(sourcePath, `${oldValue}\n`);
      const db = new Database(":memory:");
      initializeDaemonDatabase(db);
      db.prepare(
        "INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at) VALUES ('package-live', '{}', 'Read pinned provider context', '{}', 1, '2026-07-17T00:00:00.000Z')",
      ).run();
      let tick = 0;
      const now = () => `2026-07-17T00:00:${String(tick++).padStart(2, "0")}.000Z`;
      const contentStore = createContentStore({
        db,
        rootDir: join(root, "content"),
        locationId: "host-main",
        now,
      });
      const actions = createExternalDataActions({
        db,
        contentStore,
        hostId: "host-main",
        now,
        assertLocalWritable: () => undefined,
        assertLocalPathApproved: () => undefined,
      });
      const materializations = createContextMaterializations({
        db,
        client: createLoopbackDbClient(db as never),
        contentStore,
        rootDir: join(root, "materializations"),
        hostId: "host-main",
        now,
      });
      const connection = actions.createConnection({ kind: "local-files", label: "Live files" });
      const first = await actions.captureManagedFile({
        connectionId: connection.id,
        path: sourcePath,
      });
      actions.addContextPackageResources("package-live", { sourceItemIds: [first.item.id] });
      await writeFile(sourcePath, `${newValue}\n`);
      await actions.captureManagedFile({ connectionId: connection.id, path: sourcePath });
      const materialized = await materializations.materialize("package-live", {
        leaseSeconds: 300,
      });
      const manifest = JSON.parse(
        await readFile(join(materialized.rootPath, "manifest.json"), "utf8"),
      ) as { resources: Array<{ relativePath: string }> };
      const pinnedPath = join(materialized.rootPath, manifest.resources[0].relativePath);
      const process = Bun.spawn(
        [
          "codex",
          "exec",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          "-C",
          materialized.rootPath,
          `Read the file at ${pinnedPath}. Reply with only its exact contents and no formatting.`,
        ],
        { stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(120_000) },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toContain(oldValue);
      expect(stdout).not.toContain(newValue);
      expect(await readFile(pinnedPath, "utf8")).toBe(`${oldValue}\n`);
      await materializations.release(materialized.id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
