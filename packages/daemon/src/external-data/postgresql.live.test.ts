import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userInfo } from "node:os";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createPostgresConnector } from "./postgresql";

const liveTest = process.env.AGENT_CANVAS_POSTGRES_LIVE === "1" ? test : test.skip;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

liveTest("captures a snapshot from an actual PostgreSQL server", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-postgres-live-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-live",
    now: () => new Date().toISOString(),
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-live",
    now: () => new Date().toISOString(),
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const connection = actions.createConnection({
    kind: "postgresql",
    label: "Live PostgreSQL acceptance",
    config: {
      hostname: process.env.AGENT_CANVAS_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.AGENT_CANVAS_POSTGRES_PORT ?? 5432),
      database: process.env.AGENT_CANVAS_POSTGRES_DATABASE ?? "postgres",
      username: process.env.AGENT_CANVAS_POSTGRES_USER ?? userInfo().username,
      tls: process.env.AGENT_CANVAS_POSTGRES_TLS === "1",
    },
  });
  if (process.env.AGENT_CANVAS_POSTGRES_PASSWORD) {
    actions.bindConnectionCredential(connection.id, process.env.AGENT_CANVAS_POSTGRES_PASSWORD);
  }
  const connector = createPostgresConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore: createCaptureStore({ db, contentStore, now: () => new Date().toISOString() }),
    localHostId: "host-live",
  });

  const captured = await connector.captureQuery({
    connectionId: connection.id,
    title: "Live provider acceptance",
    query: "SELECT 1::int AS id, 'actual-postgresql'::text AS provider",
    rowLimit: 10,
    byteLimit: 16_384,
    timeoutMs: 5_000,
  });
  const jsonBlob = captured.blobs.find((blob) => blob.mediaType === "application/json");

  expect(jsonBlob).toBeDefined();
  expect(await readFile(contentStore.blobPath(jsonBlob!.sha256), "utf8")).toContain(
    '"provider":"actual-postgresql"',
  );
  expect(captured.revision.metadata).toMatchObject({ rowCount: 1, truncated: false });
});
