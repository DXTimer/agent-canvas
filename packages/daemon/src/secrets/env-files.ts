import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { SecretSourceClassification, SecretSourceRisk } from "@agent-canvas/shared";

const envScanIgnoredDirs = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".nuxt",
  ".turbo",
  ".vercel",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
]);

const excludedEnvTokens = new Set([
  "example",
  "examples",
  "sample",
  "samples",
  "template",
  "templates",
  "default",
  "defaults",
  "schema",
  "test",
  "tests",
  "testing",
  "spec",
  "fixture",
  "fixtures",
  "mock",
  "mocks",
]);

function isEnvFileName(fileName: string) {
  if (!fileName.startsWith(".") || fileName.length <= 1) return false;
  if (fileName === ".envrc") return true;
  if (fileName === ".env") return true;
  const normalized = fileName.slice(1).toLowerCase();
  return /(^|[._-])env($|[._-])/.test(normalized);
}

function normalizeEnvironmentName(token: string) {
  const lower = token.toLowerCase();
  if (lower === "prod") return "production";
  if (lower === "stage") return "staging";
  if (lower === "dev") return "development";
  if (lower === "test") return "testing";
  return lower;
}

export function envNameFromFileName(fileName: string) {
  if (fileName === ".env") return "development";
  const parts = fileName
    .slice(1)
    .split(/[._-]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && part !== "env" && part !== "local");
  const known = parts.find((part) =>
    [
      "dev",
      "development",
      "prod",
      "production",
      "stage",
      "staging",
      "test",
      "testing",
      "qa",
      "preview",
      "sandbox",
    ].includes(part),
  );
  return normalizeEnvironmentName(known ?? parts[0] ?? "development");
}

function envFileTokens(fileName: string) {
  return fileName
    .slice(1)
    .split(/[._-]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

export function classifyEnvSource(fileName: string): {
  classification: SecretSourceClassification;
  reason?: string;
} {
  if (fileName === ".envrc") {
    return {
      classification: "observed",
      reason: ".envrc is executable shell configuration and is observed read-only.",
    };
  }
  const tokens = envFileTokens(fileName);
  const excludedToken = tokens.find((token) => excludedEnvTokens.has(token));
  if (excludedToken) {
    return {
      classification: "excluded",
      reason: `Excluded ${excludedToken} env file.`,
    };
  }
  return { classification: "managed" };
}

export function secretHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function parseDotenv(content: string) {
  const entries: Array<{ key: string; value: string }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2] ?? "";
    const quote = value[0];
    if ((quote === `"` || quote === `'`) && value.endsWith(quote)) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s#/);
      if (commentIndex !== -1) value = value.slice(0, commentIndex).trimEnd();
    }
    entries.push({ key: match[1], value });
  }
  return entries;
}

export function discoverEnvFiles(rootPath: string) {
  const files: string[] = [];
  const root = resolve(rootPath);
  const stack: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  const maxDepth = 5;

  while (stack.length) {
    const current = stack.pop()!;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(current.path, { withFileTypes: true, encoding: "utf8" });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = join(current.path, entry.name);
      if (entry.isDirectory()) {
        if (current.depth >= maxDepth || envScanIgnoredDirs.has(entry.name)) continue;
        stack.push({ path: entryPath, depth: current.depth + 1 });
        continue;
      }
      if (entry.isFile() && isEnvFileName(entry.name)) files.push(entryPath);
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

// These three answer for a single file and are the reference the batched
// gitFileStates below is checked against. Request paths should use that
// instead -- one file at a time costs a subprocess per question, and
// gitCommitted walks all of history for every file it is asked about.
export function gitIgnored(filePath: string, cwd: string) {
  try {
    execFileSync("git", ["check-ignore", "--quiet", "--no-index", "--", filePath], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    const status = typeof error === "object" && error && "status" in error ? error.status : null;
    return status === 1 ? false : undefined;
  }
}

function gitCommandOk(args: string[], cwd: string) {
  try {
    execFileSync("git", args, { cwd, stdio: "ignore" });
    return true;
  } catch (error) {
    const status = typeof error === "object" && error && "status" in error ? error.status : null;
    return status === 1 ? false : undefined;
  }
}

export function gitTracked(filePath: string, cwd: string) {
  return gitCommandOk(["ls-files", "--error-unmatch", "--", filePath], cwd);
}

export function gitCommitted(filePath: string, cwd: string) {
  try {
    const output = execFileSync("git", ["log", "--all", "--format=%H", "-n", "1", "--", filePath], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return Boolean(output);
  } catch {
    return undefined;
  }
}

// The snapshot scanner asks these three questions about every env file in
// every deployment, and asking one file at a time costs three git subprocesses
// each -- with gitCommitted walking all of history per file. These answer the
// same questions for a whole deployment in one subprocess apiece.
export type GitFileState = { ignored?: boolean; tracked?: boolean; committed?: boolean };

function repoRelativeSet(output: string, cwd: string) {
  return new Set(
    output
      .split("\0")
      .filter(Boolean)
      .map((entry) => resolve(cwd, entry.trim())),
  );
}

const COMMITTED_TTL_MS = 60_000;
const committedCache = new Map<string, { at: number; committed: boolean }>();

function committedKey(commonDir: string, root: string, filePath: string) {
  return `${commonDir}\0${relative(root, resolve(filePath))}`;
}

function gitCommonDir(cwd: string) {
  try {
    return resolve(
      cwd,
      execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {
    return cwd;
  }
}

function gitToplevel(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}

export function gitFileStates(filePaths: string[], cwd: string): Map<string, GitFileState> {
  const states = new Map<string, GitFileState>();
  if (filePaths.length === 0) return states;
  for (const filePath of filePaths) states.set(filePath, {});
  const root = gitToplevel(cwd);

  // check-ignore exits 1 when nothing matched, which is an answer, not a failure.
  try {
    const output = execFileSync("git", ["check-ignore", "--no-index", "-z", "--stdin"], {
      cwd,
      encoding: "utf8",
      input: `${filePaths.join("\0")}\0`,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const ignored = repoRelativeSet(output, root);
    for (const filePath of filePaths)
      states.get(filePath)!.ignored = ignored.has(resolve(filePath));
  } catch (error) {
    const status = typeof error === "object" && error && "status" in error ? error.status : null;
    if (status === 1) {
      for (const filePath of filePaths) states.get(filePath)!.ignored = false;
    }
  }

  try {
    // --full-name so the paths come back relative to the repo root like the
    // other two commands, rather than to cwd when a deployment sits in a
    // subdirectory of its repo.
    const output = execFileSync("git", ["ls-files", "--full-name", "-z", "--", ...filePaths], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const tracked = repoRelativeSet(output, root);
    for (const filePath of filePaths)
      states.get(filePath)!.tracked = tracked.has(resolve(filePath));
  } catch {
    // Leave tracked undefined for the whole deployment.
  }

  // One history walk for every env file at once, instead of one per file.
  // Worktrees of one repo share an object store and all refs, so a path's
  // history is identical in each of them -- results are keyed by object store
  // and repo-relative path so a scan of N worktrees walks history once, not N
  // times, and only paths with no fresh answer are asked for.
  const commonDir = gitCommonDir(cwd);
  const uncached: string[] = [];
  const timestamp = Date.now();
  for (const filePath of filePaths) {
    const cached = committedCache.get(committedKey(commonDir, root, filePath));
    if (cached && timestamp - cached.at < COMMITTED_TTL_MS) {
      states.get(filePath)!.committed = cached.committed;
      continue;
    }
    uncached.push(filePath);
  }
  if (uncached.length > 0) {
    try {
      const output = execFileSync(
        "git",
        ["log", "--all", "--format=", "--name-only", "-z", "--", ...uncached],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
      );
      const committed = repoRelativeSet(output, root);
      for (const filePath of uncached) {
        const value = committed.has(resolve(filePath));
        states.get(filePath)!.committed = value;
        committedCache.set(committedKey(commonDir, root, filePath), {
          at: timestamp,
          committed: value,
        });
      }
    } catch {
      // Leave committed undefined for the files we could not answer for.
    }
  }

  return states;
}

export function sourceRisk(
  classification: SecretSourceClassification,
  git: { ignored?: boolean; tracked?: boolean; committed?: boolean },
): SecretSourceRisk {
  if (classification === "excluded") return "excluded";
  if (classification === "observed") return "unsupported";
  if (git.committed) return "committed_secret";
  if (git.tracked) return "tracked_secret";
  if (git.ignored === false) return "not_ignored";
  return "ok";
}
