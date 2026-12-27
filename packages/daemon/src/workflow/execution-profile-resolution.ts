import {
  isValidTransportForKind,
  runtimeModesForTransport,
  type ProviderInstanceRecord,
  type StartWorkflowExecutionRequest,
  type WorkflowExecutionProfile,
  type WorkflowExecutionProfileReference,
} from "@agent-canvas/shared";
import { providerInstanceConfigDigest } from "../sessions/provider-runtime/provider-launch-expectation";
import type { WorkflowExecutionProfileStore } from "./execution-profile-store";

export type WorkflowExecutionProfileSelection = {
  profile?: WorkflowExecutionProfile;
  provider: ProviderInstanceRecord;
  providerConfigDigest: string;
  runtimeAdapter: ProviderInstanceRecord["kind"];
  runtimeMode: StartWorkflowExecutionRequest["execution"]["runtimeMode"];
  model?: string;
};

export function resolveWorkflowExecutionProfile(input: {
  reference?: WorkflowExecutionProfileReference;
  profileId: string;
  execution: StartWorkflowExecutionRequest["execution"];
  profiles: Pick<WorkflowExecutionProfileStore, "get">;
  getProviderInstance: (id: string) => ProviderInstanceRecord | undefined;
}): WorkflowExecutionProfileSelection {
  const profile = input.reference
    ? input.profiles.get(input.reference.id, input.reference.version)
    : undefined;
  if (input.reference && !profile) {
    throw new Error(
      `Workflow execution profile ${input.reference.id}@${input.reference.version} is unavailable.`,
    );
  }
  if (profile && profile.id !== input.profileId) {
    throw new Error(`Workflow execution profile ${profile.id} does not match ${input.profileId}.`);
  }
  const providerInstanceId = profile?.providerInstanceId ?? input.execution.providerInstanceId;
  if (profile && input.execution.providerInstanceId !== profile.providerInstanceId) {
    throw new Error(
      `Workflow execution profile ${profile.id}@${profile.version} requires provider ${profile.providerInstanceId}.`,
    );
  }
  const provider = input.getProviderInstance(providerInstanceId);
  if (!provider || !provider.enabled) {
    throw new Error(`Enabled workflow provider ${providerInstanceId} is unavailable.`);
  }
  const providerConfigDigest = providerInstanceConfigDigest(provider);
  if (
    profile &&
    (profile.providerTransport !== provider.transport ||
      profile.providerConfigDigest !== providerConfigDigest)
  ) {
    throw new Error(
      `Workflow execution profile ${profile.id}@${profile.version} provider configuration drifted.`,
    );
  }
  const runtimeAdapter = profile?.runtimeAdapter ?? input.execution.runtimeAdapter ?? provider.kind;
  const runtimeMode = profile?.runtimeMode ?? input.execution.runtimeMode;
  if (
    profile &&
    input.execution.runtimeAdapter !== undefined &&
    input.execution.runtimeAdapter !== profile.runtimeAdapter
  ) {
    throw new Error(
      `Workflow execution profile ${profile.id}@${profile.version} requires runtime ${profile.runtimeAdapter}.`,
    );
  }
  if (profile && input.execution.runtimeMode !== profile.runtimeMode) {
    throw new Error(
      `Workflow execution profile ${profile.id}@${profile.version} requires mode ${profile.runtimeMode}.`,
    );
  }
  if (
    provider.kind !== runtimeAdapter ||
    !isValidTransportForKind(provider.kind, provider.transport) ||
    !runtimeModesForTransport(provider.transport).includes(runtimeMode)
  ) {
    throw new Error(`Provider ${provider.id} cannot execute the selected workflow runtime.`);
  }
  return {
    ...(profile ? { profile, model: profile.model } : {}),
    provider,
    providerConfigDigest,
    runtimeAdapter,
    runtimeMode,
  };
}
