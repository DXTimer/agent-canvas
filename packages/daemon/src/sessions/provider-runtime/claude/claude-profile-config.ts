import { z } from "zod";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { ClaudeConfigurationErrorCode, ClaudeRuntimeIdentity } from "@agent-canvas/shared";
import { canonicalWorkflowJson, claudeRuntimeIdentitySchema } from "@agent-canvas/shared";
import { sanitizeRuntimeEnvironment } from "../../runtime-environment-policy";

const text = z.string().refine((value) => !value.includes("\0"));
const environment = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), text.optional());
export const claudeProfileConfigSchema = z.looseObject({
  homePath: text.optional(),
  command: text.optional(),
  binPath: text.optional(),
  model: text.optional(),
  namingModel: text.optional(),
  env: environment.default({}),
  authMode: z.enum(["subscription", "configured"]).default("configured"),
  settings: z.looseObject({ env: environment.optional() }).optional(),
});
export type ClaudeProfileConfig = z.infer<typeof claudeProfileConfigSchema>;

export class ClaudeConfigurationError extends Error {
  readonly operation = "resolve";
  constructor(
    readonly code: ClaudeConfigurationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ClaudeConfigurationError";
  }
}

export function decodeClaudeProfileConfig(value: unknown): ClaudeProfileConfig {
  const result = claudeProfileConfigSchema.safeParse(value);
  if (!result.success)
    throw new ClaudeConfigurationError(
      "invalid_configuration",
      "Claude profile configuration is invalid.",
    );
  return result.data;
}

export function claudeProfileConfigRevision(config: ClaudeProfileConfig): string {
  return createHash("sha256")
    .update(
      canonicalWorkflowJson({
        homePath: config.homePath?.trim() || undefined,
        command: config.command?.trim() || config.binPath?.trim() || undefined,
        env: config.env,
        authMode: config.authMode,
        settings: config.settings,
      }),
    )
    .digest("hex");
}

export type ClaudeResolutionContext = Readonly<{
  profile: ClaudeRuntimeIdentity["profile"];
  configRevision: string;
  transport: ClaudeRuntimeIdentity["transport"];
  homeDirectory: string;
  configurationBaseDirectory: string;
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  defaultExecutable?: string;
  overlay?: Readonly<Record<string, string | undefined>>;
}>;
export type ResolvedClaudeRuntime = Readonly<{
  identity: ClaudeRuntimeIdentity;
  configDirectorySource: "profile" | "environment" | "default";
  environment: Readonly<Record<string, string>>;
}>;

const AUTH_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_PROFILE",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
]);
function protectedKey(key: string): boolean {
  return (
    key === "HOME" ||
    key === "CLAUDE_CONFIG_DIR" ||
    AUTH_KEYS.has(key) ||
    key.startsWith("ANTHROPIC_") ||
    key.startsWith("CLAUDE_CODE_USE_") ||
    key.startsWith("AWS_") ||
    key.startsWith("GOOGLE_") ||
    key.startsWith("GCLOUD_") ||
    key.startsWith("AZURE_") ||
    key.startsWith("CLOUD_ML_")
  );
}
function configuredPath(
  value: string,
  context: Pick<ClaudeResolutionContext, "homeDirectory" | "configurationBaseDirectory">,
): string {
  const expanded =
    value === "~"
      ? context.homeDirectory
      : value.startsWith("~/")
        ? join(context.homeDirectory, value.slice(2))
        : value;
  return resolve(context.configurationBaseDirectory, expanded);
}

export function resolveClaudeDirectory(
  homePath: string | undefined,
  context: Pick<
    ClaudeResolutionContext,
    "homeDirectory" | "configurationBaseDirectory" | "cwd" | "environment"
  >,
): string {
  const home = homePath?.trim();
  if (home) return configuredPath(home, context);
  const inherited = context.environment.CLAUDE_CONFIG_DIR;
  return inherited ? resolve(context.cwd, inherited) : join(context.homeDirectory, ".claude");
}

/** No I/O or process globals: all native-account selection happens here. */
export function resolveClaudeRuntime(
  config: ClaudeProfileConfig,
  context: ClaudeResolutionContext,
): ResolvedClaudeRuntime {
  if (![context.homeDirectory, context.configurationBaseDirectory, context.cwd].every(isAbsolute))
    throw new ClaudeConfigurationError(
      "invalid_configuration",
      "Claude runtime context needs absolute host paths.",
    );
  const providerEnv = { ...config.settings?.env, ...config.env };
  const env = sanitizeRuntimeEnvironment(providerEnv, context.environment, AUTH_KEYS_ARRAY);
  if (Object.hasOwn(providerEnv, "HOME") && env.HOME !== context.environment.HOME)
    throw new ClaudeConfigurationError(
      "configuration_conflict",
      "Claude account profiles cannot override HOME.",
    );
  const home = config.homePath?.trim();
  if (home) env.CLAUDE_CONFIG_DIR = configuredPath(home, context);
  for (const [key, value] of Object.entries(context.overlay ?? {})) {
    if (protectedKey(key) && value !== env[key])
      throw new ClaudeConfigurationError(
        "configuration_conflict",
        "The session overlay conflicts with Claude account configuration.",
      );
  }
  // Explicit daemon/MCP capability values survive ambient secret filtering.
  const composed = { ...env };
  for (const [key, value] of Object.entries(
    sanitizeRuntimeEnvironment(context.overlay ?? {}, {}, []),
  ))
    composed[key] = value;
  for (const [key, value] of Object.entries(context.overlay ?? {}))
    if (value === undefined) delete composed[key];
  delete composed.CLAUDECODE;
  for (const key of [
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "CLAUDE_CODE_AGENT",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
  ])
    delete composed[key];
  if (config.authMode === "subscription" && [...AUTH_KEYS].some((key) => !!composed[key]?.trim()))
    throw new ClaudeConfigurationError(
      "configuration_conflict",
      "Subscription profiles require native Claude login without API, token, router, or cloud authentication overrides.",
    );
  const directoryValue = composed.CLAUDE_CONFIG_DIR;
  const configDirectory = resolveClaudeDirectory(undefined, { ...context, environment: composed });
  // Preserve native unset/empty semantics rather than synthesizing the default variable.
  const configDirectoryOverride = !!directoryValue;
  const command = config.command?.trim() || config.binPath?.trim() || context.defaultExecutable;
  const executable =
    command === "~" || command?.startsWith("~/") ? configuredPath(command, context) : command;
  if (context.transport === "claude-pty" && !executable)
    throw new ClaudeConfigurationError(
      "provider_unavailable",
      "Claude Code is not available on this host.",
    );
  const externalAuthKeys = [...AUTH_KEYS].filter((key) => !!composed[key]?.trim());
  const credentialScopeKey =
    "claude:credentials:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          context.profile.hostId,
          externalAuthKeys.length
            ? [
                "configured",
                context.profile.instanceId,
                externalAuthKeys.map((key) => [
                  key,
                  ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].includes(
                    key,
                  )
                    ? "configured"
                    : composed[key],
                ]),
              ]
            : ["native", configDirectoryOverride ? configDirectory : "native-default"],
        ]),
      )
      .digest("hex");
  return Object.freeze({
    identity: Object.freeze({
      profile: Object.freeze({ ...context.profile }),
      configRevision: context.configRevision,
      transport: context.transport,
      ...(executable ? { executable } : {}),
      configDirectory,
      configDirectoryOverride,
      credentialScopeKey,
      continuationKey: `claude:home:${configDirectory}`,
      authMode: config.authMode,
    }),
    configDirectorySource: home ? "profile" : directoryValue ? "environment" : "default",
    environment: Object.freeze(composed),
  });
}
const AUTH_KEYS_ARRAY = [...AUTH_KEYS];

export function assertClaudeRuntimeIdentity(
  previous: ClaudeRuntimeIdentity | undefined,
  current: ClaudeRuntimeIdentity,
  allowCredentialRecovery = false,
): void {
  if (!previous) return; // Legacy sessions acquire identity at their next owned launch.
  if (
    (!allowCredentialRecovery && previous.configRevision !== current.configRevision) ||
    previous.profile.hostId !== current.profile.hostId ||
    previous.profile.instanceId !== current.profile.instanceId ||
    previous.transport !== current.transport ||
    previous.executable !== current.executable ||
    previous.configDirectory !== current.configDirectory ||
    previous.configDirectoryOverride !== current.configDirectoryOverride ||
    previous.authMode !== current.authMode ||
    previous.credentialScopeKey !== current.credentialScopeKey ||
    previous.continuationKey !== current.continuationKey
  )
    throw new ClaudeConfigurationError(
      "identity_changed",
      "Claude runtime configuration changed since this conversation started.",
    );
}

export function claudeBindingIdentity(value: unknown): ClaudeRuntimeIdentity | undefined {
  if (value === undefined) return undefined;
  const result = claudeRuntimeIdentitySchema.safeParse(value);
  if (!result.success)
    throw new ClaudeConfigurationError(
      "invalid_configuration",
      "The saved Claude runtime identity is invalid.",
    );
  return result.data;
}
