import { afterEach, expect, test } from "bun:test";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import type {
  ContextPackageResourceRecord,
  HostRecord,
  MaterializationRecord,
} from "@agent-canvas/shared";
import { signedRequestHeaders as createSignedRequestHeaders } from "../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataAudit } from "./audit";
import { createContentStore } from "./content-store";
import { createContextDistribution } from "./distribution";
import { createContextMaterializations } from "./materializations";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("downloads a signed blob, verifies it, caches it, and materializes it on a worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-distribution-"));
  temporaryDirectories.push(root);
  const mainDb = new Database(":memory:");
  const workerDb = new Database(":memory:");
  initializeDaemonDatabase(mainDb);
  initializeDaemonDatabase(workerDb);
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
  const bytes = new TextEncoder().encode("context crossed the daemon boundary\n");
  const blob = await mainStore.putBytes(bytes, "text/plain");
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    try {
      await verifySignedRequestIfRequired(request, url, (hostId) =>
        hostId === "worker-host" ? { publicKey } : undefined,
      );
      if (url.pathname !== `/api/content/blobs/${blob.sha256}`) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        "content-type": blob.mediaType,
        "content-length": String(blob.sizeBytes),
        etag: `"sha256:${blob.sha256}"`,
      });
      createReadStream(mainStore.blobPath(blob.sha256)).pipe(response);
    } catch (error) {
      response.writeHead(401).end(error instanceof Error ? error.message : String(error));
    }
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
  const sourceBaseUrl = `http://127.0.0.1:${address.port}`;
  let nonce = 0;
  const signedRequestHeaders = (targetUrl: string, init: RequestInit = {}) =>
    createSignedRequestHeaders({
      targetUrl,
      init,
      hostId: "worker-host",
      privateKey,
      timestamp: new Date().toISOString(),
      nonce: `nonce-${nonce++}`,
    });
  const materializations = createContextMaterializations({
    db: workerDb,
    client: createLoopbackDbClient(workerDb as never),
    contentStore: workerStore,
    rootDir: join(root, "worker-materializations"),
    hostId: "worker-host",
    now: () => "2026-07-17T00:00:02.000Z",
  });
  const mainHost: HostRecord = {
    id: "main-host",
    name: "Main",
    address: sourceBaseUrl,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-07-17T00:00:00.000Z",
    status: "online",
  };
  const distribution = createContextDistribution({
    localHostId: "worker-host",
    db: workerDb,
    client: createLoopbackDbClient(workerDb as never),
    now: () => "2026-07-17T00:00:02.000Z",
    contentStore: workerStore,
    materializations,
    listHosts: () => [mainHost],
    assertHostWritable: () => undefined,
    fetchSignedJson: async () => {
      throw new Error("not used");
    },
    signedRequestHeaders,
    localSourceBaseUrl: () => sourceBaseUrl,
    transferStagingRoot: join(root, "worker-transfer-staging"),
  });
  expect(() => distribution.assertSourceHost("main-host", sourceBaseUrl)).not.toThrow();
  expect(() => distribution.assertSourceHost("main-host", "http://127.0.0.1:9")).toThrow(
    "does not match",
  );
  const resource: ContextPackageResourceRecord = {
    id: "resource-1",
    contextPackageId: "package-remote",
    blobSha256: blob.sha256,
    role: "primary",
    pathHint: "remote.txt",
    required: true,
    delivery: "materialized_file",
    trustLevel: "user",
    sensitivity: "internal",
    inclusionReason: "test",
  };

  const partialPath = join(
    root,
    "worker-transfer-staging",
    blob.sha256.slice(0, 2),
    blob.sha256.slice(2, 4),
    `${blob.sha256}.part`,
  );
  const outsidePath = join(root, "must-not-be-overwritten.txt");
  await mkdir(dirname(partialPath), { recursive: true });
  await writeFile(outsidePath, "outside remains intact");
  await symlink(outsidePath, partialPath);
  await expect(
    distribution.prepareRemote("package-remote", {
      sourceBaseUrl,
      resources: [resource],
      hostId: "worker-host",
      blobPlan: [{ sha256: blob.sha256, sizeBytes: blob.sizeBytes }],
      correlationId: "unsafe-staging-test",
    }),
  ).rejects.toThrow("unsafe_staging_file");
  expect(await readFile(outsidePath, "utf8")).toBe("outside remains intact");
  await rm(partialPath);

  const materialization = await distribution.prepareRemote("package-remote", {
    sourceBaseUrl,
    resources: [resource],
    hostId: "worker-host",
    blobPlan: [{ sha256: blob.sha256, sizeBytes: blob.sizeBytes }],
    correlationId: "distribution-test",
  });

  expect(await workerStore.verify(blob.sha256)).toBe(true);
  expect(workerStore.get(blob.sha256)?.storageClass).toBe("cache");
  const replica = workerDb
    .prepare("SELECT * FROM content_replicas WHERE blob_sha256 = ?")
    .get(blob.sha256) as { location_kind: string; location_id: string; evictable: number };
  expect(replica).toMatchObject({
    location_kind: "host",
    location_id: "worker-host",
    evictable: 1,
  });
  const manifest = JSON.parse(
    await readFile(join(materialization.rootPath, "manifest.json"), "utf8"),
  ) as { resources: Array<{ relativePath: string }> };
  expect(
    await readFile(join(materialization.rootPath, manifest.resources[0].relativePath), "utf8"),
  ).toBe("context crossed the daemon boundary\n");
});

test("resumes real-byte transfers, retries truncation, reseeds corruption, and restores cache loss", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-distribution-resume-"));
  temporaryDirectories.push(root);
  const mainDb = new Database(":memory:");
  const workerDb = new Database(":memory:");
  initializeDaemonDatabase(mainDb);
  initializeDaemonDatabase(workerDb);
  const mainStore = createContentStore({
    db: mainDb,
    rootDir: join(root, "main-content"),
    locationId: "main-host",
    now: () => "2026-07-29T00:00:00.000Z",
  });
  const workerStore = createContentStore({
    db: workerDb,
    rootDir: join(root, "worker-content"),
    locationId: "worker-host",
    storageClass: "cache",
    evictable: true,
    now: () => "2026-07-29T00:00:01.000Z",
  });
  const primaryBytes = new Uint8Array(128 * 1024).map((_, index) => index % 251);
  const previewBytes = new TextEncoder().encode("derived preview crossed the same channel\n");
  const primary = await mainStore.putBytes(primaryBytes, "application/octet-stream");
  const preview = await mainStore.putBytes(previewBytes, "text/plain");

  // A worker replica with the correct address but wrong bytes must be removed
  // and reseeded, never accepted by size alone.
  await workerStore.putBytes(primaryBytes, "application/octet-stream");
  await chmod(workerStore.blobPath(primary.sha256), 0o600);
  await writeFile(
    workerStore.blobPath(primary.sha256),
    new Uint8Array(primaryBytes.length).fill(7),
  );
  await chmod(workerStore.blobPath(primary.sha256), 0o400);

  const transferStagingRoot = join(root, "worker-transfer-staging");
  const previewPartial = join(
    transferStagingRoot,
    preview.sha256.slice(0, 2),
    preview.sha256.slice(2, 4),
    `${preview.sha256}.part`,
  );
  await mkdir(dirname(previewPartial), { recursive: true });
  await writeFile(previewPartial, previewBytes.subarray(0, 9));

  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const requests: Array<{ sha256: string; range?: string }> = [];
  let truncatePrimaryOnce = true;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    try {
      await verifySignedRequestIfRequired(request, url, (hostId) =>
        hostId === "worker-host" ? { publicKey } : undefined,
      );
      const match = /^\/api\/content\/blobs\/([a-f0-9]{64})$/.exec(url.pathname);
      if (!match) {
        response.writeHead(404).end();
        return;
      }
      const blob =
        match[1] === primary.sha256 ? primary : match[1] === preview.sha256 ? preview : null;
      if (!blob) {
        response.writeHead(404).end();
        return;
      }
      const range = typeof request.headers.range === "string" ? request.headers.range : undefined;
      requests.push({ sha256: blob.sha256, range });
      const start = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? -1) : 0;
      if (!Number.isSafeInteger(start) || start < 0 || start > blob.sizeBytes) {
        response.writeHead(416).end();
        return;
      }
      const headers = {
        "content-type": blob.mediaType,
        "content-length": String(blob.sizeBytes - start),
        etag: `"sha256:${blob.sha256}"`,
        ...(start > 0
          ? { "content-range": `bytes ${start}-${blob.sizeBytes - 1}/${blob.sizeBytes}` }
          : {}),
      };
      response.writeHead(start > 0 ? 206 : 200, headers);
      if (blob.sha256 === primary.sha256 && truncatePrimaryOnce && start === 0) {
        truncatePrimaryOnce = false;
        response.write(primaryBytes.subarray(0, 32 * 1024));
        response.destroy();
        return;
      }
      createReadStream(mainStore.blobPath(blob.sha256), { start }).pipe(response);
    } catch (error) {
      response.writeHead(401).end(error instanceof Error ? error.message : String(error));
    }
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
  const sourceBaseUrl = `http://127.0.0.1:${address.port}`;
  let nonce = 0;
  const signedRequestHeaders = (targetUrl: string, init: RequestInit = {}) =>
    createSignedRequestHeaders({
      targetUrl,
      init,
      hostId: "worker-host",
      privateKey,
      timestamp: new Date().toISOString(),
      nonce: `resume-nonce-${nonce++}`,
    });
  const audit = createExternalDataAudit({
    db: workerDb,
    hostId: "worker-host",
    now: () => new Date().toISOString(),
  });
  const materializations = createContextMaterializations({
    db: workerDb,
    client: createLoopbackDbClient(workerDb as never),
    contentStore: workerStore,
    rootDir: join(root, "worker-materializations"),
    hostId: "worker-host",
    now: () => new Date().toISOString(),
    recordAudit: audit.record,
  });
  const mainHost: HostRecord = {
    id: "main-host",
    name: "Main",
    address: sourceBaseUrl,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: new Date().toISOString(),
    status: "online",
  };
  const distribution = createContextDistribution({
    localHostId: "worker-host",
    db: workerDb,
    client: createLoopbackDbClient(workerDb as never),
    now: () => new Date().toISOString(),
    contentStore: workerStore,
    materializations,
    listHosts: () => [mainHost],
    assertHostWritable: () => undefined,
    fetchSignedJson: async () => {
      throw new Error("not used");
    },
    signedRequestHeaders,
    localSourceBaseUrl: () => sourceBaseUrl,
    transferStagingRoot,
    recordAudit: audit.record,
  });
  const resources: ContextPackageResourceRecord[] = [
    {
      id: "original-resource",
      contextPackageId: "package-resume",
      blobSha256: primary.sha256,
      role: "primary",
      pathHint: "original.bin",
      required: true,
      delivery: "materialized_file",
      trustLevel: "user",
      sensitivity: "internal",
      inclusionReason: "exact original",
    },
    {
      id: "derived-resource",
      contextPackageId: "package-resume",
      blobSha256: preview.sha256,
      role: "preview",
      pathHint: "preview.txt",
      required: true,
      delivery: "materialized_file",
      trustLevel: "user",
      sensitivity: "internal",
      inclusionReason: "derived representation",
    },
  ];
  const blobPlan = [
    { sha256: primary.sha256, sizeBytes: primary.sizeBytes },
    { sha256: preview.sha256, sizeBytes: preview.sizeBytes },
  ];

  const materialization = await distribution.prepareRemote("package-resume", {
    sourceBaseUrl,
    resources,
    hostId: "worker-host",
    blobPlan,
    correlationId: "resume-correlation",
  });
  expect(await workerStore.verify(primary.sha256)).toBe(true);
  expect(await workerStore.verify(preview.sha256)).toBe(true);
  expect(requests.filter((entry) => entry.sha256 === primary.sha256).length).toBeGreaterThanOrEqual(
    2,
  );
  expect(requests).toContainEqual({ sha256: preview.sha256, range: "bytes=9-" });
  expect(audit.list({ action: "blob.transfer.retry" }).length).toBeGreaterThanOrEqual(1);
  expect(
    (
      workerDb
        .prepare(
          "SELECT COUNT(*) AS count FROM content_holds WHERE holder_kind = 'materialization' AND holder_id = ?",
        )
        .get(materialization.id) as { count: number }
    ).count,
  ).toBe(2);

  await materializations.release(materialization.id);
  expect(
    (
      workerDb
        .prepare(
          "SELECT COUNT(*) AS count FROM content_holds WHERE holder_kind = 'materialization' AND holder_id = ?",
        )
        .get(materialization.id) as { count: number }
    ).count,
  ).toBe(0);
  await rm(workerStore.blobPath(preview.sha256), { force: true });
  expect(await workerStore.verify(preview.sha256)).toBe(false);
  const previewRequestsBefore = requests.filter((entry) => entry.sha256 === preview.sha256).length;
  await distribution.prepareRemote("package-resume", {
    sourceBaseUrl,
    resources,
    hostId: "worker-host",
    blobPlan,
    correlationId: "reseed-correlation",
  });
  expect(await workerStore.verify(preview.sha256)).toBe(true);
  expect(requests.filter((entry) => entry.sha256 === preview.sha256).length).toBe(
    previewRequestsBefore + 1,
  );
});

test("remote distribution holds every granted blob and authorizes the exact transfer tuple", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-distribution-hold-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = () => "2026-07-30T00:00:00.000Z";
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-host",
    now,
  });
  const blob = await store.putBytes(new TextEncoder().encode("held"), "text/plain");
  db.prepare(
    "INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at) VALUES ('package-held', '{}', 'test', '{}', 1, ?)",
  ).run(now());
  db.prepare(
    "INSERT INTO context_package_resources (id, context_package_id, source_item_id, source_revision_id, blob_sha256, role, path_hint, required, delivery, trust_level, sensitivity, inclusion_reason) VALUES ('resource-held', 'package-held', NULL, NULL, ?, 'primary', 'held.txt', 1, 'materialized_file', 'user', 'internal', 'test')",
  ).run(blob.sha256);
  const materializations = createContextMaterializations({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore: store,
    rootDir: join(root, "materializations"),
    hostId: "main-host",
    now,
  });
  const worker: HostRecord = {
    id: "worker-host",
    name: "Worker",
    address: "http://worker.invalid",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: now(),
    status: "online",
  };
  let resolveFetch: ((materialization: MaterializationRecord) => void) | undefined;
  let signalFetchStarted: (() => void) | undefined;
  const fetchStarted = new Promise<void>((resolve) => {
    signalFetchStarted = resolve;
  });
  const distribution = createContextDistribution({
    localHostId: "main-host",
    db,
    client: createLoopbackDbClient(db as never),
    now,
    contentStore: store,
    materializations,
    listHosts: () => [worker],
    assertHostWritable: () => undefined,
    fetchSignedJson: <T>() =>
      new Promise<T>((resolve) => {
        resolveFetch = resolve as (materialization: MaterializationRecord) => void;
        signalFetchStarted?.();
      }),
    signedRequestHeaders: () => new Headers(),
    localSourceBaseUrl: () => "http://127.0.0.1:4127",
    transferStagingRoot: join(root, "transfer-staging"),
  });

  const pending = distribution.materialize("package-held", { hostId: "worker-host" });
  await fetchStarted;
  const hold = db
    .prepare(
      "SELECT holder_id, expires_at FROM content_holds WHERE holder_kind = 'transfer' AND blob_sha256 = ?",
    )
    .get(blob.sha256) as { holder_id: string; expires_at: string };
  expect(hold.holder_id).toBeTruthy();
  expect(Date.parse(hold.expires_at) - Date.parse(now())).toBe(6 * 60_000);
  expect(() =>
    distribution.assertBlobTransferAuthorized({
      targetHostId: "worker-host",
      contextPackageId: "package-held",
      correlationId: hold.holder_id,
      blobSha256: blob.sha256,
    }),
  ).not.toThrow();
  expect(() =>
    distribution.assertBlobTransferAuthorized({
      targetHostId: "wrong-host",
      contextPackageId: "package-held",
      correlationId: hold.holder_id,
      blobSha256: blob.sha256,
    }),
  ).toThrow("not authorized");

  resolveFetch?.({
    id: "remote-materialization",
    contextPackageId: "package-held",
    hostId: "worker-host",
    state: "ready",
    rootPath: "/remote/context",
    manifestHash: "a".repeat(64),
    leaseExpiresAt: "2026-07-30T00:05:00.000Z",
    createdAt: now(),
    updatedAt: now(),
  });
  await pending;
  expect(
    db.prepare("SELECT COUNT(*) AS count FROM content_holds WHERE holder_kind = 'transfer'").get(),
  ).toEqual({ count: 0 });
});

test("remote distribution fails closed for sensitivity classes not granted to the host", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-distribution-policy-"));
  temporaryDirectories.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    "INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at) VALUES ('package-confidential', '{}', 'test', '{}', 1, '2026-07-17T00:00:00.000Z')",
  ).run();
  db.prepare(
    "INSERT INTO context_package_resources (id, context_package_id, source_item_id, source_revision_id, blob_sha256, role, path_hint, required, delivery, trust_level, sensitivity, inclusion_reason) VALUES ('resource-secret', 'package-confidential', NULL, NULL, ?, 'primary', 'secret.txt', 1, 'materialized_file', 'trusted_source', 'confidential', 'test')",
  ).run("a".repeat(64));
  const store = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main-host",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const materializations = createContextMaterializations({
    db,
    client: createLoopbackDbClient(db as never),
    contentStore: store,
    rootDir: join(root, "materializations"),
    hostId: "main-host",
    now: () => "2026-07-17T00:00:00.000Z",
  });
  const worker: HostRecord = {
    id: "worker-host",
    name: "Worker",
    address: "http://worker.invalid",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-07-17T00:00:00.000Z",
    status: "online",
    reachableVia: "tailscale",
    pairing: {
      state: "paired",
      lastSeen: "2026-07-17T00:00:00.000Z",
      address: "http://worker.invalid",
    },
  };
  let hostWritable = true;
  const distribution = createContextDistribution({
    localHostId: "main-host",
    db,
    client: createLoopbackDbClient(db as never),
    now: () => "2026-07-17T00:00:00.000Z",
    contentStore: store,
    materializations,
    listHosts: () => [worker],
    assertHostWritable: () => {
      if (!hostWritable) throw new Error("Host trust is revoked");
    },
    fetchSignedJson: async () => {
      throw new Error("remote call reached");
    },
    signedRequestHeaders: () => new Headers(),
    localSourceBaseUrl: () => "http://127.0.0.1:4127",
    transferStagingRoot: join(root, "transfer-staging"),
  });

  await expect(
    distribution.materialize("package-confidential", { hostId: "worker-host" }),
  ).rejects.toThrow("not authorized for confidential");
  worker.pairing!.allowedSourceSensitivities = ["confidential"];
  hostWritable = false;
  await expect(
    distribution.materialize("package-confidential", { hostId: "worker-host" }),
  ).rejects.toThrow("Host trust is revoked");
  hostWritable = true;
  await expect(
    distribution.materialize("package-confidential", { hostId: "worker-host" }),
  ).rejects.toThrow("Required distribution blob is unavailable");
});
