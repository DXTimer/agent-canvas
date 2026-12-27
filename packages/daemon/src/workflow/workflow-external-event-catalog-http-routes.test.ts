import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FilesystemContextRecord,
  IntegrationAuthorizationBindingRecord,
  IntegrationInstanceRecord,
  WorkflowExternalEventContract,
} from "@agent-canvas/shared";
import { BUILT_IN_INTEGRATION_DEFINITIONS } from "../integrations/definitions";
import { GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT } from "./github-trigger-adapter";
import {
  createWorkflowExternalEventCatalogReadService,
  handleWorkflowExternalEventCatalogHttpRoute,
} from "./workflow-external-event-catalog-http-routes";

const definition = BUILT_IN_INTEGRATION_DEFINITIONS.find(
  (candidate) => candidate.providerKey === "github",
)!;
const repository = {
  githubHost: "github.com",
  repositoryId: "1306760862",
  repositoryFullName: "DXTimer/agent-canvas",
};
const contractV2: WorkflowExternalEventContract = {
  ...GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
  version: 2,
  fields: [
    ...GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT.fields,
    { id: "observedHeadSha", schema: { type: "string" } },
  ],
};
const instance: IntegrationInstanceRecord = {
  id: "github-main",
  definitionId: definition.id,
  definitionVersion: definition.version,
  label: "Main repository",
  hostId: "host-local",
  config: repository,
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
  subject: repository,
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

function service(contextAvailable = true) {
  return createWorkflowExternalEventCatalogReadService({
    host: { hostId: "host-local", label: "This Mac", available: true },
    now: () => "2026-09-09T01:00:00.000Z",
    listDefinitions: () => [definition],
    listInstances: () => [instance],
    listBindings: () => [binding],
    listContexts: () => [context],
    contextAvailable: () => contextAvailable,
    eventContracts: [GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT, contractV2],
  });
}

function request(method: string): IncomingMessage {
  return { method } as IncomingMessage;
}

function fakeResponse() {
  const state = { status: 0, body: "", value: undefined as unknown as ServerResponse };
  state.value = {
    writeHead(status: number) {
      state.status = status;
      return this;
    },
    end(body?: string) {
      state.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return state;
}

test("serves one credential-free approved v2 option from public server metadata", async () => {
  const response = fakeResponse();
  expect(
    await handleWorkflowExternalEventCatalogHttpRoute({
      request: request("GET"),
      response: response.value,
      url: new URL("http://127.0.0.1/api/workflow-external-event-catalog"),
      service: service(),
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  const body = JSON.parse(response.body);
  expect(body.options).toHaveLength(1);
  expect(body.options[0]).toMatchObject({
    eventContract: { capabilityId: "github.pull_request.lifecycle", version: 2 },
    integration: { integrationId: "github-main", definitionId: "github", definitionVersion: 3 },
    host: { hostId: "host-local", availability: { state: "available" } },
    applicabilityOptions: [
      {
        kind: "context_revision",
        eventContextId: "1306760862",
        localContextId: "context-main",
        eventRevisionFieldId: "observedHeadSha",
        availability: { state: "available" },
      },
    ],
  });
  expect(response.body).not.toMatch(/token|secret|rawConfig|credential/iu);
});

test("retains an unavailable reason when the recorded context is not usable", () => {
  const catalog = service(false).catalog();
  expect(catalog.options).toEqual([]);
  expect(
    catalog.unavailableOptions.find((option) => option.eventContract.version === 2),
  ).toMatchObject({
    availability: { state: "unavailable", reason: "no_usable_applicability" },
    applicabilityOptions: [
      { availability: { state: "unavailable", reason: "context_unavailable" } },
    ],
  });
});

test("rejects methods and query parameters without reading the catalog", async () => {
  let reads = 0;
  const readService = { catalog: () => (reads += 1) as never };
  await expect(
    handleWorkflowExternalEventCatalogHttpRoute({
      request: request("POST"),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-external-event-catalog"),
      service: readService,
    }),
  ).rejects.toMatchObject({ status: 405 });
  await expect(
    handleWorkflowExternalEventCatalogHttpRoute({
      request: request("GET"),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/workflow-external-event-catalog?hostId=other"),
      service: readService,
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(
    await handleWorkflowExternalEventCatalogHttpRoute({
      request: request("GET"),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/other"),
      service: readService,
    }),
  ).toBe(false);
  expect(reads).toBe(0);
});
