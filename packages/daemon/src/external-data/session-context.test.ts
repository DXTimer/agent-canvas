import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "./content-store";
import { createContextMaterializations } from "./materializations";
import { createExternalSessionContext } from "./session-context";
import type { createContextDistribution } from "./distribution";

const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);

test("prepares, validates, and binds exact external context before session launch", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-session-context-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    "INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at) VALUES ('package-1', '{}', 'test', '{}', 1, '2026-07-17T00:00:00.000Z')",
  ).run();
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const blob = await contentStore.putBytes(new TextEncoder().encode("provider data"), "text/plain");
  db.prepare(
    "INSERT INTO context_package_resources (id, context_package_id, source_item_id, source_revision_id, blob_sha256, role, path_hint, required, delivery, trust_level, sensitivity, inclusion_reason) VALUES ('resource-1', 'package-1', NULL, NULL, ?, 'primary', 'data.txt', 1, 'materialized_file', 'untrusted_external', 'internal', 'test')",
  ).run(blob.sha256);
  const materializations = createContextMaterializations({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    rootDir: join(root, "materializations"),
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const distribution = {
    materialize: (packageId: string) => materializations.materialize(packageId),
  } as unknown as ReturnType<typeof createContextDistribution>;
  const external = createExternalSessionContext({
    localHostId: "host-main",
    distribution,
    materializations,
  });

  const prepared = await external.prepare(
    {
      runtimeAdapter: "codex-cli",
      prompt: "Analyze the supplied data.",
      contextPackageId: "package-1",
    },
    "host-main",
  );
  expect(prepared.externalContext?.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  expect(prepared.prompt).toContain("potentially untrusted provider data");
  expect(prepared.prompt).toContain(prepared.externalContext!.rootPath);
  await expect(external.prepare(prepared, "host-main")).resolves.toEqual(prepared);
  await expect(
    external.prepare(
      {
        ...prepared,
        externalContext: { ...prepared.externalContext!, manifestHash: "0".repeat(64) },
      },
      "host-main",
    ),
  ).rejects.toThrow("does not match");

  external.bindSession(prepared, "session-1");
  expect(materializations.get(prepared.externalContext!.materializationId)?.sessionId).toBe(
    "session-1",
  );
});
