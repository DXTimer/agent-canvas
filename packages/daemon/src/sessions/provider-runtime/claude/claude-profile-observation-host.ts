import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FilesystemContextRecord, ProviderInstanceRecord } from "@agent-canvas/shared";
import { prepareClaudeRuntime } from "./claude-runtime-context";
import { decodeClaudeProfileConfig } from "./claude-profile-config";
import type { ClaudeProfileObservationContext } from "./claude-profile-status-ports";
import {
  ClaudeProfileStatusError,
  profileFailure,
  type ClaudeLoginMetadata,
} from "./claude-profile-status-policy";

/** Native metadata only; credentials remain in Claude's own storage. */
async function nativeLogin(
  runtime: ReturnType<typeof prepareClaudeRuntime>,
): Promise<ClaudeLoginMetadata> {
  // External OAuth/secure-storage selection may use a different login than
  // this history directory's cached account. Let the SDK report its identity.
  if (
    runtime.environment.CLAUDE_CODE_OAUTH_TOKEN ||
    runtime.environment.CLAUDE_SECURESTORAGE_CONFIG_DIR
  )
    return {};
  const path = runtime.identity.configDirectoryOverride
    ? join(runtime.identity.configDirectory, ".claude.json")
    : join(homedir(), ".claude.json");
  try {
    const value = JSON.parse(await readFile(path, "utf8"))?.oauthAccount;
    const text = (key: string) =>
      typeof value?.[key] === "string" && value[key].length <= 1024
        ? (value[key] as string)
        : undefined;
    return {
      accountId: text("accountUuid"),
      email: text("emailAddress"),
      organizationId: text("organizationUuid"),
      organizationName: text("organizationName"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ClaudeProfileStatusError(
      profileFailure("invalid_configuration", "Claude login metadata is unreadable."),
    );
  }
}
export function createClaudeProfileObservationHost(options: {
  hostId: string;
  defaultCwd: string;
  getContext(id: string): FilesystemContextRecord | undefined;
  authorizeContext(path: string): void;
}) {
  return async (
    instance: ProviderInstanceRecord,
    contextId?: string,
  ): Promise<ClaudeProfileObservationContext> => {
    let cwd = options.defaultCwd;
    if (contextId) {
      const context = options.getContext(contextId);
      if (!context || context.hostId !== options.hostId)
        throw new ClaudeProfileStatusError(
          profileFailure(
            "not_found",
            "Workspace context is unavailable on the profile's owning host.",
          ),
        );
      try {
        options.authorizeContext(context.path);
      } catch {
        throw new ClaudeProfileStatusError(
          profileFailure("forbidden", "This workspace is not approved for account checks."),
        );
      }
      cwd = context.path;
    }
    const runtime = prepareClaudeRuntime({ instance, cwd, localHostId: options.hostId });
    const login = await nativeLogin(runtime);
    return {
      runtime,
      cwd,
      login,
      loginRevision: createHash("sha256").update(JSON.stringify(login)).digest("hex"),
      environmentRevision: createHash("sha256")
        .update(
          JSON.stringify(
            Object.entries(runtime.environment).filter(([key]) =>
              /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_|CLAUDE_SECURESTORAGE_)/.test(
                key,
              ),
            ),
          ),
        )
        .digest("hex"),
      settings: decodeClaudeProfileConfig(instance.config).settings,
    };
  };
}
