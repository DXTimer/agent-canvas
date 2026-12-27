import { z } from "zod";
import { RUNTIME_ADAPTERS } from "../runtime";
import { SESSION_RUNTIME_MODES } from "../sessions";
import type {
  ApplyWorkflowImprovementProposalRequest,
  ResolveWorkflowImprovementSourcesRequest,
  StartWorkflowEvaluationComparisonRequest,
  SubmitWorkflowImprovementProposalRequest,
  StartWorkflowEvaluationRequest,
  WorkflowEvaluationExpectation,
  WorkflowEvaluationContextRevisionQuery,
} from "../workflow-improvement";
import { workflowDraftMutationSchema } from "./workflow-authoring";

const boundedId = z.string().trim().min(1).max(200);
const revision = z.number().int().nonnegative();
const jsonObject = z.record(z.string(), z.unknown());
const path = z.array(boundedId).min(1).max(24);
const valueTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run_output"), path }).strict(),
  z.object({ kind: z.literal("step_output"), stepId: boundedId, path }).strict(),
]);

export const workflowEvaluationContextRevisionQuerySchema: z.ZodType<WorkflowEvaluationContextRevisionQuery> =
  z
    .object({
      hostId: boundedId,
      contextId: boundedId,
    })
    .strict();

export const workflowEvaluationExpectationSchema: z.ZodType<WorkflowEvaluationExpectation> = z
  .object({
    evaluator: z
      .object({
        id: z.literal("workflow-output-assertions"),
        version: z.literal(1),
      })
      .strict(),
    assertions: z
      .array(
        z.discriminatedUnion("operator", [
          z
            .object({
              id: boundedId,
              operator: z.literal("equals"),
              target: z.union([
                valueTarget,
                z.object({ kind: z.literal("step_status"), stepId: boundedId }).strict(),
              ]),
              expected: z.unknown(),
            })
            .strict(),
          z
            .object({
              id: boundedId,
              operator: z.literal("exists"),
              target: valueTarget,
            })
            .strict(),
          z
            .object({
              id: boundedId,
              operator: z.literal("count_at_least"),
              target: z
                .object({
                  kind: z.literal("artifacts"),
                  stepId: boundedId.optional(),
                  artifactKind: boundedId.optional(),
                  mediaType: z.string().trim().min(1).max(200).optional(),
                })
                .strict(),
              expected: z.number().int().nonnegative(),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(100),
  })
  .strict();

export const resolveWorkflowImprovementSourcesRequestSchema: z.ZodType<ResolveWorkflowImprovementSourcesRequest> =
  z
    .object({
      selections: z
        .array(
          z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("session"), sessionId: boundedId }).strict(),
            z.object({ kind: z.literal("workflow_run"), runId: boundedId }).strict(),
          ]),
        )
        .min(1)
        .max(5),
    })
    .strict();

export const submitWorkflowImprovementProposalRequestSchema: z.ZodType<SubmitWorkflowImprovementProposalRequest> =
  z
    .object({
      baseDraftRevision: revision,
      baseLayoutRevision: revision,
      baseVersion: z.number().int().positive().optional(),
      baseExecutableDigest: z.string().trim().min(1).max(200).optional(),
      sourceSnapshotIds: z.array(boundedId).min(1).max(20),
      mutations: z.array(workflowDraftMutationSchema).min(1).max(100),
      rationale: z.string().trim().min(1).max(20_000),
      evaluationCases: z
        .array(
          z
            .object({
              id: boundedId,
              revision: z.number().int().positive(),
              title: z.string().trim().min(1).max(500),
              inputs: jsonObject,
              expected: jsonObject,
              sourceSnapshotIds: z.array(boundedId).min(1).max(20),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict();

export const applyWorkflowImprovementProposalRequestSchema: z.ZodType<ApplyWorkflowImprovementProposalRequest> =
  z
    .object({
      expectedRevision: revision,
      expectedLayoutRevision: revision,
      clientMutationId: boundedId,
    })
    .strict();

const evaluationExecutionSelectionSchema = z
  .object({
    contextId: boundedId,
    providerInstanceId: boundedId,
    runtimeMode: z.enum(SESSION_RUNTIME_MODES),
    runtimeAdapter: z.enum(RUNTIME_ADAPTERS).optional(),
    contextRevisionId: boundedId.optional(),
  })
  .strict();

export const startWorkflowEvaluationRequestSchema: z.ZodType<StartWorkflowEvaluationRequest> =
  z.discriminatedUnion("mode", [
    z
      .object({
        mode: z.literal("recorded_replay"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        sourceRunId: boundedId,
      })
      .strict(),
    z
      .object({
        mode: z.literal("isolated"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        execution: evaluationExecutionSelectionSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal("real_provider"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        execution: evaluationExecutionSelectionSchema,
      })
      .strict(),
  ]);

export const startWorkflowEvaluationComparisonRequestSchema: z.ZodType<StartWorkflowEvaluationComparisonRequest> =
  z.discriminatedUnion("mode", [
    z
      .object({
        mode: z.literal("recorded_replay"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        baselineSourceRunId: boundedId,
        candidateSourceRunId: boundedId,
      })
      .strict(),
    z
      .object({
        mode: z.literal("isolated"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        execution: evaluationExecutionSelectionSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal("real_provider"),
        caseId: boundedId,
        caseRevision: z.number().int().positive(),
        idempotencyKey: boundedId,
        execution: evaluationExecutionSelectionSchema,
      })
      .strict(),
  ]);
