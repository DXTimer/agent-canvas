import { expect, test } from "bun:test";

import { matchApiRoute } from "./api-routes";
import { CREDENTIAL_BACKEND_ROUTES, HUMAN_CONTROL_ROUTES } from "./api-routes-human-control";

/**
 * Parity snapshot: the exact method+path shapes the two dispatchers matched
 * before the route-table conversion, transcribed from the regexes and
 * `url.pathname ===` checks they replaced.
 */
const HUMAN_CONTROL_LITERALS = [
  "GET /api/human-control/status",
  "POST /api/human-control/registration/options",
  "POST /api/human-control/registration/complete",
  "POST /api/human-control/presence/options",
  "GET /api/human-control/authorization-requests/:requestId/oauth/review",
  "POST /api/human-control/authorization-requests/:requestId/oauth/begin",
  "POST /api/human-control/authorization-requests/:requestId/fulfill",
  "POST /api/human-control/authorization-requests/:requestId/approve-ambient",
  "POST /api/human-control/integration-setup-plans/:setupPlanId/reuse-binding",
  "POST /api/human-control/managed-cli-installations/:installationId/install",
  "POST /api/human-control/managed-cli-installations/:installationId/deny",
  "POST /api/human-control/provider-write-grant-requests/:requestId/approve",
  "POST /api/human-control/credential-backend-setup-requests/:requestId/fulfill",
  "POST /api/human-control/credential-backend-profiles/:profileId/revoke",
];

const CREDENTIAL_BACKEND_LITERALS = [
  "GET /api/credential-backends/profiles",
  "POST /api/credential-backends/proposals",
  "GET /api/credential-backends/setup-requests/:requestId/review",
];

test("human-control route table matches the pre-conversion path literals", () => {
  const derived = Object.values(HUMAN_CONTROL_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  expect(derived).toEqual([...HUMAN_CONTROL_LITERALS].sort());
});

test("credential-backend route table matches the pre-conversion path literals", () => {
  const derived = Object.values(CREDENTIAL_BACKEND_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  expect(derived).toEqual([...CREDENTIAL_BACKEND_LITERALS].sort());
});

test("parameterised routes capture the id segment raw, as the handlers expect", () => {
  // Handlers still call decodeURIComponent on these, so matchApiRoute must NOT
  // decode — otherwise an id containing %2F would be double-decoded.
  const match = matchApiRoute(
    HUMAN_CONTROL_ROUTES.fulfillAuthorization,
    "POST",
    "/api/human-control/authorization-requests/req%2Fone/fulfill",
  );
  expect(match).toEqual({ requestId: "req%2Fone" });
  expect(decodeURIComponent(match!.requestId)).toBe("req/one");
});

test("install and deny are distinct routes, and an unknown action matches neither", () => {
  const base = "/api/human-control/managed-cli-installations/inst-1";
  expect(matchApiRoute(HUMAN_CONTROL_ROUTES.installManagedCli, "POST", `${base}/install`)).toEqual({
    installationId: "inst-1",
  });
  expect(matchApiRoute(HUMAN_CONTROL_ROUTES.denyManagedCli, "POST", `${base}/deny`)).toEqual({
    installationId: "inst-1",
  });
  // The old regex alternated on (install|deny); anything else fell through to
  // the 404 branch. Both routes must still reject an unrecognized action.
  expect(matchApiRoute(HUMAN_CONTROL_ROUTES.installManagedCli, "POST", `${base}/bogus`)).toBeNull();
  expect(matchApiRoute(HUMAN_CONTROL_ROUTES.denyManagedCli, "POST", `${base}/bogus`)).toBeNull();
});

test("method is part of the match, so a wrong verb falls through", () => {
  expect(
    matchApiRoute(HUMAN_CONTROL_ROUTES.status, "POST", "/api/human-control/status"),
  ).toBeNull();
  expect(
    matchApiRoute(
      CREDENTIAL_BACKEND_ROUTES.proposeProfile,
      "GET",
      "/api/credential-backends/proposals",
    ),
  ).toBeNull();
});

test("an empty or missing id segment does not match, matching [^/]+ semantics", () => {
  expect(
    matchApiRoute(
      HUMAN_CONTROL_ROUTES.revokeCredentialBackendProfile,
      "POST",
      "/api/human-control/credential-backend-profiles//revoke",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      HUMAN_CONTROL_ROUTES.revokeCredentialBackendProfile,
      "POST",
      "/api/human-control/credential-backend-profiles/revoke",
    ),
  ).toBeNull();
});

test("the two oauth sub-routes stay distinct from each other and from fulfill", () => {
  const path = "/api/human-control/authorization-requests/req-1";
  expect(
    matchApiRoute(HUMAN_CONTROL_ROUTES.beginAuthorizationOAuth, "POST", `${path}/oauth/begin`),
  ).toEqual({ requestId: "req-1" });
  expect(
    matchApiRoute(HUMAN_CONTROL_ROUTES.reviewAuthorizationOAuth, "GET", `${path}/oauth/review`),
  ).toEqual({ requestId: "req-1" });
  // A deeper path must not collapse onto the shallower fulfill route.
  expect(
    matchApiRoute(HUMAN_CONTROL_ROUTES.fulfillAuthorization, "POST", `${path}/oauth/begin`),
  ).toBeNull();
});
