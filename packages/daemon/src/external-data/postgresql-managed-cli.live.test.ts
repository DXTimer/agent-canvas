import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { inspectManagedPsql } from "../integrations/managed-cli";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { createPostgresConnector } from "./postgresql";

const liveTest = process.env.AGENT_CANVAS_POSTGRES_LIVE === "1" ? test : test.skip;
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

liveTest("captures immutable context through the actual digest-bound psql executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-psql-capture-live-"));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => new Date().toISOString();
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-live",
    now,
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-live",
    now,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const inventory = inspectManagedPsql();
  const connection = actions.createConnection({
    kind: "postgresql",
    label: "Live managed CLI capture",
    config: {
      hostname: process.env.AGENT_CANVAS_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.AGENT_CANVAS_POSTGRES_PORT ?? 5432),
      database: process.env.AGENT_CANVAS_POSTGRES_DATABASE ?? "postgres",
      username: process.env.AGENT_CANVAS_POSTGRES_USER ?? userInfo().username,
      tls: process.env.AGENT_CANVAS_POSTGRES_TLS === "1",
      integrationAccessRoute: "managed_cli",
      integrationRouteInventory: inventory,
    },
  });
  const password = process.env.AGENT_CANVAS_POSTGRES_PASSWORD ?? "unused-under-trust-auth";
  const connector = createPostgresConnector({
    getConnection: actions.getConnection,
    resolveCredential: () => password,
    captureStore: createCaptureStore({ db, contentStore, now }),
    localHostId: "host-live",
  });

  const captured = await connector.captureQuery({
    connectionId: connection.id,
    title: "Real psql capture",
    query: "SELECT 1 AS agent_canvas_cli_capture",
    rowLimit: 10,
    byteLimit: 64 * 1024,
    timeoutMs: 10_000,
  });

  expect(captured.revision.metadata).toMatchObject({
    accessRoute: "managed_cli",
    routeInventorySha256: inventory.sha256,
    routeInventoryVersion: inventory.version,
    rowCount: 1,
  });
  const jsonBlob = captured.blobs.find((blob) => blob.mediaType === "application/json")!;
  expect(await readFile(contentStore.blobPath(jsonBlob.sha256), "utf8")).toContain(
    '"agent_canvas_cli_capture":1',
  );
  expect(JSON.stringify(db.prepare("SELECT * FROM data_connections").all())).not.toContain(
    password,
  );
  expect(JSON.stringify(captured)).not.toContain(password);
});
