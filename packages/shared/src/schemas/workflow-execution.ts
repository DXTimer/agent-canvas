import { z } from "zod";
import { RUNTIME_ADAPTERS } from "../runtime";
import { SESSION_RUNTIME_MODES } from "../sessions";
import { WORKFLOW_EXECUTION_RECOVERY_ACTIONS } from "../workflow-execution";

const identifier = z.string().trim().min(1).max(200);

export const startWorkflowExecutionRequestSchema = z
  .object({
    workflowId: identifier,
    version: z.number().int().positive().optional(),
    inputs: z.record(z.string(), z.unknown()),
    execution: z
      .object({
        contextId: identifier,
        providerInstanceId: identifier,
        runtimeMode: z.enum(SESSION_RUNTIME_MODES),
        runtimeAdapter: z.enum(RUNTIME_ADAPTERS).optional(),
        contextRevisionId: identifier.optional(),
      })
      .strict(),
  })
  .strict();

export const createWorkflowExecutionProfileRequestSchema = z
  .object({
    id: identifier,
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(500),
    providerInstanceId: identifier,
    runtimeAdapter: z.enum(RUNTIME_ADAPTERS),
    runtimeMode: z.enum(SESSION_RUNTIME_MODES),
    model: z.string().trim().min(1).max(200),
  })
  .strict();

export const workflowDecisionResponseRequestSchema = z
  .object({
    outcomeId: identifier,
    response: z.record(z.string(), z.unknown()),
    expectedRevision: z.number().int().positive().optional(),
    snapshotDigest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    reason: z.string().trim().min(1).max(4_000).optional(),
  })
  .strict();

export const cancelWorkflowExecutionRequestSchema = z
  .object({ reason: z.string().trim().min(1).max(4_000) })
  .strict();

export const recoverWorkflowExecutionRequestSchema = z
  .object({
    action: z.enum(WORKFLOW_EXECUTION_RECOVERY_ACTIONS),
    attempt: z.number().int().positive(),
    attemptFence: identifier,
    effectId: identifier,
    idempotencyKey: identifier,
    reason: z.string().trim().min(1).max(4_000),
  })
  .strict();
