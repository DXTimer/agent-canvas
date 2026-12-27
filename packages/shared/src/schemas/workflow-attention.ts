import { z } from "zod";
import {
  WORKFLOW_ATTENTION_AGENT_EXECUTION_STATES,
  WORKFLOW_ATTENTION_REASONS,
  WORKFLOW_ATTENTION_REASON_CODES,
  WORKFLOW_ATTENTION_RECOVERY_UNAVAILABLE_REASONS,
  WORKFLOW_ATTENTION_SEVERITIES,
  type WorkflowAttentionItem,
  type WorkflowAttentionListQuery,
  type WorkflowAttentionListResponse,
} from "../workflow-attention";
import {
  WORKFLOW_EXECUTION_ATTEMPT_STATUSES,
  WORKFLOW_EXECUTION_FAILURE_CLASSES,
  WORKFLOW_EXECUTION_RECOVERY_ACTIONS,
  WORKFLOW_EXECUTION_RUN_STATUSES,
} from "../workflow-execution";

const identifier = z.string().trim().min(1).max(500);

const decisionOutcomeSchema = z
  .object({
    id: identifier,
    label: z.string().trim().min(1).max(500),
    response: z.enum(["approve", "deny", "cancel"]),
    runOutcome: z.enum(["continue", "fail", "cancel"]),
    value: z.unknown().optional(),
  })
  .strict();

const requiredInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("decision_response"),
      inputSchema: z.record(z.string(), z.unknown()),
      outcomes: z.array(decisionOutcomeSchema),
      snapshotApproval: z
        .object({
          revision: z.number().int().positive(),
          snapshotDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("session_intervention"),
      sessionId: identifier,
      question: z.string().trim().min(1).max(4_000).optional(),
      options: z
        .array(z.object({ id: identifier, label: z.string().trim().min(1).max(500) }).strict())
        .optional(),
    })
    .strict(),
  z.object({ kind: z.literal("none") }).strict(),
]);

const evidenceSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("decision"), decisionId: identifier, status: z.literal("open") })
    .strict(),
  z
    .object({
      kind: z.literal("attempt"),
      attemptId: identifier,
      effectId: identifier,
      attempt: z.number().int().positive(),
      status: z.enum(WORKFLOW_EXECUTION_ATTEMPT_STATUSES),
      attemptFence: identifier.optional(),
      resultDigest: identifier.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("agent_execution"),
      executionId: identifier,
      attemptFence: identifier,
      state: z.enum(WORKFLOW_ATTENTION_AGENT_EXECUTION_STATES),
      failureClass: z.enum(["known_failure", "invalid_result", "unknown_completion"]).optional(),
      resultDigest: identifier.optional(),
    })
    .strict(),
]);

const actionSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("respond_decision"), runId: identifier, decisionId: identifier })
    .strict(),
  z
    .object({
      kind: z.literal("open_session"),
      sessionId: identifier,
      executionId: identifier,
      attemptFence: identifier,
    })
    .strict(),
  z.object({ kind: z.literal("cancel_run"), runId: identifier }).strict(),
  z
    .object({
      kind: z.literal("recover_step"),
      action: z.enum(WORKFLOW_EXECUTION_RECOVERY_ACTIONS),
      runId: identifier,
      stepId: identifier,
      attempt: z.number().int().positive(),
      attemptFence: identifier,
      effectId: identifier,
    })
    .strict(),
]);

const dependencyReferenceSchema = z
  .object({
    kind: z.enum(["capability", "skill", "mcp", "profile", "provider", "credential"]),
    id: identifier,
    version: identifier.optional(),
    digest: identifier.optional(),
    scopes: z.array(identifier).optional(),
  })
  .strict();

const failureSchema = z
  .object({
    class: z.enum(WORKFLOW_EXECUTION_FAILURE_CLASSES),
    code: identifier,
    message: z.string().trim().min(1).max(8_000),
    evidence: z.array(
      z.object({ kind: identifier, id: identifier, digest: identifier.optional() }).strict(),
    ),
    dependency: dependencyReferenceSchema.optional(),
  })
  .strict();

const recoveryOptionSchema = z.discriminatedUnion("available", [
  z
    .object({ action: z.enum(WORKFLOW_EXECUTION_RECOVERY_ACTIONS), available: z.literal(true) })
    .strict(),
  z
    .object({
      action: z.enum(WORKFLOW_EXECUTION_RECOVERY_ACTIONS),
      available: z.literal(false),
      reason: z.enum(WORKFLOW_ATTENTION_RECOVERY_UNAVAILABLE_REASONS),
    })
    .strict(),
]);

export const workflowAttentionItemSchema: z.ZodType<WorkflowAttentionItem> = z
  .object({
    id: identifier,
    state: z.literal("open"),
    workflowId: identifier,
    workflowVersion: z.number().int().positive(),
    workflowDigest: identifier,
    runId: identifier,
    runStatus: z.enum(WORKFLOW_EXECUTION_RUN_STATUSES),
    stepId: identifier,
    attempt: z.number().int().positive().optional(),
    attemptId: identifier.optional(),
    effectId: identifier.optional(),
    executionId: identifier.optional(),
    sessionId: identifier.optional(),
    decisionId: identifier.optional(),
    reason: z.enum(WORKFLOW_ATTENTION_REASONS),
    reasonCode: z.enum(WORKFLOW_ATTENTION_REASON_CODES),
    severity: z.enum(WORKFLOW_ATTENTION_SEVERITIES),
    title: z.string().trim().min(1).max(1_000),
    detail: z.string().trim().min(1).max(8_000).optional(),
    requiredInput: requiredInputSchema,
    evidence: z.array(evidenceSchema),
    expiry: z.object({ kind: z.literal("none") }).strict(),
    allowedActions: z.array(actionSchema),
    recovery: z
      .object({ failure: failureSchema, options: z.array(recoveryOptionSchema) })
      .strict()
      .optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict() as z.ZodType<WorkflowAttentionItem>;

export const workflowAttentionListQuerySchema: z.ZodType<WorkflowAttentionListQuery> = z
  .object({
    workflowId: identifier.optional(),
    runId: identifier.optional(),
    reason: z.enum(WORKFLOW_ATTENTION_REASONS).optional(),
  })
  .strict();

export const workflowAttentionListResponseSchema: z.ZodType<WorkflowAttentionListResponse> = z
  .object({ items: z.array(workflowAttentionItemSchema) })
  .strict();
