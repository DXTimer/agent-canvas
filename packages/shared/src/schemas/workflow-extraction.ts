import { z } from "zod";
import type {
  ListWorkflowExtractionsQuery,
  ReserveWorkflowExtractionRequest,
  ResolveWorkflowExtractionContextRequest,
  StartWorkflowExtractionAuthoringRequest,
  SubmitWorkflowExtractionDraftRequest,
  WorkflowExtractionDirectives,
  WorkflowExtractionSourcePlan,
} from "../workflow-extraction";
import { RUNTIME_ADAPTERS } from "../runtime";
import { workflowExecutableDocumentSchema, workflowLayoutSchema } from "./workflow-authoring";
import { workflowEvaluationExpectationSchema } from "./workflow-improvement";

const boundedId = z.string().trim().min(1).max(200);
const directive = z.string().trim().min(1).max(2_000);
const sourceSelection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session"), sessionId: boundedId }).strict(),
  z.object({ kind: z.literal("workflow_run"), runId: boundedId }).strict(),
]);
const sourceSelectionKey = (selection: z.infer<typeof sourceSelection>) =>
  selection.kind === "session"
    ? `session:${selection.sessionId}`
    : `workflow_run:${selection.runId}`;

export const listWorkflowExtractionsQuerySchema: z.ZodType<ListWorkflowExtractionsQuery> = z
  .object({
    authoringContextId: boundedId.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const workflowExtractionSourcePlanSchema: z.ZodType<WorkflowExtractionSourcePlan> = z
  .object({
    included: z.array(sourceSelection).min(1).max(5),
    excluded: z.array(sourceSelection).max(20),
  })
  .strict()
  .superRefine((plan, context) => {
    const included = plan.included.map(sourceSelectionKey);
    const excluded = plan.excluded.map(sourceSelectionKey);
    if (
      new Set(included).size !== included.length ||
      new Set(excluded).size !== excluded.length ||
      excluded.some((key) => included.includes(key))
    ) {
      context.addIssue({
        code: "custom",
        message: "Included and excluded source roots must be unique and disjoint.",
      });
    }
  });

export const workflowExtractionDirectivesSchema: z.ZodType<WorkflowExtractionDirectives> = z
  .object({
    retain: z.array(directive).max(20),
    omit: z.array(directive).max(20),
  })
  .strict()
  .superRefine((directives, context) => {
    if (
      new Set(directives.retain).size !== directives.retain.length ||
      new Set(directives.omit).size !== directives.omit.length
    ) {
      context.addIssue({ code: "custom", message: "Extraction directives must be unique." });
    }
  });

export const reserveWorkflowExtractionRequestSchema: z.ZodType<ReserveWorkflowExtractionRequest> = z
  .object({
    idempotencyKey: boundedId,
    targetWorkflowId: boundedId,
    authoringContextId: boundedId,
    sourcePlan: workflowExtractionSourcePlanSchema,
    directives: workflowExtractionDirectivesSchema,
  })
  .strict();

export const resolveWorkflowExtractionContextRequestSchema: z.ZodType<ResolveWorkflowExtractionContextRequest> =
  z.object({ expectedGeneration: z.number().int().nonnegative() }).strict();

export const startWorkflowExtractionAuthoringRequestSchema: z.ZodType<StartWorkflowExtractionAuthoringRequest> =
  z
    .object({
      expectedGeneration: z.number().int().nonnegative(),
      runtimeAdapter: z.enum(RUNTIME_ADAPTERS),
      providerInstanceId: boundedId.optional(),
    })
    .strict();

export const submitWorkflowExtractionDraftRequestSchema: z.ZodType<SubmitWorkflowExtractionDraftRequest> =
  z
    .object({
      expectedGeneration: z.number().int().nonnegative(),
      idempotencyKey: boundedId,
      executable: workflowExecutableDocumentSchema,
      layout: workflowLayoutSchema.optional(),
      rationale: z.string().trim().min(1).max(20_000),
      evaluationCases: z
        .array(
          z
            .object({
              id: boundedId,
              revision: z.literal(1),
              title: z.string().trim().min(1).max(500),
              inputs: z.record(z.string(), z.unknown()),
              expected: workflowEvaluationExpectationSchema,
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict();
