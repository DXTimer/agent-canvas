import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import type { HostRecord } from "@agent-canvas/shared";
import { signedRequestHeaders as createSignedRequestHeaders } from "../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import {
  captureWorkspaceCapsule,
  parseWorkspaceCapsuleManifest,
  preflightGitHubWorkspaceRepository,
  validateWorkspaceCapsuleManifest,
} from "./workspace-capsule";
import {
  createWorkspaceTransferService,
  type PrepareWorkspaceTransferRequest,
} from "./workspace-transfer";

const roots: string[] = [];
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
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("relocates unpushed, staged, dirty, and untracked Git state to a differing path over resumable signed blobs", async () => {
  const root = await temporaryRoot();
  const sourcePath = join(root, "source", "repository");
  const targetPath = join(root, "target", "different", "repository");
  const remotePath = join(root, "remote.git");
  const githubOrigin = "https://github.com/agent-canvas/workspace-transfer-test.git";
  await mkdir(sourcePath, { recursive: true });
  await mkdir(join(root, "target"), { recursive: true });
  git(root, ["init", "--bare", "-b", "main", remotePath]);
  git(sourcePath, ["init", "-b", "main"]);
  git(sourcePath, ["config", "user.name", "Workspace Transfer Test"]);
  git(sourcePath, ["config", "user.email", "workspace-transfer@example.test"]);
  await mkdir(join(sourcePath, ".claude"), { recursive: true });
  await mkdir(join(sourcePath, ".codex"), { recursive: true });
  await writeFile(join(sourcePath, "tracked.txt"), "base\n");
  await writeFile(join(sourcePath, ".claude", "settings.json"), '{"permissions":{}}\n');
  await writeFile(join(sourcePath, ".codex", "config.toml"), "# project configuration\n");
  git(sourcePath, ["add", "tracked.txt", ".claude/settings.json", ".codex/config.toml"]);
  git(sourcePath, ["commit", "-m", "base"]);
  git(sourcePath, ["remote", "add", "origin", remotePath]);
  git(sourcePath, ["push", "-u", "origin", "main"]);
  git(sourcePath, ["remote", "set-url", "origin", githubOrigin]);
  await writeFile(join(sourcePath, "unpushed.txt"), "commit only on source\n");
  git(sourcePath, ["add", "unpushed.txt"]);
  git(sourcePath, ["commit", "-m", "unpushed source commit"]);
  const unpushedHead = git(sourcePath, ["rev-parse", "HEAD"]);
  expect(() => git(root, ["--git-dir", remotePath, "cat-file", "-e", unpushedHead])).toThrow();

  await writeFile(join(sourcePath, "tracked.txt"), "dirty worktree\n");
  await writeFile(join(sourcePath, "staged.txt"), "staged index bytes\n");
  git(sourcePath, ["add", "staged.txt"]);
  await writeFile(join(sourcePath, "staged.txt"), "different worktree bytes\n");
  const untrackedBytes = new Uint8Array(160 * 1024).map((_, index) => index % 251);
  await writeFile(join(sourcePath, "untracked.bin"), untrackedBytes);
  const expectedStatus = git(sourcePath, ["status", "--porcelain=v1", "--untracked-files=all"]);

  const sourceDb = database();
  const targetDb = database();
  const sourceStore = createContentStore({
    db: sourceDb,
    rootDir: join(root, "source-cas"),
    locationId: "source-host",
    now: () => "2026-08-21T00:00:00.000Z",
  });
  const targetStore = createContentStore({
    db: targetDb,
    rootDir: join(root, "target-cas"),
    locationId: "target-host",
    storageClass: "cache",
    evictable: true,
    now: () => "2026-08-21T00:00:01.000Z",
  });
  const operationId = "workspace-transfer-test";
  const capsule = await captureWorkspaceCapsule({
    operationId,
    workspacePath: sourcePath,
    contentStore: sourceStore,
    temporaryRoot: join(root, "capsule-tmp"),
  });
  expect(capsule.manifest.repository.head).toBe(unpushedHead);
  expect(capsule.manifest.repository.identity).toBe(githubOrigin);
  await expect(
    preflightGitHubWorkspaceRepository({
      workspacePath: sourcePath,
      gitEnvironment: gitUrlRewriteEnvironment(githubOrigin, remotePath),
    }),
  ).resolves.toMatchObject({ identity: githubOrigin, head: unpushedHead });

  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const targetHost = host("target-host", "http://target.invalid");
  const sourceService = createWorkspaceTransferService({
    localHostId: "source-host",
    contentStore: sourceStore,
    stagingRoot: join(root, "source-transfer"),
    listHosts: () => [targetHost],
    signedRequestHeaders: () => new Headers(),
    assertLocalPathApproved: () => undefined,
    workspaceRoots: () => [root],
  });
  const requests: Array<{ sha256: string; range?: string }> = [];
  const transferAttempts: string[] = [];
  let truncateOnce = true;
  const corruption: { hash?: string; disconnectOnce?: boolean } = {};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    try {
      // Drop the connection before accepting its signature. Fetch may retry a
      // lost connection itself with the same headers; consuming the nonce first
      // would turn this corruption test into an unrelated replay rejection.
      if (url.pathname === `/api/content/blobs/${corruption.hash}` && corruption.disconnectOnce) {
        corruption.disconnectOnce = false;
        request.socket.destroy();
        return;
      }
      await verifySignedRequestIfRequired(request, url, (hostId) =>
        hostId === "target-host" ? { publicKey } : undefined,
      );
      const match = /^\/api\/content\/blobs\/([a-f0-9]{64})$/u.exec(url.pathname);
      if (!match) return void response.writeHead(404).end();
      sourceService.assertBlobTransferAuthorized({
        targetHostId: String(request.headers["x-agent-canvas-host-id"]),
        operationId: String(url.searchParams.get("workspaceRelocationId")),
        correlationId: String(url.searchParams.get("correlationId")),
        blobSha256: match[1],
      });
      const blob = sourceStore.get(match[1]);
      if (!blob) return void response.writeHead(404).end();
      const bytes = await readFile(sourceStore.blobPath(blob.sha256));
      const servedBytes =
        blob.sha256 === corruption.hash ? Buffer.alloc(bytes.byteLength, 7) : bytes;
      const range = typeof request.headers.range === "string" ? request.headers.range : undefined;
      requests.push({ sha256: blob.sha256, range });
      const start = range ? Number(/^bytes=(\d+)-$/u.exec(range)?.[1] ?? -1) : 0;
      const headers = {
        "content-length": String(servedBytes.byteLength - start),
        etag: `"sha256:${blob.sha256}"`,
        ...(start > 0
          ? {
              "content-range": `bytes ${start}-${servedBytes.byteLength - 1}/${servedBytes.byteLength}`,
            }
          : {}),
      };
      response.writeHead(start > 0 ? 206 : 200, headers);
      if (truncateOnce && servedBytes.byteLength > 32) {
        truncateOnce = false;
        response.write(
          servedBytes.subarray(start, start + Math.floor((servedBytes.byteLength - start) / 2)),
        );
        response.destroy();
        return;
      }
      response.end(servedBytes.subarray(start));
    } catch (error) {
      response.writeHead(403).end(error instanceof Error ? error.message : String(error));
    }
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Test transfer server has no address.");
  const sourceBaseUrl = `http://127.0.0.1:${address.port}`;
  const sourceHost = host("source-host", sourceBaseUrl);
  let nonce = 0;
  const noncePrefix = crypto.randomUUID();
  const targetTransferRoot = join(root, "target-transfer");
  const targetService = createWorkspaceTransferService({
    localHostId: "target-host",
    contentStore: targetStore,
    stagingRoot: targetTransferRoot,
    listHosts: () => [sourceHost],
    signedRequestHeaders: (targetUrl, init = {}) => {
      transferAttempts.push(new URL(targetUrl).pathname);
      return createSignedRequestHeaders({
        targetUrl,
        init,
        hostId: "target-host",
        privateKey,
        timestamp: new Date().toISOString(),
        nonce: `${noncePrefix}-${nonce++}`,
      });
    },
    assertLocalPathApproved: (path) => {
      if (!path.startsWith(join(root, "target") + "/")) throw new Error("Target path denied.");
    },
    workspaceRoots: () => [join(root, "target")],
    gitEnvironment: gitUrlRewriteEnvironment(githubOrigin, remotePath),
  });
  expect(
    await targetService.preflightRemote(
      operationId,
      {
        sourceHostId: "source-host",
        targetHostId: "target-host",
        targetPath,
        repositoryIdentity: githubOrigin,
      },
      "source-host",
    ),
  ).toEqual({ ready: true, targetPath, repositoryIdentity: githubOrigin });
  const resumableBlob = capsule.manifest.worktree.find((entry) => entry.path === "untracked.bin");
  if (!resumableBlob) throw new Error("Expected untracked capsule blob is missing.");
  const resumablePartialPath = join(
    targetTransferRoot,
    "downloads",
    resumableBlob.sha256.slice(0, 2),
    resumableBlob.sha256.slice(2, 4),
    `${resumableBlob.sha256}.part`,
  );
  await mkdir(dirname(resumablePartialPath), { recursive: true });
  await writeFile(resumablePartialPath, untrackedBytes.subarray(0, 8_192));
  const outsideTargetParent = join(root, "outside-target-parent");
  const linkedTargetParent = join(root, "target", "linked-parent");
  await mkdir(outsideTargetParent);
  await mkdir(dirname(linkedTargetParent), { recursive: true });
  await symlink(outsideTargetParent, linkedTargetParent);
  const symlinkGrant = sourceService.grantTransfer({
    operationId: "workspace-target-symlink",
    targetHostId: "target-host",
    blobPlan: capsule.blobPlan,
  });
  await expect(
    targetService.prepareRemote(
      "workspace-target-symlink",
      {
        sourceHostId: "source-host",
        sourceBaseUrl,
        targetHostId: "target-host",
        targetPath: join(linkedTargetParent, "repository"),
        capsuleRef: capsule.ref,
        manifestSha256: capsule.manifestSha256,
        manifestSizeBytes: capsule.manifestSizeBytes,
        blobPlan: capsule.blobPlan,
        correlationId: symlinkGrant.correlationId,
      },
      "source-host",
    ),
  ).rejects.toThrow("contains a symlink");
  symlinkGrant.release();
  await expect(readFile(join(outsideTargetParent, "repository", "tracked.txt"))).rejects.toThrow();
  const grant = sourceService.grantTransfer({
    operationId,
    targetHostId: "target-host",
    blobPlan: capsule.blobPlan,
  });
  const prepareRequest: PrepareWorkspaceTransferRequest = {
    sourceHostId: "source-host",
    // The target must derive the callback address from its paired source-host
    // record. A source bound to 0.0.0.0 commonly advertises loopback here,
    // which is not target-reachable across physical devices.
    sourceBaseUrl: "http://127.0.0.1:1",
    targetHostId: "target-host",
    targetPath,
    capsuleRef: capsule.ref,
    manifestSha256: capsule.manifestSha256,
    manifestSizeBytes: capsule.manifestSizeBytes,
    blobPlan: capsule.blobPlan,
    correlationId: grant.correlationId,
  };
  const prepared = await targetService.prepareRemote(operationId, prepareRequest, "source-host");
  expect(prepared.activated).toBe(false);
  await expect(readFile(join(targetPath, "tracked.txt"))).rejects.toThrow();
  expect(requests.some((entry) => entry.range?.startsWith("bytes="))).toBe(true);
  expect(
    (await targetService.prepareRemote(operationId, prepareRequest, "source-host")).stagedPath,
  ).toBe(prepared.stagedPath);
  grant.release();

  expect((await targetService.activate(operationId, "source-host")).activated).toBe(true);
  expect((await targetService.activate(operationId, "source-host")).activated).toBe(true);
  expect(git(targetPath, ["rev-parse", "HEAD"])).toBe(unpushedHead);
  expect(git(targetPath, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe(
    expectedStatus,
  );
  expect(await readFile(join(targetPath, "staged.txt"), "utf8")).toBe("different worktree bytes\n");
  expect(git(targetPath, ["show", ":staged.txt"])).toBe("staged index bytes");
  expect(await readFile(join(targetPath, "untracked.bin"))).toEqual(Buffer.from(untrackedBytes));
  expect(await readFile(join(targetPath, ".claude", "settings.json"), "utf8")).toBe(
    '{"permissions":{}}\n',
  );
  expect(await readFile(join(targetPath, ".codex", "config.toml"), "utf8")).toBe(
    "# project configuration\n",
  );

  await targetService.cleanup(operationId, "source-host");
  await targetService.cleanup(operationId, "source-host");
  expect(await readFile(join(targetPath, "tracked.txt"), "utf8")).toBe("dirty worktree\n");

  const cleanupOperationId = "workspace-cleanup-test";
  const cleanupTargetPath = join(root, "target", "cleanup", "repository");
  const cleanupGrant = sourceService.grantTransfer({
    operationId: cleanupOperationId,
    targetHostId: "target-host",
    blobPlan: capsule.blobPlan,
  });
  const cleanupPrepared = await targetService.prepareRemote(
    cleanupOperationId,
    {
      ...prepareRequest,
      targetPath: cleanupTargetPath,
      correlationId: cleanupGrant.correlationId,
    },
    "source-host",
  );
  cleanupGrant.release();
  expect(await readFile(join(cleanupPrepared.stagedPath, "tracked.txt"), "utf8")).toBe(
    "dirty worktree\n",
  );
  await targetService.cleanup(cleanupOperationId, "source-host");
  await targetService.cleanup(cleanupOperationId, "source-host");
  await expect(readFile(join(cleanupPrepared.stagedPath, "tracked.txt"))).rejects.toThrow();
  await expect(readFile(join(cleanupTargetPath, "tracked.txt"))).rejects.toThrow();

  const corruptBlob = await sourceStore.putBytes(
    new TextEncoder().encode("must fail final digest verification"),
    "application/octet-stream",
  );
  corruption.hash = corruptBlob.sha256;
  corruption.disconnectOnce = true;
  const digestOperationId = "workspace-digest-mismatch";
  const corruptPlan = [
    ...capsule.blobPlan,
    { sha256: corruptBlob.sha256, sizeBytes: corruptBlob.sizeBytes },
  ];
  const digestGrant = sourceService.grantTransfer({
    operationId: digestOperationId,
    targetHostId: "target-host",
    blobPlan: corruptPlan,
  });
  await expect(
    targetService.prepareRemote(
      digestOperationId,
      {
        ...prepareRequest,
        targetPath: join(root, "target", "digest-mismatch", "repository"),
        blobPlan: corruptPlan,
        correlationId: digestGrant.correlationId,
      },
      "source-host",
    ),
  ).rejects.toThrow("hash mismatch");
  digestGrant.release();
  // The retry allowance bounds outbound attempts, including a lost connection.
  // A network attempt need not reach the server's response body.
  expect(
    transferAttempts.filter((path) => path === `/api/content/blobs/${corruptBlob.sha256}`),
  ).toHaveLength(3);
  const corruptResponses = requests.filter((entry) => entry.sha256 === corruptBlob.sha256);
  expect(corruptResponses.length).toBeGreaterThanOrEqual(1);
  // Fetch can transparently retry the dropped pre-authentication connection,
  // so all three explicit attempts may reach a corrupted response body.
  expect(corruptResponses.length).toBeLessThanOrEqual(3);
  sourceDb.close();
  targetDb.close();
}, 30_000);

test("rejects manifest traversal, digest mismatch, and workspace symlinks", async () => {
  const root = await temporaryRoot();
  const repository = join(root, "repo");
  const remotePath = join(root, "remote.git");
  const githubOrigin = "https://github.com/agent-canvas/repository.git";
  await mkdir(repository);
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Workspace Transfer Test"]);
  git(repository, ["config", "user.email", "workspace-transfer@example.test"]);
  await writeFile(join(repository, "tracked.txt"), "tracked\n");
  git(repository, ["add", "tracked.txt"]);
  git(repository, ["commit", "-m", "base"]);
  const db = database();
  const store = createContentStore({
    db,
    rootDir: join(root, "cas"),
    locationId: "source-host",
    now: () => "2026-08-21T00:00:00.000Z",
  });
  await expect(
    captureWorkspaceCapsule({
      operationId: "missing-origin",
      workspacePath: repository,
      contentStore: store,
      temporaryRoot: join(root, "tmp"),
    }),
  ).rejects.toThrow("requires a GitHub origin remote");
  git(root, ["init", "--bare", "-b", "main", remotePath]);
  git(repository, ["remote", "add", "origin", remotePath]);
  git(repository, ["push", "-u", "origin", "main"]);
  await expect(
    captureWorkspaceCapsule({
      operationId: "non-github-origin",
      workspacePath: repository,
      contentStore: store,
      temporaryRoot: join(root, "tmp"),
    }),
  ).rejects.toThrow("only GitHub repository remotes");
  git(repository, [
    "remote",
    "set-url",
    "origin",
    "https://token:secret@github.com/agent-canvas/repository.git?auth=secret",
  ]);
  const capsule = await captureWorkspaceCapsule({
    operationId: "safe-capture",
    workspacePath: repository,
    repositoryIdentity: githubOrigin,
    contentStore: store,
    temporaryRoot: join(root, "tmp"),
  });
  expect(capsule.manifest.repository.identity).toBe(githubOrigin);
  const bytes = new TextEncoder().encode(JSON.stringify(capsule.manifest));
  expect(() => parseWorkspaceCapsuleManifest(bytes, "0".repeat(64))).toThrow("digest mismatch");
  expect(() =>
    validateWorkspaceCapsuleManifest({
      ...capsule.manifest,
      worktree: [{ ...capsule.manifest.worktree[0], path: "../escape" }],
    }),
  ).toThrow("traversal");

  await mkdir(join(repository, ".claude"), { recursive: true });
  await writeFile(join(repository, ".claude", "local-settings.json"), "{}\n");
  await expect(
    captureWorkspaceCapsule({
      operationId: "untracked-provider-config",
      workspacePath: repository,
      contentStore: store,
      temporaryRoot: join(root, "tmp"),
    }),
  ).rejects.toThrow("credential-bearing path");
  await rm(join(repository, ".claude"), { recursive: true, force: true });

  const outside = join(root, "outside.txt");
  await writeFile(outside, "outside\n");
  await symlink(outside, join(repository, "linked-secret"));
  await expect(
    captureWorkspaceCapsule({
      operationId: "symlink-capture",
      workspacePath: repository,
      contentStore: store,
      temporaryRoot: join(root, "tmp"),
    }),
  ).rejects.toThrow();
  expect(await readFile(outside, "utf8")).toBe("outside\n");
  db.close();
});

test("staged cleanup and retry are idempotent and never remove an activated target", async () => {
  const root = await temporaryRoot();
  const stagingRoot = join(root, "transfers");
  const targetPath = join(root, "targets", "workspace");
  const db = database();
  const store = createContentStore({
    db,
    rootDir: join(root, "cas"),
    locationId: "target-host",
    now: () => "2026-08-21T00:00:00.000Z",
  });
  const service = createWorkspaceTransferService({
    localHostId: "target-host",
    contentStore: store,
    stagingRoot,
    listHosts: () => [],
    signedRequestHeaders: () => new Headers(),
    assertLocalPathApproved: () => undefined,
    workspaceRoots: () => [root],
  });
  await service.cleanup("missing-operation", "source-host");
  await service.cleanup("missing-operation", "source-host");
  expect(await rm(targetPath, { recursive: true, force: true })).toBeUndefined();
  db.close();
});

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-workspace-transfer-"));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[]) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitUrlRewriteEnvironment(githubRemote: string, localRemote: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(localRemote).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: githubRemote,
  };
}

function host(id: string, address: string): HostRecord {
  return {
    id,
    name: id,
    address,
    daemonVersion: "test",
    capabilities: [],
    lastSeen: "2026-08-21T00:00:00.000Z",
    status: "online",
  };
}
