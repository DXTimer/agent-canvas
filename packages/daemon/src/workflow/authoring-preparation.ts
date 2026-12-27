import { z } from "zod";
import { workflowTriggerSetupSchema } from "@agent-canvas/shared";
import { startWorkflowExecutionRequestSchema } from "@agent-canvas/shared/schemas/workflow-execution";
import { bootstrapWorkflowHeraldSourceRequestSchema } from "@agent-canvas/shared/schemas/workflow-herald-management";
import type { createWorkflowAuthoringProposalStore } from "./authoring-proposals";
import type { WorkflowPreparation } from "./preparation";

export const workflowPreparationContracts = {
  "preparation.runtime": z.toJSONSchema(
    z
      .object({
        expectedRevision: z.number().int().nonnegative(),
        ...startWorkflowExecutionRequestSchema.pick({ execution: true, inputs: true }).shape,
      })
      .strict(),
  ),
  "preparation.source": z.toJSONSchema(bootstrapWorkflowHeraldSourceRequestSchema),
  "preparation.trigger": z.toJSONSchema(
    z
      .object({
        expectedRevision: z.number().int().nonnegative(),
        triggerId: z.string().min(1),
        setup: workflowTriggerSetupSchema,
      })
      .strict(),
  ),
};

export function createWorkflowAuthoringPreparation(input: {
  proposals: ReturnType<typeof createWorkflowAuthoringProposalStore>;
  preparation: WorkflowPreparation;
}) {
  return async (
    proposalId: string,
    operation: "runtime.prepare" | "trigger.sources" | "trigger.source.prepare" | "trigger.prepare",
    request: Record<string, unknown>,
  ) => {
    const proposal = input.proposals.get(proposalId);
    if (proposal.savedWorkflowId)
      throw new Error(
        "This proposal has been saved. Open an editing proposal to change preparation.",
      );
    if (operation === "trigger.sources") return input.preparation.sources();
    if (operation === "trigger.source.prepare")
      return input.preparation.bootstrapSource(
        bootstrapWorkflowHeraldSourceRequestSchema.parse(request),
      );
    if (proposal.revision !== request.expectedRevision)
      throw new Error("The proposal changed. Read its current revision before preparing it.");
    const document = proposal.executable;
    if (document?.documentSchemaVersion !== 5)
      throw new Error("Create the workflow candidate before preparing its building blocks.");
    let primitives = document.primitives;
    if (operation === "runtime.prepare") {
      const { expectedRevision: _revision, ...raw } = request;
      const runtime = startWorkflowExecutionRequestSchema
        .pick({ execution: true, inputs: true })
        .parse(raw);
      const check = input.preparation.checkRuntime({
        ...document,
        primitives: { ...primitives, runtime },
      });
      if (check.status !== "ready") throw new Error(check.message);
      primitives = { ...primitives, runtime };
    } else {
      const { triggerId, setup } = z
        .object({
          expectedRevision: z.number().int().nonnegative(),
          triggerId: z.string().min(1),
          setup: workflowTriggerSetupSchema,
        })
        .strict()
        .parse(request);
      if (!primitives.webhooks?.some((webhook) => webhook.triggerId === triggerId))
        throw new Error("Declare this trigger's event binding in the workflow first.");
      await input.preparation.prepareTrigger(
        proposal.workflowId ?? `authored-${proposalId}`,
        document,
        triggerId,
        setup,
      );
      primitives = {
        ...primitives,
        webhooks: primitives.webhooks.map((webhook) =>
          webhook.triggerId === triggerId ? { ...webhook, setup } : webhook,
        ),
      };
    }
    const updated = input.proposals.update(proposalId, {
      expectedRevision: proposal.revision,
      mutations: [{ type: "replace_primitives", primitives }],
    });
    return { revision: updated.revision, readiness: updated.readiness, issues: updated.issues };
  };
}
