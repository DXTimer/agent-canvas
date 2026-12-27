import {
  claudeProfileSnapshotSchema,
  type ClaudeRuntimeIdentity,
  type ClaudeProfileSnapshot,
} from "@agent-canvas/shared";
import { SESSION_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest, type JsonRequestError } from "./client-request";

function checkedSnapshot(
  profile: ClaudeRuntimeIdentity["profile"],
  value: unknown,
  operation: "read" | "check",
  contextId?: string,
): ClaudeProfileSnapshot {
  const parsed = claudeProfileSnapshotSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.profile.hostId !== profile.hostId ||
    parsed.data.profile.instanceId !== profile.instanceId ||
    parsed.data.contextId !== contextId
  ) {
    const message =
      "The daemon returned an invalid or different Claude profile/workspace identity.";
    throw Object.assign(new Error(message), {
      status: 409,
      failure: { code: "identity_changed", operation, message },
    }) as JsonRequestError;
  }
  return parsed.data;
}
export async function loadClaudeProfileStatus(
  profile: ClaudeRuntimeIdentity["profile"],
  contextId?: string,
) {
  const result = await routeRequest(SESSION_ROUTES.claudeProfileStatus, {
    params: { providerInstanceId: profile.instanceId },
    query: { hostId: profile.hostId, contextId },
    init: { cache: "no-store" },
  });
  return checkedSnapshot(profile, result, "read", contextId);
}
export async function checkClaudeProfile(
  profile: ClaudeRuntimeIdentity["profile"],
  contextId?: string,
  signal?: AbortSignal,
) {
  const result = await routeRequest(SESSION_ROUTES.checkClaudeProfile, {
    params: { providerInstanceId: profile.instanceId },
    query: { hostId: profile.hostId },
    body: { contextId },
    init: { signal },
  });
  return checkedSnapshot(profile, result, "check", contextId);
}
