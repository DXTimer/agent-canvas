import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { FilesystemContextRecord, FilesystemContextType } from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId, now } from "../system/ids";
import { isWtProvisioned } from "./wt-provisioning";

type ClonePolicies = {
  assertWritable: (action: string) => void;
  assertPathApproved: (path: string, action: string) => void;
};

type ContextPolicies = {
  hostId: string;
  assertPathApproved: (path: string, action: string) => void;
};

export function git(args: string[], cwd: string) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function cloneGitRepo(repoUrl: string, path: string, policies: ClonePolicies) {
  const absolutePath = resolve(path);
  policies.assertWritable("Project clone");
  policies.assertPathApproved(absolutePath, "Project clone path");
  if (git(["rev-parse", "--show-toplevel"], absolutePath)) return;
  mkdirSync(dirname(absolutePath), { recursive: true });
  try {
    execFileSync("git", ["clone", repoUrl, absolutePath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw httpError(400, `Unable to clone ${repoUrl} into ${absolutePath}: ${detail}`);
  }
}

// Context inference runs on the snapshot poll the UI issues continuously,
// and each probe is five synchronous git subprocesses that block the event
// loop, so probe results are held for a short window.
const GIT_PROBE_TTL_MS = 10_000;
const gitProbeCache = new Map<
  string,
  {
    at: number;
    probe: { gitRoot: string; commonDir: string; gitDir: string; branch: string; remote: string };
  }
>();

function gitContextProbe(absolutePath: string) {
  const cached = gitProbeCache.get(absolutePath);
  if (cached && Date.now() - cached.at < GIT_PROBE_TTL_MS) return cached.probe;
  const probe = {
    gitRoot: git(["rev-parse", "--show-toplevel"], absolutePath),
    commonDir: git(["rev-parse", "--git-common-dir"], absolutePath),
    gitDir: git(["rev-parse", "--git-dir"], absolutePath).replace(/\\/g, "/"),
    branch: git(["branch", "--show-current"], absolutePath),
    remote: git(["config", "--get", "remote.origin.url"], absolutePath),
  };
  gitProbeCache.set(absolutePath, { at: Date.now(), probe });
  return probe;
}

export function inferFilesystemContext(
  path: string,
  policies: ContextPolicies,
): FilesystemContextRecord {
  const absolutePath = resolve(path);
  const { gitRoot, commonDir, gitDir, branch, remote } = gitContextProbe(absolutePath);
  const isRepo = Boolean(gitRoot);
  const isWorktree = Boolean(
    commonDir &&
    gitDir &&
    gitDir !== ".git" &&
    !gitDir.endsWith("/.git") &&
    gitDir.includes("/.git/worktrees/"),
  );
  const type: FilesystemContextType = isRepo
    ? isWorktree
      ? "repo_worktree"
      : "repo_main"
    : "arbitrary_directory";
  const contextPath = isRepo ? gitRoot : absolutePath;
  policies.assertPathApproved(contextPath, "Filesystem context");

  return {
    id: stableId(`context:${policies.hostId}:${contextPath}`),
    hostId: policies.hostId,
    path: contextPath,
    type,
    label: basename(contextPath) || contextPath,
    repo: isRepo
      ? {
          root: gitRoot,
          branch: branch || undefined,
          remote: remote || undefined,
          isWorktree,
        }
      : undefined,
    createdAt: now(),
    lastUsedAt: now(),
  };
}

// Same reasoning as gitContextProbe above: this is four synchronous git
// subprocesses plus isWtProvisioned, and the read paths that call it do so
// once per deployment and once per repo context on every snapshot.
const DEPLOYMENT_GIT_TTL_MS = 10_000;
const deploymentGitCache = new Map<
  string,
  { at: number; info: ReturnType<typeof probeDeploymentGitInfo> }
>();

export function deploymentGitInfo(path: string, context?: FilesystemContextRecord) {
  const cached = deploymentGitCache.get(path);
  if (cached && Date.now() - cached.at < DEPLOYMENT_GIT_TTL_MS) return cached.info;
  const info = probeDeploymentGitInfo(path, context);
  deploymentGitCache.set(path, { at: Date.now(), info });
  return info;
}

function probeDeploymentGitInfo(path: string, context?: FilesystemContextRecord) {
  const commit = git(["rev-parse", "--short", "HEAD"], path) || "000000";
  const branch = git(["branch", "--show-current"], path) || context?.repo?.branch || "main";
  const dirty = Boolean(git(["status", "--porcelain"], path));
  const worktreeList = git(["worktree", "list", "--porcelain"], path);
  const worktrees = Math.max(
    0,
    worktreeList.split("\n").filter((line) => line.startsWith("worktree ")).length - 1,
  );
  return { commit, branch, dirty, worktrees, wtProvisioned: isWtProvisioned(path) };
}

export function defaultProjectBranch(sourcePathOrUrl: string) {
  return git(["branch", "--show-current"], sourcePathOrUrl) || "main";
}
