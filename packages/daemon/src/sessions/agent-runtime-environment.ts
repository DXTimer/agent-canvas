import { execFileSync } from "node:child_process";
import { commandPath } from "../system/commands";

import { sanitizeRuntimeEnvironment } from "./runtime-environment-policy";

/**
 * Build the environment for an agent runtime without exposing daemon-owned
 * credentials. Agent Canvas provider acceptance often supplies real source
 * credentials to the daemon through environment variables; those values are
 * control-plane inputs and must never become ambient agent-shell authority.
 *
 * Explicit overrides are intentionally applied after ambient filtering. They
 * are part of the selected provider/overlay configuration (for example a provider
 * adapter's documented env block), rather than unrelated daemon state.
 */
export function agentRuntimeEnvironment(
  explicitOverrides: NodeJS.ProcessEnv = {},
  ambient: NodeJS.ProcessEnv = process.env,
  allowedAmbientSecretKeys: readonly string[] = [],
): Record<string, string> {
  return sanitizeRuntimeEnvironment(explicitOverrides, ambient, allowedAmbientSecretKeys);
}

type ProjectRuntimeEnvironmentOptions = {
  cwd: string;
  explicitOverrides?: NodeJS.ProcessEnv;
  ambient?: NodeJS.ProcessEnv;
  allowedAmbientSecretKeys?: readonly string[];
  onWarning?: (warning: string) => void;
  resolveMiseEnvironment?: (
    cwd: string,
    environment: Record<string, string>,
    onWarning?: (warning: string) => void,
  ) => Record<string, string> | undefined;
};

/**
 * Resolve the non-interactive agent environment for a repository.
 *
 * Agent runtimes are launched directly rather than through an interactive
 * shell, so shell hooks such as `mise activate zsh` never observe the runtime
 * cwd. Resolve mise's cwd-specific environment explicitly, then run the result
 * through the same ambient-secret filter before applying intentional adapter
 * overrides.
 */
export function projectRuntimeEnvironment({
  cwd,
  explicitOverrides = {},
  ambient = process.env,
  allowedAmbientSecretKeys = [],
  onWarning,
  resolveMiseEnvironment = defaultMiseEnvironment,
}: ProjectRuntimeEnvironmentOptions): Record<string, string> {
  const sanitizedAmbient = agentRuntimeEnvironment({}, ambient, allowedAmbientSecretKeys);
  const miseEnvironment = resolveMiseEnvironment(cwd, sanitizedAmbient, onWarning);
  const resolvedAmbient = miseEnvironment
    ? agentRuntimeEnvironment(
        {},
        { ...sanitizedAmbient, ...miseEnvironment },
        allowedAmbientSecretKeys,
      )
    : sanitizedAmbient;
  return agentRuntimeEnvironment(explicitOverrides, resolvedAmbient, allowedAmbientSecretKeys);
}

/**
 * Small programmatic Claude calls need the native provider response. Fermat's
 * launcher honors these switches before initializing its proxy, compression,
 * display overlay, or custom tools, then execs native Claude. Keep the bypass
 * local to this child environment so interactive sessions retain their setup.
 */
export function programmaticClaudeEnvironment(
  options: Omit<ProjectRuntimeEnvironmentOptions, "allowedAmbientSecretKeys">,
): Record<string, string> {
  return projectRuntimeEnvironment({
    ...options,
    allowedAmbientSecretKeys: claudeRuntimeAuthEnvKeys(options.ambient),
    explicitOverrides: {
      ...options.explicitOverrides,
      NO_FERMAT: "1",
      NO_FILETOFISH: "1", // Fermat's former name, still supported by older launchers.
    },
  });
}

function defaultMiseEnvironment(
  cwd: string,
  environment: Record<string, string>,
  onWarning?: (warning: string) => void,
): Record<string, string> | undefined {
  const misePath = commandPath("mise");
  if (!misePath) return undefined;
  try {
    const output = execFileSync(misePath, ["env", "--json"], {
      cwd,
      env: environment,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(output) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch (error) {
    // Missing, untrusted, or invalid mise configuration must not prevent an
    // otherwise valid runtime from starting. The sanitized daemon environment
    // remains the fallback.
    onWarning?.(miseResolutionWarning(error));
    return undefined;
  }
}

function miseResolutionWarning(error: unknown) {
  if (error instanceof SyntaxError) {
    return "mise env --json returned invalid JSON; using the daemon environment instead.";
  }
  const details =
    error && typeof error === "object"
      ? (error as { code?: unknown; status?: unknown; signal?: unknown })
      : undefined;
  if (details?.code === "ETIMEDOUT") {
    return "mise env --json timed out; using the daemon environment instead.";
  }
  if (typeof details?.status === "number") {
    return `mise env --json exited with status ${details.status}; using the daemon environment instead.`;
  }
  if (typeof details?.signal === "string") {
    return `mise env --json was terminated by ${details.signal}; using the daemon environment instead.`;
  }
  return "mise env --json failed; using the daemon environment instead.";
}

export const CODEX_RUNTIME_AUTH_ENV_KEYS = ["OPENAI_API_KEY"] as const;
export const CLAUDE_RUNTIME_AUTH_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

export function claudeRuntimeAuthEnvKeys(
  ambient: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return ambient.AGENT_CANVAS_CLAUDE_AUTH_MODE === "default" ? [] : CLAUDE_RUNTIME_AUTH_ENV_KEYS;
}
