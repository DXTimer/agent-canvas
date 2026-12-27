import type {
  FilesystemContextRecord,
  WorkflowEvaluationContextRevisionQuery,
  WorkflowEvaluationContextRevisionResponse,
  WorkflowEvaluationContextRevisionUnavailableReason,
} from "@agent-canvas/shared";

const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type EvaluationContextWorkspaceProbe = {
  checkout: { kind: "git"; headSha: string } | { kind: "directory" };
  dirtyPaths: readonly string[];
};

export type WorkflowEvaluationContextRevisionActions = {
  read: (
    query: WorkflowEvaluationContextRevisionQuery,
  ) => Promise<WorkflowEvaluationContextRevisionResponse>;
};

function unavailable(
  query: WorkflowEvaluationContextRevisionQuery,
  reason: WorkflowEvaluationContextRevisionUnavailableReason,
): WorkflowEvaluationContextRevisionResponse {
  return {
    hostId: query.hostId,
    contextId: query.contextId,
    eligible: false,
    reason,
  };
}

/**
 * Resolve the exact current revision of a local execution context at request
 * time. The client supplies only an identity pair: the daemon selects the
 * persisted context, validates its local ownership, and probes its checkout.
 * Nothing is cached or persisted here, so each read revalidates availability
 * and the comparison start path remains responsible for its own later probe.
 */
export function createWorkflowEvaluationContextRevisionActions({
  localHostId,
  listContexts,
  readWorkspaceProbe,
  assertLocalPathApproved,
}: {
  localHostId: string;
  listContexts: () => FilesystemContextRecord[];
  readWorkspaceProbe: (path: string) => Promise<EvaluationContextWorkspaceProbe>;
  assertLocalPathApproved: (path: string, action: string) => void;
}): WorkflowEvaluationContextRevisionActions {
  return {
    read: async (query) => {
      if (query.hostId !== localHostId) return unavailable(query, "host_unavailable");
      const context = listContexts().find((candidate) => candidate.id === query.contextId);
      if (!context || context.hostId !== localHostId) {
        return unavailable(query, "context_unavailable");
      }

      let workspace: EvaluationContextWorkspaceProbe;
      try {
        assertLocalPathApproved(context.path, "Read workflow evaluation context revision");
        workspace = await readWorkspaceProbe(context.path);
      } catch {
        return unavailable(query, "context_unavailable");
      }
      if (workspace.checkout.kind !== "git") {
        return unavailable(query, "context_not_repository");
      }
      if (workspace.dirtyPaths.length > 0) return unavailable(query, "context_dirty");
      const contextRevisionId = workspace.checkout.headSha.trim();
      if (!GIT_OBJECT_ID.test(contextRevisionId)) {
        return unavailable(query, "revision_unavailable");
      }
      return {
        hostId: query.hostId,
        contextId: query.contextId,
        eligible: true,
        contextRevisionId,
      };
    },
  };
}
