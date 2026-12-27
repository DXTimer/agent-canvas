import {
  planSessionWorkspaceLineageCleanup,
  type FilesystemContextRecord,
  type SessionRecord,
  type SessionStatus,
  type SessionWorkspaceCopy,
  type WorkspaceCleanupOperation,
} from "@agent-canvas/shared";

const ACTIVE_STATUSES = new Set<SessionStatus>([
  "created",
  "queued",
  "starting",
  "running",
  "needs_attention",
  "stopping",
]);

export type BulkCleanupTarget = {
  contextId: string;
  contextHint: SessionWorkspaceCopy;
  ownerSessionId: string;
  referencingSessionIds: string[];
};

export type BulkSessionCleanupPlan = {
  selectedContextCount: number;
  cleanupTargets: BulkCleanupTarget[];
  deleteAndCleanupTargets: BulkCleanupTarget[];
};

export function buildBulkSessionCleanupPlan({
  selectedSessionIds,
  sessions,
  contexts,
  workspaceCleanups = [],
}: {
  selectedSessionIds: string[];
  sessions: SessionRecord[];
  contexts: FilesystemContextRecord[];
  workspaceCleanups?: WorkspaceCleanupOperation[];
}): BulkSessionCleanupPlan {
  const selectedIds = new Set(selectedSessionIds);
  const removedContextIds = new Set(
    workspaceCleanups
      .filter((operation) => operation.phase === "cleaned")
      .map((operation) => operation.contextId),
  );
  const selectedSessions = sessions.filter((session) => selectedIds.has(session.id));
  const referencingSessionIdsByContext = new Map<string, Set<string>>();
  for (const session of sessions) {
    const lineage = planSessionWorkspaceLineageCleanup({ session, contexts });
    for (const copy of lineage.copies) {
      const references = referencingSessionIdsByContext.get(copy.contextId) ?? new Set<string>();
      references.add(session.id);
      referencingSessionIdsByContext.set(copy.contextId, references);
    }
  }
  const selectedCopyIds = new Set<string>();
  const targetsByContext = new Map<string, BulkCleanupTarget>();
  for (const session of selectedSessions) {
    const plan = planSessionWorkspaceLineageCleanup({ session, contexts });
    for (const copy of plan.copies) selectedCopyIds.add(copy.contextId);
    for (const target of plan.targets) {
      if (removedContextIds.has(target.contextId)) continue;
      const existing = targetsByContext.get(target.contextId);
      if (existing) {
        if (!existing.referencingSessionIds.includes(session.id)) {
          existing.referencingSessionIds.push(session.id);
        }
        continue;
      }
      targetsByContext.set(target.contextId, {
        ...target,
        ownerSessionId: target.contextHint.ownerSessionId ?? session.id,
        referencingSessionIds: [session.id],
      });
    }
  }
  const cleanupTargets: BulkCleanupTarget[] = [];
  const deleteAndCleanupTargets: BulkCleanupTarget[] = [];

  for (const target of targetsByContext.values()) {
    const allReferencingSessionIds = [
      ...(referencingSessionIdsByContext.get(target.contextId) ?? []),
    ];
    target.referencingSessionIds = allReferencingSessionIds;
    const exclusivelySelected = allReferencingSessionIds.every((sessionId) =>
      selectedIds.has(sessionId),
    );
    const owningSessions = sessions.filter((session) =>
      allReferencingSessionIds.includes(session.id),
    );
    if (
      exclusivelySelected &&
      !owningSessions.some((session) => ACTIVE_STATUSES.has(session.status))
    ) {
      cleanupTargets.push(target);
    }
    if (exclusivelySelected) {
      deleteAndCleanupTargets.push(target);
    }
  }

  return {
    selectedContextCount: selectedCopyIds.size,
    cleanupTargets,
    deleteAndCleanupTargets,
  };
}
