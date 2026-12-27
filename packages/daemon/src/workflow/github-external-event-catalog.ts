import {
  canonicalWorkflowJson,
  type FilesystemContextRecord,
  type IntegrationAuthorizationBindingRecord,
  type IntegrationDefinitionRecord,
  type IntegrationInstanceRecord,
  type WorkflowExternalEventContract,
  type WorkflowExternalEventIntegrationSnapshot,
} from "@agent-canvas/shared";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import {
  GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE,
  GITHUB_WORKFLOW_TRIGGER_CAPABILITY,
  GITHUB_WORKFLOW_TRIGGER_READ_SCOPE,
  githubWorkflowTriggerIngressAuthority,
} from "./github-trigger-ingress-identity";

export type GitHubExternalEventCatalogCandidate = {
  label: string;
  hostId: string;
  snapshot: WorkflowExternalEventIntegrationSnapshot;
  immutableContextAvailable: false;
};

export type GitHubExternalEventCatalogSource = {
  hostId: string;
  now: () => string;
  listDefinitions: () => readonly IntegrationDefinitionRecord[];
  listInstances: () => readonly IntegrationInstanceRecord[];
  listBindings: (integrationInstanceId: string) => readonly IntegrationAuthorizationBindingRecord[];
  listContexts: () => readonly FilesystemContextRecord[];
  eventContracts: readonly WorkflowExternalEventContract[];
};

type RepositorySubject = {
  githubHost: string;
  repositoryId: string;
  repositoryFullName: string;
};

const REPOSITORY_KEYS = ["githubHost", "repositoryId", "repositoryFullName"] as const;

function parseRepositorySubject(value: unknown, name: string): RepositorySubject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} is malformed.`);
  }
  const record = value as Record<string, unknown>;
  if (
    canonicalWorkflowJson(Object.keys(record).sort()) !==
    canonicalWorkflowJson([...REPOSITORY_KEYS].sort())
  ) {
    throw new Error(`${name} must contain only the repository identity fields.`);
  }
  if (
    typeof record.githubHost !== "string" ||
    typeof record.repositoryId !== "string" ||
    typeof record.repositoryFullName !== "string"
  ) {
    throw new Error(`${name} is malformed.`);
  }
  return {
    githubHost: record.githubHost,
    repositoryId: record.repositoryId,
    repositoryFullName: record.repositoryFullName,
  };
}

function definitionSupportsWorkflowTriggers(definition: IntegrationDefinitionRecord): boolean {
  const capability = definition.capabilityProfiles.find(
    (profile) => profile.id === GITHUB_WORKFLOW_TRIGGER_CAPABILITY,
  );
  const authorization = definition.authorizationProfiles.find(
    (profile) => profile.id === GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE,
  );
  const route = definition.routes.find(
    (candidate) =>
      candidate.kind === "native" &&
      candidate.implementationStatus === "available" &&
      candidate.capabilityProfileIds.includes(GITHUB_WORKFLOW_TRIGGER_CAPABILITY) &&
      candidate.authorizationProfileIds.includes(GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE),
  );
  return Boolean(
    definition.providerKey === "github" &&
    capability?.operations.includes("capture") &&
    capability?.operations.includes("read") &&
    capability.authorizationProfileIds.includes(GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE) &&
    authorization?.scopes.includes(GITHUB_WORKFLOW_TRIGGER_READ_SCOPE) &&
    route,
  );
}

function contractReference(contract: WorkflowExternalEventContract) {
  return { capabilityId: contract.capabilityId, version: contract.version };
}

function supportsRevisionBinding(contract: WorkflowExternalEventContract): boolean {
  if (contract.capabilityId !== "github.pull_request.lifecycle" || contract.version !== 2) {
    return false;
  }
  const fields = new Map(contract.fields.map((field) => [field.id, field]));
  return (
    contract.repositorySubject?.repositoryIdField === "repositoryId" &&
    fields.get("repositoryId")?.schema.type === "string" &&
    fields.get("observedHeadSha")?.schema.type === "string"
  );
}

function repositoryContexts(
  contexts: readonly FilesystemContextRecord[],
  hostId: string,
  repository: RepositorySubject,
) {
  const expected = canonicalRepositoryIdentity(
    `https://${repository.githubHost}/${repository.repositoryFullName}.git`,
  );
  const matching = contexts
    .filter(
      (context) =>
        context.hostId === hostId &&
        Boolean(context.repo?.remote) &&
        canonicalRepositoryIdentity(context.repo!.remote!) === expected,
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  for (let index = 1; index < matching.length; index += 1) {
    if (matching[index - 1]!.id === matching[index]!.id) {
      throw new Error(`GitHub repository context ${matching[index]!.id} is duplicated.`);
    }
  }
  return matching;
}

/**
 * Read only the public server registry needed to author a strict GitHub wait.
 * Credential payloads and secret references are deliberately absent from this dependency surface.
 */
export function listGitHubExternalEventCatalogCandidates({
  hostId,
  now,
  listDefinitions,
  listInstances,
  listBindings,
  listContexts,
  eventContracts,
}: GitHubExternalEventCatalogSource): GitHubExternalEventCatalogCandidate[] {
  const timestamp = now();
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) throw new Error("Catalog clock is invalid.");
  const definitions = new Map(
    listDefinitions()
      .filter(definitionSupportsWorkflowTriggers)
      .map((definition) => [definition.id, definition]),
  );
  const contracts = eventContracts
    .filter(
      (contract) =>
        contract.capabilityId === "github.pull_request.lifecycle" &&
        (contract.version === 1 || contract.version === 2),
    )
    .sort((left, right) => left.version - right.version);
  if (new Set(contracts.map((contract) => contract.version)).size !== contracts.length) {
    throw new Error("GitHub event contract registry is ambiguous.");
  }
  if (contracts.length === 0) return [];

  const contexts = listContexts();
  const results: GitHubExternalEventCatalogCandidate[] = [];
  const instances = listInstances()
    .filter((instance) => instance.hostId === hostId && instance.status === "configured")
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const instance of instances) {
    const definition = definitions.get(instance.definitionId);
    if (!definition || definition.version !== instance.definitionVersion) continue;
    const bindings = listBindings(instance.id).filter((binding) => {
      const expiresAtMs = binding.expiresAt ? Date.parse(binding.expiresAt) : undefined;
      return (
        binding.integrationInstanceId === instance.id &&
        binding.hostId === hostId &&
        binding.state === "active" &&
        (expiresAtMs === undefined ||
          (Number.isFinite(expiresAtMs) && expiresAtMs > timestampMs)) &&
        binding.authorizationProfileId === GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE &&
        binding.capabilities.includes(GITHUB_WORKFLOW_TRIGGER_CAPABILITY) &&
        binding.scopes.includes(GITHUB_WORKFLOW_TRIGGER_READ_SCOPE)
      );
    });
    if (bindings.length === 0) continue;
    if (bindings.length !== 1) {
      throw new Error(`GitHub integration ${instance.id} has ambiguous active trigger bindings.`);
    }
    const binding = bindings[0]!;
    const configuration = parseRepositorySubject(
      instance.config,
      `GitHub integration ${instance.id} configuration`,
    );
    const subject = parseRepositorySubject(
      binding.subject,
      `GitHub integration ${instance.id} binding subject`,
    );
    if (canonicalWorkflowJson(configuration) !== canonicalWorkflowJson(subject)) {
      throw new Error(`GitHub integration ${instance.id} binding subject has drifted.`);
    }
    const authority = githubWorkflowTriggerIngressAuthority({
      integrationId: instance.id,
      definitionId: definition.id,
      definitionVersion: definition.version,
      bindingId: binding.id,
      hostId,
      authorizationProfileId: binding.authorizationProfileId,
      capabilities: binding.capabilities,
      scopes: binding.scopes,
      repositorySubject: subject,
    });
    const matchingContexts = repositoryContexts(contexts, hostId, subject);
    const snapshot: WorkflowExternalEventIntegrationSnapshot = {
      integrationId: instance.id,
      definitionId: authority.definitionId,
      definitionVersion: authority.definitionVersion,
      bindingDigest: authority.bindingDigest,
      eventContracts: contracts.map(contractReference),
      contextBindings: contracts.flatMap((contract) =>
        supportsRevisionBinding(contract)
          ? matchingContexts.map((context) => ({
              eventContract: contractReference(contract),
              eventContextFieldId: "repositoryId",
              eventRevisionFieldId: "observedHeadSha",
              eventContextId: subject.repositoryId,
              localContextId: context.id,
              revisionNamespace: "git_commit_sha",
            }))
          : [],
      ),
    };
    results.push({
      label: `${definition.label} · ${instance.label}`,
      hostId,
      snapshot,
      immutableContextAvailable: false,
    });
  }
  return results;
}
