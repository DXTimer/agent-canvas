import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("stores immutable content by SHA-256 and deduplicates identical bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-content-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const bytes = new TextEncoder().encode("portable context\n");
  const expectedHash = createHash("sha256").update(bytes).digest("hex");

  const first = await store.putBytes(bytes, "text/plain");
  const second = await store.putBytes(bytes, "text/plain");

  expect(first.sha256).toBe(expectedHash);
  expect(second.sha256).toBe(first.sha256);
  expect(await readFile(store.blobPath(first.sha256), "utf8")).toBe("portable context\n");
  expect((await stat(store.blobPath(first.sha256))).mode & 0o777).toBe(0o400);
  expect(
    (db.prepare("SELECT count(*) AS count FROM content_blobs").get() as { count: number }).count,
  ).toBe(1);
  expect(
    (db.prepare("SELECT count(*) AS count FROM content_replicas").get() as { count: number }).count,
  ).toBe(1);
});

test("keeps blob identity independent from representation media types", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-content-media-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const bytes = new TextEncoder().encode("# Same bytes\n");

  const first = await store.putBytes(bytes, "text/plain");
  const second = await store.putBytes(bytes, "text/markdown");

  expect(second.sha256).toBe(first.sha256);
  expect(second.mediaType).toBe("text/plain");
  expect(
    db.prepare("SELECT media_type FROM content_blobs WHERE sha256 = ?").get(first.sha256),
  ).toEqual({ media_type: "text/plain" });
});

test("records representation media type when reusing an existing blob SHA", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-content-representation-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-07-17T00:00:00.000Z";
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now,
  });
  db.prepare(
    `
      INSERT INTO data_connections (
        id, kind, label, connector_host_id, non_secret_config_json,
        credential_binding_ref, sync_policy_json, status, last_checked_at,
        created_at, updated_at
      ) VALUES ('connection-1', 'local-files', 'Files', 'host-main', '{}', NULL,
        '{}', 'active', NULL, ?, ?)
    `,
  ).run(now(), now());
  const blob = await store.putBytes(new TextEncoder().encode("# Reused\n"), "text/plain");
  const captureStore = createCaptureStore({ db, contentStore: store, now });

  const captured = await captureStore.persist({
    connectionId: "connection-1",
    externalId: "file-1",
    kind: "file",
    title: "Reused",
    metadata: {},
    representations: [
      {
        blobSha256: blob.sha256,
        mediaType: "text/markdown",
        fileName: "reused.md",
        role: "primary",
      },
    ],
  });

  expect(captured.revision.contentManifest[0]?.mediaType).toBe("text/markdown");
  expect(
    db
      .prepare(
        "SELECT declared_media_type FROM source_revision_resources WHERE source_revision_id = ?",
      )
      .get(captured.revision.id),
  ).toEqual({ declared_media_type: "text/markdown" });
});

test("streams a file into the content store", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-content-file-"));
  temporaryDirectories.push(root);
  const source = join(root, "large.txt");
  const bytes = "abcdef0123456789".repeat(64 * 1024);
  await writeFile(source, bytes);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });

  const blob = await store.putFile(source, "text/plain");

  expect(blob.sizeBytes).toBe(Buffer.byteLength(bytes));
  expect(blob.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(await store.has(blob.sha256)).toBe(true);
});

test("refuses an existing same-sized blob whose bytes do not match its address", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-content-corrupt-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const bytes = new TextEncoder().encode("correct");
  const blob = await store.putBytes(bytes, "text/plain");
  await chmod(store.blobPath(blob.sha256), 0o600);
  await writeFile(store.blobPath(blob.sha256), "corrupt");

  expect(await store.verify(blob.sha256)).toBe(false);
  await expect(store.putBytes(bytes, "text/plain")).rejects.toThrow("failed verification");
  const replica = db
    .prepare("SELECT state, error FROM content_replicas WHERE blob_sha256 = ?")
    .get(blob.sha256) as { state: string; error: string };
  expect(replica.state).toBe("corrupt");
  expect(replica.error).toContain("SHA-256");
});
