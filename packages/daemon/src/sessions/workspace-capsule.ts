import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { withVerifiedRegularFile, type createContentStore } from "../external-data/content-store";

const execFileAsync = promisify(execFile);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SAFE_OPERATION_PATTERN = /^[a-zA-Z0-9._-]{1,200}$/u;

export const WORKSPACE_CAPSULE_VERSION = 1 as const;

export type WorkspaceCapsuleLimits = {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxManifestBytes: number;
};

export const DEFAULT_WORKSPACE_CAPSULE_LIMITS: WorkspaceCapsuleLimits = {
  maxFiles: 50_000,
  maxFileBytes: 512 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  maxManifestBytes: 16 * 1024 * 1024,
};

export type WorkspaceCapsuleBlob = {
  sha256: string;
  sizeBytes: number;
};

export type WorkspaceCapsuleIndexEntry = WorkspaceCapsuleBlob & {
  path: string;
  mode: "100644" | "100755";
  gitObjectId: string;
};

export type WorkspaceCapsuleWorktreeEntry = WorkspaceCapsuleBlob & {
  path: string;
  mode: "100644" | "100755";
};

export type WorkspaceCapsuleManifest = {
  version: typeof WORKSPACE_CAPSULE_VERSION;
  repository: {
    identity: string;
    head: string;
    headRef?: string;
  };
  bundle: WorkspaceCapsuleBlob;
  index: WorkspaceCapsuleIndexEntry[];
  worktree: WorkspaceCapsuleWorktreeEntry[];
};

export type CapturedWorkspaceCapsule = {
  ref: string;
  manifest: WorkspaceCapsuleManifest;
  manifestSha256: string;
  manifestSizeBytes: number;
  blobPlan: WorkspaceCapsuleBlob[];
};

type ContentStore = ReturnType<typeof createContentStore>;

export type GitHubWorkspaceRepository = {
  root: string;
  identity: string;
  head: string;
  headRef?: string;
};

export async function captureWorkspaceCapsule({
  operationId,
  workspacePath,
  repositoryIdentity,
  contentStore,
  temporaryRoot,
  gitPath = "git",
  gitEnvironment,
  signal,
  limits = DEFAULT_WORKSPACE_CAPSULE_LIMITS,
}: {
  operationId: string;
  workspacePath: string;
  repositoryIdentity?: string;
  contentStore: ContentStore;
  temporaryRoot: string;
  gitPath?: string;
  gitEnvironment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  limits?: WorkspaceCapsuleLimits;
}): Promise<CapturedWorkspaceCapsule> {
  assertOperationId(operationId);
  assertLimits(limits);
  const repository = await inspectGitHubWorkspaceRepository({
    workspacePath,
    repositoryIdentity,
    gitPath,
    gitEnvironment,
    signal,
  });
  const resolvedRoot = repository.root;
  const { identity, head, headRef } = repository;

  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(temporaryRoot, `${operationId}-`));
  try {
    const bundlePath = join(scratch, "repository.bundle");
    await runGit(gitPath, resolvedRoot, ["bundle", "create", bundlePath, "--all", "HEAD"], {
      signal,
      env: gitEnvironment,
      maxBuffer: 16 * 1024 * 1024,
    });
    const bundle = await contentStore.putFile(bundlePath, "application/x-git-bundle");
    assertBlobWithinLimits(bundle, limits);

    const indexOutput = await runGitBuffer(
      gitPath,
      resolvedRoot,
      ["ls-files", "--stage", "-z"],
      signal,
      limits.maxManifestBytes,
      gitEnvironment,
    );
    const indexRecords = parseNulRecords(indexOutput, "Git index");
    if (indexRecords.length > limits.maxFiles)
      throw new Error("Workspace capsule file count exceeds its limit.");

    const index: WorkspaceCapsuleIndexEntry[] = [];
    const indexBlobs = new Map<string, WorkspaceCapsuleBlob>();
    const indexedPaths = new Set<string>();
    for (const record of indexRecords) {
      const match = /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/u.exec(record);
      if (!match) {
        throw new Error("Workspace capsule supports only regular, stage-zero Git index entries.");
      }
      const [, mode, gitObjectId, path] = match;
      const safePath = validateWorkspaceRelativePath(path);
      assertNotSensitivePath(safePath, true);
      if (indexedPaths.has(safePath)) throw new Error(`Duplicate Git index path: ${safePath}`);
      indexedPaths.add(safePath);
      let blob = indexBlobs.get(gitObjectId);
      if (!blob) {
        const bytes = await runGitBuffer(
          gitPath,
          resolvedRoot,
          ["cat-file", "blob", gitObjectId],
          signal,
          limits.maxFileBytes,
          gitEnvironment,
        );
        if (bytes.byteLength > limits.maxFileBytes)
          throw new Error("Workspace capsule file exceeds its limit.");
        const installed = await contentStore.putBytes(bytes, "application/octet-stream");
        blob = { sha256: installed.sha256, sizeBytes: installed.sizeBytes };
        indexBlobs.set(gitObjectId, blob);
      }
      index.push({ path: safePath, mode: mode as "100644" | "100755", gitObjectId, ...blob });
    }

    const worktreeOutput = await runGitBuffer(
      gitPath,
      resolvedRoot,
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      signal,
      limits.maxManifestBytes,
      gitEnvironment,
    );
    const worktreePaths = parseNulRecords(worktreeOutput, "Git worktree");
    if (worktreePaths.length > limits.maxFiles) {
      throw new Error("Workspace capsule file count exceeds its limit.");
    }
    const worktree: WorkspaceCapsuleWorktreeEntry[] = [];
    const seenWorktree = new Set<string>();
    for (const path of worktreePaths) {
      const safePath = validateWorkspaceRelativePath(path);
      assertNotSensitivePath(safePath, indexedPaths.has(safePath));
      if (seenWorktree.has(safePath)) continue;
      seenWorktree.add(safePath);
      const sourcePath = join(resolvedRoot, safePath);
      let opened: Awaited<ReturnType<typeof open>> | undefined;
      try {
        opened = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if (isNotFound(error)) continue; // a tracked worktree deletion
        throw error;
      }
      try {
        const before = await opened.stat();
        if (!before.isFile()) throw new Error(`Workspace entry is not a regular file: ${safePath}`);
        if (before.size > limits.maxFileBytes)
          throw new Error(`Workspace file exceeds its limit: ${safePath}`);
      } finally {
        await opened.close();
      }
      const captured = await withVerifiedRegularFile({
        sourcePath,
        assertResolvedPathApproved: (resolvedPath) =>
          assertInside(
            resolvedRoot,
            resolvedPath,
            `Workspace entry escapes repository: ${safePath}`,
          ),
        work: async (source, metadata) => {
          const installed = await contentStore.putOpenedFileWithOutcome(
            source,
            "application/octet-stream",
          );
          return {
            path: safePath,
            mode: (metadata.mode & 0o111 ? "100755" : "100644") as "100644" | "100755",
            sha256: installed.blob.sha256,
            sizeBytes: installed.blob.sizeBytes,
          };
        },
      });
      worktree.push(captured.result);
    }

    index.sort(comparePaths);
    worktree.sort(comparePaths);
    const manifest: WorkspaceCapsuleManifest = {
      version: WORKSPACE_CAPSULE_VERSION,
      repository: { identity, head, ...(headRef ? { headRef } : {}) },
      bundle: { sha256: bundle.sha256, sizeBytes: bundle.sizeBytes },
      index,
      worktree,
    };
    validateWorkspaceCapsuleManifest(manifest, limits);
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    if (manifestBytes.byteLength > limits.maxManifestBytes) {
      throw new Error("Workspace capsule manifest exceeds its limit.");
    }
    const storedManifest = await contentStore.putBytes(
      manifestBytes,
      "application/vnd.agent-canvas.workspace-capsule+json",
    );
    const blobPlan = uniqueBlobPlan(manifest, storedManifest);
    return {
      ref: `workspace-capsule-v1:${storedManifest.sha256}`,
      manifest,
      manifestSha256: storedManifest.sha256,
      manifestSizeBytes: storedManifest.sizeBytes,
      blobPlan,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Resolve and validate the repository identity used by relocation. Relocation
 * is intentionally GitHub-only for now: the source must have a real `origin`,
 * and that origin must have locally fetched or pushed history related to HEAD.
 */
export async function inspectGitHubWorkspaceRepository({
  workspacePath,
  repositoryIdentity,
  gitPath = "git",
  gitEnvironment,
  signal,
}: {
  workspacePath: string;
  repositoryIdentity?: string;
  gitPath?: string;
  gitEnvironment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<GitHubWorkspaceRepository> {
  const requestedRoot = await realpath(workspacePath);
  const repositoryRoot = await runGitText(
    gitPath,
    requestedRoot,
    ["rev-parse", "--show-toplevel"],
    signal,
    gitEnvironment,
  );
  const resolvedRoot = await realpath(repositoryRoot);
  if (resolvedRoot === resolve(homedir()) || resolvedRoot === resolve(sep)) {
    throw new Error("Workspace capsule capture refuses a home or filesystem root.");
  }
  assertInside(resolvedRoot, requestedRoot, "Workspace path escapes its Git repository.");

  const head = await runGitText(
    gitPath,
    resolvedRoot,
    ["rev-parse", "--verify", "HEAD"],
    signal,
    gitEnvironment,
  );
  if (!GIT_OBJECT_PATTERN.test(head)) throw new Error("Workspace Git HEAD is invalid.");
  const headRef = await runGitTextOptional(
    gitPath,
    resolvedRoot,
    ["symbolic-ref", "--quiet", "HEAD"],
    signal,
    gitEnvironment,
  );
  if (headRef && !headRef.startsWith("refs/heads/")) {
    throw new Error("Workspace HEAD symbolic ref is outside refs/heads.");
  }
  const origin = await runGitTextOptional(
    gitPath,
    resolvedRoot,
    ["config", "--get", "remote.origin.url"],
    signal,
    gitEnvironment,
  );
  if (!origin) {
    throw new Error("Workspace relocation requires a GitHub origin remote.");
  }
  const identity = githubRepositoryIdentity(origin);
  if (repositoryIdentity?.trim()) {
    const declared = githubRepositoryIdentity(repositoryIdentity);
    if (declared !== identity) {
      throw new Error("Workspace context repository does not match its GitHub origin remote.");
    }
  }
  await assertRelatedOriginHistory(gitPath, resolvedRoot, head, signal, gitEnvironment);
  return { root: resolvedRoot, identity, head, ...(headRef ? { headRef } : {}) };
}

/** Verify that the configured GitHub origin is reachable without interactive prompts. */
export async function preflightGitHubWorkspaceRepository(
  input: Parameters<typeof inspectGitHubWorkspaceRepository>[0] & { githubCliPath?: string },
): Promise<GitHubWorkspaceRepository> {
  const repository = await inspectGitHubWorkspaceRepository(input);
  const environment = nonInteractiveGitEnvironment(input.gitEnvironment);
  try {
    const advertisedHead = await runGitText(
      input.gitPath ?? "git",
      repository.root,
      ["ls-remote", "--exit-code", "origin", "HEAD"],
      input.signal,
      environment,
    );
    if (!advertisedHead) throw new Error("Workspace GitHub origin has no advertised HEAD.");
  } catch (gitError) {
    if (input.signal?.aborted) throw gitError;
    const reachable = await githubCliCanReadRepository(
      input.githubCliPath ?? "gh",
      repository.root,
      repository.identity,
      environment,
      input.signal,
    );
    if (!reachable) {
      throw new Error(
        "Workspace GitHub origin is not readable with source-local Git or GitHub CLI credentials.",
        { cause: gitError },
      );
    }
  }
  return repository;
}

async function githubCliCanReadRepository(
  githubCliPath: string,
  cwd: string,
  identity: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  try {
    const status = await runGit(
      githubCliPath,
      cwd,
      ["auth", "status", "--hostname", "github.com", "--json", "hosts"],
      { signal, maxBuffer: 4 * 1024 * 1024, env: environment },
    );
    const parsed = JSON.parse(status.stdout.toString()) as {
      hosts?: Record<string, Array<{ login?: unknown; state?: unknown }>>;
    };
    const repository = new URL(identity).pathname.replace(/^\/+|\.git$/gu, "");
    for (const account of parsed.hosts?.["github.com"] ?? []) {
      if (
        account.state !== "success" ||
        typeof account.login !== "string" ||
        !/^[a-zA-Z0-9-]+$/u.test(account.login)
      ) {
        continue;
      }
      const tokenResult = await runGit(
        githubCliPath,
        cwd,
        ["auth", "token", "--hostname", "github.com", "--user", account.login],
        { signal, maxBuffer: 4 * 1024 * 1024, env: environment },
      );
      const token = tokenResult.stdout.toString().trim();
      if (!token) continue;
      try {
        await runGit(githubCliPath, cwd, ["repo", "view", repository, "--json", "nameWithOwner"], {
          signal,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...environment, GH_PROMPT_DISABLED: "1", GH_TOKEN: token },
        });
        return true;
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return false;
}

export function parseWorkspaceCapsuleManifest(
  bytes: Uint8Array,
  expectedSha256: string,
  limits: WorkspaceCapsuleLimits = DEFAULT_WORKSPACE_CAPSULE_LIMITS,
) {
  if (!SHA256_PATTERN.test(expectedSha256))
    throw new Error("Workspace manifest digest is invalid.");
  if (bytes.byteLength > limits.maxManifestBytes)
    throw new Error("Workspace capsule manifest exceeds its limit.");
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) throw new Error("Workspace capsule manifest digest mismatch.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Workspace capsule manifest is not valid UTF-8 JSON.");
  }
  return validateWorkspaceCapsuleManifest(parsed, limits);
}

export function validateWorkspaceCapsuleManifest(
  value: unknown,
  limits: WorkspaceCapsuleLimits = DEFAULT_WORKSPACE_CAPSULE_LIMITS,
): WorkspaceCapsuleManifest {
  assertLimits(limits);
  if (!isRecord(value) || value.version !== WORKSPACE_CAPSULE_VERSION) {
    throw new Error("Unsupported workspace capsule manifest version.");
  }
  if (!isRecord(value.repository))
    throw new Error("Workspace capsule repository metadata is invalid.");
  const identity = githubRepositoryIdentity(
    requiredString(value.repository.identity, "repository identity", 4_096),
  );
  const head = requiredString(value.repository.head, "Git HEAD", 64);
  if (!GIT_OBJECT_PATTERN.test(head)) throw new Error("Workspace capsule Git HEAD is invalid.");
  const headRef = value.repository.headRef;
  if (
    headRef !== undefined &&
    (typeof headRef !== "string" || !headRef.startsWith("refs/heads/") || headRef.length > 1_024)
  ) {
    throw new Error("Workspace capsule Git HEAD ref is invalid.");
  }
  const bundle = validateBlob(value.bundle, limits, "bundle");
  if (!Array.isArray(value.index) || !Array.isArray(value.worktree)) {
    throw new Error("Workspace capsule entries are invalid.");
  }
  if (value.index.length > limits.maxFiles || value.worktree.length > limits.maxFiles) {
    throw new Error("Workspace capsule file count exceeds its limit.");
  }
  const seenIndex = new Set<string>();
  const index = value.index.map((entry) => {
    if (!isRecord(entry)) throw new Error("Workspace capsule index entry is invalid.");
    const path = validateWorkspaceRelativePath(entry.path);
    assertNotSensitivePath(path, true);
    if (seenIndex.has(path)) throw new Error(`Duplicate workspace index path: ${path}`);
    seenIndex.add(path);
    if (entry.mode !== "100644" && entry.mode !== "100755")
      throw new Error("Workspace capsule index mode is invalid.");
    const gitObjectId = requiredString(entry.gitObjectId, "Git object id", 64);
    if (!GIT_OBJECT_PATTERN.test(gitObjectId))
      throw new Error("Workspace capsule Git object id is invalid.");
    return {
      path,
      mode: entry.mode as "100644" | "100755",
      gitObjectId,
      ...validateBlob(entry, limits, "index entry"),
    };
  });
  const seenWorktree = new Set<string>();
  const worktree = value.worktree.map((entry) => {
    if (!isRecord(entry)) throw new Error("Workspace capsule worktree entry is invalid.");
    const path = validateWorkspaceRelativePath(entry.path);
    assertNotSensitivePath(path, seenIndex.has(path));
    if (seenWorktree.has(path)) throw new Error(`Duplicate workspace worktree path: ${path}`);
    seenWorktree.add(path);
    if (entry.mode !== "100644" && entry.mode !== "100755")
      throw new Error("Workspace capsule worktree mode is invalid.");
    return {
      path,
      mode: entry.mode as "100644" | "100755",
      ...validateBlob(entry, limits, "worktree entry"),
    };
  });
  let total = 0;
  for (const blob of uniqueBlobPlan({
    version: WORKSPACE_CAPSULE_VERSION,
    repository: { identity, head, ...(headRef ? { headRef } : {}) },
    bundle,
    index,
    worktree,
  })) {
    total += blob.sizeBytes;
    if (!Number.isSafeInteger(total) || total > limits.maxTotalBytes) {
      throw new Error("Workspace capsule exceeds its total byte limit.");
    }
  }
  return {
    version: WORKSPACE_CAPSULE_VERSION,
    repository: { identity, head, ...(headRef ? { headRef } : {}) },
    bundle,
    index,
    worktree,
  };
}

export function workspaceCapsuleBlobPlan(manifest: WorkspaceCapsuleManifest) {
  return uniqueBlobPlan(manifest);
}

export function validateWorkspaceRelativePath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 4_096 || value.includes("\0")) {
    throw new Error("Workspace capsule path is invalid.");
  }
  if (isAbsolute(value) || value.includes("\\"))
    throw new Error("Workspace capsule path must be relative.");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Workspace capsule path traversal is forbidden.");
  }
  if (parts[0].toLowerCase() === ".git")
    throw new Error("Workspace capsule cannot contain Git control paths.");
  return parts.join("/");
}

function assertNotSensitivePath(path: string, gitTracked: boolean) {
  const parts = path.toLowerCase().split("/");
  const base = parts.at(-1)!;
  const forbiddenDirectory = parts.find((part) =>
    [
      ".ssh",
      ".gnupg",
      ".aws",
      ".azure",
      ".agent-canvas",
      ...(!gitTracked ? [".codex", ".claude"] : []),
    ].includes(part),
  );
  const forbiddenFile =
    base === ".env" ||
    (base.startsWith(".env.") && !base.endsWith(".example")) ||
    base === "auth.json" ||
    base === "credentials.json" ||
    base === "credentials";
  if (forbiddenDirectory || forbiddenFile) {
    throw new Error(`Workspace capsule refuses credential-bearing path: ${path}`);
  }
}

export function githubRepositoryIdentity(remote: string): string {
  const canonical = canonicalRepositoryIdentity(remote);
  let parsed: URL;
  try {
    parsed = new URL(canonical);
  } catch {
    throw new Error("Workspace relocation currently supports only GitHub repository remotes.");
  }
  const segments = parsed.pathname.replace(/^\/+|\/+$/gu, "").split("/");
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    segments.length !== 2 ||
    !segments[0] ||
    !segments[1] ||
    !segments[1].toLowerCase().endsWith(".git") ||
    segments.some((segment) => !/^[a-zA-Z0-9._-]+$/u.test(segment))
  ) {
    throw new Error("Workspace relocation currently supports only GitHub repository remotes.");
  }
  return `https://github.com/${segments[0]}/${segments[1]}`;
}

async function assertRelatedOriginHistory(
  gitPath: string,
  root: string,
  head: string,
  signal?: AbortSignal,
  gitEnvironment?: NodeJS.ProcessEnv,
) {
  const output = await runGitTextOptional(
    gitPath,
    root,
    ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin"],
    signal,
    gitEnvironment,
  );
  const remoteHeads = (output ?? "")
    .split(/\r?\n/u)
    .filter((value) => GIT_OBJECT_PATTERN.test(value));
  for (const remoteHead of new Set(remoteHeads)) {
    try {
      const common = await runGitText(
        gitPath,
        root,
        ["merge-base", head, remoteHead],
        signal,
        gitEnvironment,
      );
      if (GIT_OBJECT_PATTERN.test(common)) return;
    } catch {
      // Try the next origin-tracking ref.
    }
  }
  throw new Error(
    "Workspace relocation requires Git HEAD to share tracked history with the GitHub origin.",
  );
}

function uniqueBlobPlan(
  manifest: WorkspaceCapsuleManifest,
  extra?: WorkspaceCapsuleBlob,
): WorkspaceCapsuleBlob[] {
  const blobs = [
    manifest.bundle,
    ...manifest.index,
    ...manifest.worktree,
    ...(extra ? [extra] : []),
  ];
  const unique = new Map<string, WorkspaceCapsuleBlob>();
  for (const blob of blobs) {
    const current = unique.get(blob.sha256);
    if (current && current.sizeBytes !== blob.sizeBytes)
      throw new Error("Workspace blob digest has conflicting sizes.");
    unique.set(blob.sha256, { sha256: blob.sha256, sizeBytes: blob.sizeBytes });
  }
  return [...unique.values()].sort((left, right) => left.sha256.localeCompare(right.sha256));
}

function validateBlob(
  value: unknown,
  limits: WorkspaceCapsuleLimits,
  label: string,
): WorkspaceCapsuleBlob {
  if (!isRecord(value) || typeof value.sha256 !== "string" || !SHA256_PATTERN.test(value.sha256)) {
    throw new Error(`Workspace capsule ${label} digest is invalid.`);
  }
  if (
    !Number.isSafeInteger(value.sizeBytes) ||
    Number(value.sizeBytes) < 0 ||
    Number(value.sizeBytes) > limits.maxFileBytes
  ) {
    throw new Error(`Workspace capsule ${label} size is invalid.`);
  }
  return { sha256: value.sha256, sizeBytes: Number(value.sizeBytes) };
}

function assertBlobWithinLimits(blob: WorkspaceCapsuleBlob, limits: WorkspaceCapsuleLimits) {
  if (blob.sizeBytes > limits.maxFileBytes)
    throw new Error("Workspace capsule bundle exceeds its file limit.");
}

function assertLimits(limits: WorkspaceCapsuleLimits) {
  for (const [label, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new Error(`Workspace capsule ${label} must be positive.`);
  }
}

function assertInside(root: string, candidate: string, message: string) {
  const rel = relative(root, candidate);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) return;
  throw new Error(message);
}

function parseNulRecords(bytes: Buffer, label: string) {
  if (!bytes.byteLength) return [];
  if (bytes.at(-1) !== 0) throw new Error(`${label} output is not NUL terminated.`);
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return decoded.slice(0, -1).split("\0");
}

function comparePaths(left: { path: string }, right: { path: string }) {
  return left.path.localeCompare(right.path);
}

function requiredString(value: unknown, label: string, maxLength: number) {
  if (typeof value !== "string" || !value || value.length > maxLength || value.includes("\0")) {
    throw new Error(`Workspace capsule ${label} is invalid.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertOperationId(value: string) {
  if (!SAFE_OPERATION_PATTERN.test(value))
    throw new Error("Workspace relocation operation id is invalid.");
}

function isNotFound(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

async function runGitText(
  gitPath: string,
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) {
  const output = await runGitBuffer(gitPath, cwd, args, signal, 16 * 1024 * 1024, env);
  return new TextDecoder("utf-8", { fatal: true }).decode(output).trim();
}

async function runGitTextOptional(
  gitPath: string,
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) {
  try {
    const value = await runGitText(gitPath, cwd, args, signal, env);
    return value || undefined;
  } catch {
    return undefined;
  }
}

async function runGitBuffer(
  gitPath: string,
  cwd: string,
  args: string[],
  signal: AbortSignal | undefined,
  maxBuffer: number,
  env?: NodeJS.ProcessEnv,
) {
  const result = await runGit(gitPath, cwd, args, { signal, maxBuffer, encoding: "buffer", env });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

function runGit(
  gitPath: string,
  cwd: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    maxBuffer: number;
    encoding?: "buffer";
    env?: NodeJS.ProcessEnv;
  },
) {
  return execFileAsync(gitPath, args, {
    cwd,
    signal: options.signal,
    maxBuffer: options.maxBuffer,
    encoding: options.encoding,
    env: options.env,
    windowsHide: true,
  });
}

function nonInteractiveGitEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" };
  return {
    ...merged,
    GIT_SSH_COMMAND: merged.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o ConnectTimeout=10",
  };
}
