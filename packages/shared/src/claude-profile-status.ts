import { z } from "zod";
import type { ClaudeRuntimeIdentity } from "./claude-runtime";
import { claudeRuntimeIdentitySchema } from "./claude-runtime";

export const PROVIDER_PROFILES_CAPABILITY = "provider.profiles.v1";
export const claudeProfileFailureSchema = z.object({
  code: z.enum([
    "invalid_configuration",
    "configuration_conflict",
    "login_required",
    "provider_unavailable",
    "busy",
    "identity_changed",
    "cancelled",
    "unsupported",
    "forbidden",
    "not_found",
  ]),
  operation: z.enum(["read", "check", "manage"]),
  message: z.string(),
  retryAt: z.iso.datetime().optional(),
});
export type ClaudeProfileFailure = z.infer<typeof claudeProfileFailureSchema>;
export const claudeAccountStatusSchema = z.object({
  source: z.literal("claude-sdk-initialization"),
  loginState: z.enum(["authenticated", "unauthenticated", "unknown"]),
  authMode: z.enum(["subscription", "api", "cloud", "gateway", "unknown"]),
  accountId: z.string().optional(),
  organizationId: z.string().optional(),
  organizationName: z.string().optional(),
  email: z.string().optional(),
  subscriptionType: z.string().optional(),
  apiProvider: z.string().optional(),
});
export type ClaudeAccountStatus = z.infer<typeof claudeAccountStatusSchema>;
export const claudeProfileQuotaSchema = z.object({
  windows: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      usedPercent: z.number().min(0).max(100).nullable(),
      resetsAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type ClaudeProfileQuota = z.infer<typeof claudeProfileQuotaSchema>;

export function claudeObservationSchema<T extends z.ZodType>(value: T) {
  const measured = { value, checkedAt: z.iso.datetime(), validUntil: z.iso.datetime() };
  return z.discriminatedUnion("state", [
    z.object({ state: z.literal("unknown") }),
    z.object({ state: z.literal("current"), ...measured }),
    z.object({
      state: z.literal("stale"),
      ...measured,
      error: claudeProfileFailureSchema.optional(),
    }),
    z.object({ state: z.literal("unavailable"), error: claudeProfileFailureSchema }),
  ]);
}
export type ClaudeObservation<T> =
  | { state: "unknown" }
  | { state: "current"; value: T; checkedAt: string; validUntil: string }
  | {
      state: "stale";
      value: T;
      checkedAt: string;
      validUntil: string;
      error?: ClaudeProfileFailure;
    }
  | { state: "unavailable"; error: ClaudeProfileFailure };

export type ClaudeProfileSnapshot = {
  protocolVersion: 1;
  profile: ClaudeRuntimeIdentity["profile"];
  configRevision: string;
  identity: ClaudeRuntimeIdentity;
  cwd: string;
  contextId?: string;
  account: ClaudeObservation<ClaudeAccountStatus>;
  quota: ClaudeObservation<ClaudeProfileQuota>;
};
export const claudeProfileSnapshotSchema = z
  .object({
    protocolVersion: z.literal(1),
    profile: claudeRuntimeIdentitySchema.shape.profile,
    configRevision: z.string().min(1),
    identity: claudeRuntimeIdentitySchema,
    cwd: z.string().min(1),
    contextId: z.string().optional(),
    account: claudeObservationSchema(claudeAccountStatusSchema),
    quota: claudeObservationSchema(claudeProfileQuotaSchema),
  })
  .refine(
    (value) =>
      value.profile.hostId === value.identity.profile.hostId &&
      value.profile.instanceId === value.identity.profile.instanceId &&
      value.configRevision === value.identity.configRevision,
    { message: "Claude snapshot identity is inconsistent." },
  ) satisfies z.ZodType<ClaudeProfileSnapshot>;
export const checkClaudeProfileRequestSchema = z.strictObject({
  contextId: z.string().min(1).optional(),
});
export type CheckClaudeProfileRequest = z.infer<typeof checkClaudeProfileRequestSchema>;
/** JSON tuple preserves host ownership even when two hosts reuse a profile slug. */
export function claudeProfileKey(profile: ClaudeRuntimeIdentity["profile"]): string {
  return JSON.stringify([profile.hostId, profile.instanceId]);
}
