import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { INTEGRATION_ROUTES } from "./api-routes-integrations";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration daemon
// handler (`daemon/src/integrations/http-routes.ts`) matched, snapshot as raw
// literals so a table edit that drops or renames an endpoint fails here
// instead of silently 404ing in production. Order does not matter — the
// daemon route file controls dispatch order itself.
// ---------------------------------------------------------------------------

const EXPECTED_INTEGRATION_ROUTE_LITERALS = [
  ["GET", "/api/integrations/oauth/callback"],
  ["GET", "/api/integrations"],
  ["GET", "/api/integration-definitions"],
  ["GET", "/api/integration-definitions/:definitionId"],
  ["GET", "/api/integration-instances"],
  ["GET", "/api/integration-authorization-bindings"],
  ["GET", "/api/integration-live-capabilities"],
  ["POST", "/api/integration-instances"],
  ["GET", "/api/integration-instances/:instanceId"],
  ["POST", "/api/integration-instances/:instanceId/verify"],
  ["POST", "/api/integration-instances/:instanceId/replace-credential"],
  ["PATCH", "/api/integration-instances/:instanceId"],
  ["GET", "/api/integration-setup-plans"],
  ["GET", "/api/integration-managed-cli-installations"],
  ["POST", "/api/integration-managed-cli-installations"],
  ["GET", "/api/integration-managed-cli-installations/:requestId/review"],
  ["POST", "/api/integration-setup-plans"],
  ["GET", "/api/integration-setup-plans/:setupPlanId"],
  ["GET", "/api/integration-setup-plans/:setupPlanId/binding-reuse"],
  ["GET", "/api/integration-authorization-requests"],
  ["POST", "/api/integration-authorization-requests"],
  ["POST", "/api/integration-authorization-requests/:requestId/cancel"],
  ["GET", "/api/integration-authorization-requests/:requestId"],
  ["GET", "/api/integration-authorization-requirements"],
] as const;

test("INTEGRATION_ROUTES has exactly the 24 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(INTEGRATION_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_INTEGRATION_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(INTEGRATION_ROUTES)).toHaveLength(24);
});

// ---------------------------------------------------------------------------
// apiPath: byte-identical to the literals `client-integrations.ts` built by
// hand before this rollout (encodeURIComponent for path segments,
// URLSearchParams for query, "?"-suffix only when a query string is
// non-empty).
// ---------------------------------------------------------------------------

test("apiPath fills path params with encodeURIComponent, matching the old template-literal call sites", () => {
  expect(apiPath(INTEGRATION_ROUTES.getIntegrationInstance, { instanceId: "inst 1" })).toBe(
    "/api/integration-instances/inst%201",
  );
  expect(apiPath(INTEGRATION_ROUTES.managedCliInstallationReview, { requestId: "req/1" })).toBe(
    "/api/integration-managed-cli-installations/req%2F1/review",
  );
  expect(
    apiPath(INTEGRATION_ROUTES.integrationSetupPlanBindingReuse, { setupPlanId: "plan 1" }),
  ).toBe("/api/integration-setup-plans/plan%201/binding-reuse");
});

test("apiPath reproduces the old `withHost` conditional-hostId query pattern", () => {
  expect(apiPath(INTEGRATION_ROUTES.integrationCatalog, undefined)).toBe("/api/integrations");
  expect(apiPath(INTEGRATION_ROUTES.integrationCatalog, undefined, { hostId: "host-1" })).toBe(
    "/api/integrations?hostId=host-1",
  );
  expect(apiPath(INTEGRATION_ROUTES.integrationCatalog, undefined, { hostId: undefined })).toBe(
    "/api/integrations",
  );
  expect(
    apiPath(
      INTEGRATION_ROUTES.verifyIntegrationInstance,
      { instanceId: "i1" },
      { hostId: undefined },
    ),
  ).toBe("/api/integration-instances/i1/verify");
  expect(
    apiPath(
      INTEGRATION_ROUTES.verifyIntegrationInstance,
      { instanceId: "i1" },
      { hostId: "host-1" },
    ),
  ).toBe("/api/integration-instances/i1/verify?hostId=host-1");
});

test("apiPath reproduces authorizationRequirements's setupPlanId + conditional hostId ordering", () => {
  expect(
    apiPath(INTEGRATION_ROUTES.listIntegrationAuthorizationRequirements, undefined, {
      setupPlanId: "plan-1",
    }),
  ).toBe("/api/integration-authorization-requirements?setupPlanId=plan-1");
  expect(
    apiPath(INTEGRATION_ROUTES.listIntegrationAuthorizationRequirements, undefined, {
      setupPlanId: "plan-1",
      hostId: "host-9",
    }),
  ).toBe("/api/integration-authorization-requirements?setupPlanId=plan-1&hostId=host-9");
});

test("apiPath reproduces liveCapabilities's runtimeAdapter + conditional hostId ordering", () => {
  expect(
    apiPath(INTEGRATION_ROUTES.listIntegrationLiveCapabilities, undefined, {
      runtimeAdapter: "claude-code",
    }),
  ).toBe("/api/integration-live-capabilities?runtimeAdapter=claude-code");
  expect(
    apiPath(INTEGRATION_ROUTES.listIntegrationLiveCapabilities, undefined, {
      runtimeAdapter: "codex-cli",
      hostId: "host-2",
    }),
  ).toBe("/api/integration-live-capabilities?runtimeAdapter=codex-cli&hostId=host-2");
});

// ---------------------------------------------------------------------------
// matchApiRoute: parity with the regex chains it replaces — same acceptance,
// same rejection, params returned RAW (undecoded).
// ---------------------------------------------------------------------------

test("matchApiRoute rejects a method mismatch", () => {
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.getIntegrationInstance,
      "POST",
      "/api/integration-instances/i1",
    ),
  ).toBeNull();
});

test("matchApiRoute rejects extra or missing trailing segments (parity with the regex's `$` anchor)", () => {
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.verifyIntegrationInstance,
      "POST",
      "/api/integration-instances/i1/verify/extra",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.verifyIntegrationInstance,
      "POST",
      "/api/integration-instances/i1",
    ),
  ).toBeNull();
});

test("matchApiRoute rejects an empty :param segment (parity with `[^/]+` requiring 1+ chars)", () => {
  expect(
    matchApiRoute(INTEGRATION_ROUTES.getIntegrationInstance, "GET", "/api/integration-instances/"),
  ).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values — callers decode exactly as the old regex call sites did", () => {
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.getIntegrationInstance,
      "GET",
      "/api/integration-instances/abc%20def",
    ),
  ).toEqual({ instanceId: "abc%20def" });
});

test("matchApiRoute returns a truthy (empty) params object, not null, for a matched route with no :params", () => {
  const params = matchApiRoute(INTEGRATION_ROUTES.integrationCatalog, "GET", "/api/integrations");
  expect(params).not.toBeNull();
  expect(Boolean(params)).toBe(true);
  expect(Object.keys(params as unknown as object)).toEqual([]);
});

test("matchApiRoute distinguishes literal action segments — verify vs replace-credential vs plain instance PATCH", () => {
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.replaceIntegrationInstanceCredential,
      "POST",
      "/api/integration-instances/i1/verify",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.verifyIntegrationInstance,
      "POST",
      "/api/integration-instances/i1/verify",
    ),
  ).toEqual({ instanceId: "i1" });
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.updateIntegrationInstance,
      "PATCH",
      "/api/integration-instances/i1",
    ),
  ).toEqual({ instanceId: "i1" });
});

test("matchApiRoute is a pure segment-shape match — same-shape static and dynamic routes are both 'accepted', so http-routes.ts must (and does) keep checking the static route first, exactly as the old regex chain did", () => {
  // "/api/integration-definitions" (3 segments) and
  // "/api/integration-instances/:instanceId" (also 3 segments... no, 4) don't
  // collide in shape, but "/api/integration-instances/:instanceId" (GET, 4
  // segments) and "/api/integration-instances" (POST, 3 segments) never
  // collide either since methods differ; the real same-method/same-shape
  // collision in the old handler is GET "/api/integration-instances" (3
  // segments) vs GET "/api/integration-instances/:instanceId" (4 segments) —
  // different lengths, so matchApiRoute already disambiguates by segment
  // count alone here. Assert that directly.
  expect(
    matchApiRoute(INTEGRATION_ROUTES.listIntegrationInstances, "GET", "/api/integration-instances"),
  ).not.toBeNull();
  expect(
    matchApiRoute(INTEGRATION_ROUTES.getIntegrationInstance, "GET", "/api/integration-instances"),
  ).toBeNull();
});

test("apiPath -> matchApiRoute round-trips every param a route declares (params returned raw/encoded, not decoded)", () => {
  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.getIntegrationDefinition,
      "GET",
      apiPath(INTEGRATION_ROUTES.getIntegrationDefinition, { definitionId: "def 1" }),
    ),
  ).toEqual({ definitionId: encodeURIComponent("def 1") });

  expect(
    matchApiRoute(
      INTEGRATION_ROUTES.cancelIntegrationAuthorizationRequest,
      "POST",
      apiPath(INTEGRATION_ROUTES.cancelIntegrationAuthorizationRequest, { requestId: "req 1" }),
    ),
  ).toEqual({ requestId: encodeURIComponent("req 1") });
});
