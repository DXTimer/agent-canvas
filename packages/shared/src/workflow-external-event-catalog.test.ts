import { expect, test } from "bun:test";
import type { WorkflowExecutableDocument } from "./workflow-authoring";
import {
  validateWorkflowControlReferences,
  type WorkflowExternalEventIntegrationSnapshot,
} from "./workflow-control";
import {
  buildWorkflowExternalEventCatalog,
  type BuildWorkflowExternalEventCatalogInput,
} from "./workflow-external-event-catalog";
import type { WorkflowExternalEventContract } from "./workflow-triggers";

const contract: WorkflowExternalEventContract = {
  capabilityId: "github.pull_request.lifecycle",
  version: 2,
  fields: [
    { id: "repositoryId", schema: { type: "string" } },
    { id: "pullRequestId", schema: { type: "string" } },
    { id: "observedHeadSha", schema: { type: "string" } },
  ],
  subjectKeyField: "pullRequestId",
  repositorySubject: { repositoryIdField: "repositoryId" },
};

function snapshot(): WorkflowExternalEventIntegrationSnapshot {
  return {
    integrationId: "github-main",
    definitionId: "github",
    definitionVersion: 3,
    bindingDigest: `sha256:${"a".repeat(64)}`,
    eventContracts: [{ capabilityId: contract.capabilityId, version: contract.version }],
    contextBindings: [
      {
        eventContract: { capabilityId: contract.capabilityId, version: contract.version },
        eventContextFieldId: "repositoryId",
        eventRevisionFieldId: "observedHeadSha",
        eventContextId: "123456",
        localContextId: "context-main",
        revisionNamespace: "git_commit_sha",
      },
    ],
  };
}

function input(): BuildWorkflowExternalEventCatalogInput {
  return {
    eventContracts: [contract],
    integrations: [{ label: "GitHub · main", hostId: "host-local", snapshot: snapshot() }],
    hosts: [{ hostId: "host-local", label: "This Mac", available: true }],
    contexts: [
      {
        contextId: "context-main",
        hostId: "host-local",
        label: "Agent Canvas main checkout",
        available: true,
      },
    ],
  };
}

test("builds an exact usable option from a trusted revision-bound snapshot", () => {
  const catalog = buildWorkflowExternalEventCatalog(input());

  expect(catalog.contracts).toEqual([
    {
      eventContract: contract,
      correlationOptions: [{ kind: "fact" }, { kind: "subject", eventFieldId: "pullRequestId" }],
      availability: { state: "available" },
    },
  ]);
  expect(catalog.options).toEqual([
    {
      eventContract: { capabilityId: "github.pull_request.lifecycle", version: 2 },
      integration: {
        integrationId: "github-main",
        definitionId: "github",
        definitionVersion: 3,
        bindingDigest: `sha256:${"a".repeat(64)}`,
        label: "GitHub · main",
      },
      host: {
        hostId: "host-local",
        label: "This Mac",
        availability: { state: "available" },
      },
      correlationOptions: [{ kind: "fact" }, { kind: "subject", eventFieldId: "pullRequestId" }],
      applicabilityOptions: [
        {
          kind: "context_revision",
          eventContextFieldId: "repositoryId",
          eventRevisionFieldId: "observedHeadSha",
          eventContextId: "123456",
          localContextId: "context-main",
          localContextLabel: "Agent Canvas main checkout",
          revisionNamespace: "git_commit_sha",
          availability: { state: "available" },
        },
      ],
      availability: { state: "available" },
    },
  ]);
  expect(catalog.unavailableOptions).toEqual([]);
});

test("every advertised revision option can form a wait accepted by v3 control validation", () => {
  const catalog = buildWorkflowExternalEventCatalog(input());
  const option = catalog.options[0]!;
  const applicability = option.applicabilityOptions.find(
    (candidate) => candidate.kind === "context_revision",
  )!;
  if (applicability.kind !== "context_revision") throw new Error("Expected revision option.");
  const stringSchema = { type: "string" } as const;
  const executable: WorkflowExecutableDocument = {
    documentSchemaVersion: 3,
    title: "Wait for pull request head",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "pullRequestId", schema: stringSchema, required: true },
      { id: "repositoryId", schema: stringSchema, required: true },
      { id: "contextId", schema: stringSchema, required: true },
      { id: "observedHeadSha", schema: stringSchema, required: true },
    ],
    outputs: [{ id: "headSha", schema: stringSchema, required: true }],
    steps: [
      {
        id: "wait",
        kind: "external_wait",
        title: "Wait for exact head",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [
          { id: "pullRequestId", schema: stringSchema, required: true },
          { id: "repositoryId", schema: stringSchema, required: true },
          { id: "contextId", schema: stringSchema, required: true },
          { id: "observedHeadSha", schema: stringSchema, required: true },
        ],
        outputPorts: [{ id: "headSha", schema: stringSchema, required: true }],
        eventContract: option.eventContract,
        integrationId: option.integration.integrationId,
        predicates: [],
        correlation: { kind: "subject", subjectInputId: "pullRequestId" },
        causality: { kind: "run_started" },
        applicability: {
          kind: "context_revision",
          contextIdInputId: "contextId",
          eventContextInputId: "repositoryId",
          eventContextFieldId: applicability.eventContextFieldId,
          expectedRevisionInputId: "observedHeadSha",
          eventRevisionFieldId: applicability.eventRevisionFieldId,
          revisionNamespace: applicability.revisionNamespace,
        },
        outputBindings: [{ fieldId: "observedHeadSha", stepOutputId: "headSha" }],
        timeoutMs: 60_000,
        onTimeout: "needs_attention",
      },
    ],
    dataBindings: [
      ...["pullRequestId", "repositoryId", "contextId", "observedHeadSha"].map((inputId) => ({
        id: `workflow-${inputId}`,
        source: { kind: "workflow_input" as const, inputId },
        target: { kind: "step_input" as const, stepId: "wait", inputId },
      })),
      {
        id: "wait-head",
        source: { kind: "step_output", stepId: "wait", outputId: "headSha" },
        target: { kind: "workflow_output", outputId: "headSha" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };

  expect(
    validateWorkflowControlReferences({
      workflowId: "wait-workflow",
      executable,
      catalog: {
        versions: [],
        eventContracts: [contract],
        integrations: [snapshot()],
      },
    }),
  ).toEqual([]);
});

test("returns an explicit empty option list when no trusted snapshot exists", () => {
  const catalog = buildWorkflowExternalEventCatalog({
    eventContracts: [contract],
    integrations: [],
    hosts: [],
    contexts: [],
  });

  expect(catalog.options).toEqual([]);
  expect(catalog.unavailableOptions).toEqual([]);
  expect(catalog.contracts[0]?.availability).toEqual({
    state: "unavailable",
    reason: "no_trusted_integration_snapshot",
    detail: "No trusted integration snapshot authorizes this installed event contract.",
  });
});

test("retains trusted but unusable choices with stable host and context reasons", () => {
  const unavailableHost = input();
  unavailableHost.hosts = [{ hostId: "host-local", label: "This Mac", available: false }];
  const hostCatalog = buildWorkflowExternalEventCatalog(unavailableHost);
  expect(hostCatalog.options).toEqual([]);
  expect(hostCatalog.unavailableOptions[0]?.availability).toEqual({
    state: "unavailable",
    reason: "host_unavailable",
    detail: "Host This Mac is unavailable.",
  });

  const unavailableContext = input();
  unavailableContext.contexts = [];
  const contextCatalog = buildWorkflowExternalEventCatalog(unavailableContext);
  expect(contextCatalog.options).toEqual([]);
  expect(contextCatalog.unavailableOptions[0]?.availability).toEqual({
    state: "unavailable",
    reason: "no_usable_applicability",
    detail: "Integration GitHub · main has no available immutable or revision-bound context.",
  });
  expect(contextCatalog.unavailableOptions[0]?.applicabilityOptions[0]?.availability).toEqual({
    state: "unavailable",
    reason: "context_unavailable",
    detail: "Context context-main is unavailable on the integration host.",
  });
});

test("copies only the closed credential-free projection and rejects untrusted drift", () => {
  const withSecrets = input();
  withSecrets.integrations = [
    {
      label: "GitHub · main",
      hostId: "host-local",
      snapshot: Object.assign(snapshot(), {
        token: "must-not-leak",
        rawConfig: { webhookSecret: "must-not-leak" },
      }),
    },
  ];
  expect(JSON.stringify(buildWorkflowExternalEventCatalog(withSecrets))).not.toContain(
    "must-not-leak",
  );

  const drifted = input();
  drifted.integrations = [
    {
      ...drifted.integrations[0]!,
      snapshot: {
        ...snapshot(),
        contextBindings: [
          { ...snapshot().contextBindings[0]!, eventRevisionFieldId: "unpublishedHeadSha" },
        ],
      },
    },
  ];
  expect(() => buildWorkflowExternalEventCatalog(drifted)).toThrow(
    "has a context binding outside github.pull_request.lifecycle@2",
  );

  const duplicate = input();
  duplicate.integrations = [...duplicate.integrations, duplicate.integrations[0]!];
  expect(() => buildWorkflowExternalEventCatalog(duplicate)).toThrow(
    "Duplicate trusted integration snapshot github-main",
  );
});

test("rejects noncanonical exact identities and duplicate context bindings", () => {
  const noncanonicalIntegration = input();
  noncanonicalIntegration.integrations = [
    {
      ...noncanonicalIntegration.integrations[0]!,
      snapshot: { ...snapshot(), integrationId: " github-main" },
    },
  ];
  expect(() => buildWorkflowExternalEventCatalog(noncanonicalIntegration)).toThrow(
    "Integration id must be non-empty canonical text",
  );

  const noncanonicalHost = input();
  noncanonicalHost.integrations = [{ ...noncanonicalHost.integrations[0]!, hostId: "host-local " }];
  expect(() => buildWorkflowExternalEventCatalog(noncanonicalHost)).toThrow(
    "host id must be non-empty canonical text",
  );

  const duplicateBinding = input();
  const exactBinding = snapshot().contextBindings[0]!;
  duplicateBinding.integrations = [
    {
      ...duplicateBinding.integrations[0]!,
      snapshot: { ...snapshot(), contextBindings: [exactBinding, exactBinding] },
    },
  ];
  expect(() => buildWorkflowExternalEventCatalog(duplicateBinding)).toThrow(
    "repeats an exact context binding",
  );

  const duplicateBindingWithExtraContractProperty = input();
  duplicateBindingWithExtraContractProperty.integrations = [
    {
      ...duplicateBindingWithExtraContractProperty.integrations[0]!,
      snapshot: {
        ...snapshot(),
        contextBindings: [
          exactBinding,
          {
            ...exactBinding,
            eventContract: Object.assign(
              {
                capabilityId: exactBinding.eventContract.capabilityId,
                version: exactBinding.eventContract.version,
              },
              { token: "must-not-affect-identity" },
            ),
          },
        ],
      },
    },
  ];
  expect(() =>
    buildWorkflowExternalEventCatalog(duplicateBindingWithExtraContractProperty),
  ).toThrow("repeats an exact context binding");

  const emptySubjectKey = input();
  emptySubjectKey.eventContracts = [{ ...contract, subjectKeyField: "" }];
  expect(() => buildWorkflowExternalEventCatalog(emptySubjectKey)).toThrow(
    "subject field must be non-empty canonical text",
  );
});

test("requires v3 repository-subject and string schemas for revision options", () => {
  const withoutRepositorySubject = input();
  withoutRepositorySubject.eventContracts = [{ ...contract, repositorySubject: undefined }];
  expect(() => buildWorkflowExternalEventCatalog(withoutRepositorySubject)).toThrow(
    "has a context binding outside github.pull_request.lifecycle@2",
  );

  const numericRevision = input();
  numericRevision.eventContracts = [
    {
      ...contract,
      fields: contract.fields.map((field) =>
        field.id === "observedHeadSha" ? { ...field, schema: { type: "integer" } } : field,
      ),
    },
  ];
  expect(() => buildWorkflowExternalEventCatalog(numericRevision)).toThrow(
    "has a context binding outside github.pull_request.lifecycle@2",
  );
});
