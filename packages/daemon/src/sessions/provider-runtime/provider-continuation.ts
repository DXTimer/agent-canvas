import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
} from "@agent-canvas/shared";
import { codexHomeLayout } from "./codex-app-server/codex-home-layout";
import {
  assertClaudeProfileContinuation,
  type ClaudeContinuationIdentities,
} from "./claude/claude-profile-continuation";
import type { ClaudeRuntimeIdentity } from "@agent-canvas/shared";

/** Read-only compatibility check: never creates a home or copies credentials. */
export function providerContinuationReason(
  source: ProviderInstanceRecord,
  target: ProviderInstanceRecord,
  binding?: ProviderSessionBinding,
  claude?: ClaudeContinuationIdentities,
): string | undefined {
  if (!target.enabled) return "Provider profile is disabled.";
  if (source.hostId !== target.hostId) return "Provider profile belongs to another host.";
  if (source.kind !== target.kind) return "Provider kinds differ.";
  if (source.transport !== target.transport) return "Provider transports differ.";
  if (source.kind === "claude-code") {
    try {
      assertClaudeProfileContinuation(source, target, binding, claude);
    } catch (error) {
      return error instanceof Error ? error.message : "Claude continuation is unavailable.";
    }
    return undefined;
  }
  if (source.kind !== "codex-cli" || source.transport !== "codex-app-server")
    return "Profile continuation currently requires Codex app-server.";
  try {
    const sourceLayout = codexHomeLayout(source.config);
    const targetLayout = codexHomeLayout(target.config);
    const sourceKey =
      typeof binding?.runtimePayload?.continuationKey === "string"
        ? binding.runtimePayload.continuationKey
        : sourceLayout.continuationKey;
    if (
      sourceLayout.continuationKey !== sourceKey &&
      !legacyDefaultHomeAlias(sourceKey, sourceLayout)
    )
      return "The source profile's native home changed since this session started.";
    if (targetLayout.continuationKey !== sourceLayout.continuationKey)
      return "Provider profiles do not share the same native Codex history home.";
  } catch {
    return "Provider profile has an invalid Codex home configuration.";
  }
  return undefined;
}
/** Old releases could save a lexical home before a symlinked directory existed.
 * Accept only a proven existing-directory alias of the same default history
 * store. Custom stores and missing paths never receive this compatibility fix.
 */
function legacyDefaultHomeAlias(
  savedKey: string,
  current: ReturnType<typeof codexHomeLayout>,
): boolean {
  const prefix = "codex:home:";
  if (
    current.sqliteHomePath !== current.sharedHomePath ||
    !savedKey.startsWith(prefix) ||
    savedKey.includes(":sqlite:")
  )
    return false;
  const oldHome = savedKey.slice(prefix.length);
  if (!isAbsolute(oldHome)) return false;
  try {
    return (
      statSync(oldHome).isDirectory() &&
      statSync(current.sharedHomePath).isDirectory() &&
      realpathSync(oldHome) === realpathSync(current.sharedHomePath)
    );
  } catch {
    return false;
  }
}

export function continuationBinding(
  binding: ProviderSessionBinding,
  instance: ProviderInstanceRecord,
  claudeIdentity?: ClaudeRuntimeIdentity,
): ProviderSessionBinding {
  if (instance.kind === "claude-code" && instance.transport === "claude-sdk" && claudeIdentity)
    return {
      ...binding,
      runtimePayload: { ...binding.runtimePayload, claudeRuntime: claudeIdentity },
    };
  if (instance.kind !== "codex-cli" || instance.transport !== "codex-app-server") return binding;
  return {
    ...binding,
    runtimePayload: {
      ...binding.runtimePayload,
      continuationKey: codexHomeLayout(instance.config).continuationKey,
    },
  };
}
export function assertContinuationIdentity(
  session: SessionRecord,
  binding: ProviderSessionBinding,
  expected: { expectedProviderInstanceId: string; expectedAdapterSessionId: string },
) {
  if (
    binding.providerInstanceId !== expected.expectedProviderInstanceId ||
    !session.adapterSessionId ||
    session.adapterSessionId !== expected.expectedAdapterSessionId ||
    (binding.adapterSessionId && binding.adapterSessionId !== expected.expectedAdapterSessionId)
  )
    throw new Error("The session provider or native identity changed. Refresh before continuing.");
}
