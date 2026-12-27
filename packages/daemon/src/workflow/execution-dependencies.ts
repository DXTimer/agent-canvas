import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type SessionRuntimeMode,
  type WorkflowAgentAuthority,
  type WorkflowAgentCapabilityDefinition,
  type WorkflowActionCapabilityDefinition,
  type WorkflowRepositoryVerificationProfile,
  type WorkflowAssetReference,
  type WorkflowCapabilityReference,
  type WorkflowResolvedAssetSnapshot,
  type WorkflowResolvedCapabilitySnapshot,
} from "@agent-canvas/shared";
import { readManagedSkillPayload } from "../library/managed-skill-files";
import { listManagedSkills, type ManagedSkillDatabase } from "../library/managed-skill-store";
import { getMcpDefinition, type McpRegistryDatabase } from "../library/mcp-registry-store";
import {
  pinnedManagedSkillDigest,
  pinnedMcpDefinitionDigest,
} from "../library/pinned-asset-digest";
import {
  REVIEW_ACTION_INPUT_SCHEMAS,
  REVIEW_ACTION_OUTPUT_SCHEMAS,
} from "./review-action-contracts";
import { BROWSER_CAPTURE_CAPABILITY } from "./browser-action-contracts";
import { BROWSER_REVIEW_PACKAGE_CAPABILITY } from "./browser-review-action-contracts";
import { WORKFLOW_AGENT_RUNTIME_RECONCILER } from "./agent-runtime-recovery-contract";

type DependencyDatabase = ManagedSkillDatabase & McpRegistryDatabase;

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

const WORKSPACE_READ_CAPABILITY_V1: WorkflowAgentCapabilityDefinition = {
  capabilityId: "workspace.read",
  version: 1,
  title: "Read workspace files",
  effect: "read",
  access: {
    authorityModes: ["read"],
    providerTransports: ["codex-app-server"],
    runtimeModes: ["approval-required"],
  },
  recovery: {
    retrySafety: "automatic_safe",
    reconciliation: { kind: "unsupported" },
  },
  inputSchema: { type: "object", additionalProperties: false },
  outputSchema: { type: "object", additionalProperties: true },
};

const WORKSPACE_READ_CAPABILITY_V2: WorkflowAgentCapabilityDefinition = {
  ...WORKSPACE_READ_CAPABILITY_V1,
  version: 2,
  recovery: {
    retrySafety: "automatic_safe",
    reconciliation: {
      kind: "registered",
      reconcilerId: WORKFLOW_AGENT_RUNTIME_RECONCILER.id,
      version: WORKFLOW_AGENT_RUNTIME_RECONCILER.version,
    },
  },
};

const WORKSPACE_EXECUTE_CAPABILITY_V1: WorkflowAgentCapabilityDefinition = {
  capabilityId: "workspace.execute",
  version: 1,
  title: "Execute a bounded workspace task",
  effect: "workspace_write",
  access: {
    authorityModes: ["workspace_write"],
    providerTransports: ["claude-sdk"],
    runtimeModes: ["approval-required"],
  },
  recovery: {
    retrySafety: "never",
    reconciliation: {
      kind: "registered",
      reconcilerId: WORKFLOW_AGENT_RUNTIME_RECONCILER.id,
      version: WORKFLOW_AGENT_RUNTIME_RECONCILER.version,
    },
  },
  inputSchema: { type: "object", additionalProperties: true },
  outputSchema: { type: "object", additionalProperties: true },
};

const REVIEW_ACTION_ACCESS = {
  runPurposes: ["manual", "external_event", "evaluation"],
  evaluationModes: ["real_provider"],
  requiresTrustedContext: true,
} as const;

export const WORKFLOW_ACTION_CAPABILITIES: readonly WorkflowActionCapabilityDefinition[] = [
  {
    capabilityId: "pull_request.snapshot",
    version: 1,
    title: "Resolve an authenticated pull request snapshot",
    handler: { id: "pull_request.snapshot", version: 1 },
    effect: "read",
    retry: { maxAttempts: 1 },
    recovery: {
      retrySafety: "automatic_safe",
      reconciliation: { kind: "unsupported" },
    },
    access: REVIEW_ACTION_ACCESS,
    profile: { requirement: "forbidden" },
    inputSources: [
      { inputId: "integrationId", source: { kind: "workflow_input" } },
      { inputId: "repositoryId", source: { kind: "workflow_input" } },
      { inputId: "pullRequestNumber", source: { kind: "workflow_input" } },
      { inputId: "expectedHeadSha", source: { kind: "workflow_input" } },
    ],
    inputSchema: REVIEW_ACTION_INPUT_SCHEMAS.pullRequestSnapshot,
    outputSchema: REVIEW_ACTION_OUTPUT_SCHEMAS.pullRequestSnapshot,
  },
  {
    capabilityId: "repository.verification",
    version: 1,
    title: "Run the installed repository verification profile",
    handler: { id: "repository.verification", version: 1 },
    effect: "unknown_process_effect",
    retry: { maxAttempts: 1 },
    recovery: {
      retrySafety: "never",
      reconciliation: { kind: "unsupported" },
    },
    access: REVIEW_ACTION_ACCESS,
    profile: { requirement: "required", kind: "repository_verification" },
    inputSources: [
      {
        inputId: "snapshot",
        source: { kind: "action", capabilityId: "pull_request.snapshot", version: 1 },
      },
    ],
    inputSchema: REVIEW_ACTION_INPUT_SCHEMAS.repositoryVerification,
    outputSchema: REVIEW_ACTION_OUTPUT_SCHEMAS.repositoryVerification,
  },
  {
    capabilityId: "review_package.render",
    version: 1,
    title: "Render a deterministic review package",
    handler: { id: "review_package.render", version: 1 },
    effect: "read",
    retry: { maxAttempts: 1 },
    recovery: {
      retrySafety: "automatic_safe",
      reconciliation: { kind: "unsupported" },
    },
    access: REVIEW_ACTION_ACCESS,
    profile: { requirement: "forbidden" },
    inputSources: [
      {
        inputId: "snapshot",
        source: { kind: "action", capabilityId: "pull_request.snapshot", version: 1 },
      },
      {
        inputId: "verification",
        source: { kind: "action", capabilityId: "repository.verification", version: 1 },
      },
      { inputId: "analysis", source: { kind: "agent" } },
    ],
    inputSchema: REVIEW_ACTION_INPUT_SCHEMAS.reviewPackage,
    outputSchema: REVIEW_ACTION_OUTPUT_SCHEMAS.reviewPackage,
  },
  BROWSER_CAPTURE_CAPABILITY,
  BROWSER_REVIEW_PACKAGE_CAPABILITY,
];

export const AGENT_CANVAS_VERIFICATION_PROFILE: WorkflowRepositoryVerificationProfile = {
  kind: "repository_verification",
  id: "agent-canvas.verify-workflow",
  version: 1,
  title: "Agent Canvas workflow verification",
  repositoryIdentity: "https://github.com/DXTimer/agent-canvas.git",
  commandName: "bun",
  commandVersion: "1.3.9",
  toolchain: {
    kind: "native_archive",
    platform: "darwin-arm64",
    sourceUrl: "https://github.com/oven-sh/bun/releases/download/bun-v1.3.9/bun-darwin-aarch64.zip",
    archiveSha256: "cde6a4edf19cf64909158fa5a464a12026fd7f0d79a4a950c10cf0af04266d85",
    executableSha256: "cec3f87f0e17c12a294c75216bc7a08088e13b0be46623f65d5802ac56276bb1",
  },
  sandbox: {
    kind: "macos_sandbox_exec",
    version: 1,
    network: "deny",
    userFiles: "deny_except_worktree",
    writes: "ephemeral_home_only",
  },
  argv: ["run", "verify:workflow"],
  timeoutMs: 15 * 60 * 1_000,
  maxStdoutBytes: 8 * 1_024 * 1_024,
  maxStderrBytes: 8 * 1_024 * 1_024,
};

export const AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE = {
  kind: "repository_verification",
  id: "agent-canvas.verify-workflow",
  version: 2,
  title: "Agent Canvas workflow verification (isolated Linux container)",
  repositoryIdentity: "https://github.com/DXTimer/agent-canvas.git",
  commandName: "bun",
  commandVersion: "1.3.9",
  toolchain: {
    kind: "oci_image",
    platform: "linux-arm64",
    imageReference: "docker.io/oven/bun",
    imageIndexDigest: "sha256:856da45d07aeb62eb38ea3e7f9e1794c0143a4ff63efb00e6c4491b627e2a521",
    imageDigest: "sha256:d4b9a28002d76d68fa01d8b7b8561cb401e5e0953045feaf22ab7c4465afd4c6",
  },
  sandbox: {
    kind: "docker_container",
    version: 1,
    engine: {
      name: "docker",
      clientVersion: "29.4.0",
      serverVersion: "29.4.0",
      clientSha256: "70d5a06adf388bd09b652f47ddc9ca31663a3e5353d24188bdb0054b3014ab3e",
      serverOs: "linux",
      serverArch: "arm64",
      socketTransport: "unix",
    },
    network: "none_private_loopback",
    rootFilesystem: "read_only",
    source: "read_only_git_archive",
    writes: "task_tmpfs_and_dependency_stage_only",
    user: "1000:1000",
    capabilities: "drop_all",
    noNewPrivileges: true,
    pidsLimit: 512,
    memoryBytes: 4 * 1_024 * 1_024 * 1_024,
    nanoCpus: 4_000_000_000,
    dependencyPreparation: {
      source: "tracked_manifests_only",
      network: "registry_for_pinned_manifests_only",
      lockfilePath: "bun.lock",
      lockfileSha256: "a191212fb9eb5e9f86dcaa79ca81fd126f74dc2bfe6b95ceda823395eb74238d",
      manifestsSha256: "2d1131f3d6180956b59a508097ccfa9b65df6bb5b5cf957661bb346c41d197bc",
      argv: ["install", "--frozen-lockfile", "--ignore-scripts"],
      scripts: "deny",
    },
  },
  argv: ["run", "verify:workflow"],
  timeoutMs: 15 * 60 * 1_000,
  maxStdoutBytes: 8 * 1_024 * 1_024,
  maxStderrBytes: 8 * 1_024 * 1_024,
} satisfies WorkflowRepositoryVerificationProfile;

/**
 * Immutable historical dependency authority for the selected PR #20 acceptance target.
 * The command, image, sandbox, and lockfile remain identical to v2; only the reviewed
 * tracked-manifest digest identifies the older source snapshot.
 */
export const AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE = {
  ...AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE,
  version: 3,
  title: "Agent Canvas workflow verification (PR #20 historical source)",
  sandbox: {
    ...AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE.sandbox,
    dependencyPreparation: {
      ...AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE.sandbox.dependencyPreparation,
      manifestsSha256: "0ffb711ac9e24093980c5cac4f0c2eccdb1ec0b598c5380907f336c48bac36b0",
    },
  },
} satisfies WorkflowRepositoryVerificationProfile;

export const WORKFLOW_ACTION_PROFILES: readonly WorkflowRepositoryVerificationProfile[] = [
  AGENT_CANVAS_VERIFICATION_PROFILE,
  AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE,
  AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE,
];

export const WORKFLOW_CAPABILITIES: readonly (
  | { kind: "agent"; definition: WorkflowAgentCapabilityDefinition }
  | { kind: "action"; definition: WorkflowActionCapabilityDefinition }
)[] = [
  { kind: "agent", definition: WORKSPACE_READ_CAPABILITY_V1 },
  { kind: "agent", definition: WORKSPACE_READ_CAPABILITY_V2 },
  { kind: "agent", definition: WORKSPACE_EXECUTE_CAPABILITY_V1 },
  ...WORKFLOW_ACTION_CAPABILITIES.map((definition) => ({ kind: "action" as const, definition })),
];

export const WORKFLOW_AGENT_CAPABILITIES: readonly WorkflowAgentCapabilityDefinition[] =
  WORKFLOW_CAPABILITIES.flatMap((entry) => (entry.kind === "agent" ? [entry.definition] : []));

export function workflowCapabilityDigest(
  definition: WorkflowAgentCapabilityDefinition | WorkflowActionCapabilityDefinition,
) {
  return digest(definition);
}

export function workflowActionProfileDigest(profile: WorkflowRepositoryVerificationProfile) {
  return digest(profile);
}

export function resolveWorkflowCapabilities(input: {
  references: readonly WorkflowCapabilityReference[];
  authority: WorkflowAgentAuthority;
  providerTransport: string;
  runtimeMode: SessionRuntimeMode;
}): WorkflowResolvedCapabilitySnapshot[] {
  return input.references.map((reference) => {
    const definition = WORKFLOW_AGENT_CAPABILITIES.find(
      (candidate) =>
        candidate.capabilityId === reference.capabilityId &&
        candidate.version === reference.version,
    );
    if (!definition) {
      throw new Error(
        `Workflow capability ${reference.capabilityId}@${reference.version} is not registered.`,
      );
    }
    const authorityEffect = input.authority.mode === "read_only" ? "read" : input.authority.mode;
    if (
      !definition.access.authorityModes.includes(authorityEffect) ||
      !definition.access.providerTransports.includes(input.providerTransport) ||
      !definition.access.runtimeModes.includes(input.runtimeMode)
    ) {
      throw new Error(
        `Workflow capability ${reference.capabilityId}@${reference.version} is not enforceable by the selected runtime.`,
      );
    }
    return { ...definition, digest: workflowCapabilityDigest(definition) };
  });
}

export function resolveWorkflowAssets(input: {
  db: DependencyDatabase;
  dataDir: string;
  hostId: string;
  skills: readonly WorkflowAssetReference[];
  mcps: readonly WorkflowAssetReference[];
}): WorkflowResolvedAssetSnapshot[] {
  const managedSkills = new Map(listManagedSkills(input.db).map((asset) => [asset.id, asset]));
  const resolvedSkills = input.skills.map((reference): WorkflowResolvedAssetSnapshot => {
    if (!reference.version)
      throw new Error(`Workflow skill ${reference.id} has no pinned revision.`);
    const asset = managedSkills.get(reference.id);
    if (!asset || asset.ownerHostId !== input.hostId) {
      throw new Error(`Managed workflow skill ${reference.id} is unavailable on this host.`);
    }
    if (asset.revision !== reference.version) {
      throw new Error(
        `Managed workflow skill ${reference.id} is at revision ${asset.revision}, expected ${reference.version}.`,
      );
    }
    const payload = readManagedSkillPayload(input.dataDir, asset);
    return {
      kind: "skill",
      id: asset.id,
      version: asset.revision,
      digest: pinnedManagedSkillDigest(asset, payload),
    };
  });
  const resolvedMcps = input.mcps.map((reference): WorkflowResolvedAssetSnapshot => {
    if (!reference.version) throw new Error(`Workflow MCP ${reference.id} has no pinned version.`);
    const definition = getMcpDefinition(input.db, reference.id);
    if (!definition) throw new Error(`Workflow MCP definition ${reference.id} is unavailable.`);
    if (definition.version !== reference.version) {
      throw new Error(
        `Workflow MCP ${reference.id} is at version ${definition.version}, expected ${reference.version}.`,
      );
    }
    return {
      kind: "mcp",
      id: definition.id,
      version: definition.version,
      digest: pinnedMcpDefinitionDigest(definition),
    };
  });
  return [...resolvedSkills, ...resolvedMcps];
}
