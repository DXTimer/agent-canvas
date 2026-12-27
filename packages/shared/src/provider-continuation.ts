import { z } from "zod";

export const providerContinuationRequestSchema = z
  .object({
    providerInstanceId: z.string().min(1).max(256),
    expectedProviderInstanceId: z.string().min(1).max(256),
    expectedAdapterSessionId: z.string().min(1).max(256),
  })
  .strict();
export type ProviderContinuationRequest = z.infer<typeof providerContinuationRequestSchema>;

export const providerContinuationFailureSchema = z.object({
  code: z.enum([
    "invalid_configuration",
    "incompatible",
    "identity_changed",
    "busy",
    "cancelled",
    "provider_unavailable",
    "unsupported",
    "forbidden",
    "not_found",
  ]),
  operation: z.literal("continue"),
  message: z.string(),
});
export type ProviderContinuationFailure = z.infer<typeof providerContinuationFailureSchema>;

/** An observation from the new native process, never the requested resume ID. */
export type NativeResumeReceipt = {
  providerInstanceId: string;
  adapterSessionId: string;
  runtimeGenerationId: string;
};

/** Compare the previous generation when an owned adapter replaces its process. */
export type ProviderRuntimeGenerationExpectation = Readonly<{
  runtimeGenerationId?: string;
}>;

export const providerContinuationStateSchema = z.object({
  protocolVersion: z.literal(1),
  hostId: z.string().optional(),
  activeProviderInstanceId: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
  targets: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      kind: z.string(),
      transport: z.string(),
      active: z.boolean(),
      compatible: z.boolean(),
      reason: z.string().optional(),
    }),
  ),
});
export type ProviderContinuationState = z.infer<typeof providerContinuationStateSchema>;
