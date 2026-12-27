import { z } from "zod";
import { workflowScriptReferenceSchema } from "./workflow-primitives";

/** Generic behavioral scenarios; the author supplies provider-specific fixture assertions. */
export const WORKFLOW_POLL_CHECK_SCENARIOS = {
  complete_range:
    "Drain more than one provider page without skipping or duplicating distinct events.",
  bounded_range_progress:
    "Exhaust the page/event budget inside an overlapping timestamp range. Across successive polls, reach every eligible record using durable traversal progress, or stop with an explicit diagnostic and no cursor advance. Repeatedly scanning the first pages is not progress.",
  equal_cursors: "Include distinct records with identical provider timestamps.",
  late_equal_cursor:
    "After a successful poll, expose a new record with the same timestamp and a lower sort tie-breaker. It must still be delivered exactly once.",
  initialization:
    "Initialize from the engine-owned workflow.enabledAt according to the selected backlog policy. Test activation well after authoring and a first poll delayed after activation as separate boundaries; an authoring-time literal must not become the cursor.",
  atomic_cursor_delivery:
    "Return cursor writes and every detected event in one commit; a failed traversal must not advance past undelivered records.",
  retry:
    "Replay the same polling range and reconcile durable event identities without losing distinct events.",
} as const;

export const workflowScriptCheckSchema = z
  .object({
    script: workflowScriptReferenceSchema,
    environment: z
      .object({ id: z.string().min(1).max(256), version: z.number().int().positive() })
      .strict(),
    harness: workflowScriptReferenceSchema,
    fixtures: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/),
            reference: workflowScriptReferenceSchema,
          })
          .strict(),
      )
      .max(50),
    cases: z.array(z.string().min(1).max(200)).min(1).max(100),
  })
  .strict();
export type WorkflowScriptCheck = z.infer<typeof workflowScriptCheckSchema>;
export const workflowScriptCheckCommandSchema = z.discriminatedUnion("operation", [
  z
    .object({ operation: z.literal("run"), expectedRevision: z.number().int().nonnegative() })
    .strict(),
  z
    .object({
      operation: z.enum(["retry", "cancel"]),
      expectedRevision: z.number().int().nonnegative(),
      checkId: z.string().min(1),
    })
    .strict(),
]);
export type WorkflowScriptCheckCommand = z.infer<typeof workflowScriptCheckCommandSchema>;
export type WorkflowScriptCheckReceipt = {
  id: string;
  scopeId: string;
  requestDigest: string;
  request: WorkflowScriptCheck;
  status: "running" | "passed" | "failed" | "blocked" | "cancelled";
  executionId?: string;
  result?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};
export type WorkflowAuthoringReadiness = {
  definition: "valid" | "invalid";
  isolatedChecks: "passed" | "pending" | "failed" | "blocked" | "not_required";
  providerVerification: "unverified";
  readyToActivate: boolean;
  checks: WorkflowScriptCheckReceipt[];
  preparation?: import("./workflow-trigger-setup").WorkflowPreparationCheck[];
};
