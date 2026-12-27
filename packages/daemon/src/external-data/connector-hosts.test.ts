import { afterEach, expect, test } from "bun:test";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { HostRecord, ProvisionDataConnectionRequest } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataActions } from "./actions";
import { createCaptureStore } from "./capture-store";
import { createConnectorHostDistribution } from "./connector-hosts";
import { createContentStore } from "./content-store";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("a worker connector capture becomes canonical on main and leaves only an evictable worker cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-connector-host-"));
  roots.push(root);
  const mainDb = new Database(":memory:");
  const workerDb = new Database(":memory:");
  initializeDaemonDatabase(mainDb);
  initializeDaemonDatabase(workerDb);
  mainDb
    .prepare(
      "INSERT INTO canvases (id, title, created_at, updated_at) VALUES ('canvas-1', 'Canvas', '2026-07-17T00:00:00.000Z', '2026-07-17T00:00:00.000Z')",
    )
    .run();
  const mainStore = createContentStore({
    db: mainDb,
    rootDir: join(root, "main-content"),
    locationId: "main-host",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const workerStore = createContentStore({
    db: workerDb,
    rootDir: join(root, "worker-content"),
    locationId: "worker-host",
    now: () => "2026-07-17T00:00:01.000Z",
  });
  const mainActions = createExternalDataActions({
    db: mainDb,
    contentStore: mainStore,
    hostId: "main-host",
    now: () => "2026-07-17T00:00:02.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const workerActions = createExternalDataActions({
    db: workerDb,
    contentStore: workerStore,
    hostId: "worker-host",
    now: () => "2026-07-17T00:00:03.000Z",
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
  });
  const mainCapture = createCaptureStore({
    db: mainDb,
    contentStore: mainStore,
    now: () => "2026-07-17T00:00:04.000Z",
  });
  const workerCapture = createCaptureStore({
    db: workerDb,
    contentStore: workerStore,
    now: () => "2026-07-17T00:00:05.000Z",
  });
  const server = createServer((request, response) => {
    const sha256 = new URL(request.url ?? "/", "http://connector.invalid").pathname
      .split("/")
      .pop()!;
    const blob = workerStore.get(sha256);
    if (!blob) return response.writeHead(404).end();
    response.writeHead(200, {
      "content-type": blob.mediaType,
      "content-length": String(blob.sizeBytes),
    });
    createReadStream(workerStore.blobPath(sha256)).pipe(response);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing worker address.");
  const worker: HostRecord = {
    id: "worker-host",
    name: "Worker",
    address: `http://127.0.0.1:${address.port}`,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-07-17T00:00:00.000Z",
    status: "online",
    reachableVia: "tailscale",
    pairing: {
      state: "paired",
      lastSeen: "2026-07-17T00:00:00.000Z",
      address: `http://127.0.0.1:${address.port}`,
    },
  };
  const connection = mainActions.createConnection({
    kind: "notion",
    label: "Worker Notion",
    connectorHostId: "worker-host",
  });
  let provisionCount = 0;
  const fetchSignedJson = async <T>(
    _host: HostRecord,
    input: string,
    _timeout?: number,
    init?: RequestInit,
  ) => {
    const url = new URL(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname.endsWith("/provision")) {
      provisionCount += 1;
      const provision = body as ProvisionDataConnectionRequest;
      return workerActions.provisionConnection(
        provision.connection,
        provision.canonicalHostId,
      ) as T;
    }
    if (url.pathname.endsWith("/credential")) {
      const connectionId = decodeURIComponent(url.pathname.split("/").at(-2)!);
      return workerActions.bindConnectionCredential(connectionId, String(body.value)) as T;
    }
    if (url.pathname.endsWith("/deprovision")) {
      const connectionId = decodeURIComponent(url.pathname.split("/").at(-2)!);
      return workerActions.deprovisionConnection(connectionId, String(body.canonicalHostId)) as T;
    }
    if (url.pathname === "/api/data-sources/capture-notion") {
      return (await workerCapture.persist({
        connectionId: connection.id,
        externalId: "page-1",
        kind: "notion-page",
        title: "Remote page",
        externalRevision: "provider-revision-1",
        metadata: { provider: "notion", summary: "Remote page" },
        representations: [
          {
            bytes: new TextEncoder().encode("# Context from worker\n"),
            mediaType: "text/markdown",
            fileName: "page.md",
            role: "primary",
          },
        ],
        trustLevel: "untrusted_external",
        sensitivity: "internal",
      })) as T;
    }
    if (url.pathname.includes("/staging/") && url.pathname.endsWith("/ack")) {
      const itemId = decodeURIComponent(url.pathname.split("/").at(-2)!);
      return workerActions.releaseStagedSource(itemId) as T;
    }
    const connectionMatch = url.pathname.match(/^\/api\/data-connections\/([^/]+)$/);
    if (connectionMatch) {
      return workerActions.getConnection(decodeURIComponent(connectionMatch[1])) as T;
    }
    throw new Error(`Unexpected signed JSON request: ${url.pathname}`);
  };
  const connectorHosts = createConnectorHostDistribution({
    localHostId: "main-host",
    actions: mainActions,
    captureStore: mainCapture,
    contentStore: mainStore,
    listHosts: () => [worker],
    assertHostWritable: () => undefined,
    fetchSignedJson,
    signedRequestHeaders: () => new Headers(),
  });

  await connectorHosts.bindCredential(connection.id, "worker-only-secret");
  expect(await mainActions.resolveConnectionCredential(connection.id)).toBeUndefined();
  expect(await workerActions.resolveConnectionCredential(connection.id)).toBe("worker-only-secret");
  expect(mainActions.getConnection(connection.id)?.credentialBindingRef).toBe("daemon:worker-host");
  const captured = await connectorHosts.capture(
    "/api/data-sources/capture-notion",
    { connectionId: connection.id, canvasId: "canvas-1" },
    async () => {
      throw new Error("local capture must not run");
    },
  );

  expect(captured.item.connectionId).toBe(connection.id);
  expect(captured.objectId).toBeDefined();
  expect(await mainStore.verify(captured.blobs[0].sha256)).toBe(true);
  expect(workerActions.getSourceItem(captured.item.id)).toBeUndefined();
  expect(workerStore.get(captured.blobs[0].sha256)?.storageClass).toBe("cache");
  expect(
    workerDb
      .prepare("SELECT location_kind, evictable FROM content_replicas WHERE blob_sha256 = ?")
      .get(captured.blobs[0].sha256),
  ).toMatchObject({ location_kind: "host", evictable: 1 });

  const deletable = mainActions.createConnection({
    kind: "linear",
    label: "Disposable remote connection",
    connectorHostId: "worker-host",
  });
  await connectorHosts.bindCredential(deletable.id, "worker-only-disposable-secret");
  expect(await workerActions.resolveConnectionCredential(deletable.id)).toBe(
    "worker-only-disposable-secret",
  );
  await connectorHosts.deleteConnection(deletable.id);
  expect(mainActions.getConnection(deletable.id)).toBeUndefined();
  expect(workerActions.getConnection(deletable.id)).toBeUndefined();
  expect(await workerActions.resolveConnectionCredential(deletable.id)).toBeUndefined();

  await expect(connectorHosts.deleteConnection(connection.id)).rejects.toThrow(
    "source history cannot be deleted",
  );
  expect(workerActions.getConnection(connection.id)).toBeDefined();
  expect(await workerActions.resolveConnectionCredential(connection.id)).toBe("worker-only-secret");

  const integrationId = "integration-worker-reports";
  const remoteIntegration = workerActions.upsertIntegrationConnection(
    {
      id: integrationId,
      kind: "postgresql",
      label: "Worker reports",
      connectorHostId: "worker-host",
      config: { host: "db.internal", database: "reports" },
      syncPolicy: {},
      status: "active",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    },
    integrationId,
    "33333333-3333-4333-8333-333333333333",
  );
  const mirror = mainActions.mirrorRemoteIntegrationConnection(remoteIntegration);
  const beforeIntegrationPreflight = provisionCount;
  expect(await connectorHosts.provision(mirror, worker)).toEqual(remoteIntegration);
  expect(provisionCount).toBe(beforeIntegrationPreflight);
});
