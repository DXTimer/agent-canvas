import { z } from "zod";
import { RUNTIME_ADAPTERS } from "../runtime";
import type { StartSelectedWorkflowAuthoringRequest } from "../workflow-selected-authoring";

const boundedId = z.string().trim().min(1).max(200);

export const startSelectedWorkflowAuthoringRequestSchema: z.ZodType<StartSelectedWorkflowAuthoringRequest> =
  z
    .object({
      idempotencyKey: boundedId,
      expectedRevision: z.number().int().nonnegative(),
      handlerId: boundedId.optional(),
      selection: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("node"), nodeId: boundedId }).strict(),
        z.object({ kind: z.literal("edge"), edgeId: boundedId }).strict(),
        z.object({ kind: z.literal("handler") }).strict(),
      ]),
      objective: z.string().trim().min(1).max(8_000),
      runtimeAdapter: z.enum(RUNTIME_ADAPTERS),
      providerInstanceId: boundedId.optional(),
      hostId: boundedId.optional(),
      contextId: boundedId.optional(),
    })
    .strict()
    .refine((value) => value.selection.kind !== "handler" || Boolean(value.handlerId), {
      message: "A handler selection requires its local handler context.",
    });
