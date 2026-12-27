import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createDerivativeService } from "./derivatives/service";
import { createSourceOrigins } from "./lifecycle/origins";
import { createSourceRevisionContentViews } from "./source-revision-content";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("projects one revision with normalized originals and derivative lineage without local origins", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-revision-content-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-07-29T00:00:00.000Z";
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main",
    now,
  });
  db.prepare(
    "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('uploads', 'uploads', 'Uploads', 'main', '{}', NULL, '{}', 'active', NULL, ?, ?)",
  ).run(now(), now());
  const captured = await createCaptureStore({ db, contentStore, now }).persist({
    connectionId: "uploads",
    externalId: "upload-1",
    kind: "file",
    title: "notes.txt",
    metadata: {},
    representations: [
      {
        bytes: new TextEncoder().encode("notes"),
        mediaType: "text/plain",
        fileName: "notes.txt",
        role: "primary",
      },
    ],
  });
  createSourceOrigins({ db, contentStore, now }).relink({
    sourceItemId: captured.item.id,
    kind: "platform_bookmark",
    hostId: "main",
    locatorRef: "opaque",
  });
  const derivatives = createDerivativeService({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    stagingRoot: join(root, "derivatives"),
    processors: [
      {
        id: "test-preview",
        version: "1",
        isolation: "in_process_safe",
        async process() {
          return [
            {
              role: "preview",
              mediaType: "text/plain",
              fileName: "preview.txt",
              bytes: new TextEncoder().encode("preview"),
            },
          ];
        },
      },
    ],
    now,
  });
  await derivatives.request({
    sourceRevisionId: captured.revision.id,
    processor: "test-preview",
    processorVersion: "1",
    durability: "cache",
  });

  const view = createSourceRevisionContentViews(db).get(captured.revision.id);

  expect(view).toMatchObject({
    item: { id: captured.item.id },
    revision: { id: captured.revision.id },
    resources: [{ role: "primary", fileName: "notes.txt" }],
    derivations: [
      {
        derivation: { processor: "test-preview", state: "completed" },
        resources: [{ role: "preview", fileName: "preview.txt" }],
      },
    ],
  });
  expect(view).not.toHaveProperty("origins");
  expect(view?.item.externalId).toBe("");
  expect(view?.item.externalUrl).toBeUndefined();
  expect(view?.revision.metadata).toEqual({});
});
