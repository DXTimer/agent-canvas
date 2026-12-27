import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { LIBRARY_ROUTES } from "./api-routes-library";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration daemon
// handler (`daemon/src/library/http-routes.ts`) matched, snapshot as raw
// literals so a table edit that drops or renames an endpoint fails here
// instead of silently 404ing in production. Order does not matter — the
// daemon route file controls dispatch order itself.
// ---------------------------------------------------------------------------

const EXPECTED_LIBRARY_ROUTE_LITERALS = [
  ["GET", "/api/library"],
  ["POST", "/api/library/take-under-management"],
  ["POST", "/api/library/compositions/preview"],
  ["POST", "/api/library/setups"],
  ["POST", "/api/library/setups/:setupId/apply"],
  ["POST", "/api/library/presets"],
  ["PATCH", "/api/library/presets/:presetId"],
  ["DELETE", "/api/library/presets/:presetId"],
  ["POST", "/api/library/skills/:skillId/sync"],
  ["POST", "/api/library/skills/:skillId/import"],
  ["POST", "/api/library/skills/:skillId/translate"],
  ["POST", "/api/library/skill-translations/:translationId/promote"],
  ["POST", "/api/library/skill-translation-links/:linkId/sync"],
  ["POST", "/api/library/mcps/:mcpId/sync"],
  ["POST", "/api/library/mcps/:mcpId/restart"],
  ["POST", "/api/library/mcps/scan"],
  ["POST", "/api/library/mcp-definitions"],
  ["POST", "/api/library/mcp-definitions/:definitionId/activate"],
  ["PUT", "/api/library/mcp-definitions/:definitionId/bindings"],
  ["PATCH", "/api/library/mcp-definitions/:definitionId"],
  ["DELETE", "/api/library/mcp-definitions/:definitionId"],
  ["POST", "/api/library/mcp-activations/:activationId/toggle"],
  ["POST", "/api/library/mcp-activations/:activationId/yank"],
] as const;

test("LIBRARY_ROUTES has exactly the 23 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(LIBRARY_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_LIBRARY_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(LIBRARY_ROUTES)).toHaveLength(23);
});

// ---------------------------------------------------------------------------
// apiPath: byte-identical to the literals `client-library.ts` built by hand
// before this rollout (encodeURIComponent for path segments).
// ---------------------------------------------------------------------------

test("apiPath fills path params with encodeURIComponent, matching the old template-literal call sites", () => {
  expect(apiPath(LIBRARY_ROUTES.syncLibrarySkill, { skillId: "skill/1" })).toBe(
    "/api/library/skills/skill%2F1/sync",
  );
  expect(apiPath(LIBRARY_ROUTES.applyLibrarySetup, { setupId: "setup 1" })).toBe(
    "/api/library/setups/setup%201/apply",
  );
  expect(apiPath(LIBRARY_ROUTES.updateLibraryMcpDefinition, { definitionId: "def 1" })).toBe(
    "/api/library/mcp-definitions/def%201",
  );
  expect(apiPath(LIBRARY_ROUTES.yankLibraryMcpActivation, { activationId: "act 1" })).toBe(
    "/api/library/mcp-activations/act%201/yank",
  );
});

test("apiPath omits the query string entirely when nothing is set, matching the old bare-literal `/api/library` call", () => {
  expect(apiPath(LIBRARY_ROUTES.library, undefined)).toBe("/api/library");
  expect(apiPath(LIBRARY_ROUTES.library, undefined, { scope: undefined })).toBe("/api/library");
});

// ---------------------------------------------------------------------------
// matchApiRoute: parity with the regex chains it replaces — same acceptance,
// same rejection, params returned RAW (undecoded), same specificity (a
// literal action segment like "sync" never matches another route's literal
// "restart"/"import"/"translate" segment the way a wildcard capture group
// would).
// ---------------------------------------------------------------------------

test("matchApiRoute rejects a method mismatch", () => {
  expect(
    matchApiRoute(LIBRARY_ROUTES.deleteLibraryPreset, "PATCH", "/api/library/presets/p1"),
  ).toBeNull();
});

test("matchApiRoute rejects extra or missing trailing segments (parity with the regex's `$` anchor)", () => {
  expect(
    matchApiRoute(LIBRARY_ROUTES.scanLibraryMcps, "POST", "/api/library/mcps/scan/extra"),
  ).toBeNull();
  expect(matchApiRoute(LIBRARY_ROUTES.scanLibraryMcps, "POST", "/api/library/mcps")).toBeNull();
});

test("matchApiRoute rejects an empty :param segment (parity with `[^/]+` requiring 1+ chars)", () => {
  expect(
    matchApiRoute(LIBRARY_ROUTES.deleteLibraryPreset, "DELETE", "/api/library/presets/"),
  ).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values — callers decode exactly as the old regex call sites did", () => {
  expect(
    matchApiRoute(LIBRARY_ROUTES.updateLibraryPreset, "PATCH", "/api/library/presets/abc%20def"),
  ).toEqual({ presetId: "abc%20def" });
});

test("matchApiRoute returns a truthy (empty) params object, not null, for a matched route with no :params", () => {
  const params = matchApiRoute(LIBRARY_ROUTES.library, "GET", "/api/library");
  expect(params).not.toBeNull();
  expect(Boolean(params)).toBe(true);
  expect(Object.keys(params as unknown as object)).toEqual([]);
});

test("matchApiRoute distinguishes literal action segments — sync vs restart, sync vs import vs translate, toggle vs yank", () => {
  expect(
    matchApiRoute(LIBRARY_ROUTES.syncLibraryMcp, "POST", "/api/library/mcps/m1/restart"),
  ).toBeNull();
  expect(
    matchApiRoute(LIBRARY_ROUTES.restartLibraryMcp, "POST", "/api/library/mcps/m1/restart"),
  ).toEqual({
    mcpId: "m1",
  });
  expect(
    matchApiRoute(LIBRARY_ROUTES.importLibrarySkill, "POST", "/api/library/skills/s1/translate"),
  ).toBeNull();
  expect(
    matchApiRoute(LIBRARY_ROUTES.translateLibrarySkill, "POST", "/api/library/skills/s1/translate"),
  ).toEqual({ skillId: "s1" });
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.toggleLibraryMcpActivation,
      "POST",
      "/api/library/mcp-activations/a1/yank",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.yankLibraryMcpActivation,
      "POST",
      "/api/library/mcp-activations/a1/yank",
    ),
  ).toEqual({ activationId: "a1" });
});

test("matchApiRoute is a pure segment-shape match — same-shape static and dynamic PUT/PATCH/DELETE routes on mcp-definitions/:definitionId disambiguate by method, not by table position", () => {
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.updateLibraryMcpDefinition,
      "PATCH",
      "/api/library/mcp-definitions/def1",
    ),
  ).toEqual({ definitionId: "def1" });
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.forgetLibraryMcpDefinition,
      "DELETE",
      "/api/library/mcp-definitions/def1",
    ),
  ).toEqual({ definitionId: "def1" });
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.forgetLibraryMcpDefinition,
      "PATCH",
      "/api/library/mcp-definitions/def1",
    ),
  ).toBeNull();
});

test("apiPath -> matchApiRoute round-trips every param a route declares (params returned raw/encoded, not decoded)", () => {
  expect(
    matchApiRoute(
      LIBRARY_ROUTES.syncLibrarySkillTranslationLink,
      "POST",
      apiPath(LIBRARY_ROUTES.syncLibrarySkillTranslationLink, { linkId: "link 1" }),
    ),
  ).toEqual({ linkId: encodeURIComponent("link 1") });

  expect(
    matchApiRoute(
      LIBRARY_ROUTES.promoteLibrarySkillTranslation,
      "POST",
      apiPath(LIBRARY_ROUTES.promoteLibrarySkillTranslation, { translationId: "t 1" }),
    ),
  ).toEqual({ translationId: encodeURIComponent("t 1") });
});
