import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { buildContextPackage, resolveContextScope } from "../canvas/context-packages";
import { createExternalDataActions } from "./actions";
import { createContentStore } from "./content-store";
import { createContextMaterializations } from "./materializations";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("captures immutable file revisions, pins one into context, and materializes exact bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-external-data-"));
  temporaryDirectories.push(root);
  const sourcePath = join(root, "brief.md");
  await writeFile(sourcePath, "revision one\n");
  const approvedRoot = await realpath(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Canvas",
    "2026-07-17T00:00:00.000Z",
    "2026-07-17T00:00:00.000Z",
  );
  db.prepare(
    `
    INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
    VALUES (?, '{}', 'Read brief', '{}', 1, ?)
  `,
  ).run("package-1", "2026-07-17T00:00:00.000Z");
  let tick = 0;
  const now = () => `2026-07-17T00:00:0${tick++}.000Z`;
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
    assertLocalPathApproved: (path) => {
      if (!resolve(path).startsWith(`${approvedRoot}/`)) throw new Error("outside approved root");
    },
  });
  const materializations = createContextMaterializations({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore,
    rootDir: join(root, "materializations"),
    hostId: "host-main",
    now,
  });
  const connection = actions.createConnection({ kind: "local-files", label: "Local files" });

  const first = await actions.captureManagedFile({
    connectionId: connection.id,
    path: sourcePath,
    canvasId: "canvas-1",
  });
  const resources = actions.addContextPackageResources("package-1", {
    sourceItemIds: [first.item.id],
  });
  buildContextPackage(db, {
    id: "package-auto",
    objective: "Read automatically pinned source",
    scope: resolveContextScope(db, {
      canvasId: "canvas-1",
      selectedObjectIds: [first.objectId!],
    }),
    timestamp: "2026-07-17T00:00:00.000Z",
  });
  await writeFile(sourcePath, "revision two\n");
  const second = await actions.captureManagedFile({
    connectionId: connection.id,
    path: sourcePath,
    canvasId: "canvas-1",
  });

  expect(second.item.id).toBe(first.item.id);
  expect(second.revision.id).not.toBe(first.revision.id);
  expect(actions.getSourceItem(first.item.id)?.currentRevisionId).toBe(second.revision.id);
  expect(resources).toHaveLength(1);
  expect(resources[0].sourceRevisionId).toBe(first.revision.id);
  expect(resources[0].blobSha256).toBe(first.blobs[0].sha256);
  expect(actions.listBlobSensitivities(first.blobs[0].sha256)).toEqual(["internal"]);
  db.prepare("UPDATE context_package_resources SET sensitivity = 'restricted' WHERE id = ?").run(
    resources[0].id,
  );
  expect(actions.listBlobSensitivities(first.blobs[0].sha256)).toEqual(["internal", "restricted"]);
  const automaticResource = db
    .prepare("SELECT * FROM context_package_resources WHERE context_package_id = 'package-auto'")
    .get() as Record<string, unknown>;
  expect(automaticResource.source_revision_id).toBe(first.revision.id);
  expect(automaticResource.blob_sha256).toBe(first.blobs[0].sha256);
  expect(automaticResource.required).toBe(1);
  expect(
    (db.prepare("SELECT count(*) AS count FROM source_revisions").get() as { count: number }).count,
  ).toBe(2);
  expect(
    (
      db
        .prepare(
          "SELECT count(*) AS count FROM objects WHERE referenced_record_kind = 'source_item'",
        )
        .get() as { count: number }
    ).count,
  ).toBe(1);
  expect(
    (
      db
        .prepare("SELECT count(*) AS count FROM presentations WHERE canvas_id = 'canvas-1'")
        .get() as { count: number }
    ).count,
  ).toBe(1);

  const preflight = await materializations.preflight("package-1");
  expect(preflight.ready).toBe(true);
  const materialization = await materializations.materialize("package-1", { leaseSeconds: 60 });
  const manifest = JSON.parse(
    await readFile(join(materialization.rootPath, "manifest.json"), "utf8"),
  ) as { resources: Array<{ relativePath: string; blobSha256: string }> };
  expect(manifest.resources[0].blobSha256).toBe(first.blobs[0].sha256);
  expect(
    await readFile(join(materialization.rootPath, manifest.resources[0].relativePath), "utf8"),
  ).toBe("revision one\n");
  await materializations.release(materialization.id);
  expect(materializations.get(materialization.id)?.state).toBe("released");
  expect(() =>
    actions.addContextPackageResources("package-1", { sourceItemIds: [first.item.id] }),
  ).toThrow("immutable");
});

test("rejects files outside the approved root and oversized captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-external-limits-"));
  temporaryDirectories.push(root);
  const sourcePath = join(root, "file.txt");
  await writeFile(sourcePath, "too large");
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const denied = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => {
      throw new Error("outside approved root");
    },
  });
  const connection = denied.createConnection({ kind: "local-files", label: "Local files" });
  await expect(
    denied.captureManagedFile({ connectionId: connection.id, path: sourcePath }),
  ).rejects.toThrow("outside approved root");

  const limited = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-17T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    maxManagedFileBytes: 2,
  });
  await expect(
    limited.captureManagedFile({ connectionId: connection.id, path: sourcePath }),
  ).rejects.toThrow("exceeds 2 bytes");
});

test("rejects credentials embedded in non-secret connection config", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(tmpdir(), "unused-content-root"),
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

  expect(() =>
    actions.createConnection({
      kind: "postgresql",
      label: "Unsafe",
      config: { host: "db.internal", password: "must-not-persist" },
    }),
  ).toThrow("Secret-like data");
  expect(() =>
    actions.createConnection({
      kind: "postgresql",
      label: "Unsafe URL",
      config: { endpoint: "postgresql://user:password@db.internal/app" },
    }),
  ).toThrow("Credentials are not allowed");
});

test("publishes an integration binding reference without persisting its credential", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(tmpdir(), "unused-integration-content-root"),
    locationId: "host-main",
    now: () => "2026-07-18T00:00:00.000Z",
  });
  const resolutions: string[] = [];
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "host-main",
    now: () => "2026-07-18T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    resolveCredentialBinding: (_connection, bindingRef) => {
      resolutions.push(bindingRef);
      return "broker-only-secret";
    },
  });
  const instanceId = "integration-1234";
  const bindingId = "11111111-1111-4111-8111-111111111111";

  const connection = actions.upsertIntegrationConnection(
    {
      id: instanceId,
      kind: "postgresql",
      label: "Reports DB",
      connectorHostId: "host-main",
      config: { host: "db.internal", database: "reports", username: "reader", tls: true },
      syncPolicy: {},
      status: "active",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    },
    instanceId,
    bindingId,
  );

  expect(connection.credentialBindingRef).toBe(`integration-binding:${bindingId}`);
  expect(connection.syncPolicy).toEqual({ _integrationInstanceId: instanceId });
  expect(await actions.resolveConnectionCredential(instanceId)).toBe("broker-only-secret");
  expect(resolutions).toEqual([`integration-binding:${bindingId}`]);
  expect(
    (
      db.prepare("SELECT count(*) AS count FROM data_connection_credentials").get() as {
        count: number;
      }
    ).count,
  ).toBe(0);
  expect(
    JSON.stringify(db.prepare("SELECT * FROM data_connections WHERE id = ?").get(instanceId)),
  ).not.toContain("broker-only-secret");

  const files = actions.upsertIntegrationConnection(
    {
      id: "integration-files",
      kind: "local-files",
      label: "Approved project files",
      connectorHostId: "host-main",
      config: { root: "/workspace/project" },
      syncPolicy: {},
      status: "active",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    },
    "integration-files",
    "33333333-3333-4333-8333-333333333333",
  );
  expect(files).toMatchObject({
    kind: "local-files",
    config: { root: "/workspace/project" },
    credentialBindingRef: "integration-binding:33333333-3333-4333-8333-333333333333",
    syncPolicy: { _integrationInstanceId: "integration-files" },
  });
});

test("mirrors only a remote daemon reference for a verified integration", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const contentStore = createContentStore({
    db,
    rootDir: join(tmpdir(), "unused-remote-integration-content-root"),
    locationId: "main-host",
    now: () => "2026-07-18T00:00:00.000Z",
  });
  const actions = createExternalDataActions({
    db,
    contentStore,
    hostId: "main-host",
    now: () => "2026-07-18T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const instanceId = "integration-remote-1234";
  const remoteBindingId = "22222222-2222-4222-8222-222222222222";

  const mirrored = actions.mirrorRemoteIntegrationConnection({
    id: instanceId,
    kind: "postgresql",
    label: "Remote reports DB",
    connectorHostId: "worker-host",
    config: { host: "db.internal", database: "reports", tls: true },
    credentialBindingRef: `integration-binding:${remoteBindingId}`,
    syncPolicy: { _integrationInstanceId: instanceId },
    status: "active",
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T00:00:00.000Z",
  });

  expect(mirrored).toMatchObject({
    id: instanceId,
    connectorHostId: "worker-host",
    credentialBindingRef: "daemon:worker-host",
    syncPolicy: { _remoteIntegrationInstanceId: instanceId },
  });
  expect(await actions.resolveConnectionCredential(instanceId)).toBeUndefined();
  expect(
    JSON.stringify(db.prepare("SELECT * FROM data_connections WHERE id = ?").get(instanceId)),
  ).not.toContain(remoteBindingId);
  expect(db.prepare("SELECT COUNT(*) AS count FROM data_connection_credentials").get()).toEqual({
    count: 0,
  });
});

test("updates, health-checks, and safely deletes connection records", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-connections-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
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
    kind: "local-files",
    label: "Files",
    config: { root },
  });
  expect(await actions.validateLocalFileConnection(connection.id)).toMatchObject({ ok: true });
  expect(actions.recordConnectionHealth(connection.id, { ok: true }).lastCheckedAt).toBeDefined();
  expect(actions.updateConnection(connection.id, { label: "Documents" }).label).toBe("Documents");
  expect(actions.updateConnection(connection.id, { connectorHostId: "worker-host" })).toMatchObject(
    { connectorHostId: "worker-host", status: "disabled" },
  );

  const disposable = actions.createConnection({ kind: "local-files", label: "Disposable" });
  expect(actions.deleteConnection(disposable.id)).toEqual({ id: disposable.id, deleted: true });
  expect(actions.getConnection(disposable.id)).toBeUndefined();

  const sourcePath = join(root, "kept.txt");
  await writeFile(sourcePath, "kept");
  const history = actions.createConnection({ kind: "local-files", label: "History" });
  await actions.captureManagedFile({ connectionId: history.id, path: sourcePath });
  expect(() => actions.deleteConnection(history.id)).toThrow("source history");

  expect(() => actions.createConnection({ kind: "uploads", label: "Fake uploads" })).toThrow(
    "system-owned",
  );
  db.prepare(
    `
      INSERT INTO data_connections (
        id, kind, label, connector_host_id, non_secret_config_json,
        credential_binding_ref, sync_policy_json, status, last_checked_at,
        created_at, updated_at
      ) VALUES ('system:uploads', 'uploads', 'Uploads', 'host-main', '{}', NULL,
        '{}', 'active', NULL, ?, ?)
    `,
  ).run("2026-07-17T00:00:00.000Z", "2026-07-17T00:00:00.000Z");
  expect(() => actions.updateConnection("system:uploads", { label: "Renamed" })).toThrow(
    "system-owned",
  );
  expect(() => actions.deleteConnection("system:uploads")).toThrow("system-owned");
});
