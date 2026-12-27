import { z } from "zod";
import { startWorkflowExecutionRequestSchema } from "./schemas/workflow-execution";

export const workflowPrimitiveDeploymentRequestSchema = startWorkflowExecutionRequestSchema
  .omit({ workflowId: true })
  .extend({
    version: z.number().int().positive(),
    expectedDigest: z.string().trim().min(1).max(256),
    reason: z.string().trim().min(1).max(4000),
  })
  .strict();
export type WorkflowPrimitiveDeploymentRequest = z.infer<
  typeof workflowPrimitiveDeploymentRequestSchema
>;
export const workflowPrimitiveDeploymentStatusRequestSchema = z
  .object({
    version: z.number().int().positive(),
    expectedDigest: z.string().trim().min(1).max(256),
    enabled: z.boolean(),
    reason: z.string().trim().min(1).max(4000),
  })
  .strict();
export type WorkflowPrimitiveDeploymentStatusRequest = z.infer<
  typeof workflowPrimitiveDeploymentStatusRequestSchema
>;
export type WorkflowPrimitiveDeployment = Omit<
  WorkflowPrimitiveDeploymentRequest,
  "reason" | "expectedDigest"
> & {
  workflowId: string;
  digest: string;
  ownerId: string;
  enabled: boolean;
};
