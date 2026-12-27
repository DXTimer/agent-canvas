import { z } from "zod";
import { GENERIC_WEBHOOK_SCALAR_TYPES } from "./generic-webhook-trigger-v3";

const id = z.string().trim().min(1).max(256);

/** Configuration for the existing generic webhook protocol; never contains secret values. */
export const workflowTriggerSetupSchema = z
  .object({
    sourceId: id,
    policy: z.record(z.string(), z.unknown()),
    inputs: z
      .array(
        z
          .object({
            claimId: id,
            inputId: id,
            type: z.enum(GENERIC_WEBHOOK_SCALAR_TYPES),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    identity: z
      .object({
        parts: z.array(id).min(1).max(8),
        constraints: z
          .array(
            z
              .object({
                pointer: z.string().max(1024),
                operator: z.enum(["equals", "present", "absent", "positive_integer"]),
                value: z.unknown().optional(),
              })
              .strict(),
          )
          .max(32),
      })
      .strict(),
    registration: z
      .object({
        bindingId: id,
        collectionUrl: z.string().url(),
        body: z.record(z.string(), z.unknown()),
        callbackPointer: z.string().startsWith("/").max(256),
        secretPointer: z.string().startsWith("/").max(256),
        idPointer: z.string().startsWith("/").max(256).default("/id"),
        enabledPointer: z.string().startsWith("/").max(256).default("/active"),
      })
      .strict(),
  })
  .strict();

export type WorkflowTriggerSetup = z.infer<typeof workflowTriggerSetupSchema>;

export type WorkflowPreparationCheck = {
  id: string;
  title: string;
  status: "ready" | "blocked";
  message: string;
};
