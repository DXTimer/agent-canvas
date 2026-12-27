import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { FilesystemContextRecord, StartSessionRequest } from "@agent-canvas/shared";
import { resolveWtProvisioning } from "../contexts/wt-provisioning";
import { httpError } from "../http";
import { commandPath } from "../system/commands";
import { compactWorktreeSlug } from "./session-identity";

type WorktreeRequest = Pick<StartSessionRequest, "prompt" | "worktree">;

type CreateSessionWorktreeContextOptions = {
  baseContext: FilesystemContextRecord;
  request: WorktreeRequest;
  sessionId: string;
  title: string;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  inferContext: (path: string) => FilesystemContextRecord;
  persistContext: (context: FilesystemContextRecord) => void;
  existingContexts?: FilesystemContextRecord[];
  /** Resolved host wt binary. Empty explicitly selects the Git fallback. */
  wtPath?: string;
  signal?: AbortSignal;
};

type WtResult = {
  path?: string;
  branch?: string;
  setupErrors?: Array<{
    command?: string;
    exitCode?: number;
    stderr?: string;
    /** Set when the failing command diagnosed on stdout and left stderr empty. */
    stdout?: string;
  }>;
};

export function sessionWorktreeProvisioning(repoRootPath: string, wtPath = commandPath("wt")) {
  const wtProvisioning = wtPath ? resolveWtProvisioning(repoRootPath) : undefined;
  return {
    wtProvisioning,
    worktreesRoot: resolve(dirname(wtProvisioning?.projectPath ?? repoRootPath), "worktrees"),
  };
}

export async function createSessionWorktreeContext({
  baseContext,
  request,
  sessionId,
  title,
  assertLocalWritable,
  assertLocalPathApproved,
  inferContext,
  persistContext,
  existingContexts = [],
  wtPath = commandPath("wt"),
  signal,
}: CreateSessionWorktreeContextOptions) {
  assertLocalWritable("Worktree creation");
  if (!baseContext.repo?.root) {
    throw httpError(400, "Worktree creation requires a git repository context.");
  }
  const repoRootPath = baseContext.repo.root;
  const branchBase = worktreeSlug(request.worktree?.branch ?? title ?? request.prompt);
  const { wtProvisioning, worktreesRoot } = sessionWorktreeProvisioning(repoRootPath, wtPath);
  if (wtPath && !wtProvisioning) {
    throw httpError(
      409,
      "This project is not configured for wt yet. Create .wt/worktrees.json before starting a worktree session.",
    );
  }
  const sessionSuffix = sessionId.replace(/[^a-z0-9]/giu, "").slice(0, 8) || "session";
  const existingSessionWorktree = await findSessionWorktree(repoRootPath, sessionSuffix, signal);
  const uniqueName = `${compactWorktreeSlug(branchBase)}-${sessionSuffix}`;
  const branch = existingSessionWorktree?.branch ?? `agent-canvas/${branchBase}-${sessionSuffix}`;
  const worktreePath = existingSessionWorktree?.path ?? resolve(worktreesRoot, uniqueName);
  assertLocalPathApproved(worktreePath, "Worktree path");
  const savedContext = existingContexts.find((context) => context.path === worktreePath);
  if (
    savedContext &&
    ((savedContext.ownerSessionId && savedContext.ownerSessionId !== sessionId) ||
      (savedContext.createdFromContextId && savedContext.createdFromContextId !== baseContext.id))
  )
    throw httpError(
      409,
      "Worktree ownership conflicts with this launch. Inspect the retained worktree before retrying.",
    );
  mkdirSync(worktreesRoot, { recursive: true });

  const worktreeAlreadyExisted = Boolean(existingSessionWorktree) || existsSync(worktreePath);
  try {
    if (!worktreeAlreadyExisted) {
      const baseCommit = request.worktree?.baseRef
        ? (
            await runCommand(
              "git",
              ["rev-parse", "--verify", "--end-of-options", `${request.worktree.baseRef}^{commit}`],
              { cwd: repoRootPath, signal },
            )
          ).stdout.trim()
        : undefined;
      // wt reuses an existing branch; establish its starting point explicitly.
      if (wtPath && baseCommit) {
        if (await branchExists(repoRootPath, branch, signal)) {
          const existingCommit = (
            await runCommand("git", ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], {
              cwd: repoRootPath,
              signal,
            })
          ).stdout.trim();
          if (existingCommit !== baseCommit)
            throw httpError(
              409,
              "The retained launch branch differs from the requested worktree base. Review it before retrying.",
            );
        } else
          await runCommand("git", ["branch", "--", branch, baseCommit], {
            cwd: repoRootPath,
            signal,
          });
      }
      if (wtPath) await createWithWt(wtPath, repoRootPath, branch, worktreePath, signal);
      else await createWithGit(repoRootPath, branch, worktreePath, signal, baseCommit);
    }

    const context = inferContext(worktreePath);
    if (context.type !== "repo_worktree") {
      throw httpError(400, `Created path is not a Git worktree: ${worktreePath}`);
    }
    // A retry may encounter a worktree that Git or an interrupted wt run already
    // created. Re-run wt setup so existence alone never counts as provisioning.
    if (wtPath && wtProvisioning && (worktreeAlreadyExisted || !wtProvisioning.directlyVisible)) {
      await setupWithWt(wtPath, wtProvisioning.projectPath, branch, worktreePath, signal);
    }
    const ownedContext: FilesystemContextRecord = {
      ...context,
      ownerSessionId: sessionId,
      createdFromContextId: baseContext.id,
      managedBy: "agent-canvas",
      cleanupPolicy: "retain",
    };
    persistContext(ownedContext);
    return ownedContext;
  } catch (error) {
    if (!worktreeAlreadyExisted && existsSync(worktreePath)) {
      await cleanupPartialWorktree(wtPath, repoRootPath, branch, worktreePath);
    }
    throw error;
  }
}

export type ReprovisionedWorktree = {
  path: string;
  branch: string;
  reattached: boolean;
  branchedFrom?: string;
  setupWarnings?: string[];
};

/**
 * Rebuild a session's worktree after its directory was removed, at the path the
 * context already records.
 *
 * The path is the whole point. A context id is `stableId(host:path)` and Claude
 * Code keys its transcript directory by cwd, so recreating the worktree where it
 * was gives back both identities: the session record still resolves, and
 * `claude --resume` still finds a conversation that may be tens of megabytes of
 * history. Provisioning somewhere new would need every one of those identities
 * migrated to stay a resume rather than a restart.
 *
 * The branch is reattached when it survived — deleting a worktree leaves the
 * branch behind, so its commits are usually still there — and only recreated
 * from the base branch when it did not.
 */
export async function reprovisionSessionWorktree({
  context,
  baseRepoRoot,
  assertLocalWritable,
  assertLocalPathApproved,
  wtPath = commandPath("wt"),
  signal,
}: {
  context: FilesystemContextRecord;
  baseRepoRoot: string;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  wtPath?: string;
  signal?: AbortSignal;
}): Promise<ReprovisionedWorktree> {
  assertLocalWritable("Workspace re-provisioning");
  const worktreePath = context.path;
  const branch = context.repo?.branch;
  if (!branch) {
    throw httpError(409, `Session context records no branch to rebuild: ${worktreePath}`);
  }
  if (existsSync(worktreePath)) {
    throw httpError(409, `Session workspace already exists: ${worktreePath}`);
  }
  assertLocalPathApproved(worktreePath, "Worktree path");
  mkdirSync(dirname(worktreePath), { recursive: true });

  // Removing a worktree directory without telling Git leaves its administrative
  // entry behind, and `worktree add` refuses the path while that entry stands.
  await runCommand("git", ["worktree", "prune"], { cwd: baseRepoRoot, signal }).catch(() => {
    // A prune that cannot run is only a problem if `add` then fails, and that
    // reports far better than a bare prune error would.
  });

  const reattached = await branchExists(baseRepoRoot, branch, signal);
  const branchedFrom = reattached ? undefined : await baseBranchFor(baseRepoRoot, signal);
  try {
    await runCommand(
      "git",
      reattached
        ? ["worktree", "add", worktreePath, branch]
        : ["worktree", "add", "-b", branch, worktreePath, branchedFrom ?? "HEAD"],
      { cwd: baseRepoRoot, signal },
    );
  } catch (error) {
    throw httpError(400, `Unable to rebuild worktree ${branch}: ${commandErrorDetail(error)}`);
  }

  // Setup restores what lives outside Git — dependencies, env files, links. A
  // worktree without it is still the recovered branch, so a failure here is
  // reported rather than thrown: losing the rebuild over a failed install would
  // put the session back where it started.
  const setupWarnings: string[] = [];
  const wtProvisioning = wtPath ? resolveWtProvisioning(baseRepoRoot) : undefined;
  if (wtPath && wtProvisioning) {
    try {
      await setupWithWt(wtPath, wtProvisioning.projectPath, branch, worktreePath, signal);
    } catch (error) {
      setupWarnings.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    path: worktreePath,
    branch,
    reattached,
    branchedFrom,
    setupWarnings: setupWarnings.length ? setupWarnings : undefined,
  };
}

async function branchExists(repoRootPath: string, branch: string, signal?: AbortSignal) {
  try {
    await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoRootPath,
      signal,
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return false;
  }
}

/** The branch a lost branch is recreated from: the repo's own default. */
async function baseBranchFor(repoRootPath: string, signal?: AbortSignal) {
  for (const args of [
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    ["symbolic-ref", "--short", "HEAD"],
  ]) {
    try {
      const { stdout } = await runCommand("git", args, { cwd: repoRootPath, signal });
      const ref = stdout.trim();
      if (ref) return ref;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
    }
  }
  return undefined;
}

async function findSessionWorktree(
  repoRootPath: string,
  sessionSuffix: string,
  signal?: AbortSignal,
): Promise<{ path: string; branch: string } | undefined> {
  try {
    const { stdout } = await runCommand("git", ["worktree", "list", "--porcelain"], {
      cwd: repoRootPath,
      signal,
    });
    for (const block of stdout.split(/\n\s*\n/gu)) {
      const path = block.match(/^worktree (.+)$/mu)?.[1];
      const ref = block.match(/^branch refs\/heads\/(.+)$/mu)?.[1];
      if (path && ref?.startsWith("agent-canvas/") && ref.endsWith(`-${sessionSuffix}`)) {
        return { path: resolve(path), branch: ref };
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    // Let the normal create command surface repository errors with its richer
    // branch/path context.
  }
  return undefined;
}

async function createWithGit(
  repoRootPath: string,
  branch: string,
  worktreePath: string,
  signal?: AbortSignal,
  baseCommit?: string,
) {
  try {
    await runCommand(
      "git",
      ["worktree", "add", "-b", branch, worktreePath, ...(baseCommit ? [baseCommit] : [])],
      {
        cwd: repoRootPath,
        signal,
      },
    );
  } catch (error) {
    throw httpError(400, `Unable to create worktree ${branch}: ${commandErrorDetail(error)}`);
  }
}

async function createWithWt(
  wtPath: string,
  repoRootPath: string,
  branch: string,
  worktreePath: string,
  signal?: AbortSignal,
) {
  const result = await runWt(
    wtPath,
    ["create", "--project", repoRootPath, "--branch", branch, "--path", worktreePath, "--json"],
    repoRootPath,
    branch,
    signal,
  );
  assertWtResult(result, branch, worktreePath);
}

async function setupWithWt(
  wtPath: string,
  repoRootPath: string,
  branch: string,
  worktreePath: string,
  signal?: AbortSignal,
) {
  const result = await runWt(
    wtPath,
    ["setup", worktreePath, "--project", repoRootPath, "--json"],
    repoRootPath,
    branch,
    signal,
  );
  assertWtResult(result, branch, worktreePath);
}

async function runWt(
  wtPath: string,
  args: string[],
  repoRootPath: string,
  branch: string,
  signal?: AbortSignal,
): Promise<WtResult> {
  try {
    const output = (await runCommand(wtPath, args, { cwd: repoRootPath, signal })).stdout.trim();
    return JSON.parse(output) as WtResult;
  } catch (error) {
    throw httpError(
      400,
      `Unable to provision worktree ${branch} with wt: ${commandErrorDetail(error)}`,
    );
  }
}

async function cleanupPartialWorktree(
  wtPath: string | undefined,
  repoRootPath: string,
  branch: string,
  worktreePath: string,
) {
  try {
    if (wtPath) {
      await runCommand(
        wtPath,
        ["remove", worktreePath, "--project", repoRootPath, "--force", "--delete-branch"],
        { cwd: repoRootPath },
      );
      return;
    }
    await runCommand("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: repoRootPath,
    });
  } catch {
    // Preserve the original provisioning error; orphan reconciliation can retry cleanup.
  }
}

function runCommand(
  file: string,
  args: string[],
  { cwd, signal }: { cwd: string; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveCommand, rejectCommand) => {
    let settled = false;
    let abort = () => {};
    const child = execFile(
      file,
      args,
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        if (error) {
          const enriched = error as Error & { stdout?: string; stderr?: string };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          rejectCommand(enriched);
        } else {
          resolveCommand({ stdout, stderr });
        }
      },
    );
    abort = () => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      const error = new Error("Worktree provisioning aborted.");
      error.name = "AbortError";
      rejectCommand(error);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

// Output from a failed setup command is evidence that must not be thrown away.
// Provisioning failure rolls the worktree back (cleanupPartialWorktree above),
// so this string is routinely the ONLY surviving record of what broke. It was
// dropped here for a long time: in 2026-09 an apollo-ios CLI/library version
// mismatch surfaced as nothing but `cd mobile && make ios-codegen (exit 2)`,
// and diagnosing it meant re-creating a worktree and re-running the command by
// hand — while every retry destroyed its own evidence again.
//
// Bounded, because a failed `bun install` or `poetry install` emits hundreds of
// lines. Bounded from BOTH ends on purpose: toolchain errors front-load (the
// Apollo mismatch prints first, then usage text), package managers end-load
// (npm/poetry put the "error:" line last). Truncating either end alone loses
// the message for one of those shapes.
const SETUP_OUTPUT_HEAD_LINES = 12;
const SETUP_OUTPUT_TAIL_LINES = 8;
/** Backstop for few-but-enormous lines (minified output, a dumped JSON blob). */
const SETUP_OUTPUT_MAX_CHARS = 2500;

function excerptSetupOutput(output: string) {
  const lines = output.split("\n");
  const kept =
    lines.length <= SETUP_OUTPUT_HEAD_LINES + SETUP_OUTPUT_TAIL_LINES
      ? lines
      : [
          ...lines.slice(0, SETUP_OUTPUT_HEAD_LINES),
          `… [${lines.length - SETUP_OUTPUT_HEAD_LINES - SETUP_OUTPUT_TAIL_LINES} lines omitted] …`,
          ...lines.slice(-SETUP_OUTPUT_TAIL_LINES),
        ];
  const text = kept.join("\n");
  return text.length > SETUP_OUTPUT_MAX_CHARS
    ? `${text.slice(0, SETUP_OUTPUT_MAX_CHARS)}\n… [truncated] …`
    : text;
}

/**
 * Render wt's setup failures as `command (exit N)` plus a bounded stderr excerpt.
 *
 * Exported as the testing seam: `assertWtResult` is module-private and driving
 * it through a fake wt binary would buy nothing over unit-testing the format.
 * wt reports at most one hard setup failure today (it stops at the first), but
 * the field is an array, so multiple errors render as blank-line-separated
 * blocks rather than being silently collapsed.
 */
export function describeWtSetupErrors(setupErrors: NonNullable<WtResult["setupErrors"]>) {
  return setupErrors
    .map((error) => {
      const header = `${error.command ?? "setup command"} (exit ${error.exitCode ?? "unknown"})`;
      const stderr = error.stderr?.trim();
      if (stderr) return `${header}\n${excerptSetupOutput(stderr)}`;
      // Plenty of tools — make recipes, many Go and Python CLIs — diagnose on
      // stdout and leave stderr empty. wt reports both streams, so fall back
      // rather than showing a bare exit code. The provenance goes in the header
      // because labelling stdout content as "stderr" would misdirect whoever
      // goes looking for it in their own terminal.
      const stdout = error.stdout?.trim();
      if (stdout) return `${header} — reported on stdout\n${excerptSetupOutput(stdout)}`;
      return header;
    })
    .join("\n\n");
}

function assertWtResult(result: WtResult, branch: string, worktreePath: string) {
  if (!result.path || resolve(result.path) !== worktreePath) {
    throw httpError(400, `wt returned an unexpected worktree path for ${branch}.`);
  }
  if (result.setupErrors?.length) {
    // The summary stays on line one so surfaces that render only the first line
    // degrade to exactly the old message rather than to a fragment of stderr.
    throw httpError(
      400,
      `wt created ${branch}, but project provisioning failed:\n${describeWtSetupErrors(result.setupErrors)}`,
    );
  }
}

function commandErrorDetail(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const commandError = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
  const stderr = String(commandError.stderr ?? "").trim();
  const stdout = String(commandError.stdout ?? "").trim();
  return stderr || stdout || error.message;
}

function worktreeSlug(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._/-]+/g, "-")
      .replace(/\/{2,}/g, "/")
      .replace(/-{2,}/g, "-")
      .replace(/^[./-]+|[./-]+$/g, "")
      .slice(0, 48) || "session"
  );
}
