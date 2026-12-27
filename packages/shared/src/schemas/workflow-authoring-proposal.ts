import { z } from "zod";
import { RUNTIME_ADAPTERS } from "../runtime";
import {
  workflowAuthoredExecutableDocumentSchema,
  workflowDraftMutationSchema,
  workflowLayoutSchema,
} from "./workflow-authoring";

const id = z.string().trim().min(1).max(256);
export const createWorkflowAuthoringProposalRequestSchema = z
  .object({
    goal: z.string().trim().min(1).max(10_000),
    hostId: id,
    runtimeAdapter: z.enum(
      RUNTIME_ADAPTERS as [
        (typeof RUNTIME_ADAPTERS)[number],
        ...(typeof RUNTIME_ADAPTERS)[number][],
      ],
    ),
    providerInstanceId: id,
    workflowId: id.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedLayoutRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

export const updateWorkflowAuthoringProposalRequestSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    executable: workflowAuthoredExecutableDocumentSchema.optional(),
    layout: workflowLayoutSchema.optional(),
    mutations: z.array(workflowDraftMutationSchema).min(1).max(100).optional(),
  })
  .strict();

export const saveWorkflowAuthoringProposalRequestSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();

export const launchWorkflowAuthoringProposalRequestSchema = z
  .object({
    idempotencyKey: id,
  })
  .strict();
