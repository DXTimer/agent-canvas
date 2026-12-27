import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createContentStore } from "./content-store";
import { createSourceSearch } from "./search";

const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);

test("indexes the current immutable revision and safely searches captured text", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-search-"));
  roots.push(root);
  const sourcePath = join(root, "architecture.md");
  await writeFile(sourcePath, "# Distribution\n\nContent-addressed replicas cross devices safely.");
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const sourceSearch = createSourceSearch({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    indexRevision: sourceSearch.indexRevision,
  });
  const connection = actions.createConnection({ kind: "local-files", label: "Files" });
  const captured = await actions.captureManagedFile({
    connectionId: connection.id,
    path: sourcePath,
  });

  const results = sourceSearch.search({ query: "content addressed replicas" });
  expect(results).toHaveLength(1);
  expect(results[0].item.id).toBe(captured.item.id);
  expect(results[0].revision.id).toBe(captured.revision.id);
  expect(results[0].snippet).toContain("<mark>");
  expect(sourceSearch.search({ query: '" OR *' })).toEqual([]);
  expect(() => sourceSearch.search({ query: '" *' })).toThrow("query is required");

  db.prepare("DELETE FROM source_search").run();
  expect(await sourceSearch.rebuild()).toEqual({ indexed: 1 });
  expect(sourceSearch.search({ query: "devices" })).toHaveLength(1);
});
