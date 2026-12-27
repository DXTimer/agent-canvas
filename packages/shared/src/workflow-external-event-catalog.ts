import type { WorkflowCapabilityReference } from "./workflow-authoring";
import type {
  WorkflowExternalEventContextBindingSnapshot,
  WorkflowExternalEventIntegrationSnapshot,
} from "./workflow-control";
import { canonicalWorkflowJson } from "./workflow-domain";
import { validateWorkflowJsonSchemaDefinition } from "./workflow-json-schema";
import type { WorkflowExternalEventContract } from "./workflow-triggers";

export type WorkflowExternalEventCatalogUnavailableReason =
  | "no_trusted_integration_snapshot"
  | "host_unavailable"
  | "context_unavailable"
  | "no_usable_applicability";

export type WorkflowExternalEventCatalogAvailability =
  | { state: "available" }
  | {
      state: "unavailable";
      reason: WorkflowExternalEventCatalogUnavailableReason;
      detail: string;
    };

export type WorkflowExternalEventCatalogContract = {
  eventContract: WorkflowExternalEventContract;
  correlationOptions: readonly ({ kind: "fact" } | { kind: "subject"; eventFieldId: string })[];
  availability: WorkflowExternalEventCatalogAvailability;
};

export type WorkflowExternalEventCatalogApplicability =
  | {
      kind: "immutable_context";
      availability: WorkflowExternalEventCatalogAvailability;
    }
  | {
      kind: "context_revision";
      eventContextFieldId: string;
      eventRevisionFieldId: string;
      eventContextId: string;
      localContextId: string;
      localContextLabel: string;
      revisionNamespace: string;
      availability: WorkflowExternalEventCatalogAvailability;
    };

export type WorkflowExternalEventCatalogOption = {
  eventContract: WorkflowCapabilityReference;
  integration: {
    integrationId: string;
    definitionId: string;
    definitionVersion: number;
    bindingDigest: string;
    label: string;
  };
  host: {
    hostId: string;
    label: string;
    availability: WorkflowExternalEventCatalogAvailability;
  };
  correlationOptions: WorkflowExternalEventCatalogContract["correlationOptions"];
  applicabilityOptions: readonly WorkflowExternalEventCatalogApplicability[];
  availability: WorkflowExternalEventCatalogAvailability;
};

export type WorkflowExternalEventCatalogResponse = {
  contracts: readonly WorkflowExternalEventCatalogContract[];
  /** Only choices that can be authored without inventing unavailable authority. */
  options: readonly WorkflowExternalEventCatalogOption[];
  /** Trusted choices retained solely to explain why they cannot currently be used. */
  unavailableOptions: readonly WorkflowExternalEventCatalogOption[];
};

export type WorkflowExternalEventCatalogHost = {
  hostId: string;
  label: string;
  available: boolean;
};

export type WorkflowExternalEventCatalogContext = {
  contextId: string;
  hostId: string;
  label: string;
  available: boolean;
};

export type WorkflowExternalEventCatalogIntegrationCandidate = {
  label: string;
  hostId: string;
  snapshot: WorkflowExternalEventIntegrationSnapshot;
  /** Must be asserted by the trusted producer; the catalog never infers immutability. */
  immutableContextAvailable?: boolean;
};

export type BuildWorkflowExternalEventCatalogInput = {
  eventContracts: readonly WorkflowExternalEventContract[];
  integrations: readonly WorkflowExternalEventCatalogIntegrationCandidate[];
  hosts: readonly WorkflowExternalEventCatalogHost[];
  contexts: readonly WorkflowExternalEventCatalogContext[];
};

const available = Object.freeze({ state: "available" as const });

function unavailable(
  reason: WorkflowExternalEventCatalogUnavailableReason,
  detail: string,
): WorkflowExternalEventCatalogAvailability {
  return { state: "unavailable", reason, detail };
}

function capabilityKey(reference: WorkflowCapabilityReference): string {
  return `${reference.capabilityId}@${reference.version}`;
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value !== value.trim()) {
    throw new Error(`${name} must be non-empty canonical text.`);
  }
  return value;
}

function validateContract(contract: WorkflowExternalEventContract): WorkflowExternalEventContract {
  const capabilityId = requiredText(contract.capabilityId, "Event contract capabilityId");
  if (!Number.isSafeInteger(contract.version) || contract.version < 1) {
    throw new Error(`Event contract ${capabilityId} requires a positive safe version.`);
  }
  const fieldIds = new Set<string>();
  const fields = contract.fields.map((field) => {
    const id = requiredText(field.id, `Event contract ${capabilityId} field id`);
    if (fieldIds.has(id)) throw new Error(`Event contract ${capabilityId} repeats field ${id}.`);
    fieldIds.add(id);
    const issues = validateWorkflowJsonSchemaDefinition(
      field.schema,
      `eventContracts.${capabilityKey(contract)}.fields.${id}.schema`,
    );
    if (issues.length) throw new Error(issues[0]!.message);
    return { id, schema: structuredClone(field.schema) };
  });
  const subjectKeyField =
    contract.subjectKeyField !== undefined
      ? requiredText(contract.subjectKeyField, `Event contract ${capabilityId} subject field`)
      : undefined;
  if (subjectKeyField && !fieldIds.has(subjectKeyField)) {
    throw new Error(`Event contract ${capabilityId} subject field is not declared.`);
  }
  const repositoryIdField = contract.repositorySubject
    ? requiredText(
        contract.repositorySubject.repositoryIdField,
        `Event contract ${capabilityId} repository field`,
      )
    : undefined;
  if (repositoryIdField && !fieldIds.has(repositoryIdField)) {
    throw new Error(`Event contract ${capabilityId} repository field is not declared.`);
  }
  return {
    capabilityId,
    version: contract.version,
    fields,
    ...(subjectKeyField ? { subjectKeyField } : {}),
    ...(repositoryIdField ? { repositorySubject: { repositoryIdField } } : {}),
  };
}

function correlations(contract: WorkflowExternalEventContract) {
  return [
    { kind: "fact" as const },
    ...(contract.subjectKeyField
      ? [{ kind: "subject" as const, eventFieldId: contract.subjectKeyField }]
      : []),
  ];
}

function validateContextBinding(
  binding: WorkflowExternalEventContextBindingSnapshot,
  contract: WorkflowExternalEventContract,
  integrationId: string,
) {
  const fields = new Map(contract.fields.map((field) => [field.id, field]));
  const eventContextField = fields.get(binding.eventContextFieldId);
  const eventRevisionField = fields.get(binding.eventRevisionFieldId);
  if (
    capabilityKey(binding.eventContract) !== capabilityKey(contract) ||
    contract.repositorySubject?.repositoryIdField !== binding.eventContextFieldId ||
    eventContextField?.schema.type !== "string" ||
    eventRevisionField?.schema.type !== "string"
  ) {
    throw new Error(
      `Integration ${integrationId} has a context binding outside ${capabilityKey(contract)}.`,
    );
  }
  requiredText(binding.eventContextId, `Integration ${integrationId} event context id`);
  requiredText(binding.localContextId, `Integration ${integrationId} local context id`);
  requiredText(binding.revisionNamespace, `Integration ${integrationId} revision namespace`);
}

export function buildWorkflowExternalEventCatalog({
  eventContracts,
  integrations,
  hosts,
  contexts,
}: BuildWorkflowExternalEventCatalogInput): WorkflowExternalEventCatalogResponse {
  const contracts = new Map<string, WorkflowExternalEventContract>();
  for (const input of eventContracts) {
    const contract = validateContract(input);
    const key = capabilityKey(contract);
    if (contracts.has(key)) throw new Error(`Duplicate installed event contract ${key}.`);
    contracts.set(key, contract);
  }
  const hostsById = new Map<string, WorkflowExternalEventCatalogHost>();
  for (const host of hosts) {
    const hostId = requiredText(host.hostId, "Catalog host id");
    if (hostsById.has(hostId)) throw new Error(`Duplicate catalog host ${hostId}.`);
    hostsById.set(hostId, {
      ...host,
      hostId,
      label: requiredText(host.label, "Catalog host label"),
    });
  }
  const contextsById = new Map<string, WorkflowExternalEventCatalogContext>();
  for (const context of contexts) {
    const contextId = requiredText(context.contextId, "Catalog context id");
    if (contextsById.has(contextId)) throw new Error(`Duplicate catalog context ${contextId}.`);
    contextsById.set(contextId, {
      ...context,
      contextId,
      hostId: requiredText(context.hostId, `Catalog context ${contextId} host id`),
      label: requiredText(context.label, `Catalog context ${contextId} label`),
    });
  }

  const seenIntegrations = new Set<string>();
  const allOptions: WorkflowExternalEventCatalogOption[] = [];
  for (const candidate of integrations) {
    const integrationId = requiredText(candidate.snapshot.integrationId, "Integration id");
    if (seenIntegrations.has(integrationId)) {
      throw new Error(`Duplicate trusted integration snapshot ${integrationId}.`);
    }
    seenIntegrations.add(integrationId);
    const definitionId = requiredText(
      candidate.snapshot.definitionId,
      `Integration ${integrationId} definition id`,
    );
    if (
      !Number.isSafeInteger(candidate.snapshot.definitionVersion) ||
      candidate.snapshot.definitionVersion < 1
    ) {
      throw new Error(`Integration ${integrationId} definition version is invalid.`);
    }
    const bindingDigest = requiredText(
      candidate.snapshot.bindingDigest,
      `Integration ${integrationId} binding digest`,
    );
    const hostId = requiredText(candidate.hostId, `Integration ${integrationId} host id`);
    const host = hostsById.get(hostId);
    const hostAvailability = host?.available
      ? available
      : unavailable("host_unavailable", `Host ${host?.label ?? hostId} is unavailable.`);
    const authorizedContracts = new Set<string>();
    for (const reference of candidate.snapshot.eventContracts) {
      const key = capabilityKey(reference);
      if (authorizedContracts.has(key)) {
        throw new Error(`Integration ${integrationId} repeats event contract ${key}.`);
      }
      if (!contracts.has(key)) {
        throw new Error(
          `Integration ${integrationId} references uninstalled event contract ${key}.`,
        );
      }
      authorizedContracts.add(key);
    }
    const contextBindingKeys = new Set<string>();
    for (const binding of candidate.snapshot.contextBindings) {
      const contract = contracts.get(capabilityKey(binding.eventContract));
      if (!contract || !authorizedContracts.has(capabilityKey(binding.eventContract))) {
        throw new Error(`Integration ${integrationId} has an unauthorized context binding.`);
      }
      validateContextBinding(binding, contract, integrationId);
      const bindingKey = canonicalWorkflowJson({
        eventContract: {
          capabilityId: binding.eventContract.capabilityId,
          version: binding.eventContract.version,
        },
        eventContextFieldId: binding.eventContextFieldId,
        eventRevisionFieldId: binding.eventRevisionFieldId,
        eventContextId: binding.eventContextId,
        localContextId: binding.localContextId,
        revisionNamespace: binding.revisionNamespace,
      });
      if (contextBindingKeys.has(bindingKey)) {
        throw new Error(`Integration ${integrationId} repeats an exact context binding.`);
      }
      contextBindingKeys.add(bindingKey);
    }

    for (const key of authorizedContracts) {
      const contract = contracts.get(key)!;
      const applicabilityOptions: WorkflowExternalEventCatalogApplicability[] = [];
      if (candidate.immutableContextAvailable) {
        applicabilityOptions.push({ kind: "immutable_context", availability: hostAvailability });
      }
      for (const binding of candidate.snapshot.contextBindings.filter(
        (item) => capabilityKey(item.eventContract) === key,
      )) {
        const context = contextsById.get(binding.localContextId);
        const contextAvailability =
          hostAvailability.state === "unavailable"
            ? hostAvailability
            : context?.available && context.hostId === hostId
              ? available
              : unavailable(
                  "context_unavailable",
                  `Context ${context?.label ?? binding.localContextId} is unavailable on the integration host.`,
                );
        applicabilityOptions.push({
          kind: "context_revision",
          eventContextFieldId: binding.eventContextFieldId,
          eventRevisionFieldId: binding.eventRevisionFieldId,
          eventContextId: binding.eventContextId,
          localContextId: binding.localContextId,
          localContextLabel: context?.label ?? binding.localContextId,
          revisionNamespace: binding.revisionNamespace,
          availability: contextAvailability,
        });
      }
      const hasUsableApplicability = applicabilityOptions.some(
        (option) => option.availability.state === "available",
      );
      const availability =
        hostAvailability.state === "unavailable"
          ? hostAvailability
          : hasUsableApplicability
            ? available
            : unavailable(
                "no_usable_applicability",
                `Integration ${candidate.label} has no available immutable or revision-bound context.`,
              );
      allOptions.push({
        eventContract: { capabilityId: contract.capabilityId, version: contract.version },
        integration: {
          integrationId,
          definitionId,
          definitionVersion: candidate.snapshot.definitionVersion,
          bindingDigest,
          label: requiredText(candidate.label, `Integration ${integrationId} label`),
        },
        host: {
          hostId,
          label: host?.label ?? hostId,
          availability: hostAvailability,
        },
        correlationOptions: correlations(contract),
        applicabilityOptions,
        availability,
      });
    }
  }

  const options = allOptions.filter((option) => option.availability.state === "available");
  const unavailableOptions = allOptions.filter(
    (option) => option.availability.state === "unavailable",
  );
  return {
    contracts: [...contracts.values()].map((contract) => {
      const related = allOptions.filter(
        (option) => capabilityKey(option.eventContract) === capabilityKey(contract),
      );
      const availability = related.some((option) => option.availability.state === "available")
        ? available
        : (related[0]?.availability ??
          unavailable(
            "no_trusted_integration_snapshot",
            "No trusted integration snapshot authorizes this installed event contract.",
          ));
      return {
        eventContract: contract,
        correlationOptions: correlations(contract),
        availability,
      };
    }),
    options,
    unavailableOptions,
  };
}
