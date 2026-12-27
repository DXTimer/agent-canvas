/**
 * Trust-boundary schemas for `daemon/src/workflow/http-routes.ts` (issue #9
 * item 5(b) / U14).
 *
 * These two mutations (`POST /api/workflows/runs`, `POST
 * /api/workflows/runs/:id/signals`) are the narrow manual-control surface
 * for the durable PR-readiness workflow kernel — reachable by any signed
 * caller or loopback request, the same as every other route dispatched from
 * `http-server.ts`. Unlike the browser-only human-control surface, nothing
 * here restricts the caller to local control, so both schemas are LOOSE:
 * unknown keys pass through untouched rather than being rejected, and the
 * two "which value" dimensions that most plausibly grow across a daemon
 * upgrade — `WorkflowSignal.type` and the check/review outcome enums — stay
 * loosely typed as `z.string()` rather than a closed enum. The kernel's own
 * reducer re-validates correlation and dedup identity regardless (see
 * `WorkflowSignal`'s doc comment in `workflow-domain.ts`) — this boundary
 * only has to prove the body is a well-shaped signal, not re-implement the
 * kernel's business rules.
 */
import { z } from "zod";
import type { DeliverWorkflowSignalRequest, StartWorkflowRunRequest } from "../workflow-api";
import type { WorkflowSignal, WorkflowSubject } from "../workflow-domain";
export {
  activateStandaloneWorkflowRequestSchema,
  createStandaloneWorkflowRequestSchema,
  mutateStandaloneWorkflowDraftRequestSchema,
  rollbackStandaloneWorkflowRequestSchema,
  undoStandaloneWorkflowDraftRequestSchema,
} from "./workflow-authoring";
export {
  bindWorkflowHeraldSourceRequestSchema,
  setWorkflowHeraldSourceStatusRequestSchema,
  updateWorkflowHeraldSourceConfigRequestSchema,
} from "./workflow-herald-management";

export const workflowSubjectSchema: z.ZodType<WorkflowSubject> = z.looseObject({
  kind: z.literal("pull_request"),
  pullRequestId: z.string(),
});

const workflowSignalCommon = {
  source: z.string(),
  sourceEventId: z.string(),
  deliveredBy: z.string().optional(),
  subject: workflowSubjectSchema,
  observedAt: z.string(),
  detail: z.record(z.string(), z.unknown()).optional(),
};

export const workflowSignalSchema: z.ZodType<WorkflowSignal> = z.looseObject({
  ...workflowSignalCommon,
  type: z.string(),
  headSha: z.string().optional(),
  outcome: z.string().optional(),
  stepId: z.string().optional(),
  attempt: z.number().optional(),
  reason: z.string().optional(),
  decisionRequestId: z.string().optional(),
  optionId: z.string().optional(),
  decidedBy: z.string().optional(),
  timerId: z.string().optional(),
}) as unknown as z.ZodType<WorkflowSignal>;

export const startWorkflowRunRequestSchema: z.ZodType<StartWorkflowRunRequest> = z.looseObject({
  subject: workflowSubjectSchema,
  headSha: z.string(),
  runId: z.string().optional(),
  workstreamId: z.string().optional(),
  workstreamTitle: z.string().optional(),
  procedureVersion: z.number().optional(),
});

export const deliverWorkflowSignalRequestSchema: z.ZodType<DeliverWorkflowSignalRequest> =
  z.looseObject({
    signal: workflowSignalSchema,
  });
