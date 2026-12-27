import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import {
  claudeRuntimeAuthEnvKeys,
  projectRuntimeEnvironment,
} from "../../agent-runtime-environment";
import { commandPath } from "../../../system/commands";
import {
  ClaudeConfigurationError,
  claudeProfileConfigRevision,
  decodeClaudeProfileConfig,
  resolveClaudeRuntime,
} from "./claude-profile-config";

/** Only newly entered typed paths are normalized; legacy stored paths keep their semantics. */
export function normalizeClaudeProfileHome(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const decoded = decodeClaudeProfileConfig(config);
  const home = decoded.homePath?.trim();
  if (!home) return config;
  const expanded =
    home === "~" ? homedir() : home.startsWith("~/") ? resolve(homedir(), home.slice(2)) : home;
  return { ...config, homePath: resolve(process.cwd(), expanded) };
}

/** Host effects stay in this adapter; both native transports consume the same resolver. */
export function prepareClaudeRuntime(input: {
  instance: ProviderInstanceRecord;
  cwd: string;
  overlay?: NodeJS.ProcessEnv;
  onWarning?: (warning: string) => void;
  localHostId?: string;
  transport?: "claude-sdk" | "claude-pty";
}) {
  const { instance, cwd, overlay, onWarning } = input;
  const config = decodeClaudeProfileConfig(instance.config);
  if (input.localHostId && instance.hostId !== input.localHostId)
    throw new ClaudeConfigurationError(
      "configuration_conflict",
      "The Claude profile belongs to another host.",
    );
  const transport = input.transport ?? instance.transport;
  if (instance.kind !== "claude-code" || (transport !== "claude-sdk" && transport !== "claude-pty"))
    throw new ClaudeConfigurationError(
      "invalid_configuration",
      "Claude runtime needs a Claude transport.",
    );
  return resolveClaudeRuntime(config, {
    profile: { hostId: instance.hostId, instanceId: instance.id },
    configRevision: claudeProfileConfigRevision(config),
    transport,
    homeDirectory: homedir(),
    configurationBaseDirectory: process.cwd(),
    cwd,
    environment: projectRuntimeEnvironment({
      cwd,
      allowedAmbientSecretKeys: claudeRuntimeAuthEnvKeys(),
      onWarning,
    }),
    defaultExecutable:
      transport === "claude-sdk"
        ? process.env.AGENT_CANVAS_CLAUDE_SDK_EXECUTABLE?.trim() || undefined
        : commandPath("claude"),
    overlay,
  });
}
