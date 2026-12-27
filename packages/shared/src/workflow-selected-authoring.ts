import type { RuntimeAdapter } from "./runtime";
import type { SessionLaunchResponse } from "./sessions";

/**
 * Stable, collision-safe identity for a dependency edge. The component IDs are
 * encoded as a JSON tuple so valid step IDs containing `:` cannot collapse
 * distinct edges into the same UI or authoring selection.
 */
export function workflowDependencyEdgeId(sourceStepId: string, targetStepId: string) {
  return `dependency:${JSON.stringify([sourceStepId, targetStepId])}`;
}

/**
 * A graph selection is authoring context, not a capability grant. The daemon
 * resolves this stable UI identifier against the canonical draft before it
 * launches the agent session.
 */
export type WorkflowAuthoringSelection =
  | { kind: "node"; nodeId: string }
  | { kind: "edge"; edgeId: string }
  | { kind: "handler" };

export type StartSelectedWorkflowAuthoringRequest = {
  /** Reuses the durable session-launch queue's retry and deduplication key. */
  idempotencyKey: string;
  /** Executable revision the selected node or edge was read from. */
  expectedRevision: number;
  selection: WorkflowAuthoringSelection;
  /** Optional local-handler scope within the owning draft. */
  handlerId?: string;
  /** The operator's requested change, kept deliberately separate from graph state. */
  objective: string;
  /** Reuses ordinary real-session routing; callers cannot supply a free-form prompt. */
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId?: string;
  hostId?: string;
  contextId?: string;
};

export type StartSelectedWorkflowAuthoringResponse = SessionLaunchResponse & {
  proposalId?: string;
};
