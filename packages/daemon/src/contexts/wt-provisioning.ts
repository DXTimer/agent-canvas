import { existsSync, readFileSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Match wt's ancestor lookup, including its legacy Cursor configuration fallback. */
export function wtProvisioningConfigPath(startPath: string) {
  return resolveWtProvisioning(startPath)?.configPath;
}

export function resolveWtProvisioning(startPath: string) {
  const direct = directlyVisibleWtProvisioningConfigPath(startPath);
  if (direct) {
    return { configPath: direct, projectPath: resolve(startPath), directlyVisible: true };
  }

  // A linked worktree can predate the commit that introduced .wt/worktrees.json.
  // Treat the repository as provisioned when another checkout (normally main)
  // carries the valid config that wt should use to set up new worktrees.
  for (const worktreePath of gitWorktreePaths(startPath)) {
    if (resolve(worktreePath) === resolve(startPath)) continue;
    const config = directlyVisibleWtProvisioningConfigPath(worktreePath);
    if (config) {
      return {
        configPath: config,
        projectPath: resolve(worktreePath),
        directlyVisible: false,
      };
    }
  }
  return undefined;
}

/** Async equivalent for request paths that must not block the daemon event loop. */
export async function resolveWtProvisioningAsync(startPath: string, signal?: AbortSignal) {
  const direct = await directlyVisibleWtProvisioningConfigPathAsync(startPath);
  if (direct) {
    return { configPath: direct, projectPath: resolve(startPath), directlyVisible: true };
  }

  for (const worktreePath of await gitWorktreePathsAsync(startPath, signal)) {
    if (resolve(worktreePath) === resolve(startPath)) continue;
    const config = await directlyVisibleWtProvisioningConfigPathAsync(worktreePath);
    if (config) {
      return {
        configPath: config,
        projectPath: resolve(worktreePath),
        directlyVisible: false,
      };
    }
  }
  return undefined;
}

export function directlyVisibleWtProvisioningConfigPath(startPath: string) {
  const configured = findConfigInAncestors(startPath, ".wt/worktrees.json");
  if (configured) return validJsonObject(configured) ? configured : undefined;
  const legacy = findConfigInAncestors(startPath, ".cursor/worktrees.json");
  return legacy && validJsonObject(legacy) ? legacy : undefined;
}

async function directlyVisibleWtProvisioningConfigPathAsync(startPath: string) {
  const configured = await findConfigInAncestorsAsync(startPath, ".wt/worktrees.json");
  if (configured) return (await validJsonObjectAsync(configured)) ? configured : undefined;
  const legacy = await findConfigInAncestorsAsync(startPath, ".cursor/worktrees.json");
  return legacy && (await validJsonObjectAsync(legacy)) ? legacy : undefined;
}

function findConfigInAncestors(startPath: string, relativePath: string) {
  let current = resolve(startPath);
  const stop = resolve(homedir());

  while (true) {
    const candidate = join(current, relativePath);
    if (existsSync(candidate)) return candidate;
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function findConfigInAncestorsAsync(startPath: string, relativePath: string) {
  let current = resolve(startPath);
  const stop = resolve(homedir());

  while (true) {
    const candidate = join(current, relativePath);
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue searching ancestors.
    }
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function validJsonObject(path: string) {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  } catch {
    return false;
  }
}

async function validJsonObjectAsync(path: string) {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  } catch {
    return false;
  }
}

// The project read paths reach this once per filesystem context per snapshot,
// and it is a git subprocess each time. Worktree layout changes far less often
// than these reads run, so only the layout is held — the config file itself is
// still read fresh on every call.
const WORKTREE_PATHS_TTL_MS = 10_000;
const worktreePathsCache = new Map<string, { at: number; paths: string[] }>();

function gitWorktreePaths(startPath: string) {
  const cached = worktreePathsCache.get(startPath);
  if (cached && Date.now() - cached.at < WORKTREE_PATHS_TTL_MS) return cached.paths;
  const paths = probeGitWorktreePaths(startPath);
  worktreePathsCache.set(startPath, { at: Date.now(), paths });
  return paths;
}

function probeGitWorktreePaths(startPath: string) {
  try {
    return execFileSync("git", ["-C", startPath, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  } catch {
    return [];
  }
}

async function gitWorktreePathsAsync(startPath: string, signal?: AbortSignal) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", startPath, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", signal },
    );
    return stdout
      .split("\0")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return [];
  }
}

export function isWtProvisioned(startPath: string) {
  return Boolean(wtProvisioningConfigPath(startPath));
}
