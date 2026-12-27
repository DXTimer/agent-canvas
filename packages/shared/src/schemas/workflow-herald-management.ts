import { z } from "zod";
import type {
  BootstrapWorkflowHeraldSourceRequest,
  BindWorkflowHeraldSourceRequest,
  SetWorkflowHeraldSourceStatusRequest,
  UpdateWorkflowHeraldSourceConfigRequest,
} from "../workflow-herald-management";

const sourceRevision = z.number().int().positive();
const boundedText = z.string().trim().min(1).max(4096);
const integrationId = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{2,255}$/u);
const heraldDataUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.pathname === "/" || url.pathname === "")
      );
    } catch {
      return false;
    }
  }, "Herald dataUrl must be an HTTPS origin without credentials or query state.");
const assertionKey = z
  .object({
    kid: z.string().regex(/^hak_[0-9a-f]{64}$/u),
    keyVersion: z.number().int().positive(),
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    ringRevision: z.number().int().positive().optional(),
  })
  .strict();

const heraldQueue = z
  .object({
    serviceInstanceId: boundedText,
    customerId: boundedText,
    endpointName: boundedText,
    incarnation: boundedText,
  })
  .strict();

export const bootstrapWorkflowHeraldSourceRequestSchema: z.ZodType<BootstrapWorkflowHeraldSourceRequest> =
  z
    .object({
      integrationId,
      queue: heraldQueue,
      repositoryId: boundedText,
      dataUrl: heraldDataUrl,
      credentialRefSelector: boundedText,
      pinnedServiceInstanceId: boundedText,
      pinnedAudience: boundedText,
      pinnedRingRevision: sourceRevision,
      pinnedAssertionKeys: z.array(assertionKey).min(1).max(64),
    })
    .strict();

export const updateWorkflowHeraldSourceConfigRequestSchema: z.ZodType<UpdateWorkflowHeraldSourceConfigRequest> =
  z
    .object({
      expectedSourceRevision: sourceRevision,
      dataUrl: heraldDataUrl,
      credentialRefSelector: boundedText,
      pinnedServiceInstanceId: boundedText,
      pinnedAudience: boundedText,
      pinnedRingRevision: sourceRevision,
      pinnedAssertionKeys: z.array(assertionKey).min(1).max(64),
    })
    .strict();

export const setWorkflowHeraldSourceStatusRequestSchema: z.ZodType<SetWorkflowHeraldSourceStatusRequest> =
  z
    .object({
      expectedSourceRevision: sourceRevision,
      status: z.enum(["active", "disabled"]),
    })
    .strict();

export const bindWorkflowHeraldSourceRequestSchema: z.ZodType<BindWorkflowHeraldSourceRequest> = z
  .object({
    expectedSourceRevision: sourceRevision,
    workflowId: boundedText,
    workflowVersion: sourceRevision,
    triggerId: boundedText,
    inputMapping: z
      .array(z.object({ fieldId: boundedText, inputId: boundedText }).strict())
      .max(200),
  })
  .strict();
