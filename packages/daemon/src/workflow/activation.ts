import type { WorkflowActionsOptions } from "./actions";
import type { WorkflowPreparation } from "./preparation";
import type { WorkflowPrimitiveDeploymentActions } from "./primitive-deployment-actions";
import type { createWorkflowPrimitivesCoordinator } from "./primitives-coordinator";
import { httpError } from "../http";

/** One user action: validate, prepare external reception, then enable the exact local version. */
export function createPreparedWorkflowActivation(input: {
  preparation: WorkflowPreparation;
  deployments: WorkflowPrimitiveDeploymentActions;
  coordinator: ReturnType<typeof createWorkflowPrimitivesCoordinator>;
}) {
  const activating = new Set<string>();
  const activate: NonNullable<WorkflowActionsOptions["activatePreparedWorkflow"]> = async ({
    draft,
    actor,
    publish,
  }) => {
    if (
      draft.executable.documentSchemaVersion !== 5 ||
      !draft.executable.steps.some((step) => step.kind === "event_loop")
    )
      return publish(true);
    if (actor.kind !== "human")
      throw httpError(403, "Activate the workflow from its operator control.");
    if (activating.has(draft.workflowId))
      throw httpError(409, "This workflow is already activating.");
    activating.add(draft.workflowId);
    try {
      const blockers = input.preparation.issues(draft.workflowId, draft.executable);
      if (blockers.length) throw httpError(409, blockers.map((issue) => issue.message).join(" "));
      const runtime = draft.executable.primitives.runtime!;
      const prepared = publish(false);
      await input.deployments.preflight(prepared.version, runtime.inputs);
      // Do not consume events against a newly authorized release until its
      // exact runtime is installed. Failed activation stays visibly inactive.
      input.preparation.disableTriggers(draft.executable);
      await input.preparation.activateTriggers(prepared.version);
      const undoReception = input.preparation.enableTriggers(draft.executable);
      let activated: typeof prepared | undefined;
      try {
        input.coordinator.install(
          {
            snapshot: {
              workflowId: draft.workflowId,
              version: prepared.version.version,
              digest: prepared.version.digest,
              sourceDraftRevision: prepared.version.sourceDraftRevision,
              executable: prepared.version.executable,
              executableSnapshot: prepared.version.executableSnapshot,
            },
            ...runtime,
          },
          actor,
          "Activate prepared workflow",
          () => {
            // Store revision checks run inside the runtime installation transaction.
            // A changed draft cannot become active after an asynchronous source check.
            activated = publish(true);
          },
        );
      } catch (error) {
        undoReception();
        throw error;
      }
      if (!activated) throw new Error("Workflow activation did not select its prepared version.");
      return activated;
    } finally {
      activating.delete(draft.workflowId);
    }
  };
  return activate;
}
