import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  WorkflowAuthoredDraft,
  WorkflowValidationIssue,
  WorkflowActionCapabilityDefinition,
} from "@agent-canvas/shared";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import { portsSchema, hasRequiredActionSources } from "./scheduler";
import type { WorkflowExecutionProfileStore } from "./execution-profile-store";
import { resolveWorkflowExecutionProfile } from "./execution-profile-resolution";

export type WorkflowActivationExecutionProfiles = Pick<WorkflowExecutionProfileStore, "get">;

function resolutionErrorMessage(error: unknown) {
  if (!(error instanceof Error)) return "Profile resolution failed.";
  const message = error.message.replace(/\s+/gu, " ").trim();
  return message ? message.slice(0, 500) : "Profile resolution failed.";
}

/**
 * Resolve every runtime declaration the current daemon can prove before a
 * draft becomes executable. Unsupported authority is a blocker, not an
 * optimistic promise that the scheduler might be able to honor later.
 */
export function preflightStandaloneWorkflowDraft({
  draft,
  hostId,
  providerInstances,
  contexts,
  executionProfiles,
  installedActionCapabilities = [],
}: {
  draft: WorkflowAuthoredDraft;
  hostId: string;
  providerInstances: readonly ProviderInstanceRecord[];
  contexts: readonly FilesystemContextRecord[];
  executionProfiles?: WorkflowActivationExecutionProfiles;
  installedActionCapabilities?: readonly WorkflowActionCapabilityDefinition[];
}): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const providers = new Map(providerInstances.map((instance) => [instance.id, instance]));
  const contextsById = new Map(contexts.map((context) => [context.id, context]));

  for (const [index, step] of draft.executable.steps.entries()) {
    const path = `executable.steps[${index}]`;
    if (step.kind === "action") {
      const capability = installedActionCapabilities.find(
        (item) =>
          item.capabilityId === step.capability.capabilityId &&
          item.version === step.capability.version,
      );
      if (
        capability &&
        capability.access.runPurposes.includes("manual") &&
        canonicalWorkflowJson(portsSchema(step.inputPorts)) ===
          canonicalWorkflowJson(capability.inputSchema) &&
        canonicalWorkflowJson(portsSchema(step.outputPorts)) ===
          canonicalWorkflowJson(capability.outputSchema) &&
        hasRequiredActionSources(draft.executable, step, capability) &&
        (draft.executable.policies.defaultRetry?.maxAttempts ?? 1) <=
          capability.retry.maxAttempts &&
        (capability.profile.requirement !== "required" || Boolean(step.profile)) &&
        (capability.profile.requirement !== "forbidden" || !step.profile)
      )
        continue;
      issues.push({
        code: "action_capability_unavailable",
        message: `Action capability ${step.capability.capabilityId}@${step.capability.version} has no compatible installed standalone dispatcher for these ports, sources, profile, retry policy and manual admission.`,
        path: `${path}.capability`,
        severity: "error",
      });
      continue;
    }
    if (step.kind !== "agent") continue;
    if (step.execution.profile) {
      const reference = step.execution.profile;
      if (!executionProfiles) {
        issues.push({
          code: "agent_profile_unavailable",
          message: `Agent profile ${reference.id}@${reference.version} cannot be resolved during activation.`,
          path: `${path}.execution.profile`,
          severity: "error",
        });
      } else {
        try {
          const pinned = executionProfiles.get(reference.id, reference.version);
          const selected = resolveWorkflowExecutionProfile({
            reference,
            profileId: step.execution.profileId,
            execution: {
              contextId: "activation-preflight",
              providerInstanceId: pinned?.providerInstanceId ?? step.execution.profileId,
              runtimeAdapter: pinned?.runtimeAdapter,
              runtimeMode: pinned?.runtimeMode ?? "approval-required",
            },
            profiles: executionProfiles,
            getProviderInstance: (id) => providers.get(id),
          });
          if (
            !selected.profile ||
            selected.profile.id !== reference.id ||
            selected.profile.version !== reference.version ||
            selected.profile.id !== step.execution.profileId
          ) {
            throw new Error(
              `Workflow execution profile ${reference.id}@${reference.version} did not resolve exactly.`,
            );
          }
          if (selected.provider.hostId !== hostId) {
            throw new Error(
              `Workflow provider ${selected.provider.id} is not available on host ${hostId}.`,
            );
          }
        } catch (error) {
          issues.push({
            code: "agent_profile_unavailable",
            message: `Agent profile ${reference.id}@${reference.version} is unavailable: ${resolutionErrorMessage(error)}`,
            path: `${path}.execution.profile`,
            severity: "error",
          });
        }
      }
    } else {
      const provider = providers.get(step.execution.profileId);
      if (!provider || !provider.enabled || provider.hostId !== hostId) {
        issues.push({
          code: "agent_profile_unavailable",
          message: `Agent profile ${step.execution.profileId} is not enabled on host ${hostId}.`,
          path: `${path}.execution.profileId`,
          severity: "error",
        });
      }
    }
    if (step.execution.context.kind === "filesystem_context") {
      const context = contextsById.get(step.execution.context.contextId);
      if (!context || context.hostId !== hostId) {
        issues.push({
          code: "filesystem_context_unavailable",
          message: `Filesystem context ${step.execution.context.contextId} is not available on host ${hostId}.`,
          path: `${path}.execution.context.contextId`,
          severity: "error",
        });
      }
      if (step.execution.context.revisionId) {
        issues.push({
          code: "filesystem_revision_unresolved",
          message:
            "This daemon cannot yet prove an immutable filesystem-context revision during activation.",
          path: `${path}.execution.context.revisionId`,
          severity: "error",
        });
      }
    }
    if (step.execution.capabilityReferences.length) {
      issues.push({
        code: "agent_capability_unresolved",
        message: "Standalone agent capability references do not yet have an activation resolver.",
        path: `${path}.execution.capabilityReferences`,
        severity: "error",
      });
    }
  }
  return issues;
}
