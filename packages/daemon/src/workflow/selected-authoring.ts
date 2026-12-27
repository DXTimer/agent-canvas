import {
  canonicalWorkflowJson,
  type StartSelectedWorkflowAuthoringRequest,
  type StartSelectedWorkflowAuthoringResponse,
  type WorkflowAuthoredDraft,
  type WorkflowAuthoredExecutableDocument,
  workflowDependencyEdgeId,
} from "@agent-canvas/shared";
import type { SessionLaunchResponse, StartSessionRequest } from "@agent-canvas/shared";
import { httpError } from "../http";
import type { WorkflowStore } from "./store";
import { workflowAuthoringInstructions } from "./authoring-instructions";

type CanonicalSelectionContext = {
  selection: StartSelectedWorkflowAuthoringRequest["selection"];
  selected: unknown;
  dependencies: readonly { sourceStepId: string; targetStepId: string }[];
  bindings: WorkflowAuthoredExecutableDocument["dataBindings"];
};

function bindingEdgeId(bindingId: string) {
  return `binding:${bindingId}`;
}

function resolveSelection(
  draft: WorkflowAuthoredDraft,
  selection: StartSelectedWorkflowAuthoringRequest["selection"],
) {
  if (selection.kind === "handler")
    return {
      selection,
      selected: { title: draft.executable.title },
      dependencies: [],
      bindings: [],
    } satisfies CanonicalSelectionContext;
  const steps = new Map(draft.executable.steps.map((step) => [step.id, step]));
  if (selection.kind === "node") {
    const step = steps.get(selection.nodeId);
    if (!step) {
      throw httpError(
        409,
        `Selected step ${selection.nodeId} is no longer present. Reload the draft.`,
      );
    }
    return {
      selection,
      selected: step,
      dependencies: draft.executable.steps.flatMap((target) =>
        target.dependsOn.some((edge) => (typeof edge === "string" ? edge : edge.stepId) === step.id)
          ? [{ sourceStepId: step.id, targetStepId: target.id }]
          : step.dependsOn.some(
                (edge) => (typeof edge === "string" ? edge : edge.stepId) === target.id,
              )
            ? [{ sourceStepId: target.id, targetStepId: step.id }]
            : [],
      ),
      bindings: draft.executable.dataBindings.filter(
        (binding) =>
          (binding.source.kind === "step_output" && binding.source.stepId === step.id) ||
          (binding.target.kind === "step_input" && binding.target.stepId === step.id),
      ),
    } satisfies CanonicalSelectionContext;
  }

  const binding = draft.executable.dataBindings.find(
    (candidate) => bindingEdgeId(candidate.id) === selection.edgeId,
  );
  if (binding) {
    return {
      selection,
      selected: binding,
      dependencies:
        binding.source.kind === "step_output" && binding.target.kind === "step_input"
          ? [{ sourceStepId: binding.source.stepId, targetStepId: binding.target.stepId }]
          : [],
      bindings: [binding],
    } satisfies CanonicalSelectionContext;
  }

  const dependency = draft.executable.steps
    .flatMap((target) =>
      target.dependsOn.map((edge) => ({
        sourceStepId: typeof edge === "string" ? edge : edge.stepId,
        targetStepId: target.id,
      })),
    )
    .find(
      (candidate) =>
        workflowDependencyEdgeId(candidate.sourceStepId, candidate.targetStepId) ===
        selection.edgeId,
    );
  if (!dependency) {
    throw httpError(
      409,
      `Selected edge ${selection.edgeId} is no longer present. Reload the draft.`,
    );
  }
  return {
    selection,
    selected: dependency,
    dependencies: [dependency],
    bindings: draft.executable.dataBindings.filter(
      (binding) =>
        binding.source.kind === "step_output" &&
        binding.target.kind === "step_input" &&
        binding.source.stepId === dependency.sourceStepId &&
        binding.target.stepId === dependency.targetStepId,
    ),
  } satisfies CanonicalSelectionContext;
}

function renderSelectedAuthoringPrompt({
  executable,
  draft,
  selection,
  objective,
}: {
  executable: WorkflowAuthoredExecutableDocument;
  draft: WorkflowAuthoredDraft;
  selection: CanonicalSelectionContext;
  objective: string;
}) {
  const context = canonicalWorkflowJson({
    workflowId: draft.workflowId,
    draftRevision: draft.revision,
    documentSchemaVersion: executable.documentSchemaVersion,
    title: executable.title,
    selected: selection,
    ...(executable.documentSchemaVersion === 5 ? { primitives: executable.primitives } : {}),
  });
  return [
    workflowAuthoringInstructions(),
    `Help me edit standalone workflow ${draft.workflowId} at draft revision ${draft.revision}.`,
    "The selected graph element below is editing context, not a restriction on valid workflow mutations.",
    "Read the current draft through the Agent Canvas workflow tools before mutating it. Use atomic draft mutations with the exact current executable and layout revisions. Explain the precise mutation/audit result to me after a successful save.",
    "Do not activate or run the workflow. Draft edits do not change active behavior; activation remains an explicit operator action.",
    "If the requested behavior needs schema v5, use the explicit upgrade_document_schema mutation before add_step_v5, replace_step_v5, or replace_primitives. Check current activation support through discovery; do not ask the user to choose a schema version.",
    `Operator objective: ${objective}`,
    `Canonical selected context:\n${context}`,
  ].join("\n\n");
}

export function createSelectedWorkflowAuthoringActions({
  store,
  launchAuthoringSession,
  stageAuthoringProposal,
}: {
  store: WorkflowStore;
  /**
   * Composition injects the established authoring-session path here. This
   * module deliberately does not bypass its actor, context, profile, or grant
   * checks by calling a lower-level session constructor.
   */
  launchAuthoringSession: (
    idempotencyKey: string,
    request: StartSessionRequest,
  ) => Promise<SessionLaunchResponse>;
  stageAuthoringProposal?: (
    draft: WorkflowAuthoredDraft,
    request: StartSelectedWorkflowAuthoringRequest,
    selection: CanonicalSelectionContext,
  ) => Promise<StartSelectedWorkflowAuthoringResponse>;
}) {
  const start = async (
    workflowId: string,
    request: StartSelectedWorkflowAuthoringRequest,
  ): Promise<StartSelectedWorkflowAuthoringResponse> => {
    const draft = store.getWorkflowDraft(workflowId);
    if (!draft) throw httpError(404, `Workflow draft ${workflowId} does not exist.`);
    if (draft.revision !== request.expectedRevision) {
      throw httpError(
        409,
        `Workflow draft revision changed from ${request.expectedRevision} to ${draft.revision}. Reload the draft and select the element again.`,
      );
    }
    const handler =
      request.handlerId && draft.executable.documentSchemaVersion === 5
        ? draft.executable.localHandlers?.find((handler) => handler.id === request.handlerId)
        : undefined;
    if (request.handlerId && !handler)
      throw httpError(
        409,
        "Selected local handler is no longer present. Reload the draft or make a local copy of the library handler.",
      );
    if (request.selection.kind === "handler" && !handler)
      throw httpError(409, "Choose a local handler before editing it.");
    const selection = {
      ...resolveSelection(
        handler
          ? {
              ...draft,
              executable: handler.document,
              layout: handler.layout ?? { steps: [], groups: [] },
            }
          : draft,
        request.selection,
      ),
      ...(handler ? { handler: { id: handler.id, title: handler.title } } : {}),
    };
    if (stageAuthoringProposal) return stageAuthoringProposal(draft, request, selection);
    const session = await launchAuthoringSession(request.idempotencyKey, {
      hostId: request.hostId,
      contextId: request.contextId,
      runtimeAdapter: request.runtimeAdapter,
      providerInstanceId: request.providerInstanceId,
      title: `Author · ${draft.executable.title}`,
      prompt: renderSelectedAuthoringPrompt({
        executable: draft.executable,
        draft,
        selection,
        objective: request.objective,
      }),
      mode: "real",
    });
    return session;
  };

  return { start };
}
