import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  IntegrationAuthorizationBindingRecord,
  IntegrationDefinitionRecord,
  IntegrationInstanceRecord,
  WorkflowExternalEventContract,
} from "@agent-canvas/shared";
import { BUILT_IN_INTEGRATION_DEFINITIONS } from "../integrations/definitions";
import { listGitHubExternalEventCatalogCandidates } from "./github-external-event-catalog";

const contractV1: WorkflowExternalEventContract = {
  capabilityId: "github.pull_request.lifecycle",
  version: 1,
  fields: [
    { id: "repositoryId", schema: { type: "string" } },
    { id: "pullRequestId", schema: { type: "string" } },
  ],
  subjectKeyField: "pullRequestId",
  repositorySubject: { repositoryIdField: "repositoryId" },
};

const contractV2: WorkflowExternalEventContract = {
  ...contractV1,
  version: 2,
  fields: [...contractV1.fields, { id: "observedHeadSha", schema: { type: "string" } }],
};

const definition = BUILT_IN_INTEGRATION_DEFINITIONS.find(
  (candidate) => candidate.providerKey === "github",
)!;
const instance: IntegrationInstanceRecord = {
  id: "github-main",
  definitionId: definition.id,
  definitionVersion: definition.version,
  label: "Main repository",
  hostId: "host-local",
  config: {
    githubHost: "github.com",
    repositoryId: "1306760862",
    repositoryFullName: "DXTimer/agent-canvas",
  },
  legacyResourceRefs: [],
  status: "configured",
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
};
const binding: IntegrationAuthorizationBindingRecord = {
  id: "binding-main",
  integrationInstanceId: instance.id,
  requirementId: "requirement-main",
  authorizationProfileId: "webhook-and-pull-request-read",
  hostId: instance.hostId,
  state: "active",
  capabilities: ["pull_request_lifecycle_events"],
  scopes: ["pull_requests:read"],
  subject: { ...instance.config } as Record<string, string>,
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
};
const context: FilesystemContextRecord = {
  id: "context-main",
  hostId: instance.hostId,
  path: "/workspace/agent-canvas",
  type: "repo_main",
  label: "Agent Canvas",
  repo: { remote: "git@github.com:DXTimer/agent-canvas.git" },
  createdAt: "2026-09-09T00:00:00.000Z",
  lastUsedAt: "2026-09-09T00:00:00.000Z",
};

function source() {
  return {
    hostId: instance.hostId,
    now: () => "2026-09-09T01:00:00.000Z",
    listDefinitions: (): readonly IntegrationDefinitionRecord[] => [definition],
    listInstances: (): readonly IntegrationInstanceRecord[] => [instance],
    listBindings: (): readonly IntegrationAuthorizationBindingRecord[] => [binding],
    listContexts: (): readonly FilesystemContextRecord[] => [context],
    eventContracts: [contractV1, contractV2],
  };
}

test("projects exact server metadata without credential access and maps only v2 revisions", () => {
  const candidates = listGitHubExternalEventCatalogCandidates(source());
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toEqual({
    label: "GitHub · Main repository",
    hostId: "host-local",
    immutableContextAvailable: false,
    snapshot: {
      integrationId: "github-main",
      definitionId: "github",
      definitionVersion: definition.version,
      bindingDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      eventContracts: [
        { capabilityId: "github.pull_request.lifecycle", version: 1 },
        { capabilityId: "github.pull_request.lifecycle", version: 2 },
      ],
      contextBindings: [
        {
          eventContract: { capabilityId: "github.pull_request.lifecycle", version: 2 },
          eventContextFieldId: "repositoryId",
          eventRevisionFieldId: "observedHeadSha",
          eventContextId: "1306760862",
          localContextId: "context-main",
          revisionNamespace: "git_commit_sha",
        },
      ],
    },
  });
  expect(JSON.stringify(candidates)).not.toMatch(/token|secret|rawConfig|credential/iu);
});

test("fails closed on ambiguous bindings and repository-subject drift", () => {
  expect(() =>
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listBindings: () => [binding, { ...binding, id: "binding-other" }],
    }),
  ).toThrow("ambiguous active trigger bindings");
  expect(() =>
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listBindings: () => [{ ...binding, subject: { ...binding.subject, repositoryId: "42" } }],
    }),
  ).toThrow("binding subject has drifted");
});

test("omits disabled, expired, cross-host, or definition-drifted instances", () => {
  const cases: IntegrationInstanceRecord[] = [
    { ...instance, status: "disabled" },
    { ...instance, hostId: "host-other" },
    { ...instance, definitionVersion: definition.version + 1 },
  ];
  for (const candidate of cases) {
    expect(
      listGitHubExternalEventCatalogCandidates({
        ...source(),
        listInstances: () => [candidate],
      }),
    ).toEqual([]);
  }
  expect(
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listBindings: () => [{ ...binding, expiresAt: "2026-09-09T00:59:59.000Z" }],
    }),
  ).toEqual([]);
  expect(
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listBindings: () => [{ ...binding, expiresAt: "not-a-timestamp" }],
    }),
  ).toEqual([]);
});

test("rejects an ambiguous installed contract registry and never fabricates v2 mappings", () => {
  expect(() =>
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      eventContracts: [contractV2, contractV2],
    }),
  ).toThrow("event contract registry is ambiguous");

  const invalidV2: WorkflowExternalEventContract = {
    ...contractV2,
    fields: contractV2.fields.map((field) =>
      field.id === "observedHeadSha" ? { ...field, schema: { type: "integer" } } : field,
    ),
  };
  const candidates = listGitHubExternalEventCatalogCandidates({
    ...source(),
    eventContracts: [contractV1, invalidV2],
  });
  expect(candidates[0]?.snapshot.contextBindings).toEqual([]);
});

test("requires declared capture authority and projects contexts in canonical order", () => {
  const withoutCapture: IntegrationDefinitionRecord = {
    ...definition,
    capabilityProfiles: definition.capabilityProfiles.map((profile) =>
      profile.id === "pull_request_lifecycle_events"
        ? {
            ...profile,
            operations: profile.operations.filter((operation) => operation !== "capture"),
          }
        : profile,
    ),
  };
  expect(
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listDefinitions: () => [withoutCapture],
    }),
  ).toEqual([]);

  const secondContext: FilesystemContextRecord = {
    ...context,
    id: "context-z",
    path: "/workspace/agent-canvas-z",
  };
  const firstContext: FilesystemContextRecord = {
    ...context,
    id: "context-a",
    path: "/workspace/agent-canvas-a",
  };
  const project = (contexts: readonly FilesystemContextRecord[]) =>
    listGitHubExternalEventCatalogCandidates({
      ...source(),
      listContexts: () => contexts,
    })[0]!.snapshot.contextBindings;
  expect(project([secondContext, firstContext])).toEqual(project([firstContext, secondContext]));
  expect(project([secondContext, firstContext]).map((item) => item.localContextId)).toEqual([
    "context-a",
    "context-z",
  ]);
  expect(() => project([firstContext, { ...firstContext }])).toThrow(
    "GitHub repository context context-a is duplicated",
  );
});
