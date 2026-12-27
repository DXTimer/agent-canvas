import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type WorkflowExecutionDependencyReference,
  type WorkflowExecutionRecoveryReceipt,
} from "@agent-canvas/shared";
import type { HostCredentialBroker } from "../integrations/credential-broker";
import { readManagedSkillPayload } from "../library/managed-skill-files";
import { listManagedSkills, type ManagedSkillDatabase } from "../library/managed-skill-store";
import { getMcpDefinition, type McpRegistryDatabase } from "../library/mcp-registry-store";
import {
  pinnedManagedSkillDigest,
  pinnedMcpDefinitionDigest,
} from "../library/pinned-asset-digest";
import { providerInstanceConfigDigest } from "../sessions/provider-runtime/provider-launch-expectation";
import { getProviderInstance, type SessionStoreDatabase } from "../sessions/store";
import { WORKFLOW_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import type { WorkflowExecutionProfileStore } from "./execution-profile-store";

type DependencyRecoveryDatabase = ManagedSkillDatabase &
  McpRegistryDatabase &
  SessionStoreDatabase & {
    prepare(sql: string): {
      get(...params: unknown[]): unknown;
    };
  };

type CredentialAvailabilityBroker = Pick<
  HostCredentialBroker,
  "ownsRef" | "profileIdForRef" | "status"
>;

type DependencyObservation = {
  available: boolean;
  code: string;
  identity?: Record<string, unknown>;
};

const SHA256 = /^[a-f0-9]{64}$/u;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/u;

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function normalizedStrings(values: readonly string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function unavailable(code: string): DependencyObservation {
  return { available: false, code };
}

function exactVersion(value: string | undefined) {
  if (!value || !POSITIVE_INTEGER.test(value)) return undefined;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : undefined;
}

function hasExactDigest(reference: WorkflowExecutionDependencyReference) {
  return typeof reference.digest === "string" && SHA256.test(reference.digest);
}

/**
 * Digest of credential-binding identity only. It deliberately excludes secret references,
 * subjects, state, and credential payloads; state and backend health are rechecked separately.
 */
export function workflowCredentialBindingDigest(input: {
  id: string;
  integrationInstanceId: string;
  requirementId: string;
  authorizationProfileId: string;
  hostId: string;
  capabilities: readonly string[];
  scopes: readonly string[];
}) {
  return digest({
    id: input.id,
    integrationInstanceId: input.integrationInstanceId,
    requirementId: input.requirementId,
    authorizationProfileId: input.authorizationProfileId,
    hostId: input.hostId,
    capabilities: normalizedStrings(input.capabilities),
    scopes: normalizedStrings(input.scopes),
  });
}

function readCredentialBinding(
  db: DependencyRecoveryDatabase,
  id: string,
):
  | {
      id: string;
      integrationInstanceId: string;
      requirementId: string;
      authorizationProfileId: string;
      hostId: string;
      state: string;
      capabilities: string[];
      scopes: string[];
      secretRef: string;
      expiresAt?: string;
    }
  | undefined {
  const row = db
    .prepare(
      `SELECT id, integration_instance_id, requirement_id, authorization_profile_id,
              host_id, state, capabilities_json, scopes_json, secret_ref, expires_at
       FROM integration_authorization_bindings WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const capabilities = JSON.parse(String(row.capabilities_json)) as unknown;
  const scopes = JSON.parse(String(row.scopes_json)) as unknown;
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((value) => typeof value !== "string") ||
    !Array.isArray(scopes) ||
    scopes.some((value) => typeof value !== "string")
  ) {
    return undefined;
  }
  return {
    id: String(row.id),
    integrationInstanceId: String(row.integration_instance_id),
    requirementId: String(row.requirement_id),
    authorizationProfileId: String(row.authorization_profile_id),
    hostId: String(row.host_id),
    state: String(row.state),
    capabilities,
    scopes,
    secretRef: String(row.secret_ref),
    ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
  };
}

function credentialBackendAvailable(
  db: DependencyRecoveryDatabase,
  broker: CredentialAvailabilityBroker,
  secretRef: string,
) {
  if (secretRef.startsWith("ambient:")) return true;
  if (broker.ownsRef?.(secretRef) !== true) return false;
  const entry = db
    .prepare("SELECT state FROM credential_broker_entries WHERE secret_ref = ?")
    .get(secretRef) as { state?: unknown } | undefined;
  if (String(entry?.state ?? "") !== "active") return false;
  const status = broker.status();
  const profileId = broker.profileIdForRef?.(secretRef);
  if (!profileId) return status.available;
  const profile = status.profiles?.find((candidate) => candidate.id === profileId);
  return status.profiles ? profile?.available === true : status.available;
}

/**
 * Read-only, fail-closed recheck for the exact dependency identity persisted on a failed attempt.
 * It never launches work, installs assets, refreshes credentials, or reads credential payloads.
 */
export function createWorkflowDependencyRecoveryCoordinator({
  db,
  dataDir,
  hostId,
  profiles,
  credentialBroker,
  now = () => new Date().toISOString(),
}: {
  db: DependencyRecoveryDatabase;
  dataDir: string;
  hostId: string;
  profiles: Pick<WorkflowExecutionProfileStore, "get">;
  credentialBroker: CredentialAvailabilityBroker;
  now?: () => string;
}) {
  const observe = (
    reference: WorkflowExecutionDependencyReference,
    observedAt: string,
  ): DependencyObservation => {
    if (!reference.id.trim() || !hasExactDigest(reference)) return unavailable("unpinned_identity");
    if (reference.scopes && reference.kind !== "credential") {
      return unavailable("unexpected_scopes");
    }
    if (reference.kind === "capability") {
      const version = exactVersion(reference.version);
      if (!version) return unavailable("unpinned_version");
      const matches = WORKFLOW_CAPABILITIES.filter(
        (entry) =>
          entry.definition.capabilityId === reference.id && entry.definition.version === version,
      );
      if (matches.length !== 1) return unavailable("catalog_identity_unavailable");
      const definition = matches[0]!.definition;
      const definitionDigest = workflowCapabilityDigest(definition);
      return definitionDigest === reference.digest
        ? {
            available: true,
            code: "available",
            identity: { kind: reference.kind, id: reference.id, version, digest: definitionDigest },
          }
        : unavailable("digest_mismatch");
    }
    if (reference.kind === "skill") {
      if (!reference.version) return unavailable("unpinned_version");
      const asset = listManagedSkills(db).find(
        (candidate) => candidate.id === reference.id && candidate.ownerHostId === hostId,
      );
      if (!asset || asset.revision !== reference.version) {
        return unavailable("catalog_identity_unavailable");
      }
      const payload = readManagedSkillPayload(dataDir, asset);
      const assetDigest = pinnedManagedSkillDigest(asset, payload);
      return assetDigest === reference.digest
        ? {
            available: true,
            code: "available",
            identity: {
              kind: reference.kind,
              id: reference.id,
              version: reference.version,
              digest: assetDigest,
            },
          }
        : unavailable("digest_mismatch");
    }
    if (reference.kind === "mcp") {
      if (!reference.version) return unavailable("unpinned_version");
      const definition = getMcpDefinition(db, reference.id);
      if (!definition || definition.version !== reference.version) {
        return unavailable("catalog_identity_unavailable");
      }
      const definitionDigest = pinnedMcpDefinitionDigest(definition);
      return definitionDigest === reference.digest
        ? {
            available: true,
            code: "available",
            identity: {
              kind: reference.kind,
              id: reference.id,
              version: reference.version,
              digest: definitionDigest,
            },
          }
        : unavailable("digest_mismatch");
    }
    if (reference.kind === "provider") {
      if (reference.version) return unavailable("unexpected_version");
      const provider = getProviderInstance(db, reference.id);
      if (!provider || !provider.enabled || provider.hostId !== hostId) {
        return unavailable("catalog_identity_unavailable");
      }
      const configDigest = providerInstanceConfigDigest(provider);
      return configDigest === reference.digest
        ? {
            available: true,
            code: "available",
            identity: {
              kind: reference.kind,
              id: reference.id,
              digest: configDigest,
              transport: provider.transport,
            },
          }
        : unavailable("digest_mismatch");
    }
    if (reference.kind === "profile") {
      const version = exactVersion(reference.version);
      if (!version) return unavailable("unpinned_version");
      const profile = profiles.get(reference.id, version);
      if (!profile || profile.digest !== reference.digest) {
        return unavailable(profile ? "digest_mismatch" : "catalog_identity_unavailable");
      }
      const provider = getProviderInstance(db, profile.providerInstanceId);
      if (
        !provider ||
        !provider.enabled ||
        provider.hostId !== hostId ||
        provider.transport !== profile.providerTransport ||
        providerInstanceConfigDigest(provider) !== profile.providerConfigDigest
      ) {
        return unavailable("profile_provider_unavailable");
      }
      return {
        available: true,
        code: "available",
        identity: {
          kind: reference.kind,
          id: reference.id,
          version,
          digest: profile.digest,
          providerInstanceId: profile.providerInstanceId,
          providerConfigDigest: profile.providerConfigDigest,
        },
      };
    }
    if (reference.version || !reference.scopes) return unavailable("unpinned_identity");
    const binding = readCredentialBinding(db, reference.id);
    if (!binding) return unavailable("catalog_identity_unavailable");
    const scopes = normalizedStrings(reference.scopes);
    const bindingScopes = normalizedStrings(binding.scopes);
    const bindingDigest = workflowCredentialBindingDigest(binding);
    if (bindingDigest !== reference.digest) return unavailable("digest_mismatch");
    if (
      binding.hostId !== hostId ||
      binding.state !== "active" ||
      (binding.expiresAt !== undefined && binding.expiresAt <= observedAt) ||
      canonicalWorkflowJson(bindingScopes) !== canonicalWorkflowJson(scopes) ||
      !credentialBackendAvailable(db, credentialBroker, binding.secretRef)
    ) {
      return unavailable("credential_unavailable");
    }
    return {
      available: true,
      code: "available",
      identity: {
        kind: reference.kind,
        id: reference.id,
        digest: bindingDigest,
        scopes,
      },
    };
  };

  const recheckDependency = async (input: {
    runId: string;
    stepId: string;
    attempt: number;
    dependency: WorkflowExecutionDependencyReference;
    idempotencyKey: string;
  }): Promise<{ satisfied: boolean; receipt: WorkflowExecutionRecoveryReceipt }> => {
    const observedAt = now();
    let observation: DependencyObservation;
    try {
      observation = observe(input.dependency, observedAt);
    } catch {
      observation = unavailable("catalog_read_failed");
    }
    const idempotencyDigest = digest(input.idempotencyKey);
    const receipt: WorkflowExecutionRecoveryReceipt = {
      kind: "dependency_recheck",
      source: "workflow-dependency-catalog",
      reference: `${input.dependency.kind}:${input.dependency.id}`,
      digest: digest({
        version: 1,
        target: {
          runId: input.runId,
          stepId: input.stepId,
          attempt: input.attempt,
          dependency: input.dependency,
        },
        idempotencyDigest,
        observation,
        observedAt,
      }),
      observedAt,
    };
    return { satisfied: observation.available, receipt };
  };

  return { recheckDependency };
}

export type WorkflowDependencyRecoveryCoordinator = ReturnType<
  typeof createWorkflowDependencyRecoveryCoordinator
>;
