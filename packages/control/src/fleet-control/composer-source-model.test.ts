import { strict as assert } from "node:assert";
import test from "node:test";
import type { IntegrationCatalogResponse, LiveContextCapabilityOption } from "@agent-canvas/shared";
import {
  buildComposerSourceOptions,
  filterComposerSourceOptions,
  replaceSourceHash,
  sourceHashQuery,
  suggestedComposerSources,
} from "./composer-source-model";

const catalog = {
  hostId: "host-1",
  definitions: [
    {
      id: "notion",
      label: "Notion",
      description: "Discover and capture Notion pages.",
      capabilityProfiles: [{ id: "read-content", operations: ["discover", "read", "capture"] }],
    },
    {
      id: "linear",
      label: "Linear",
      description: "Discover and capture Linear issues.",
      capabilityProfiles: [{ id: "read-content", operations: ["discover", "read", "capture"] }],
    },
  ],
  instances: [
    { id: "notion-main", definitionId: "notion", label: "Notion", status: "configured" },
    { id: "linear-main", definitionId: "linear", label: "Linear", status: "configured" },
  ],
  setupPlans: [],
} as unknown as IntegrationCatalogResponse;

const eligible = ["notion-main", "linear-main"].map(
  (integrationInstanceId) =>
    ({
      hostId: "host-1",
      request: {
        integrationInstanceId,
        capabilityProfileIds: ["read-content"],
        setupPlanId: `${integrationInstanceId}-plan`,
      },
    }) satisfies LiveContextCapabilityOption,
);

test("turns active integrations into one source capability each", () => {
  const options = buildComposerSourceOptions(catalog, eligible);
  assert.deepEqual(
    options.map((option) => [option.label, option.request]),
    [
      [
        "Linear",
        {
          integrationInstanceId: "linear-main",
          capabilityProfileIds: ["read-content"],
          setupPlanId: "linear-main-plan",
        },
      ],
      [
        "Notion",
        {
          integrationInstanceId: "notion-main",
          capabilityProfileIds: ["read-content"],
          setupPlanId: "notion-main-plan",
        },
      ],
    ],
  );
});

test("hash lookup is non-destructive until a source is selected", () => {
  assert.equal(sourceHashQuery("Summarize #Not"), "Not");
  assert.equal(sourceHashQuery("Use # as a heading"), null);
  assert.equal(replaceSourceHash("Summarize #Not", "Notion"), "Summarize Notion");
});

test("filters hash results and suggests every relevant source for ambiguous intent", () => {
  const options = buildComposerSourceOptions(catalog, eligible);
  assert.deepEqual(
    filterComposerSourceOptions(options, "not", []).map((option) => option.label),
    ["Notion"],
  );
  assert.deepEqual(
    suggestedComposerSources(options, "Summarize the GTM collection and related issues", []).map(
      (option) => option.label,
    ),
    ["Linear", "Notion"],
  );
});
