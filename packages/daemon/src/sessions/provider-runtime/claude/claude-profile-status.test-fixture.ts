import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import type {
  SDKControlInitializeResponse,
  SDKControlGetUsageResponse,
} from "@anthropic-ai/claude-agent-sdk";
import {
  resolveClaudeRuntime,
  decodeClaudeProfileConfig,
  claudeProfileConfigRevision,
} from "./claude-profile-config";
import type { ClaudeProfileObservationContext } from "./claude-profile-status-ports";

export const ACCOUNT = {
  email: "account@example.test",
  subscriptionType: "max",
  apiProvider: "firstParty" as const,
  tokenSource: "claude.ai",
  apiKeySource: "none",
};
export const INIT = {
  account: ACCOUNT,
  commands: [],
  agents: [],
  output_style: "default",
  available_output_styles: [],
  models: [],
} as SDKControlInitializeResponse;
export const USAGE = {
  rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 25, resets_at: "2030-01-01T00:00:00.000Z" } },
} as SDKControlGetUsageResponse;
export function profile(id = "work", hostId = "owner"): ProviderInstanceRecord {
  return {
    id,
    hostId,
    kind: "claude-code",
    transport: "claude-sdk",
    config: { homePath: "/accounts/shared", command: "/native/claude", authMode: "subscription" },
    label: id,
    enabled: true,
    createdAt: "",
    updatedAt: "",
  };
}
export function observationContext(
  instance: ProviderInstanceRecord,
  loginRevision = "login-a",
  cwd = "/workspace",
): ClaudeProfileObservationContext {
  const config = decodeClaudeProfileConfig(instance.config);
  return {
    cwd,
    loginRevision,
    login: { email: ACCOUNT.email, accountId: "account-a", organizationId: "org-a" },
    runtime: resolveClaudeRuntime(config, {
      profile: { hostId: instance.hostId, instanceId: instance.id },
      configRevision: claudeProfileConfigRevision(config),
      transport: instance.transport as "claude-sdk",
      homeDirectory: "/home/owner",
      configurationBaseDirectory: "/daemon",
      cwd,
      environment: { HOME: "/home/owner" },
    }),
  };
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
