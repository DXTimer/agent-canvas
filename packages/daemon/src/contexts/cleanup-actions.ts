import { execFile } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  FilesystemContextRecord,
  SessionRecord,
  SessionStatus,
  WorkspaceCleanupResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { commandPath } from "../system/commands";
import { resolveWtProvisioningAsync } from "./wt-provisioning";
import { findPenvRecordByRoot } from "../preview/ledger";
import { canonicalRoot, hasPreviewScripts } from "../preview/environment";
import { deleteContext, type ContextStoreDatabase } from "./store";

const activeSessionStatuses = new Set<SessionStatus>([
  "created",
  "queued",
  "starting",
  "running",
  "needs_attention",
  "stopping",
]);

const execFileAsync = promisify(execFile);

export type WorkspaceCleanupProgress = {
  phase: "inspecting" | "removing" | "finalizing";
  message: string;
};

export type WorkspaceCleanupRuntimeOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: WorkspaceCleanupProgress) => void;
  targetHostId?: string;
  ownerSessionId?: string;
  cleanupIntent?: "done" | "discarded" | "delete";
  discardChanges?: boolean;
};

type RemoveWorkspaceContext = (
  context: FilesystemContextRecord,
  contexts: FilesystemContextRecord[],
  options?: WorkspaceCleanupRuntimeOptions & { wtPath?: string },
) => boolean | Promise<boolean>;

export type WorkspaceRemovalInspection = {
  hasUncommittedChanges: boolean;
  unpushedCommitCount: number;
};

type InspectWorkspaceContext = (
  context: FilesystemContextRecord,
  options?: WorkspaceCleanupRuntimeOptions,
) => WorkspaceRemovalInspection | Promise<WorkspaceRemovalInspection>;

export async function inspectWorkspaceContext(
  context: FilesystemContextRecord,
  { signal }: WorkspaceCleanupRuntimeOptions = {},
): Promise<WorkspaceRemovalInspection> {
  if (context.type !== "repo_worktree") {
    return { hasUncommittedChanges: false, unpushedCommitCount: 0 };
  }
  throwIfAborted(signal);
  const [{ stdout: status }, { stdout: unpushed }] = await Promise.all([
    execFileAsync("git", ["-C", context.path, "status", "--porcelain"], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      signal,
    }),
    execFileAsync(
      "git",
      ["-C", context.path, "rev-list", "--count", "HEAD", "--not", "--remotes"],
      {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        signal,
      },
    ),
  ]);
  return {
    hasUncommittedChanges: Boolean(status.trim()),
    unpushedCommitCount: Math.max(0, Number.parseInt(unpushed.trim(), 10) || 0),
  };
}

export async function removeWorkspaceContext(
  context: FilesystemContextRecord,
  contexts: FilesystemContextRecord[],
  { signal, wtPath = commandPath("wt") }: WorkspaceCleanupRuntimeOptions & { wtPath?: string } = {},
) {
  throwIfAborted(signal);

  if (context.type === "repo_worktree") {
    const baseContext = contexts.find((candidate) => candidate.id === context.createdFromContextId);
    const cwd = baseContext?.path ?? dirname(context.path);
    const repoRoot = baseContext?.repo?.root ?? cwd;
    const wtProvisioning = wtPath ? await resolveWtProvisioningAsync(repoRoot, signal) : undefined;
    const projectPath = wtProvisioning?.projectPath ?? repoRoot;
    const pathWasPresent = await pathExists(context.path);
    const wasRegistered = await isRegisteredWorktree(projectPath, context.path, signal);

    if (!pathWasPresent && !wasRegistered) return false;

    // Destroy the preview environment BEFORE the worktree goes: `penv destroy`
    // resolves the env id from cwd and runs the repo's `.preview/teardown.sh`
    // from inside the worktree, so once `wt remove` has run there is nothing
    // left to tear down and the database, cache indices and topics leak
    // silently. A failure here fails the whole cleanup and leaves the worktree
    // in place — a loud, retryable stop beats a quiet leak, which is exactly
    // what a repo's own `|| true` teardown hook produces.
    if (pathWasPresent) await destroyPreviewEnvironment(context.path, signal);

    if (wasRegistered) {
      if (wtPath && wtProvisioning) {
        await execFileAsync(
          wtPath,
          [
            "remove",
            context.path,
            "--project",
            wtProvisioning.projectPath,
            "--force",
            "--delete-branch",
          ],
          {
            cwd: wtProvisioning.projectPath,
            encoding: "utf8",
            maxBuffer: 10 * 1024 * 1024,
            signal,
          },
        );
      } else {
        await execFileAsync(
          "git",
          ["-C", projectPath, "worktree", "remove", "--force", context.path],
          {
            encoding: "utf8",
            maxBuffer: 10 * 1024 * 1024,
            signal,
          },
        );
      }
      throwIfAborted(signal);
      if (await isRegisteredWorktree(projectPath, context.path, signal)) {
        throw new Error(`Worktree is still registered after cleanup: ${context.path}`);
      }
    }

    if (await pathExists(context.path)) {
      await rm(context.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
    throwIfAborted(signal);
    if (await pathExists(context.path)) {
      throw new Error(`Worktree directory still exists after cleanup: ${context.path}`);
    }
    if (await isRegisteredWorktree(projectPath, context.path, signal)) {
      throw new Error(`Worktree is still registered after cleanup: ${context.path}`);
    }
    return true;
  }

  if (context.type === "controlled_workspace") {
    if (!(await pathExists(context.path))) return false;
    await rm(context.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    throwIfAborted(signal);
    if (await pathExists(context.path)) {
      throw new Error(`Managed workspace still exists after cleanup: ${context.path}`);
    }
    return true;
  }

  throw httpError(400, `Context type cannot be cleaned up as a workspace: ${context.type}`);
}

export function createContextCleanupActions({
  db,
  listContexts,
  listSessions,
  removeWorkspace = removeWorkspaceContext,
  inspectWorkspace = inspectWorkspaceContext,
  preserveSessionContext = () => undefined,
  markSessionContextRemoved = () => undefined,
  runWorkspaceCleanupHooks = async () => [],
  wtPath = commandPath("wt"),
}: {
  db: ContextStoreDatabase;
  listContexts: () => FilesystemContextRecord[];
  listSessions: () => SessionRecord[];
  removeWorkspace?: RemoveWorkspaceContext;
  inspectWorkspace?: InspectWorkspaceContext;
  preserveSessionContext?: (context: FilesystemContextRecord) => void;
  markSessionContextRemoved?: (context: FilesystemContextRecord) => void;
  runWorkspaceCleanupHooks?: (context: FilesystemContextRecord) => Promise<string[]>;
  wtPath?: string;
}) {
  const cleanupContext = async (
    contextId: string,
    runtimeOptions: WorkspaceCleanupRuntimeOptions = {},
  ): Promise<WorkspaceCleanupResponse> => {
    throwIfAborted(runtimeOptions.signal);
    runtimeOptions.onProgress?.({
      phase: "inspecting",
      message: "Checking workspace removal safety…",
    });
    const contexts = listContexts();
    const context = contexts.find((candidate) => candidate.id === contextId);
    if (!context) throw httpError(404, `Unknown context: ${contextId}`);
    if (context.managedBy !== "agent-canvas") {
      throw httpError(409, "Only Agent Canvas managed contexts can be removed.");
    }
    if (
      runtimeOptions.discardChanges &&
      runtimeOptions.cleanupIntent !== "discarded" &&
      runtimeOptions.cleanupIntent !== "delete"
    ) {
      throw httpError(400, "Discarding workspace changes requires discard or delete cleanup.");
    }
    if (
      runtimeOptions.discardChanges &&
      (!runtimeOptions.ownerSessionId || context.ownerSessionId !== runtimeOptions.ownerSessionId)
    ) {
      throw httpError(409, "Discard confirmation does not match the managed workspace owner.");
    }

    const hasLineageConfirmation =
      Boolean(runtimeOptions.cleanupIntent) &&
      Boolean(runtimeOptions.ownerSessionId) &&
      context.ownerSessionId === runtimeOptions.ownerSessionId;

    const referencingSessions = listSessions().filter(
      (session) => session.contextId === context.id,
    );
    const activeSessions = referencingSessions.filter(
      (session) =>
        activeSessionStatuses.has(session.status) &&
        !(
          hasLineageConfirmation &&
          session.id === runtimeOptions.ownerSessionId &&
          session.placement?.ownerHostId &&
          session.placement.ownerHostId !== context.hostId
        ),
    );
    if (activeSessions.length) {
      throw httpError(409, "Workspace has active sessions and cannot be removed.");
    }

    const undisposedSessions = referencingSessions.filter(
      (session) =>
        (!session.disposition || session.disposition === "open") &&
        !(hasLineageConfirmation && session.id === runtimeOptions.ownerSessionId),
    );
    if (undisposedSessions.length) {
      throw httpError(
        409,
        "Mark every session using this workspace done or discarded before removing it.",
      );
    }

    preserveSessionContext(context);
    const inspection = await inspectWorkspace(context, runtimeOptions);
    if (
      (inspection.hasUncommittedChanges || inspection.unpushedCommitCount > 0) &&
      !runtimeOptions.discardChanges &&
      !(
        referencingSessions.length > 0 &&
        referencingSessions.every((session) => session.disposition === "discarded")
      )
    ) {
      const risks = [
        inspection.hasUncommittedChanges ? "uncommitted changes" : "",
        inspection.unpushedCommitCount > 0
          ? `${inspection.unpushedCommitCount} local-only commit${inspection.unpushedCommitCount === 1 ? "" : "s"}`
          : "",
      ].filter(Boolean);
      throw httpError(
        409,
        `Workspace has ${risks.join(" and ")}. Mark every referencing session discarded to confirm removal.`,
      );
    }

    const hooks = await runWorkspaceCleanupHooks(context);
    throwIfAborted(runtimeOptions.signal);
    runtimeOptions.onProgress?.({
      phase: "removing",
      message:
        context.type === "repo_worktree"
          ? "Removing the worktree with wt…"
          : "Removing the managed workspace…",
    });
    const removed = await removeWorkspace(context, contexts, {
      ...runtimeOptions,
      wtPath,
    });
    throwIfAborted(runtimeOptions.signal);
    runtimeOptions.onProgress?.({
      phase: "finalizing",
      message: "Finalizing workspace removal…",
    });
    deleteContext(db, context.id);
    markSessionContextRemoved(context);
    return { contextId: context.id, path: context.path, removed, hooks };
  };

  return { cleanupContext };
}

async function pathExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isRegisteredWorktree(
  projectPath: string,
  worktreePath: string,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const { stdout } = await execFileAsync(
    "git",
    ["-C", projectPath, "worktree", "list", "--porcelain", "-z"],
    {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      signal,
    },
  );
  const targetPath = resolve(worktreePath);
  return stdout
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .some((field) => resolve(field.slice("worktree ".length)) === targetPath);
}

function throwIfAborted(signal?: AbortSignal) {
  if (!signal?.aborted) return;
  const error = new Error("Workspace cleanup was canceled.");
  error.name = "AbortError";
  throw error;
}

/**
 * Run `penv destroy` for a worktree that is about to be removed.
 *
 * No-op when penv is absent, the repo defines no `.preview/` lifecycle, or the
 * ledger holds no record for this root — an environment that was never
 * provisioned has nothing to release. Anything else that goes wrong throws:
 * the caller must not remove the worktree over a failed teardown.
 */
/** Matches the HTTP destroy path's ceiling. */
const PENV_DESTROY_TIMEOUT_MS = 120_000;

async function destroyPreviewEnvironment(worktreePath: string, signal?: AbortSignal) {
  const penvPath = commandPath("penv");
  if (!penvPath) return;
  const root = await canonicalRoot(worktreePath);
  if (!(await hasPreviewScripts(root))) return;
  if (!(await findPenvRecordByRoot(root))) return;

  try {
    await execFileAsync(penvPath, ["destroy", "--json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      signal,
      // teardown.sh is arbitrary repo code, and `DROP DATABASE` blocks for as
      // long as any connection is open. The cleanup queue's AbortController
      // only fires on an explicit cancel, so without a timeout a hung teardown
      // pins the operation at "removing…" forever and holds its queue slot
      // with no automatic recovery.
      timeout: PENV_DESTROY_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const detail =
      (error as { stderr?: string; stdout?: string }).stderr?.trim() ||
      (error as { stdout?: string }).stdout?.trim() ||
      (error as Error).message;
    throw new Error(
      `penv destroy failed for ${root}; its database, cache indices and ports were NOT released, ` +
        `so the worktree was left in place. Fix and retry, or run \`penv destroy --force\` there. ${detail}`,
      { cause: error },
    );
  }
}
