import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { ManagedCliInventoryDriftError } from "../integrations/managed-cli";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createContentStore } from "./content-store";
import { assertReadOnlyQuery, createPostgresConnector } from "./postgresql";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("accepts one SELECT/WITH statement and rejects mutations and locking", () => {
  expect(assertReadOnlyQuery("SELECT ';' AS value; -- trailing comment")).toBe(
    "SELECT ';' AS value -- trailing comment",
  );
  expect(assertReadOnlyQuery("WITH data AS (SELECT $$;$$ AS value) SELECT * FROM data")).toContain(
    "WITH data",
  );
  expect(() => assertReadOnlyQuery("DELETE FROM users")).toThrow("SELECT or WITH");
  expect(() =>
    assertReadOnlyQuery("WITH removed AS (DELETE FROM users RETURNING *) SELECT * FROM removed"),
  ).toThrow("mutation");
  expect(() => assertReadOnlyQuery("SELECT * FROM users FOR UPDATE")).toThrow("row locks");
  expect(() => assertReadOnlyQuery("SELECT 1; SELECT 2")).toThrow("exactly one");
  expect(() => assertReadOnlyQuery("SELECT 1 INTO temporary_result")).toThrow("SELECT INTO");
});

test("captures bounded PostgreSQL rows as immutable JSON and CSV with redacted provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-postgres-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    "2026-07-17T00:00:00.000Z",
    "2026-07-17T00:00:00.000Z",
  );
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const connection = actions.createConnection({
    kind: "postgresql",
    label: "Product database",
    config: {
      hostname: "db.internal",
      port: 5432,
      database: "product",
      username: "canvas_reader",
      tls: true,
    },
  });
  actions.bindConnectionCredential(connection.id, "not-exported-password");
  const captureStore = createCaptureStore({
    db,
    contentStore,
    now: () => "2026-07-17T00:00:01.000Z",
  });
  let receivedCredential: string | undefined;
  const connector = createPostgresConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore,
    localHostId: "host-main",
    runQuery: async (_connection, credential, _query, options) => {
      receivedCredential = credential;
      if (_query.includes("agent_canvas_health")) {
        expect(options).toEqual({ rowLimit: 1, timeoutMs: 5_000 });
        return { rows: [{ agent_canvas_health: 1 }] };
      }
      expect(options).toEqual({ rowLimit: 3, timeoutMs: 5_000 });
      return {
        rows: [
          { id: 1, name: "Ada", total: 9_007_199_254_740_993n },
          { id: 2, name: "=SUM(1,1)", payload: new Uint8Array([1, 2, 3]) },
          { id: 3, name: "Truncated" },
        ],
      };
    },
  });

  const captured = await connector.captureQuery({
    connectionId: connection.id,
    title: "Recent users",
    query:
      "SELECT id, name FROM users WHERE email = 'secret@example.com' AND tenant_id = 42 /* comment-secret */ AND note = $tag$dollar-secret$tag$",
    rowLimit: 2,
    byteLimit: 4_096,
    timeoutMs: 5_000,
    canvasId: "canvas-1",
  });

  expect(receivedCredential).toBe("not-exported-password");
  expect(await connector.validateConnection(connection.id)).toMatchObject({ ok: true });
  expect(captured.revision.contentManifest).toHaveLength(2);
  expect(captured.revision.metadata).toMatchObject({
    rowCount: 2,
    truncated: true,
    queryPreview: "SELECT id, name FROM users WHERE email = AND tenant_id = ? AND note =",
  });
  expect(JSON.stringify(captured.revision.metadata)).not.toContain("secret@example.com");
  expect(JSON.stringify(captured.revision.metadata)).not.toContain("comment-secret");
  expect(JSON.stringify(captured.revision.metadata)).not.toContain("dollar-secret");
  const jsonBlob = captured.blobs.find((blob) => blob.mediaType === "application/json");
  const csvBlob = captured.blobs.find((blob) => blob.mediaType === "text/csv");
  expect(jsonBlob).toBeDefined();
  expect(csvBlob).toBeDefined();
  expect(await readFile(contentStore.blobPath(jsonBlob!.sha256), "utf8")).toContain(
    '"total":"9007199254740993"',
  );
  expect(await readFile(contentStore.blobPath(csvBlob!.sha256), "utf8")).toContain('"Ada"');
  expect(await readFile(contentStore.blobPath(csvBlob!.sha256), "utf8")).toContain("'=SUM(1,1)");
  expect(captured.objectId).toBeDefined();
  expect(captured.presentationId).toBeDefined();
  expect(
    (
      db
        .prepare("SELECT value FROM data_connection_credentials WHERE connection_id = ?")
        .get(connection.id) as { value: string }
    ).value,
  ).toBe("not-exported-password");
});

test("captures through the authorized managed psql inventory without native fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-managed-postgres-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-18T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-18T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const inventory = {
    command: "psql",
    executablePath: "/opt/homebrew/bin/psql",
    sha256: "a".repeat(64),
    version: "psql (PostgreSQL) 17.9",
  };
  const connection = actions.createConnection({
    kind: "postgresql",
    label: "Managed reports database",
    config: {
      hostname: "db.internal",
      port: 5432,
      database: "reports",
      username: "report_reader",
      tls: true,
      integrationAccessRoute: "managed_cli",
      integrationRouteInventory: inventory,
      integrationSetupPlanId: "setup-plan-managed-1",
    },
  });
  actions.bindConnectionCredential(connection.id, "managed-provider-secret");
  const captureStore = createCaptureStore({
    db,
    contentStore,
    now: () => "2026-07-18T00:00:01.000Z",
  });
  const calls: unknown[][] = [];
  const connector = createPostgresConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore,
    localHostId: "host-main",
    runQuery: async () => {
      throw new Error("native PostgreSQL fallback must not run");
    },
    runManagedQuery: async (...args) => {
      calls.push(args);
      return { rows: [{ marker: "MANAGED_CLI_CAPTURE" }] };
    },
  });

  const captured = await connector.captureQuery({
    connectionId: connection.id,
    title: "Managed CLI acceptance marker",
    query: "SELECT marker FROM acceptance_context",
    rowLimit: 5,
    byteLimit: 4_096,
    timeoutMs: 5_000,
  });

  expect(calls).toHaveLength(1);
  expect(calls[0][1]).toBe("managed-provider-secret");
  expect(calls[0][2]).toBe("SELECT marker FROM acceptance_context");
  expect(calls[0][3]).toMatchObject({ rowLimit: 6, timeoutMs: 5_000 });
  expect(calls[0][4]).toEqual(inventory);
  expect(captured.revision.metadata).toMatchObject({
    accessRoute: "managed_cli",
    routeInventorySha256: "a".repeat(64),
    routeInventoryVersion: "psql (PostgreSQL) 17.9",
    integrationSetupPlanId: "setup-plan-managed-1",
  });
  expect(JSON.stringify(captured)).not.toContain("managed-provider-secret");
  const jsonBlob = captured.blobs.find((blob) => blob.mediaType === "application/json")!;
  expect(await readFile(contentStore.blobPath(jsonBlob.sha256), "utf8")).toContain(
    "MANAGED_CLI_CAPTURE",
  );

  const drifted: string[] = [];
  const driftConnector = createPostgresConnector({
    getConnection: actions.getConnection,
    resolveCredential: actions.resolveConnectionCredential,
    captureStore,
    localHostId: "host-main",
    runManagedQuery: async () => {
      throw new ManagedCliInventoryDriftError();
    },
    onManagedCliVersionDrift: (setupPlanId) => drifted.push(setupPlanId),
  });
  await expect(
    driftConnector.captureQuery({
      connectionId: connection.id,
      title: "Drifted capture",
      query: "SELECT 1",
    }),
  ).rejects.toBeInstanceOf(ManagedCliInventoryDriftError);
  expect(drifted).toEqual(["setup-plan-managed-1"]);
});
