import type { FilesystemContextRecord, ProviderInstanceRecord } from "@agent-canvas/shared";

export type WorkflowAuthoringTargetPreference = {
  providerInstanceId?: string;
  contextId?: string;
};

export type ResolvedWorkflowAuthoringTarget = {
  provider?: ProviderInstanceRecord;
  context?: FilesystemContextRecord;
  error?: string;
};

const STORAGE_KEY = "agent-canvas:workflow-authoring-target:v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function cleanId(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function defaultProvider(providers: readonly ProviderInstanceRecord[]) {
  return providers.find((provider) => provider.transport === "claude-sdk") ?? providers[0];
}

function defaultContext(contexts: readonly FilesystemContextRecord[]) {
  return (
    contexts.find((context) => context.type === "repo_worktree") ??
    contexts.find((context) => context.type === "repo_main") ??
    contexts[0]
  );
}

/**
 * Resolve a normal authoring target without changing an explicit selection.
 * An unavailable explicit provider or context is an actionable error, never a
 * silent fallback to a different host or workspace.
 */
export function resolveWorkflowAuthoringTarget({
  providerInstances,
  contexts,
  preference,
}: {
  providerInstances: readonly ProviderInstanceRecord[];
  contexts: readonly FilesystemContextRecord[];
  preference: WorkflowAuthoringTargetPreference;
}): ResolvedWorkflowAuthoringTarget {
  const enabledProviders = providerInstances.filter((provider) => provider.enabled);
  const providerId = cleanId(preference.providerInstanceId);
  const provider = providerId
    ? enabledProviders.find((candidate) => candidate.id === providerId)
    : defaultProvider(enabledProviders);
  if (providerId && !provider) {
    return {
      error: "Selected authoring provider is unavailable. Choose another enabled provider.",
    };
  }
  if (!provider) return { error: "No enabled authoring provider is available." };

  const providerContexts = contexts.filter((context) => context.hostId === provider.hostId);
  const contextId = cleanId(preference.contextId);
  const context = contextId
    ? providerContexts.find((candidate) => candidate.id === contextId)
    : defaultContext(providerContexts);
  if (contextId && !context) {
    return {
      provider,
      error:
        "Selected authoring context is unavailable for this provider host. Choose another context.",
    };
  }
  if (!context) {
    return {
      provider,
      error: "No eligible authoring context is available for the selected provider.",
    };
  }
  return { provider, context };
}

/** Best-effort browser persistence; unavailable storage simply keeps in-memory choice. */
export function readWorkflowAuthoringTargetPreference(
  storage?: StorageLike | null,
): WorkflowAuthoringTargetPreference {
  const resolved = resolveStorage(storage);
  if (!resolved) return {};
  try {
    const value = JSON.parse(resolved.getItem(STORAGE_KEY) ?? "null");
    if (!value || typeof value !== "object") return {};
    return {
      providerInstanceId: cleanId((value as Record<string, unknown>).providerInstanceId),
      contextId: cleanId((value as Record<string, unknown>).contextId),
    };
  } catch {
    return {};
  }
}

export function writeWorkflowAuthoringTargetPreference(
  preference: WorkflowAuthoringTargetPreference,
  storage?: StorageLike | null,
) {
  const resolved = resolveStorage(storage);
  if (!resolved) return;
  try {
    resolved.setItem(
      STORAGE_KEY,
      JSON.stringify({
        providerInstanceId: cleanId(preference.providerInstanceId),
        contextId: cleanId(preference.contextId),
      }),
    );
  } catch {
    // Disabled storage and quota failures should not block authoring.
  }
}
