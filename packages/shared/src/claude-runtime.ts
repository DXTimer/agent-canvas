import { z } from "zod";

/** Nonsecret native runtime identity. Launch environments never enter bindings. */
export type ClaudeRuntimeIdentity = Readonly<{
  profile: Readonly<{ hostId: string; instanceId: string }>;
  configRevision: string;
  transport: "claude-sdk" | "claude-pty";
  executable?: string;
  configDirectory: string;
  configDirectoryOverride: boolean;
  credentialScopeKey: string;
  continuationKey: string;
  authMode: "subscription" | "configured";
  runtimeGenerationId?: string;
  // Native session identity remains adapterSessionId on the containing binding.
}>;

export const claudeRuntimeIdentitySchema = z.object({
  profile: z.object({ hostId: z.string().min(1), instanceId: z.string().min(1) }),
  configRevision: z.string().min(1),
  transport: z.enum(["claude-sdk", "claude-pty"]),
  executable: z
    .string()
    .refine((v) => !v.includes("\0"))
    .optional(),
  configDirectory: z.string().startsWith("/"),
  configDirectoryOverride: z.boolean(),
  credentialScopeKey: z.string().min(1),
  continuationKey: z.string().min(1),
  authMode: z.enum(["subscription", "configured"]),
  runtimeGenerationId: z.string().min(1).optional(),
}) satisfies z.ZodType<ClaudeRuntimeIdentity>;

export type ClaudeConfigurationErrorCode =
  | "invalid_configuration"
  | "configuration_conflict"
  | "identity_changed"
  | "provider_unavailable";
