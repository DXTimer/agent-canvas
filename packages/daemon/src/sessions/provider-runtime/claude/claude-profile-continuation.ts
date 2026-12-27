import type {
  ClaudeRuntimeIdentity,
  ProviderContinuationFailure,
  ProviderInstanceRecord,
  ProviderSessionBinding,
} from "@agent-canvas/shared";
import { assertClaudeRuntimeIdentity, claudeBindingIdentity } from "./claude-profile-config";

export class ProviderContinuationError extends Error {
  readonly failure: ProviderContinuationFailure;
  constructor(code: ProviderContinuationFailure["code"], message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProviderContinuationError";
    this.failure = { code, operation: "continue", message };
  }
}

export type ClaudeContinuationIdentities = {
  source: ClaudeRuntimeIdentity;
  target: ClaudeRuntimeIdentity;
};

/** Matching native history admits an attempt; readiness must still prove native resume. */
export function assertClaudeProfileContinuation(
  source: ProviderInstanceRecord,
  target: ProviderInstanceRecord,
  binding: ProviderSessionBinding | undefined,
  identities: ClaudeContinuationIdentities | undefined,
) {
  if (source.transport !== "claude-sdk" || target.transport !== "claude-sdk")
    throw new ProviderContinuationError(
      "unsupported",
      "Claude profile continuation requires Agent SDK on both profiles. PTY continuation is unavailable.",
    );
  if (!binding?.adapterSessionId)
    throw new ProviderContinuationError(
      "identity_changed",
      "The session has no recorded native continuation identity.",
    );
  let saved: ClaudeRuntimeIdentity | undefined;
  try {
    saved = claudeBindingIdentity(binding.runtimePayload?.claudeRuntime);
  } catch (cause) {
    throw new ProviderContinuationError(
      "invalid_configuration",
      "The saved Claude runtime identity is invalid.",
      cause,
    );
  }
  if (!saved || !identities)
    throw new ProviderContinuationError(
      "identity_changed",
      "Resume this session in its original profile to establish its Claude runtime identity before changing profiles.",
    );
  if (
    binding.providerInstanceId !== source.id ||
    saved.profile.instanceId !== source.id ||
    saved.profile.hostId !== source.hostId
  )
    throw new ProviderContinuationError(
      "identity_changed",
      "The saved Claude profile identity does not match the source binding.",
    );
  try {
    assertClaudeRuntimeIdentity(saved, identities.source);
  } catch (cause) {
    throw new ProviderContinuationError(
      "identity_changed",
      "The source Claude configuration changed since this session started.",
      cause,
    );
  }
  if (
    identities.target.profile.hostId !== target.hostId ||
    identities.target.profile.instanceId !== target.id ||
    identities.target.transport !== "claude-sdk"
  )
    throw new ProviderContinuationError(
      "identity_changed",
      "The destination Claude runtime does not match the selected profile.",
    );
  if (
    source.hostId !== target.hostId ||
    identities.source.profile.hostId !== identities.target.profile.hostId
  )
    throw new ProviderContinuationError(
      "incompatible",
      "Provider profile belongs to another host.",
    );
  if (
    saved.configDirectory !== identities.target.configDirectory ||
    saved.continuationKey !== identities.target.continuationKey
  )
    throw new ProviderContinuationError(
      "incompatible",
      "Claude profiles do not share the same recorded native history directory. A different directory requires an explicit conversation transfer.",
    );
}
