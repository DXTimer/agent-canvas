import { execFileSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  SessionDiffBaseKind,
  SessionDiffFile,
  SessionDiffResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { boundDiffFile, diffFileByteSize, parseUnifiedDiff } from "./git-diff-parse";

// Size bounds — the endpoint spawns git and reads agent-created files, so every
// axis is capped to keep a runaway repo/diff from ballooning the response.
const MAX_FILE_BYTES = 200_000; // per-file hunk/content byte cap
const MAX_FILES = 300; // total files in the response
const MAX_TOTAL_BYTES = 2_000_000; // total hunk/content bytes across files
// Generous ceiling for the raw `git diff` capture; we cap the parsed output
// logically, this only guards against an execFileSync ENOBUFS throw.
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
// Bytes scanned of an untracked file when deciding text-vs-binary (git's own
// heuristic looks for a NUL in a leading window).
const BINARY_SNIFF_BYTES = 8192;

const DEFAULT_BRANCH_CANDIDATES = ["origin/main", "origin/master", "main", "master"];

type GitResult = { ok: boolean; stdout: string };

// Never shell-interpolate the path/ref: git runs via execFile with cwd + an
// explicit argv. Non-zero exit is caught and surfaced as { ok:false }, keeping
// any partial stdout git emitted.
function runGit(repoPath: string, args: string[]): GitResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoPath,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch (error) {
    const e = error as { stdout?: string | Buffer };
    const stdout =
      typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "";
    return { ok: false, stdout };
  }
}

function isGitWorktree(repoPath: string): boolean {
  return runGit(repoPath, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

function refExists(repoPath: string, ref: string): boolean {
  return runGit(repoPath, ["rev-parse", "--verify", "--quiet", ref]).ok;
}

function resolveBase(
  repoPath: string,
  forkBranch: string | undefined,
): { baseRef: string; baseKind: SessionDiffBaseKind } {
  // 1. Fork point: merge-base of HEAD with the branch of the context this
  //    worktree was created from. Falls back to that branch tip if the histories
  //    are unrelated (no merge base).
  if (forkBranch && refExists(repoPath, forkBranch)) {
    const mb = runGit(repoPath, ["merge-base", "HEAD", forkBranch]);
    const base = mb.ok ? mb.stdout.trim() : "";
    if (base) return { baseRef: base, baseKind: "fork" };
    return { baseRef: forkBranch, baseKind: "fork" };
  }

  // 2. Default branch: merge-base of HEAD with the first default-branch ref that
  //    resolves.
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (!refExists(repoPath, candidate)) continue;
    const mb = runGit(repoPath, ["merge-base", "HEAD", candidate]);
    const base = mb.ok ? mb.stdout.trim() : "";
    if (base) return { baseRef: base, baseKind: "default-branch" };
  }

  // 3. HEAD: uncommitted changes only.
  return { baseRef: "HEAD", baseKind: "head" };
}

// Read up to `cap` bytes of a regular file via an fd so a huge untracked file
// never loads whole into memory. Returns null for non-regular files / read
// errors (they are skipped).
function readCapped(abs: string, cap: number): { buf: Buffer; truncated: boolean } | null {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const toRead = Math.min(stat.size, cap);
    const buf = Buffer.alloc(toRead);
    if (toRead > 0) readSync(fd, buf, 0, toRead, 0);
    return { buf, truncated: stat.size > cap };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function looksBinary(buf: Buffer): boolean {
  const scan = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < scan; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// Render an untracked (agent-created) file as an all-additions `created` entry.
// Skips (returns null) files that cannot be read.
function untrackedFileEntry(repoPath: string, relPath: string): SessionDiffFile | null {
  const read = readCapped(join(repoPath, relPath), MAX_FILE_BYTES);
  if (!read) return null;
  if (looksBinary(read.buf)) {
    return {
      path: relPath,
      changeKind: "created",
      binary: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }
  const content = read.buf.toString("utf8");
  const lines = content.length ? content.split("\n") : [];
  // git omits the empty segment a trailing newline produces.
  if (lines.length > 0 && lines[lines.length - 1] === "" && content.endsWith("\n")) {
    lines.pop();
  }
  const hunkLines = lines.map((text) => ({ kind: "add" as const, text }));
  return {
    path: relPath,
    changeKind: "created",
    binary: false,
    additions: hunkLines.length,
    deletions: 0,
    hunks: hunkLines.length
      ? [{ header: `@@ -0,0 +1,${hunkLines.length} @@`, lines: hunkLines }]
      : [],
    ...(read.truncated ? { truncated: true } : {}),
  };
}

function listUntracked(repoPath: string): string[] {
  const result = runGit(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!result.ok) return [];
  return result.stdout.split("\0").filter((p) => p.length > 0);
}

const NOT_GIT: SessionDiffResponse = {
  files: [],
  notGit: true,
  stats: { filesChanged: 0, additions: 0, deletions: 0 },
};

/**
 * Compute the structured diff for a session's context (worktree/repo). Pure of
 * any session lookup — takes the resolved context and the full context list (to
 * find the fork parent by `createdFromContextId`), so it is directly testable
 * against a temp-dir git fixture.
 */
export function computeContextDiff(
  context: FilesystemContextRecord | undefined,
  allContexts: FilesystemContextRecord[],
): SessionDiffResponse {
  const repoPath = context?.path;
  if (!repoPath || !isGitWorktree(repoPath)) return NOT_GIT;

  const forkContext = context?.createdFromContextId
    ? allContexts.find((c) => c.id === context.createdFromContextId)
    : undefined;
  const { baseRef, baseKind } = resolveBase(repoPath, forkContext?.repo?.branch);

  // Tracked changes: base ref -> working tree, with rename detection.
  const tracked = runGit(repoPath, ["diff", "--find-renames", baseRef, "--"]);
  const trackedFiles = parseUnifiedDiff(tracked.stdout);

  // Untracked (agent-created) files — a plain `git diff` never lists these.
  const untrackedFiles: SessionDiffFile[] = [];
  for (const relPath of listUntracked(repoPath)) {
    const entry = untrackedFileEntry(repoPath, relPath);
    if (entry) untrackedFiles.push(entry);
  }

  const allFiles = [...trackedFiles, ...untrackedFiles];

  // Apply the size bounds: per-file byte cap, total file count, total bytes.
  const files: SessionDiffFile[] = [];
  let totalBytes = 0;
  let truncated = false;
  for (const file of allFiles) {
    if (files.length >= MAX_FILES) {
      truncated = true;
      break;
    }
    const bounded = boundDiffFile(file, MAX_FILE_BYTES);
    totalBytes += diffFileByteSize(bounded);
    if (bounded.truncated) truncated = true;
    files.push(bounded);
    if (totalBytes > MAX_TOTAL_BYTES) {
      truncated = true;
      break;
    }
  }

  const stats = files.reduce(
    (acc, file) => {
      acc.additions += file.additions;
      acc.deletions += file.deletions;
      return acc;
    },
    { filesChanged: files.length, additions: 0, deletions: 0 },
  );

  return {
    files,
    stats,
    baseRef,
    baseKind,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function createSessionDiffActions({
  getSession,
  listContexts,
}: {
  getSession: (sessionId: string) => SessionRecord | undefined;
  listContexts: () => FilesystemContextRecord[];
}) {
  const sessionDiff = (sessionId: string): SessionDiffResponse => {
    const session = getSession(sessionId);
    if (!session) throw httpError(404, `Unknown session: ${sessionId}`);
    const contexts = listContexts();
    const context = contexts.find((candidate) => candidate.id === session.contextId);
    return computeContextDiff(context, contexts);
  };

  return { sessionDiff };
}
