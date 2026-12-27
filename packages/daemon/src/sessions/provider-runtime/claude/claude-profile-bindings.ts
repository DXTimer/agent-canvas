import type {
  ClaudeRuntimeIdentity,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
  ProviderRuntimeGenerationExpectation,
} from "@agent-canvas/shared";
import { defaultInstanceIdForDriver } from "@agent-canvas/shared";
import {
  ClaudeConfigurationError,
  claudeProfileConfigRevision,
  decodeClaudeProfileConfig,
} from "./claude-profile-config";

/** Host/catalog ports keep PTY profile admission and persistence out of index.ts. */
export function createClaudePtyProfileBindings(ports: {
  hostId: string;
  readProfile(id: string): ProviderInstanceRecord | undefined;
  readBinding(sessionId: string): ProviderSessionBinding | undefined;
  writeBinding(
    binding: ProviderSessionBinding,
    expected?: ProviderRuntimeGenerationExpectation,
  ): void | Promise<void>;
}) {
  const profileFor = (session: SessionRecord) => {
    const binding = ports.readBinding(session.id);
    const instance = ports.readProfile(
      binding?.providerInstanceId ?? defaultInstanceIdForDriver(session.runtimeAdapter),
    );
    if (
      !instance ||
      instance.hostId !== ports.hostId ||
      instance.kind !== "claude-code" ||
      instance.transport !== "claude-pty"
    )
      throw new ClaudeConfigurationError(
        "invalid_configuration",
        "The selected Claude PTY profile is unavailable on this host.",
      );
    return instance;
  };
  const persistRuntimeIdentity = (
    id: string,
    identity: ClaudeRuntimeIdentity,
    expected?: ProviderRuntimeGenerationExpectation,
  ) => {
    const binding = ports.readBinding(id);
    const current = ports.readProfile(identity.profile.instanceId);
    if (
      !binding ||
      binding.providerInstanceId !== identity.profile.instanceId ||
      identity.profile.hostId !== ports.hostId ||
      !current ||
      current.hostId !== ports.hostId ||
      current.transport !== identity.transport ||
      claudeProfileConfigRevision(decodeClaudeProfileConfig(current.config)) !==
        identity.configRevision
    )
      throw new ClaudeConfigurationError(
        "identity_changed",
        "Claude profile binding changed before launch.",
      );
    return ports.writeBinding(
      {
        ...binding,
        runtimePayload: { ...binding.runtimePayload, claudeRuntime: identity },
      },
      expected,
    );
  };
  return { profileFor, bindingFor: ports.readBinding, persistRuntimeIdentity };
}
