import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES } from "./api-routes-workflow-external-events";

test("external-event catalog exposes one exact GET-only descriptor", () => {
  expect(Object.values(WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES)).toEqual([
    { method: "GET", path: "/api/workflow-external-event-catalog" },
  ]);
  expect(apiPath(WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES.catalog, undefined)).toBe(
    "/api/workflow-external-event-catalog",
  );
  expect(
    matchApiRoute(
      WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES.catalog,
      "GET",
      "/api/workflow-external-event-catalog",
    ),
  ).toBeDefined();
  expect(
    matchApiRoute(
      WORKFLOW_EXTERNAL_EVENT_CATALOG_ROUTES.catalog,
      "POST",
      "/api/workflow-external-event-catalog",
    ),
  ).toBeNull();
});
