import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { buildContextPackage, resolveContextScope } from "../canvas/context-packages";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createLocalFileConnector } from "./files";
import { createContextMaterializations } from "./materializations";
import { createGraphManager } from "../canvas/graph-manager";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-files-"));
  roots.push(root);
  const approvedRoot = await realpath(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    "2026-07-17T00:00:00.000Z",
    "2026-07-17T00:00:00.000Z",
  );
  let tick = 0;
  const now = () => `2026-07-17T00:00:${String(tick++).padStart(2, "0")}.000Z`;
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-host",
    now,
  });
  const assertLocalPathApproved = (path: string) => {
    const candidate = resolve(path);
    if (candidate !== approvedRoot && !candidate.startsWith(`${approvedRoot}/`)) {
      throw new Error("outside approved root");
    }
  };
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "main-host",
    now,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved,
  });
  const captureStore = createCaptureStore({ db, contentStore, now });
  const files = createLocalFileConnector({
    localHostId: "main-host",
    getConnection: actions.getConnection,
    captureStore,
    contentStore,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved,
  });
  const connection = actions.createConnection({
    kind: "local-files",
    label: "Files",
    config: { root: approvedRoot },
  });
  return { root, db, now, contentStore, actions, files, connection };
}

test("reference-only files remain host-bound and pin as source-only context", async () => {
  const { root, db, now, contentStore, files, connection } = await fixture();
  const path = join(root, "large.log");
  await writeFile(path, "provider-resident data\n");
  const captured = await files.captureFile({
    connectionId: connection.id,
    path,
    mode: "reference_only",
    canvasId: "canvas-1",
  });
  expect(captured.item.state).toBe("host_bound");
  expect(captured.revision.contentManifest).toEqual([]);
  expect(captured.blobs).toEqual([]);
  expect(db.prepare("SELECT count(*) AS count FROM content_blobs").get()).toEqual({ count: 0 });

  buildContextPackage(db, {
    id: "reference-package",
    objective: "Inspect reference",
    scope: resolveContextScope(db, {
      canvasId: "canvas-1",
      selectedObjectIds: [captured.objectId!],
    }),
    timestamp: now(),
  });
  const materializations = createContextMaterializations({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    rootDir: join(root, "materializations"),
    hostId: "main-host",
    now,
  });
  const resources = materializations.listResources("reference-package");
  expect(resources).toHaveLength(1);
  expect(resources[0].delivery).toBe("source_only");
  expect((await materializations.preflight("reference-package")).ready).toBe(true);
});

test("local file and directory captures preserve an explicit display name", async () => {
  const { root, files, connection } = await fixture();
  const filePath = join(root, "roadmap.md");
  const directoryPath = join(root, "research");
  await writeFile(filePath, "# Roadmap\n");
  await mkdir(directoryPath);
  await writeFile(join(directoryPath, "notes.txt"), "notes\n");

  const file = await files.captureFile({
    connectionId: connection.id,
    path: filePath,
    title: "Product roadmap",
  });
  const directory = await files.captureDirectory({
    connectionId: connection.id,
    path: directoryPath,
    title: "Research archive",
  });

  expect(file.item.title).toBe("Product roadmap");
  expect(file.revision.metadata.summary).toBe("Managed file Product roadmap");
  expect(directory.item.title).toBe("Research archive");
  expect(directory.revision.metadata.summary).toBe("Managed directory Research archive");
});

test("managed capture rejects multiply-linked files", async () => {
  const { root, files, connection } = await fixture();
  const source = join(root, "source.txt");
  await writeFile(source, "same inode");
  await link(source, join(root, "alias.txt"));

  await expect(files.captureFile({ connectionId: connection.id, path: source })).rejects.toThrow(
    "hardlinked",
  );
});

test("canvas placement rejects non-active and deleted sources", async () => {
  const { root, db, files, connection, actions } = await fixture();
  const source = join(root, "source.txt");
  await writeFile(source, "source");
  const captured = await files.captureFile({ connectionId: connection.id, path: source });

  db.prepare("UPDATE source_items SET state = 'missing' WHERE id = ?").run(captured.item.id);
  expect(() =>
    actions.placeSourceOnCanvas(captured.item.id, {
      canvasId: "canvas-1",
      position: { x: 10, y: 10 },
    }),
  ).toThrow("not active");

  db.prepare("UPDATE source_items SET state = 'ready_on_main', deleted_at = ? WHERE id = ?").run(
    "2026-07-17T01:00:00.000Z",
    captured.item.id,
  );
  expect(() =>
    actions.placeSourceOnCanvas(captured.item.id, {
      canvasId: "canvas-1",
      position: { x: 10, y: 10 },
    }),
  ).toThrow("not active");
});

test("managed directory capture is deterministic, bounded, and does not follow symlinks", async () => {
  const { root, db, now, contentStore, files, connection, actions } = await fixture();
  const directory = join(root, "dataset");
  await mkdir(join(directory, ".git"), { recursive: true });
  await mkdir(join(directory, "nested"), { recursive: true });
  await writeFile(join(directory, "nested", "keep.txt"), "keep");
  await writeFile(join(directory, ".git", "secret"), "ignored");
  await writeFile(join(root, "outside.txt"), "outside");
  await symlink(join(root, "outside.txt"), join(directory, "escape-link"));

  const captured = await files.captureDirectory({
    connectionId: connection.id,
    path: directory,
    fileCountLimit: 2,
    byteLimit: 32,
  });
  expect(captured.item.kind).toBe("directory");
  expect(captured.revision.metadata).toMatchObject({ fileCount: 1, totalBytes: 4 });
  expect(captured.revision.contentManifest).toHaveLength(2);
  const placed = actions.placeSourceOnCanvas(captured.item.id, {
    canvasId: "canvas-1",
    position: { x: 340, y: 210 },
  });
  expect(placed.sourceRevisionId).toBe(captured.revision.id);
  expect(placed.objectId).toBeDefined();
  expect(createGraphManager(db).getObject(placed.objectId)).toMatchObject({
    kind: "source",
    referencedRecordKind: "source_item",
    referencedRecordId: captured.item.id,
    content: {
      type: "data",
      kind: "source",
      title: "dataset",
      tool: "source",
    },
    metadata: {
      sourceItemId: captured.item.id,
      sourceRevisionId: captured.revision.id,
      sourceState: "ready_on_main",
      connectionLabel: "Files",
      representationCount: 2,
      totalBytes: expect.any(Number),
    },
  });
  const contextPackage = buildContextPackage(db, {
    id: "placed-source-package",
    objective: "Use the placed directory source.",
    scope: resolveContextScope(db, { selectedObjectIds: [placed.objectId] }),
    timestamp: now(),
  });
  expect(contextPackage.includedObjects.map((object) => object.id)).toEqual([placed.objectId]);
  expect(
    db
      .prepare(
        "SELECT DISTINCT source_revision_id FROM context_package_resources WHERE context_package_id = ?",
      )
      .all(contextPackage.id),
  ).toEqual([{ source_revision_id: captured.revision.id }]);
  const manifestBlob = captured.revision.contentManifest.find((entry) => entry.role === "primary")!;
  const manifest = JSON.parse(
    await readFile(contentStore.blobPath(manifestBlob.blobSha256), "utf8"),
  );
  expect(manifest.files.map((entry: { path: string }) => entry.path)).toEqual(["nested/keep.txt"]);

  await writeFile(join(directory, "second.txt"), "more");
  expect(
    files.captureDirectory({
      connectionId: connection.id,
      path: directory,
      fileCountLimit: 1,
      byteLimit: 32,
    }),
  ).rejects.toThrow("file limit");
  expect(
    files.captureDirectory({
      connectionId: connection.id,
      path: directory,
      fileCountLimit: 3,
      byteLimit: 5,
    }),
  ).rejects.toThrow("byte limit");
});
