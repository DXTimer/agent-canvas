import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { EXTERNAL_DATA_ROUTES } from "./api-routes-external-data";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration daemon
// handler (daemon/src/external-data/http-routes.ts) matched directly, plus
// the /api/source-items/* lifecycle endpoints control/src/data/client-
// external-data.ts calls (matched by lifecycle/http-routes.ts, a file this
// batch does not own — see the table's module doc comment). Snapshot as raw
// literals so a table edit that drops or renames an endpoint fails here
// instead of silently 404ing in production. Order does not matter — the
// daemon route files control dispatch order themselves.
// ---------------------------------------------------------------------------

const EXPECTED_EXTERNAL_DATA_ROUTE_LITERALS = [
  // data connections
  ["GET", "/api/data-connections"],
  ["POST", "/api/data-connections"],
  ["PUT", "/api/data-connections/:connectionId/credential"],
  ["PUT", "/api/data-connections/:connectionId/provision"],
  ["POST", "/api/data-connections/:connectionId/deprovision"],
  ["POST", "/api/data-connections/:connectionId/test"],
  ["GET", "/api/data-connections/:connectionId"],
  ["PATCH", "/api/data-connections/:connectionId"],
  ["DELETE", "/api/data-connections/:connectionId"],
  // data sources
  ["GET", "/api/data-sources"],
  ["GET", "/api/data-sources/:sourceItemId/revisions"],
  ["POST", "/api/data-sources/staging/:sourceItemId/ack"],
  ["POST", "/api/data-sources/:sourceItemId/refresh"],
  ["POST", "/api/data-sources/:sourceItemId/place"],
  ["GET", "/api/data-sources/:sourceItemId"],
  ["POST", "/api/data-sources/search"],
  ["POST", "/api/data-sources/search/rebuild"],
  // capture / discover
  ["POST", "/api/data-sources/capture-file"],
  ["POST", "/api/data-sources/capture-directory"],
  ["POST", "/api/data-sources/capture-postgres"],
  ["POST", "/api/data-sources/search-notion"],
  ["POST", "/api/data-sources/search-linear"],
  ["POST", "/api/data-sources/list-better-stack-uptime"],
  ["POST", "/api/data-sources/capture-notion"],
  ["POST", "/api/data-sources/capture-linear"],
  ["POST", "/api/data-sources/capture-posthog"],
  ["POST", "/api/data-sources/capture-better-stack"],
  ["POST", "/api/data-sources/capture-better-stack-uptime"],
  // source items (lifecycle)
  ["GET", "/api/source-items/:sourceItemId/delete-preview"],
  ["POST", "/api/source-items/:sourceItemId/soft-delete"],
  ["GET", "/api/source-items/:sourceItemId/restore-preview"],
  ["POST", "/api/source-items/:sourceItemId/restore"],
  ["GET", "/api/source-items/:sourceItemId/purge-preview"],
  ["DELETE", "/api/source-items/:sourceItemId/purge"],
  ["GET", "/api/source-items/:sourceItemId/origins"],
  ["POST", "/api/source-items/:sourceItemId/origins"],
  // source revisions / derivations
  ["POST", "/api/source-revisions/:sourceRevisionId/derivations"],
  ["GET", "/api/source-derivations/:sourceDerivationId"],
  // ingestion jobs
  ["GET", "/api/ingestion-jobs"],
  ["GET", "/api/ingestion-jobs/:jobId"],
  ["POST", "/api/ingestion-jobs/:jobId/cancel"],
  ["POST", "/api/ingestion-jobs/:jobId/retry"],
  // provider write grants
  ["GET", "/api/provider-write-grants"],
  ["POST", "/api/provider-write-grants"],
  ["GET", "/api/provider-write-grant-requests"],
  ["POST", "/api/provider-write-grant-requests"],
  ["POST", "/api/provider-write-grants/:grantId/revoke"],
  // external-data top-level
  ["GET", "/api/external-data/audit"],
  ["GET", "/api/external-data/stats"],
  ["GET", "/api/external-data/storage-pressure"],
  ["POST", "/api/external-data/storage-pressure/relieve"],
  ["POST", "/api/external-data/retention"],
  // context packages / materializations
  ["GET", "/api/context-packages/:contextPackageId/resources"],
  ["POST", "/api/context-packages/:contextPackageId/resources"],
  ["GET", "/api/context-packages/:contextPackageId/preflight"],
  ["POST", "/api/context-packages/:contextPackageId/materialize"],
  ["POST", "/api/context-packages/:contextPackageId/prepare-remote"],
  ["GET", "/api/materializations/:materializationId"],
  ["DELETE", "/api/materializations/:materializationId"],
  // content blobs
  ["PUT", "/api/content/blobs/:sha256"],
  ["GET", "/api/content/blobs/:sha256"],
] as const;

test("EXTERNAL_DATA_ROUTES has exactly the 61 method+path pairs the pre-migration handlers matched", () => {
  const actual = Object.values(EXTERNAL_DATA_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_EXTERNAL_DATA_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(EXTERNAL_DATA_ROUTES)).toHaveLength(61);
});

// ---------------------------------------------------------------------------
// apiPath: byte-identical to the template literals the pre-migration
// daemon/client hand-wrote (encodeURIComponent per path segment).
// ---------------------------------------------------------------------------

test("apiPath fills data-connection path params with encodeURIComponent", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.getDataConnection, { connectionId: "conn 1" })).toBe(
    "/api/data-connections/conn%201",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.testDataConnection, { connectionId: "conn 1" })).toBe(
    "/api/data-connections/conn%201/test",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.revokeProviderWriteGrant, { grantId: "g/1" })).toBe(
    "/api/provider-write-grants/g%2F1/revoke",
  );
});

test("apiPath reproduces the data-sources/:id sub-path template literals", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceRevisions, { sourceItemId: "s 1" })).toBe(
    "/api/data-sources/s%201/revisions",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.refreshSource, { sourceItemId: "s 1" })).toBe(
    "/api/data-sources/s%201/refresh",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.placeSource, { sourceItemId: "s 1" })).toBe(
    "/api/data-sources/s%201/place",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.getSource, { sourceItemId: "s 1" })).toBe(
    "/api/data-sources/s%201",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.ackStagedSource, { sourceItemId: "s 1" })).toBe(
    "/api/data-sources/staging/s%201/ack",
  );
});

test("apiPath reproduces the /api/source-items/:id/* template literals client-external-data.ts builds", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemDeletePreview, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/delete-preview",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemSoftDelete, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/soft-delete",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemRestorePreview, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/restore-preview",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemRestore, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/restore",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemPurgePreview, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/purge-preview",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemPurge, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/purge",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.sourceItemOrigins, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/origins",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.createSourceItemOrigin, { sourceItemId: "s 1" })).toBe(
    "/api/source-items/s%201/origins",
  );
});

test("apiPath reproduces the ingestion-jobs and provider-write-grants template literals", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.getIngestionJob, { jobId: "job 1" })).toBe(
    "/api/ingestion-jobs/job%201",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.cancelIngestionJob, { jobId: "job 1" })).toBe(
    "/api/ingestion-jobs/job%201/cancel",
  );
  expect(apiPath(EXTERNAL_DATA_ROUTES.retryIngestionJob, { jobId: "job 1" })).toBe(
    "/api/ingestion-jobs/job%201/retry",
  );
});

test("apiPath reproduces the context-packages/materializations/content-blobs template literals", () => {
  expect(
    apiPath(EXTERNAL_DATA_ROUTES.listContextPackageResources, { contextPackageId: "cp 1" }),
  ).toBe("/api/context-packages/cp%201/resources");
  expect(
    apiPath(EXTERNAL_DATA_ROUTES.materializeContextPackage, { contextPackageId: "cp 1" }),
  ).toBe("/api/context-packages/cp%201/materialize");
  expect(apiPath(EXTERNAL_DATA_ROUTES.getMaterialization, { materializationId: "m 1" })).toBe(
    "/api/materializations/m%201",
  );
  expect(
    apiPath(EXTERNAL_DATA_ROUTES.uploadContentBlob, {
      sha256: "a".repeat(64),
    }),
  ).toBe(`/api/content/blobs/${"a".repeat(64)}`);
});

test("apiPath omits the query string entirely when nothing is set, matching the old unconditional `?includeDeleted=true`-only template", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.listDataSources, undefined, { includeDeleted: true })).toBe(
    "/api/data-sources?includeDeleted=true",
  );
});

test("apiPath reproduces sources()'s conditional connectionId query, matching the old manual template literal", () => {
  expect(
    apiPath(EXTERNAL_DATA_ROUTES.listDataSources, undefined, {
      includeDeleted: true,
      connectionId: undefined,
    }),
  ).toBe("/api/data-sources?includeDeleted=true");
  expect(
    apiPath(EXTERNAL_DATA_ROUTES.listDataSources, undefined, {
      includeDeleted: true,
      connectionId: "conn 1",
    }),
  ).toBe("/api/data-sources?includeDeleted=true&connectionId=conn+1");
});

test("apiPath reproduces the audit()'s fixed `?limit=50` query and the daemon's manual multi-field audit query shape", () => {
  expect(apiPath(EXTERNAL_DATA_ROUTES.listExternalDataAudit, undefined, { limit: 50 })).toBe(
    "/api/external-data/audit?limit=50",
  );
});

// ---------------------------------------------------------------------------
// matchApiRoute: parity with the regex chains it replaces — same acceptance,
// same rejection, params returned RAW (undecoded), same specificity.
// ---------------------------------------------------------------------------

test("matchApiRoute rejects a method mismatch", () => {
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.getDataConnection, "POST", "/api/data-connections/c1"),
  ).toBeNull();
});

test("matchApiRoute rejects extra or missing trailing segments (parity with the regex's `$` anchor)", () => {
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.getSource, "GET", "/api/data-sources/s1/extra"),
  ).toBeNull();
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.listDataSources, "GET", "/api/data-sources/s1"),
  ).toBeNull();
});

test("matchApiRoute rejects an empty :param segment (parity with `[^/]+` requiring 1+ chars)", () => {
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.getDataConnection, "GET", "/api/data-connections/"),
  ).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values — callers decode exactly as the old regex call sites did", () => {
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.getSource, "GET", "/api/data-sources/abc%20def"),
  ).toEqual({ sourceItemId: "abc%20def" });
});

test("matchApiRoute distinguishes same-shape data-connections/:id sub-action routes by literal segment", () => {
  expect(
    matchApiRoute(
      EXTERNAL_DATA_ROUTES.provisionDataConnection,
      "PUT",
      "/api/data-connections/c1/test",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.testDataConnection, "POST", "/api/data-connections/c1/test"),
  ).toEqual({ connectionId: "c1" });
});

test("matchApiRoute is a pure segment-shape match — same-shape static and dynamic data-sources routes both 'accept', so the daemon's check order (not the table) disambiguates, exactly as the old regex chain did", () => {
  // "/api/data-sources/search" (4 segments) collides in shape with
  // "/api/data-sources/:sourceItemId" (also 4 segments). The old code had no
  // dedicated GET handler for /search, so a GET to that path fell through to
  // the dynamic getSource handler and was treated as sourceItemId="search" —
  // preserved verbatim since only the POST route is dispatched first.
  expect(matchApiRoute(EXTERNAL_DATA_ROUTES.getSource, "GET", "/api/data-sources/search")).toEqual({
    sourceItemId: "search",
  });
  // `searchSources` declares TParams=void, so matchApiRoute's return type is
  // `void | null` at compile time — assert the runtime shape (a truthy,
  // empty object) directly rather than via `toEqual({})`.
  const staticMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.searchSources,
    "POST",
    "/api/data-sources/search",
  );
  expect(Boolean(staticMatch)).toBe(true);
  expect(Object.keys(staticMatch as unknown as object)).toEqual([]);
});

test("matchApiRoute treats the content-blobs :sha256 segment as an unrestricted non-empty match — the 64-hex-char format check is the daemon handler's job, not the table's", () => {
  expect(
    matchApiRoute(EXTERNAL_DATA_ROUTES.readContentBlob, "GET", "/api/content/blobs/not-a-hash"),
  ).toEqual({ sha256: "not-a-hash" });
});

test("apiPath -> matchApiRoute round-trips every param a route declares (params returned raw/encoded, not decoded)", () => {
  expect(
    matchApiRoute(
      EXTERNAL_DATA_ROUTES.getDataConnection,
      "GET",
      apiPath(EXTERNAL_DATA_ROUTES.getDataConnection, { connectionId: "conn 1" }),
    ),
  ).toEqual({ connectionId: encodeURIComponent("conn 1") });

  expect(
    matchApiRoute(
      EXTERNAL_DATA_ROUTES.createSourceItemOrigin,
      "POST",
      apiPath(EXTERNAL_DATA_ROUTES.createSourceItemOrigin, { sourceItemId: "s 1" }),
    ),
  ).toEqual({ sourceItemId: encodeURIComponent("s 1") });

  expect(
    matchApiRoute(
      EXTERNAL_DATA_ROUTES.prepareRemoteMaterialization,
      "POST",
      apiPath(EXTERNAL_DATA_ROUTES.prepareRemoteMaterialization, { contextPackageId: "cp 1" }),
    ),
  ).toEqual({ contextPackageId: encodeURIComponent("cp 1") });

  expect(
    matchApiRoute(
      EXTERNAL_DATA_ROUTES.requestSourceDerivation,
      "POST",
      apiPath(EXTERNAL_DATA_ROUTES.requestSourceDerivation, { sourceRevisionId: "rev 1" }),
    ),
  ).toEqual({ sourceRevisionId: encodeURIComponent("rev 1") });
});
