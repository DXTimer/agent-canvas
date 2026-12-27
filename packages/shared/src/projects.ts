export type FilesystemContextType =
  | "repo_main"
  | "repo_worktree"
  | "controlled_workspace"
  | "arbitrary_directory";

/** Relocation capsules are managed directories, not registered Git worktrees. */
export const RELOCATED_WORKSPACE_CONTEXT_TYPE = "controlled_workspace" as const;

export type RepoMetadata = {
  root?: string;
  branch?: string;
  remote?: string;
  isWorktree?: boolean;
};

export type FilesystemContextRecord = {
  id: string;
  hostId: string;
  path: string;
  type: FilesystemContextType;
  label: string;
  repo?: RepoMetadata;
  ownerSessionId?: string;
  createdFromContextId?: string;
  managedBy?: "agent-canvas" | "external" | "user";
  cleanupPolicy?: "retain" | "delete_when_unreferenced";
  createdAt: string;
  lastUsedAt: string;
};

/**
 * Portable identity for one filesystem copy in a relocated session's lineage.
 * This intentionally carries no credentials or host-local runtime state.
 */
export type SessionWorkspaceCopy = {
  contextId: string;
  hostId: string;
  path: string;
  type: FilesystemContextType;
  managedBy?: FilesystemContextRecord["managedBy"];
  ownerSessionId?: string;
  createdFromContextId?: string;
  createdAt?: string;
  removedAt?: string;
};

export type SessionWorkspaceCleanupTarget = {
  contextId: string;
  contextHint: SessionWorkspaceCopy;
};

export type ProtectedSessionWorkspaceCopy = {
  copy: SessionWorkspaceCopy;
  reason: "unmanaged" | "unsupported_type" | "already_removed";
};

export function appendSessionWorkspaceCopy(
  copies: SessionWorkspaceCopy[] | undefined,
  next: SessionWorkspaceCopy,
) {
  const existing = (copies ?? []).find((copy) => copy.contextId === next.contextId);
  if (existing) {
    return (copies ?? []).map((copy) =>
      copy.contextId === next.contextId
        ? {
            ...next,
            ...existing,
            managedBy: existing.managedBy ?? next.managedBy,
            ownerSessionId: existing.ownerSessionId ?? next.ownerSessionId,
            removedAt: existing.removedAt ?? next.removedAt,
          }
        : copy,
    );
  }
  return [...(copies ?? []), next];
}

export function markSessionWorkspaceCopyRemoved(
  copies: SessionWorkspaceCopy[] | undefined,
  contextId: string,
  removedAt: string,
) {
  return (copies ?? []).map((copy) =>
    copy.contextId === contextId && !copy.removedAt ? { ...copy, removedAt } : copy,
  );
}

/**
 * Plan cleanup from the portable lineage ledger. Unknown ownership is protected:
 * callers must never infer that a legacy workspace is Agent Canvas managed.
 */
export function planSessionWorkspaceLineageCleanup({
  session,
  contexts = [],
}: {
  session: {
    contextId: string;
    contextSnapshot?: { workspaceCopies?: SessionWorkspaceCopy[] };
  };
  contexts?: FilesystemContextRecord[];
}) {
  const copies = new Map<string, SessionWorkspaceCopy>();
  for (const copy of session.contextSnapshot?.workspaceCopies ?? []) {
    copies.set(copy.contextId, copy);
  }
  const current = contexts.find((context) => context.id === session.contextId);
  if (current && !copies.has(current.id)) {
    copies.set(current.id, {
      contextId: current.id,
      hostId: current.hostId,
      path: current.path,
      type: current.type,
      managedBy: current.managedBy,
      ownerSessionId: current.ownerSessionId,
      createdFromContextId: current.createdFromContextId,
      createdAt: current.createdAt,
    });
  }

  const targets: SessionWorkspaceCleanupTarget[] = [];
  const protectedCopies: ProtectedSessionWorkspaceCopy[] = [];
  for (const copy of copies.values()) {
    if (copy.removedAt) {
      protectedCopies.push({ copy, reason: "already_removed" });
    } else if (copy.managedBy !== "agent-canvas") {
      protectedCopies.push({ copy, reason: "unmanaged" });
    } else if (copy.type !== "repo_worktree" && copy.type !== "controlled_workspace") {
      protectedCopies.push({ copy, reason: "unsupported_type" });
    } else {
      targets.push({ contextId: copy.contextId, contextHint: copy });
    }
  }
  return { copies: [...copies.values()], targets, protectedCopies };
}

export type WorkspaceCleanupResponse = {
  contextId: string;
  path: string;
  removed: boolean;
  hooks: string[];
};

export type WorkspaceCleanupPhase =
  | "queued"
  | "inspecting"
  | "removing"
  | "finalizing"
  | "cleaned"
  | "failed"
  | "canceling"
  | "canceled";

export type WorkspaceCleanupOperation = {
  id: string;
  idempotencyKey: string;
  contextId: string;
  hostId: string;
  repositoryKey: string;
  path: string;
  phase: WorkspaceCleanupPhase;
  message: string;
  queuePosition?: number;
  removed?: boolean;
  hooks?: string[];
  error?: string;
  ownerSessionId?: string;
  cleanupIntent?: "done" | "discarded" | "delete";
  cleanupIntentId?: string;
  discardChanges?: boolean;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  nextAttemptAt?: string;
  supersedesOperationId?: string;
  supersededByOperationId?: string;
  lineageProjectedAt?: string;
};

export type EnqueueWorkspaceCleanupRequest = {
  idempotencyKey: string;
  contextId: string;
  /** Allows a durable operation to be queued while the owning host is offline. */
  contextHint?: SessionWorkspaceCopy;
  ownerSessionId?: string;
  cleanupIntent?: "done" | "discarded" | "delete";
  /** Exact disposition/batch identity; compare by equality, never wall-clock ordering. */
  cleanupIntentId?: string;
  /** Explicit destructive confirmation; only valid for discard/delete cleanup. */
  discardChanges?: boolean;
  /** Explicitly replaces the exact queued blocker after stronger confirmation. */
  supersedeOperationId?: string;
};

export type WorkspaceCopyRemovalReceipt = {
  sessionId: string;
  contextId: string;
  ownerHostId: string;
  removedAt: string;
};

export type WorkspaceCleanupOperationResponse = {
  operation: WorkspaceCleanupOperation;
};

export type ProjectRecord = {
  id: string;
  name: string;
  repoUrl?: string;
  defaultBranch: string;
  createdAt: string;
};

export type ProjectDeploymentRecord = {
  /** Session worktrees cannot be used as prepared browser launch roots. */
  ownerSessionId?: string;
  id: string;
  projectId: string;
  hostId: string;
  contextId: string;
  path: string;
  branch: string;
  commit: string;
  dirty: boolean;
  worktrees: number;
  /** Whether wt can find a project provisioning config for this checkout. */
  wtProvisioned?: boolean;
  syncedAt: string;
};

export type AddProjectRequest = {
  name: string;
  source: { kind: "git"; repoUrl: string } | { kind: "local"; path: string };
  deployments: { hostId: string; path?: string }[];
};

export type SetupDeploymentRequest = {
  projectId: string;
  hostId: string;
  path?: string;
};
