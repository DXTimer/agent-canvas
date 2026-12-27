import {
  runtimeModesForTransport,
  type CreateWorkflowExecutionProfileRequest,
  type ProviderCatalog,
  type ProviderInstanceRecord,
  type WorkflowExecutionProfile,
} from "@agent-canvas/shared";

/**
 * Nothing in the app created workflow execution profiles, so on a fresh host
 * "Add agent" and the starter template could never work. This derives the
 * profile for the chosen provider: its catalog's current model and the
 * transport's safest runtime mode (asks before acting). Profiles are
 * immutable, so a changed provider gets the next version under the same id.
 */
export function executionProfileRequest(
  provider: ProviderInstanceRecord,
  catalog: Pick<ProviderCatalog, "models" | "currentModel"> | undefined,
  existing: readonly WorkflowExecutionProfile[],
): CreateWorkflowExecutionProfileRequest | { error: string } {
  const model = catalog?.currentModel || catalog?.models[0]?.id;
  if (!model)
    return {
      error: `${provider.label} doesn't list its models, so an agent step can't pin one. Choose a provider that does, such as Codex, in Settings → Workflows.`,
    };
  const runtimeMode = runtimeModesForTransport(provider.transport)[0];
  if (!runtimeMode) return { error: `${provider.label} can't run workflow agent steps.` };
  const id = `workflow-${provider.id}`;
  const version = Math.max(0, ...existing.filter((p) => p.id === id).map((p) => p.version)) + 1;
  return {
    id,
    version,
    title: provider.label,
    providerInstanceId: provider.id,
    runtimeAdapter: provider.kind,
    runtimeMode,
    model,
  };
}
