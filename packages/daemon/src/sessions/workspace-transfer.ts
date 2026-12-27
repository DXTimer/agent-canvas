import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { FilesystemContextRecord, HostRecord } from "@agent-canvas/shared";
import type { createContentStore } from "../external-data/content-store";
import { hostDaemonAddress } from "../hosts/records";
import type {
  SessionRelocationAdapterContext,
  SessionWorkspaceRelocator,
} from "./relocation-adapters";
import {
  captureWorkspaceCapsule,
  DEFAULT_WORKSPACE_CAPSULE_LIMITS,
  githubRepositoryIdentity,
  parseWorkspaceCapsuleManifest,
  preflightGitHubWorkspaceRepository,
  validateWorkspaceRelativePath,
  workspaceCapsuleBlobPlan,
  type CapturedWorkspaceCapsule,
  type WorkspaceCapsuleBlob,
  type WorkspaceCapsuleLimits,
  type WorkspaceCapsuleManifest,
} from "./workspace-capsule";

const execFileAsync = promisify(execFile);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SAFE_OPERATION_PATTERN = /^[a-zA-Z0-9._-]{1,200}$/u;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;

type ContentStore = ReturnType<typeof createContentStore>;

export type PrepareWorkspaceTransferRequest = {
  sourceHostId: string;
  sourceBaseUrl: string;
  targetHostId: string;
  targetPath: string;
  capsuleRef: string;
  manifestSha256: string;
  manifestSizeBytes: number;
  blobPlan: WorkspaceCapsuleBlob[];
  correlationId: string;
};

export type WorkspaceTransferPreflightRequest = {
  sourceHostId: string;
  targetHostId: string;
  targetPath: string;
  repositoryIdentity: string;
};

export type WorkspaceTransferPreflightResponse = {
  ready: true;
  targetPath: string;
  repositoryIdentity: string;
};

export type WorkspaceTransferPrepared = {
  workspaceTransferRef: string;
  targetPath: string;
  stagedPath: string;
  activated: boolean;
};

type WorkspaceStageMarker = {
  version: 1;
  operationId: string;
  sourceHostId: string;
  capsuleRef: string;
  manifestSha256: string;
  targetPath: string;
};

export function createWorkspaceTransferService({
  localHostId,
  contentStore,
  stagingRoot,
  listHosts,
  signedRequestHeaders,
  assertLocalPathApproved,
  workspaceRoots,
  gitPath = "git",
  githubCliPath = "gh",
  gitEnvironment,
  maxTransferAttempts = 3,
  limits = DEFAULT_WORKSPACE_CAPSULE_LIMITS,
}: {
  localHostId: string;
  contentStore: ContentStore;
  stagingRoot: string;
  listHosts: () => HostRecord[];
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  assertLocalPathApproved: (path: string, action: string) => void | Promise<void>;
  /** Read per call: the local host's approved roots change without a restart. */
  workspaceRoots: () => string[];
  gitPath?: string;
  githubCliPath?: string;
  gitEnvironment?: NodeJS.ProcessEnv;
  maxTransferAttempts?: number;
  limits?: WorkspaceCapsuleLimits;
}) {
  if (!Number.isSafeInteger(maxTransferAttempts) || maxTransferAttempts < 1) {
    throw new Error("Workspace maximum transfer attempts must be positive.");
  }
  if (!workspaceRoots().length) {
    throw new Error("Workspace relocation requires an approved root.");
  }
  const relocationGitEnvironment = nonInteractiveGitEnvironment(gitEnvironment);
  const grants = new Map<
    string,
    { operationId: string; targetHostId: string; hashes: Set<string>; expiresAt: number }
  >();
  const blobLocks = new Map<string, Promise<void>>();

  const grantTransfer = ({
    operationId,
    targetHostId,
    blobPlan,
  }: {
    operationId: string;
    targetHostId: string;
    blobPlan: WorkspaceCapsuleBlob[];
  }) => {
    assertOperationId(operationId);
    const correlationId = randomUUID();
    grants.set(correlationId, {
      operationId,
      targetHostId,
      hashes: new Set(validateBlobPlan(blobPlan, limits).keys()),
      expiresAt: Date.now() + TRANSFER_TIMEOUT_MS + 60_000,
    });
    return {
      correlationId,
      release: () => grants.delete(correlationId),
    };
  };

  const assertBlobTransferAuthorized = ({
    targetHostId,
    operationId,
    correlationId,
    blobSha256,
  }: {
    targetHostId: string;
    operationId: string;
    correlationId: string;
    blobSha256: string;
  }) => {
    const grant = grants.get(correlationId);
    if (
      !grant ||
      grant.expiresAt <= Date.now() ||
      grant.operationId !== operationId ||
      grant.targetHostId !== targetHostId ||
      !grant.hashes.has(blobSha256)
    ) {
      if (grant && grant.expiresAt <= Date.now()) grants.delete(correlationId);
      throw new Error("Workspace blob transfer is not authorized.");
    }
  };

  const preflightRemote = async (
    operationId: string,
    request: WorkspaceTransferPreflightRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceTransferPreflightResponse> => {
    assertOperationId(operationId);
    if (signedSourceHostId !== request.sourceHostId) {
      throw new Error("Workspace preflight source does not match the signed caller.");
    }
    if (request.targetHostId !== localHostId) {
      throw new Error("Workspace preflight was sent to the wrong target host.");
    }
    if (!listHosts().some((host) => host.id === request.sourceHostId)) {
      throw new Error(`Unknown workspace source host: ${request.sourceHostId}`);
    }
    const targetPath = validateTargetPath(request.targetPath);
    await assertLocalPathApproved(targetPath, "Session relocation workspace target");
    await assertNoSymlinkComponents(dirname(targetPath), workspaceRoots());
    const targetMarker = await readMarker(targetPath);
    if (targetMarker) {
      if (
        targetMarker.operationId !== operationId ||
        targetMarker.sourceHostId !== signedSourceHostId
      ) {
        throw new Error("Workspace relocation target is already owned by another operation.");
      }
    } else if (await pathExists(targetPath)) {
      throw new Error("Workspace relocation target path is already occupied.");
    }
    const repositoryIdentity = githubRepositoryIdentity(request.repositoryIdentity);
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    await reachableGitHubCloneUrl(
      gitPath,
      stagingRoot,
      repositoryIdentity,
      githubCliPath,
      relocationGitEnvironment,
      signal,
    );
    return { ready: true, targetPath, repositoryIdentity };
  };

  const prepareRemote = async (
    operationId: string,
    request: PrepareWorkspaceTransferRequest,
    signedSourceHostId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceTransferPrepared> => {
    assertOperationId(operationId);
    if (signedSourceHostId !== request.sourceHostId) {
      throw new Error("Workspace transfer source does not match the signed caller.");
    }
    if (request.targetHostId !== localHostId) {
      throw new Error("Workspace transfer was sent to the wrong target host.");
    }
    const sourceBaseUrl = registeredSourceBaseUrl(request.sourceHostId, listHosts);
    const targetPath = validateTargetPath(request.targetPath);
    await assertLocalPathApproved(targetPath, "Session relocation workspace target");
    await assertNoSymlinkComponents(dirname(targetPath), workspaceRoots());
    const plan = validateBlobPlan(request.blobPlan, limits);
    const manifestPlan = plan.get(request.manifestSha256);
    if (!manifestPlan || manifestPlan.sizeBytes !== request.manifestSizeBytes) {
      throw new Error("Workspace transfer manifest does not match its signed blob plan.");
    }
    if (request.capsuleRef !== `workspace-capsule-v1:${request.manifestSha256}`) {
      throw new Error("Workspace capsule reference does not match its manifest.");
    }

    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    for (const expected of plan.values()) {
      await withBlobLock(expected.sha256, blobLocks, async () => {
        if (await contentStore.verify(expected.sha256)) return;
        if (contentStore.get(expected.sha256)) {
          throw new Error(
            `Workspace target CAS contains a corrupt managed blob: ${expected.sha256}`,
          );
        }
        await receiveBlob({
          sourceBaseUrl,
          operationId,
          correlationId: request.correlationId,
          expected,
          contentStore,
          signedRequestHeaders,
          partialPath: partialBlobPath(stagingRoot, expected.sha256),
          maxTransferAttempts,
          signal,
        });
      });
    }
    const manifestBytes = await readFile(contentStore.blobPath(request.manifestSha256));
    const manifest = parseWorkspaceCapsuleManifest(manifestBytes, request.manifestSha256, limits);
    assertExactPlan(plan, manifest, request.manifestSha256, request.manifestSizeBytes);
    return stageWorkspace({
      operationId,
      sourceHostId: request.sourceHostId,
      capsuleRef: request.capsuleRef,
      manifestSha256: request.manifestSha256,
      manifest,
      targetPath,
      contentStore,
      stagingRoot,
      workspaceRoots: workspaceRoots(),
      gitPath,
      githubCliPath,
      gitEnvironment: relocationGitEnvironment,
      signal,
    });
  };

  const activate = async (
    operationId: string,
    signedSourceHostId: string,
  ): Promise<WorkspaceTransferPrepared> => {
    assertOperationId(operationId);
    const record = await findOperationRecord(stagingRoot, operationId);
    if (!record) throw new Error("Workspace relocation staging record is unavailable.");
    if (record.sourceHostId !== signedSourceHostId) {
      throw new Error("Workspace activation caller does not own the staged relocation.");
    }
    await assertLocalPathApproved(record.targetPath, "Activate relocated workspace");
    await assertNoSymlinkComponents(dirname(record.targetPath), workspaceRoots());
    const targetMarker = await readMarker(record.targetPath);
    if (targetMarker) {
      assertSameMarker(targetMarker, record);
      return {
        ...preparedFromMarker(targetMarker),
        stagedPath: stagePathFor(record.targetPath, operationId),
        activated: true,
      };
    }
    const stagedPath = stagePathFor(record.targetPath, operationId);
    await verifyStagedWorkspace(
      stagedPath,
      record,
      contentStore,
      gitPath,
      undefined,
      relocationGitEnvironment,
    );
    try {
      await rename(stagedPath, record.targetPath);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const marker = await readMarker(record.targetPath);
      if (!marker) {
        throw new Error("Workspace target path became occupied before activation.", {
          cause: error,
        });
      }
      assertSameMarker(marker, record);
    }
    return { ...preparedFromMarker(record), stagedPath, activated: true };
  };

  const cleanup = async (operationId: string, signedSourceHostId: string) => {
    assertOperationId(operationId);
    const record = await findOperationRecord(stagingRoot, operationId);
    if (!record) return;
    if (record.sourceHostId !== signedSourceHostId) {
      throw new Error("Workspace cleanup caller does not own the staged relocation.");
    }
    const stagedPath = stagePathFor(record.targetPath, operationId);
    await removePrivateStage(stagedPath);
    await rm(operationRecordPath(stagingRoot, operationId), { force: true });
  };

  const inspect = async (operationId: string): Promise<WorkspaceTransferPrepared | undefined> => {
    assertOperationId(operationId);
    const record = await findOperationRecord(stagingRoot, operationId);
    if (!record) return undefined;
    const targetMarker = await readMarker(record.targetPath);
    if (targetMarker) {
      assertSameMarker(targetMarker, record);
      return {
        ...preparedFromMarker(record),
        stagedPath: stagePathFor(record.targetPath, operationId),
        activated: true,
      };
    }
    const stagedPath = stagePathFor(record.targetPath, operationId);
    const stagedMarker = await readMarker(stagedPath);
    if (!stagedMarker) return undefined;
    assertSameMarker(stagedMarker, record);
    return { ...preparedFromMarker(record), stagedPath, activated: false };
  };

  return {
    grantTransfer,
    assertBlobTransferAuthorized,
    preflightRemote,
    prepareRemote,
    activate,
    cleanup,
    inspect,
  };
}

export function createConcreteSessionWorkspaceRelocator({
  localHostId,
  contentStore,
  service,
  temporaryRoot,
  listHosts,
  fetchSignedJson,
  localSourceBaseUrl,
  resolveSourceContext,
  resolveTargetPath,
  gitPath = "git",
  githubCliPath = "gh",
  gitEnvironment,
  limits = DEFAULT_WORKSPACE_CAPSULE_LIMITS,
  maxRemoteAttempts = 3,
  retryDelayMs = 100,
}: {
  localHostId: string;
  contentStore: ContentStore;
  service: ReturnType<typeof createWorkspaceTransferService>;
  temporaryRoot: string;
  listHosts: () => HostRecord[];
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  localSourceBaseUrl: () => string;
  resolveSourceContext: (
    contextId: string,
  ) => FilesystemContextRecord | Promise<FilesystemContextRecord>;
  resolveTargetPath: (
    context: FilesystemContextRecord,
    targetHostId: string,
  ) => string | Promise<string>;
  gitPath?: string;
  githubCliPath?: string;
  gitEnvironment?: NodeJS.ProcessEnv;
  limits?: WorkspaceCapsuleLimits;
  maxRemoteAttempts?: number;
  retryDelayMs?: number;
}): SessionWorkspaceRelocator {
  if (!Number.isSafeInteger(maxRemoteAttempts) || maxRemoteAttempts < 1) {
    throw new Error("Workspace relocation remote attempts must be positive.");
  }
  const remoteHost = (targetHostId: string) => {
    const host = listHosts().find((candidate) => candidate.id === targetHostId);
    if (!host) throw new Error(`Unknown workspace relocation target host: ${targetHostId}`);
    return host;
  };
  const targetPathFor = async (context: SessionRelocationAdapterContext) => {
    const source = await resolveSourceContext(context.session.contextId);
    if (source.hostId !== localHostId)
      throw new Error("Session workspace context is not local to the source host.");
    return validateTargetPath(
      context.operation.targetWorkspacePath ??
        (await resolveTargetPath(source, context.operation.targetHostId)),
    );
  };
  const remoteRequest = async <T>(
    context: SessionRelocationAdapterContext,
    host: HostRecord,
    url: string,
    init: RequestInit,
  ) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRemoteAttempts; attempt += 1) {
      try {
        return await fetchSignedJson<T>(host, url, TRANSFER_TIMEOUT_MS, init);
      } catch (error) {
        lastError = error;
        if (
          attempt === maxRemoteAttempts ||
          context.signal.aborted ||
          !retryableWorkspaceRemoteError(error)
        ) {
          throw error;
        }
        await abortableWorkspaceDelay(retryDelayMs * attempt, context.signal);
      }
    }
    throw lastError;
  };
  const remoteAction = async <T>(
    context: SessionRelocationAdapterContext,
    action: "activate" | "cleanup",
    method: "POST" | "DELETE",
  ) => {
    const host = remoteHost(context.operation.targetHostId);
    const url = `${hostDaemonAddress(host)}/api/session-relocations/${encodeURIComponent(context.operation.id)}/workspace/${action}`;
    return remoteRequest<T>(context, host, url, { method, signal: context.signal });
  };

  return {
    preflight: async (context) => {
      const source = await resolveSourceContext(context.session.contextId);
      if (!source.path) throw new Error("Session workspace context has no source path.");
      const repository = await preflightGitHubWorkspaceRepository({
        workspacePath: source.path,
        repositoryIdentity: source.repo?.remote,
        gitPath,
        githubCliPath,
        gitEnvironment,
        signal: context.signal,
      });
      const host = remoteHost(context.operation.targetHostId);
      const targetPath = await targetPathFor(context);
      const url = `${hostDaemonAddress(host)}/api/session-relocations/${encodeURIComponent(context.operation.id)}/workspace/preflight`;
      const request: WorkspaceTransferPreflightRequest = {
        sourceHostId: localHostId,
        targetHostId: host.id,
        targetPath,
        repositoryIdentity: repository.identity,
      };
      const response = await remoteRequest<WorkspaceTransferPreflightResponse>(context, host, url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: context.signal,
      });
      if (
        !response.ready ||
        response.targetPath !== targetPath ||
        response.repositoryIdentity !== repository.identity
      ) {
        throw new Error("Workspace target returned a mismatched GitHub preflight receipt.");
      }
    },
    transfer: async (context) => {
      const source = await resolveSourceContext(context.session.contextId);
      const capsule: CapturedWorkspaceCapsule = await captureWorkspaceCapsule({
        operationId: context.operation.id,
        workspacePath: source.path,
        repositoryIdentity: source.repo?.remote,
        contentStore,
        temporaryRoot,
        gitPath,
        gitEnvironment,
        signal: context.signal,
        limits,
      });
      const host = remoteHost(context.operation.targetHostId);
      const targetPath = await targetPathFor(context);
      const grant = service.grantTransfer({
        operationId: context.operation.id,
        targetHostId: host.id,
        blobPlan: capsule.blobPlan,
      });
      try {
        const url = `${hostDaemonAddress(host)}/api/session-relocations/${encodeURIComponent(context.operation.id)}/workspace/prepare`;
        const request: PrepareWorkspaceTransferRequest = {
          sourceHostId: localHostId,
          sourceBaseUrl: localSourceBaseUrl(),
          targetHostId: host.id,
          targetPath,
          capsuleRef: capsule.ref,
          manifestSha256: capsule.manifestSha256,
          manifestSizeBytes: capsule.manifestSizeBytes,
          blobPlan: capsule.blobPlan,
          correlationId: grant.correlationId,
        };
        const prepared = await remoteRequest<WorkspaceTransferPrepared>(context, host, url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal: context.signal,
        });
        if (prepared.workspaceTransferRef !== capsule.ref || prepared.targetPath !== targetPath) {
          throw new Error("Workspace target returned a mismatched transfer receipt.");
        }
        return { workspaceTransferRef: capsule.ref };
      } finally {
        grant.release();
      }
    },
    activateTarget: async (context) => {
      await remoteAction<WorkspaceTransferPrepared>(context, "activate", "POST");
    },
    rollbackTarget: async (context) => {
      await remoteAction<{ cleaned: boolean }>(context, "cleanup", "DELETE");
    },
  };
}

async function stageWorkspace({
  operationId,
  sourceHostId,
  capsuleRef,
  manifestSha256,
  manifest,
  targetPath,
  contentStore,
  stagingRoot,
  workspaceRoots,
  gitPath,
  githubCliPath,
  gitEnvironment,
  signal,
}: {
  operationId: string;
  sourceHostId: string;
  capsuleRef: string;
  manifestSha256: string;
  manifest: WorkspaceCapsuleManifest;
  targetPath: string;
  contentStore: ContentStore;
  stagingRoot: string;
  workspaceRoots: string[];
  gitPath: string;
  githubCliPath: string;
  gitEnvironment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<WorkspaceTransferPrepared> {
  const record: WorkspaceStageMarker = {
    version: 1,
    operationId,
    sourceHostId,
    capsuleRef,
    manifestSha256,
    targetPath,
  };
  const targetMarker = await readMarker(targetPath);
  if (targetMarker) {
    assertSameMarker(targetMarker, record);
    return {
      ...preparedFromMarker(record),
      stagedPath: stagePathFor(targetPath, operationId),
      activated: true,
    };
  }
  if (await pathExists(targetPath)) {
    throw new Error("Workspace relocation target path is already occupied.");
  }
  const stagedPath = stagePathFor(targetPath, operationId);
  const existingMarker = await readMarker(stagedPath);
  if (existingMarker) {
    assertSameMarker(existingMarker, record);
    await verifyStagedWorkspace(
      stagedPath,
      record,
      contentStore,
      gitPath,
      manifest,
      gitEnvironment,
    );
    await persistOperationRecord(stagingRoot, record);
    return { ...preparedFromMarker(record), stagedPath, activated: false };
  }
  await removePrivateStage(stagedPath);
  await assertNoSymlinkComponents(dirname(targetPath), workspaceRoots);
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(dirname(targetPath), workspaceRoots);
  try {
    const targetCloneUrl = await cloneGitHubBaseline(
      gitPath,
      dirname(targetPath),
      stagedPath,
      manifest.repository.identity,
      githubCliPath,
      gitEnvironment,
      signal,
    );
    const importedHeadRef = "refs/agent-canvas/relocated-head";
    await runGit(
      gitPath,
      stagedPath,
      [
        "fetch",
        "--force",
        "--no-tags",
        "--update-head-ok",
        contentStore.blobPath(manifest.bundle.sha256),
        "+refs/*:refs/*",
        `+HEAD:${importedHeadRef}`,
      ],
      { signal, env: gitEnvironment },
    );
    if (manifest.repository.headRef) {
      await runGit(
        gitPath,
        stagedPath,
        ["update-ref", manifest.repository.headRef, manifest.repository.head],
        { signal, env: gitEnvironment },
      );
      await runGit(gitPath, stagedPath, ["symbolic-ref", "HEAD", manifest.repository.headRef], {
        signal,
        env: gitEnvironment,
      });
    } else {
      await runGit(
        gitPath,
        stagedPath,
        ["update-ref", "--no-deref", "HEAD", manifest.repository.head],
        { signal, env: gitEnvironment },
      );
    }
    await runGitOptional(gitPath, stagedPath, ["update-ref", "-d", importedHeadRef], {
      signal,
      env: gitEnvironment,
    });
    await runGit(gitPath, stagedPath, ["remote", "set-url", "origin", targetCloneUrl], {
      signal,
      env: gitEnvironment,
    });
    const clonedOrigin = (
      await runGit(gitPath, stagedPath, ["config", "--get", "remote.origin.url"], {
        signal,
        env: gitEnvironment,
      })
    ).stdout
      .toString()
      .trim();
    if (githubRepositoryIdentity(clonedOrigin) !== manifest.repository.identity) {
      throw new Error("Workspace target GitHub origin does not match the signed manifest.");
    }

    const indexPath = join(stagedPath, ".git", "agent-canvas-index");
    const indexEnvironment = { ...gitEnvironment, GIT_INDEX_FILE: indexPath };
    await runGit(gitPath, stagedPath, ["read-tree", "--empty"], { signal, env: indexEnvironment });
    const uniqueIndexBlobs = new Map<
      string,
      { sha256: string; gitObjectId: string; path: string }
    >();
    for (const entry of manifest.index) {
      const existing = uniqueIndexBlobs.get(entry.sha256);
      if (existing && existing.gitObjectId !== entry.gitObjectId) {
        throw new Error(`Workspace Git object identity conflicts for ${entry.path}`);
      }
      uniqueIndexBlobs.set(entry.sha256, entry);
    }
    const indexBlobs = [...uniqueIndexBlobs.values()];
    for (let offset = 0; offset < indexBlobs.length; offset += 256) {
      const batch = indexBlobs.slice(offset, offset + 256);
      const result = await runGit(
        gitPath,
        stagedPath,
        ["hash-object", "-w", ...batch.map((entry) => contentStore.blobPath(entry.sha256))],
        { signal, env: gitEnvironment },
      );
      const objectIds = result.stdout.toString().trim().split(/\r?\n/u).filter(Boolean);
      if (objectIds.length !== batch.length) {
        throw new Error("Workspace Git object batch returned an unexpected result count.");
      }
      for (const [index, objectId] of objectIds.entries()) {
        if (objectId !== batch[index]!.gitObjectId) {
          throw new Error(`Workspace Git object digest mismatch: ${batch[index]!.path}`);
        }
      }
    }
    const indexInfo = Buffer.from(
      manifest.index.map((entry) => `${entry.mode} ${entry.gitObjectId}\t${entry.path}\0`).join(""),
    );
    await runGitWithInput(gitPath, stagedPath, ["update-index", "-z", "--index-info"], indexInfo, {
      signal,
      env: indexEnvironment,
    });
    await rename(indexPath, join(stagedPath, ".git", "index"));
    for (const entry of manifest.worktree) {
      const safePath = validateWorkspaceRelativePath(entry.path);
      const destination = join(stagedPath, safePath);
      assertInside(stagedPath, destination, "Workspace materialization path escaped staging.");
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(contentStore.blobPath(entry.sha256), destination, constants.COPYFILE_EXCL);
      await chmod(destination, entry.mode === "100755" ? 0o700 : 0o600);
    }
    await writeMarker(stagedPath, record);
    await verifyStagedWorkspace(
      stagedPath,
      record,
      contentStore,
      gitPath,
      manifest,
      gitEnvironment,
    );
    await persistOperationRecord(stagingRoot, record);
  } catch (error) {
    await removePrivateStage(stagedPath);
    throw error;
  }
  return { ...preparedFromMarker(record), stagedPath, activated: false };
}

async function verifyStagedWorkspace(
  stagedPath: string,
  marker: WorkspaceStageMarker,
  contentStore: ContentStore,
  gitPath: string,
  suppliedManifest?: WorkspaceCapsuleManifest,
  gitEnvironment?: NodeJS.ProcessEnv,
) {
  const storedMarker = await readMarker(stagedPath);
  if (!storedMarker) throw new Error("Workspace staging marker is missing.");
  assertSameMarker(storedMarker, marker);
  const manifest =
    suppliedManifest ??
    parseWorkspaceCapsuleManifest(
      await readFile(contentStore.blobPath(marker.manifestSha256)),
      marker.manifestSha256,
    );
  const head = (
    await runGit(gitPath, stagedPath, ["rev-parse", "--verify", "HEAD"], {
      env: gitEnvironment,
    })
  ).stdout
    .toString()
    .trim();
  if (head !== manifest.repository.head)
    throw new Error("Staged workspace HEAD verification failed.");
  const rawIndex = Buffer.from(
    (
      await runGit(gitPath, stagedPath, ["ls-files", "--stage", "-z"], {
        encoding: "buffer",
        env: gitEnvironment,
      })
    ).stdout,
  );
  const actualIndex = parseIndex(rawIndex);
  const expectedIndex = manifest.index.map(({ path, mode, gitObjectId }) => ({
    mode,
    gitObjectId,
    path,
  }));
  if (JSON.stringify(actualIndex) !== JSON.stringify(expectedIndex)) {
    throw new Error("Staged workspace index verification failed.");
  }
  const origin = (
    await runGit(gitPath, stagedPath, ["config", "--get", "remote.origin.url"], {
      env: gitEnvironment,
    })
  ).stdout
    .toString()
    .trim();
  if (githubRepositoryIdentity(origin) !== manifest.repository.identity) {
    throw new Error("Staged workspace GitHub origin verification failed.");
  }
  for (const entry of manifest.worktree) {
    const candidate = join(stagedPath, entry.path);
    assertInside(stagedPath, candidate, "Workspace verification path escaped staging.");
    const metadata = await lstat(candidate);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== entry.sizeBytes) {
      throw new Error(`Staged workspace file verification failed: ${entry.path}`);
    }
    if ((await hashFile(candidate)) !== entry.sha256) {
      throw new Error(`Staged workspace file digest mismatch: ${entry.path}`);
    }
  }
}

export async function receiveBlob({
  sourceBaseUrl,
  operationId,
  correlationId,
  expected,
  contentStore,
  signedRequestHeaders,
  partialPath,
  maxTransferAttempts,
  signal,
}: {
  sourceBaseUrl: string;
  operationId: string;
  correlationId: string;
  expected: WorkspaceCapsuleBlob;
  contentStore: ContentStore;
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  partialPath: string;
  maxTransferAttempts: number;
  signal?: AbortSignal;
}) {
  await mkdir(dirname(partialPath), { recursive: true, mode: 0o700 });
  const partial = await openNoFollowAppend(partialPath);
  let lastError: unknown;
  try {
    for (let attempt = 1; attempt <= maxTransferAttempts; attempt += 1) {
      try {
        let offset = (await partial.stat()).size;
        if (offset > expected.sizeBytes) {
          await partial.truncate(0);
          offset = 0;
        }
        if (offset < expected.sizeBytes) {
          const target = new URL(`/api/content/blobs/${expected.sha256}`, sourceBaseUrl);
          target.searchParams.set("workspaceRelocationId", operationId);
          target.searchParams.set("correlationId", correlationId);
          const targetUrl = target.toString();
          const headers = new Headers();
          if (offset > 0) headers.set("range", `bytes=${offset}-`);
          const response = await fetch(targetUrl, {
            method: "GET",
            headers: signedRequestHeaders(targetUrl, { method: "GET", headers }),
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])
              : AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
          });
          const remaining = expected.sizeBytes - offset;
          if (response.status !== (offset > 0 ? 206 : 200) || !response.body)
            throw transferError("response_status");
          if (Number(response.headers.get("content-length")) !== remaining)
            throw transferError("response_size");
          if (response.headers.get("etag") !== `"sha256:${expected.sha256}"`)
            throw transferError("response_etag");
          if (
            offset > 0 &&
            response.headers.get("content-range") !==
              `bytes ${offset}-${expected.sizeBytes - 1}/${expected.sizeBytes}`
          ) {
            throw transferError("response_range");
          }
          await pipeline(
            Readable.from(response.body as AsyncIterable<Uint8Array>),
            exactByteCount(remaining),
            openedFileWriter(partial, offset),
          );
        }
        await contentStore.putStreamWithOutcome({
          stream: Readable.from(readOpenedFile(partial, expected.sizeBytes)),
          mediaType: "application/octet-stream",
          expectedSha256: expected.sha256,
          expectedSizeBytes: expected.sizeBytes,
          replicaKind: "host",
          writeStorageClass: "cache",
          writeEvictable: true,
        });
        await removePartialIfIdentical(partialPath, partial);
        return;
      } catch (error) {
        lastError = error;
        if (isIntegrityError(error)) await partial.truncate(0);
      }
    }
  } finally {
    await partial.close();
  }
  throw lastError;
}

function validateBlobPlan(blobPlan: WorkspaceCapsuleBlob[], limits: WorkspaceCapsuleLimits) {
  if (
    !Array.isArray(blobPlan) ||
    blobPlan.length < 1 ||
    blobPlan.length > limits.maxFiles * 2 + 2
  ) {
    throw new Error("Workspace transfer blob plan is invalid.");
  }
  const plan = new Map<string, WorkspaceCapsuleBlob>();
  let total = 0;
  for (const entry of blobPlan) {
    if (
      !entry ||
      !SHA256_PATTERN.test(entry.sha256) ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      entry.sizeBytes > limits.maxFileBytes ||
      plan.has(entry.sha256)
    ) {
      throw new Error("Workspace transfer blob plan is invalid.");
    }
    total += entry.sizeBytes;
    if (!Number.isSafeInteger(total) || total > limits.maxTotalBytes + limits.maxManifestBytes) {
      throw new Error("Workspace transfer blob plan exceeds its byte limit.");
    }
    plan.set(entry.sha256, entry);
  }
  return plan;
}

function assertExactPlan(
  actual: Map<string, WorkspaceCapsuleBlob>,
  manifest: WorkspaceCapsuleManifest,
  manifestSha256: string,
  manifestSizeBytes: number,
) {
  const expected = new Map(
    [
      ...workspaceCapsuleBlobPlan(manifest),
      { sha256: manifestSha256, sizeBytes: manifestSizeBytes },
    ].map((blob) => [blob.sha256, blob] as const),
  );
  if (
    actual.size !== expected.size ||
    [...expected].some(([sha256, blob]) => actual.get(sha256)?.sizeBytes !== blob.sizeBytes)
  ) {
    throw new Error("Workspace transfer blob plan does not exactly match the manifest.");
  }
}

function validateTargetPath(value: string) {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw new Error("Workspace relocation target path must be absolute.");
  }
  const normalized = normalize(value);
  if (
    normalized === resolve(sep) ||
    basename(normalized) === "." ||
    basename(normalized) === ".."
  ) {
    throw new Error("Workspace relocation target path is unsafe.");
  }
  return normalized;
}

function stagePathFor(targetPath: string, operationId: string) {
  assertOperationId(operationId);
  return join(
    dirname(targetPath),
    `.${basename(targetPath)}.agent-canvas-relocation-${operationId}`,
  );
}

function markerPath(root: string) {
  return join(root, ".git", "agent-canvas-relocation.json");
}

async function writeMarker(root: string, marker: WorkspaceStageMarker) {
  await writeFile(markerPath(root), JSON.stringify(marker), { mode: 0o600, flag: "wx" });
}

async function readMarker(root: string): Promise<WorkspaceStageMarker | undefined> {
  try {
    const metadata = await lstat(root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("Workspace stage is not a private directory.");
    const value = JSON.parse(await readFile(markerPath(root), "utf8")) as WorkspaceStageMarker;
    validateMarker(value);
    return value;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function validateMarker(value: WorkspaceStageMarker) {
  if (
    !value ||
    value.version !== 1 ||
    !SAFE_OPERATION_PATTERN.test(value.operationId) ||
    typeof value.sourceHostId !== "string" ||
    !value.sourceHostId ||
    value.capsuleRef !== `workspace-capsule-v1:${value.manifestSha256}` ||
    !SHA256_PATTERN.test(value.manifestSha256) ||
    validateTargetPath(value.targetPath) !== value.targetPath
  ) {
    throw new Error("Workspace relocation staging marker is invalid.");
  }
}

function assertSameMarker(actual: WorkspaceStageMarker, expected: WorkspaceStageMarker) {
  validateMarker(actual);
  if (
    actual.operationId !== expected.operationId ||
    actual.sourceHostId !== expected.sourceHostId ||
    actual.capsuleRef !== expected.capsuleRef ||
    actual.manifestSha256 !== expected.manifestSha256 ||
    actual.targetPath !== expected.targetPath
  ) {
    throw new Error("Workspace relocation operation conflicts with existing staged state.");
  }
}

function preparedFromMarker(marker: WorkspaceStageMarker) {
  return { workspaceTransferRef: marker.capsuleRef, targetPath: marker.targetPath };
}

function operationRecordPath(stagingRoot: string, operationId: string) {
  return join(stagingRoot, "operations", `${operationId}.json`);
}

async function persistOperationRecord(stagingRoot: string, marker: WorkspaceStageMarker) {
  await mkdir(join(stagingRoot, "operations"), { recursive: true, mode: 0o700 });
  const path = operationRecordPath(stagingRoot, marker.operationId);
  try {
    await writeFile(path, JSON.stringify(marker), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const existing = JSON.parse(await readFile(path, "utf8")) as WorkspaceStageMarker;
    assertSameMarker(existing, marker);
  }
}

async function findOperationRecord(stagingRoot: string, operationId: string) {
  try {
    const marker = JSON.parse(
      await readFile(operationRecordPath(stagingRoot, operationId), "utf8"),
    ) as WorkspaceStageMarker;
    validateMarker(marker);
    return marker;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function removePrivateStage(path: string) {
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error("Refusing to clean an unsafe workspace staging path.");
    }
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

function partialBlobPath(stagingRoot: string, sha256: string) {
  return join(stagingRoot, "downloads", sha256.slice(0, 2), sha256.slice(2, 4), `${sha256}.part`);
}

async function openNoFollowAppend(path: string) {
  try {
    return await open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) {
      await handle.close();
      throw new Error("Workspace transfer partial is unsafe.", { cause: error });
    }
    return handle;
  }
}

function exactByteCount(expected: number) {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      callback(received > expected ? transferError("response_body_oversized") : undefined, chunk);
    },
    flush(callback) {
      callback(received === expected ? undefined : transferError("response_body_truncated"));
    },
  });
}

function openedFileWriter(handle: Awaited<ReturnType<typeof open>>, start: number) {
  let position = start;
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void handle.write(chunk, 0, chunk.byteLength, position).then(({ bytesWritten }) => {
        if (bytesWritten !== chunk.byteLength) callback(transferError("partial_write"));
        else {
          position += bytesWritten;
          callback();
        }
      }, callback);
    },
  });
}

async function* readOpenedFile(handle: Awaited<ReturnType<typeof open>>, sizeBytes: number) {
  let position = 0;
  while (position < sizeBytes) {
    const bytes = Buffer.alloc(Math.min(64 * 1024, sizeBytes - position));
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, position);
    if (!bytesRead) throw transferError("partial_read");
    position += bytesRead;
    yield bytes.subarray(0, bytesRead);
  }
}

async function removePartialIfIdentical(path: string, handle: Awaited<ReturnType<typeof open>>) {
  const [opened, current] = await Promise.all([handle.stat(), lstat(path)]);
  if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
    throw new Error("Workspace transfer partial changed before cleanup.");
  }
  await rm(path);
}

function transferError(code: string) {
  return Object.assign(new Error(`Workspace blob transfer failed: ${code}`), { code });
}

function isIntegrityError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /hash mismatch|digest mismatch|received_size|response_body_oversized/iu.test(message);
}

async function withBlobLock<T>(
  sha256: string,
  locks: Map<string, Promise<void>>,
  work: () => Promise<T>,
) {
  const previous = locks.get(sha256) ?? Promise.resolve();
  const current = previous.then(work, work);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  locks.set(sha256, settled);
  return current.finally(() => {
    if (locks.get(sha256) === settled) locks.delete(sha256);
  });
}

function registeredSourceBaseUrl(sourceHostId: string, listHosts: () => HostRecord[]) {
  const host = listHosts().find((candidate) => candidate.id === sourceHostId);
  if (!host) throw new Error(`Unknown workspace source host: ${sourceHostId}`);
  return safeDaemonUrl(hostDaemonAddress(host)).origin;
}

function safeDaemonUrl(value: string) {
  const url = new URL(value);
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Workspace daemon URL is invalid.");
  }
  return url;
}

function parseIndex(bytes: Buffer) {
  if (bytes.byteLength === 0) return [];
  if (bytes.at(-1) !== 0) throw new Error("Staged workspace index output is invalid.");
  return new TextDecoder("utf-8", { fatal: true })
    .decode(bytes)
    .slice(0, -1)
    .split("\0")
    .map((entry) => {
      const match = /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/u.exec(entry);
      if (!match) throw new Error("Staged workspace index contains an unsupported entry.");
      return { mode: match[1], gitObjectId: match[2], path: match[3] };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}

async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function assertInside(root: string, candidate: string, message: string) {
  const rel = relative(root, candidate);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) return;
  throw new Error(message);
}

function assertOperationId(value: string) {
  if (!SAFE_OPERATION_PATTERN.test(value))
    throw new Error("Workspace relocation operation id is invalid.");
}

function isNotFound(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function isAlreadyExists(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}

function retryableWorkspaceRemoteError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = Number(message.match(/^(\d{3})\b/u)?.[1]);
  return (
    !Number.isFinite(status) || status === 408 || status === 425 || status === 429 || status >= 500
  );
}

function abortableWorkspaceDelay(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Relocation aborted."));
  return new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      resolvePromise();
    };
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Relocation aborted."));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function pathExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function assertNoSymlinkComponents(path: string, workspaceRoots: string[]) {
  const absolute = resolve(path);
  const root = workspaceRoots
    .map((candidate) => resolve(candidate))
    .filter((candidate) => absolute === candidate || absolute.startsWith(`${candidate}${sep}`))
    .sort((left, right) => right.length - left.length)[0];
  if (!root) throw new Error("Workspace relocation target is outside its approved roots.");
  const parts = relative(root, absolute).split(sep).filter(Boolean);
  let current = await realpath(root);
  for (const part of parts) {
    current = join(current, part);
    try {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink()) {
        throw new Error(`Workspace relocation path contains a symlink: ${current}`);
      }
      if (!metadata.isDirectory()) {
        throw new Error(`Workspace relocation path contains a non-directory: ${current}`);
      }
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
  }
}

function githubCloneUrls(identity: string) {
  const canonical = githubRepositoryIdentity(identity);
  const parsed = new URL(canonical);
  return [canonical, `ssh://git@github.com${parsed.pathname}`];
}

function githubRepositorySlug(identity: string) {
  return new URL(githubRepositoryIdentity(identity)).pathname.replace(/^\/+|\.git$/gu, "");
}

type GitHubCliCredential = {
  env: NodeJS.ProcessEnv;
  login?: string;
};

async function githubCliCredentials(
  githubCliPath: string,
  cwd: string,
  baseEnvironment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<GitHubCliCredential[]> {
  const credentials: GitHubCliCredential[] = [{ env: baseEnvironment }];
  try {
    const status = await runGit(
      githubCliPath,
      cwd,
      ["auth", "status", "--hostname", "github.com", "--json", "hosts"],
      { signal, env: baseEnvironment },
    );
    const parsed = JSON.parse(status.stdout.toString()) as {
      hosts?: Record<string, Array<{ login?: unknown; state?: unknown }>>;
    };
    const logins = (parsed.hosts?.["github.com"] ?? []).flatMap((account) =>
      account.state === "success" &&
      typeof account.login === "string" &&
      /^[a-zA-Z0-9-]+$/u.test(account.login)
        ? [account.login]
        : [],
    );
    for (const login of new Set(logins)) {
      const token = (
        await runGit(
          githubCliPath,
          cwd,
          ["auth", "token", "--hostname", "github.com", "--user", login],
          { signal, env: baseEnvironment },
        )
      ).stdout
        .toString()
        .trim();
      if (token) credentials.push({ login, env: { ...baseEnvironment, GH_TOKEN: token } });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return credentials;
}

function githubCredentialHelper(githubCliPath: string, login?: string) {
  const command = shellQuote(githubCliPath);
  if (!login) return `!${command} auth git-credential`;
  return `!f() { test "$1" = get || exit 0; echo username=${login}; echo password=$(${command} auth token --hostname github.com --user ${login}); }; f`;
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function reachableGitHubCloneUrl(
  gitPath: string,
  cwd: string,
  identity: string,
  githubCliPath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  let lastError: unknown;
  for (const cloneUrl of githubCloneUrls(identity)) {
    try {
      const advertised = await runGit(
        gitPath,
        cwd,
        ["ls-remote", "--exit-code", cloneUrl, "HEAD"],
        { signal, env },
      );
      if (advertised.stdout.toString().trim()) return cloneUrl;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  for (const credential of await githubCliCredentials(githubCliPath, cwd, env, signal)) {
    try {
      const viewed = await runGit(
        githubCliPath,
        cwd,
        ["repo", "view", githubRepositorySlug(identity), "--json", "nameWithOwner"],
        { signal, env: credential.env },
      );
      if (viewed.stdout.toString().trim()) return githubRepositoryIdentity(identity);
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  throw new Error(
    "Target cannot read the GitHub repository with target-local Git or GitHub CLI credentials.",
    { cause: lastError },
  );
}

async function cloneGitHubBaseline(
  gitPath: string,
  cwd: string,
  stagedPath: string,
  identity: string,
  githubCliPath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  let lastError: unknown;
  for (const cloneUrl of githubCloneUrls(identity)) {
    try {
      await runGit(gitPath, cwd, ["clone", "--no-checkout", "--no-local", cloneUrl, stagedPath], {
        signal,
        env,
      });
      return cloneUrl;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      await removePrivateStage(stagedPath);
    }
  }
  for (const credential of await githubCliCredentials(githubCliPath, cwd, env, signal)) {
    try {
      await runGit(
        githubCliPath,
        cwd,
        [
          "repo",
          "clone",
          githubRepositorySlug(identity),
          stagedPath,
          "--",
          "--no-checkout",
          "--no-local",
        ],
        { signal, env: credential.env },
      );
      await runGit(
        gitPath,
        stagedPath,
        ["config", "--local", "--replace-all", "credential.https://github.com.helper", ""],
        { signal, env },
      );
      await runGit(
        gitPath,
        stagedPath,
        [
          "config",
          "--local",
          "--add",
          "credential.https://github.com.helper",
          githubCredentialHelper(githubCliPath, credential.login),
        ],
        { signal, env },
      );
      return githubRepositoryIdentity(identity);
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      await removePrivateStage(stagedPath);
    }
  }
  throw new Error(
    "Target could not clone the GitHub repository with target-local Git or GitHub CLI credentials.",
    { cause: lastError },
  );
}

async function runGitOptional(
  gitPath: string,
  cwd: string,
  args: string[],
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
) {
  try {
    await runGit(gitPath, cwd, args, options);
  } catch {
    return;
  }
}

async function runGit(
  gitPath: string,
  cwd: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    encoding?: BufferEncoding | "buffer";
  } = {},
) {
  return execFileAsync(gitPath, args, {
    cwd,
    signal: options.signal,
    env: options.env,
    maxBuffer: 64 * 1024 * 1024,
    encoding: options.encoding ?? "utf8",
    windowsHide: true,
  });
}

function runGitWithInput(
  gitPath: string,
  cwd: string,
  args: string[],
  input: Uint8Array,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
) {
  return new Promise<{ stdout: Buffer; stderr: Buffer }>((resolvePromise, rejectPromise) => {
    const child = spawn(gitPath, args, {
      cwd,
      signal: options.signal,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const reject = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    };
    child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      const output = Buffer.concat(stdout);
      const errorOutput = Buffer.concat(stderr);
      if (code === 0) {
        resolvePromise({ stdout: output, stderr: errorOutput });
        return;
      }
      rejectPromise(
        new Error(
          `Command failed: ${gitPath} ${args.join(" ")} (${signal ?? `exit ${code ?? "unknown"}`})\n${errorOutput.toString().trim()}`,
        ),
      );
    });
    child.stdin.end(input);
  });
}

function nonInteractiveGitEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
  };
  return {
    ...merged,
    GIT_SSH_COMMAND: merged.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o ConnectTimeout=10",
  };
}
