import type { RuntimeAdapter } from "./runtime";
import type { SessionRuntimeMode } from "./sessions";
import type { WorkflowActor } from "./workflow-authoring";

export type WorkflowExecutionProfileReference = {
  id: string;
  version: number;
};

export type WorkflowExecutionProfile = {
  id: string;
  version: number;
  title: string;
  providerInstanceId: string;
  providerTransport: string;
  providerConfigDigest: string;
  runtimeAdapter: RuntimeAdapter;
  runtimeMode: SessionRuntimeMode;
  model: string;
  digest: string;
  createdBy: WorkflowActor;
  createdAt: string;
};

export type CreateWorkflowExecutionProfileRequest = {
  id: string;
  version: number;
  title: string;
  providerInstanceId: string;
  runtimeAdapter: RuntimeAdapter;
  runtimeMode: SessionRuntimeMode;
  model: string;
};

export type WorkflowExecutionProfileResponse = { profile: WorkflowExecutionProfile };
export type WorkflowExecutionProfileListResponse = { profiles: WorkflowExecutionProfile[] };

export type WorkflowAgentCapabilityEffect = "read" | "workspace_write" | "external_write";

export type WorkflowAgentCapabilityAccess = {
  authorityModes: readonly WorkflowAgentCapabilityEffect[];
  providerTransports: readonly string[];
  runtimeModes: readonly SessionRuntimeMode[];
};

/**
 * Retry is fail-closed for historical snapshots that do not carry this policy.
 * `automatic_safe` means repeating a known-transient attempt is capability-safe;
 * it does not make an unknown completion retryable.
 */
export type WorkflowCapabilityRetrySafety = "automatic_safe" | "manual_only" | "never";

export type WorkflowCapabilityRecoveryPolicy = {
  retrySafety: WorkflowCapabilityRetrySafety;
  reconciliation:
    | { kind: "unsupported" }
    | { kind: "registered"; reconcilerId: string; version: number };
};

export type WorkflowAgentCapabilityDefinition = {
  capabilityId: string;
  version: number;
  title: string;
  effect: WorkflowAgentCapabilityEffect;
  access: WorkflowAgentCapabilityAccess;
  /** Optional only so pre-Phase-B frozen snapshots remain readable and fail closed. */
  recovery?: WorkflowCapabilityRecoveryPolicy;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
};

export type WorkflowResolvedCapabilitySnapshot = WorkflowAgentCapabilityDefinition & {
  digest: string;
};

export type WorkflowResolvedAssetSnapshot = {
  kind: "skill" | "mcp";
  id: string;
  version: string;
  digest: string;
};

/** Immutable installed action implementation selected by an authored workflow step. */
export type WorkflowActionProfileReference = {
  id: string;
  version: number;
};

export type WorkflowActionEffectClass = "read" | "unknown_process_effect";
export type WorkflowActionRunPurpose = "manual" | "external_event" | "evaluation";
export type WorkflowActionEvaluationMode = "isolated" | "real_provider";

export type WorkflowActionCapabilityDefinition = {
  capabilityId: string;
  version: number;
  title: string;
  handler: { id: string; version: number };
  effect: WorkflowActionEffectClass;
  retry: { maxAttempts: number };
  /** Optional only so pre-Phase-B frozen snapshots remain readable and fail closed. */
  recovery?: WorkflowCapabilityRecoveryPolicy;
  access: {
    runPurposes: readonly WorkflowActionRunPurpose[];
    evaluationModes: readonly WorkflowActionEvaluationMode[];
    requiresTrustedContext: boolean;
  };
  profile: { requirement: "forbidden" } | { requirement: "required"; kind: string };
  inputSources: readonly {
    inputId: string;
    source:
      | { kind: "workflow_input" }
      | { kind: "action"; capabilityId: string; version: number }
      | { kind: "agent" };
  }[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
};

export type WorkflowResolvedActionCapabilitySnapshot = WorkflowActionCapabilityDefinition & {
  digest: string;
};

/**
 * Installed repository command profile. Authored workflows can select only its
 * id/version; command, argv, repository, environment policy, and limits are code-owned.
 */
type WorkflowRepositoryVerificationProfileBase = {
  kind: "repository_verification";
  id: string;
  version: number;
  title: string;
  repositoryIdentity: string;
  commandName: string;
  commandVersion: string;
  argv: readonly string[];
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
};

export type WorkflowNativeRepositoryVerificationProfile =
  WorkflowRepositoryVerificationProfileBase & {
    toolchain: {
      kind: "native_archive";
      platform: string;
      sourceUrl: string;
      archiveSha256: string;
      executableSha256: string;
    };
    sandbox: {
      kind: "macos_sandbox_exec";
      version: number;
      network: "deny";
      userFiles: "deny_except_worktree";
      writes: "ephemeral_home_only";
    };
  };

export type WorkflowContainerRepositoryVerificationProfile =
  WorkflowRepositoryVerificationProfileBase & {
    toolchain: {
      kind: "oci_image";
      platform: "linux-arm64";
      imageReference: string;
      imageIndexDigest: string;
      imageDigest: string;
    };
    sandbox: {
      kind: "docker_container";
      version: number;
      engine: {
        name: "docker";
        clientVersion: string;
        serverVersion: string;
        clientSha256: string;
        serverOs: "linux";
        serverArch: "arm64";
        socketTransport: "unix";
      };
      network: "none_private_loopback";
      rootFilesystem: "read_only";
      source: "read_only_git_archive";
      writes: "task_tmpfs_and_dependency_stage_only";
      user: "1000:1000";
      capabilities: "drop_all";
      noNewPrivileges: true;
      pidsLimit: number;
      memoryBytes: number;
      nanoCpus: number;
      dependencyPreparation: {
        source: "tracked_manifests_only";
        network: "registry_for_pinned_manifests_only";
        lockfilePath: "bun.lock";
        lockfileSha256: string;
        manifestsSha256: string;
        argv: readonly ["install", "--frozen-lockfile", "--ignore-scripts"];
        scripts: "deny";
      };
    };
  };

export type WorkflowRepositoryVerificationProfile =
  | WorkflowNativeRepositoryVerificationProfile
  | WorkflowContainerRepositoryVerificationProfile;

export type WorkflowResolvedContainerVerificationSnapshot = {
  engineClientVersion: string;
  engineServerVersion: string;
  engineServerOs: "linux";
  engineServerArch: "arm64";
  imageDigest: string;
  sourceCommitSha: string;
  sourceTreeSha: string;
  sourceArchiveSha256: string;
  lockfileSha256: string;
  manifestsSha256: string;
  dependencySnapshotSha256: string;
};

export type WorkflowResolvedActionProfileSnapshot = {
  reference: WorkflowActionProfileReference;
  digest: string;
  profile: WorkflowRepositoryVerificationProfile;
  executablePath: string;
  executableDigest: string;
  observedCommandVersion: string;
  argvDigest: string;
  sandboxDigest: string;
  container?: WorkflowResolvedContainerVerificationSnapshot;
};
