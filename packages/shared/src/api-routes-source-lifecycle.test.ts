import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { SOURCE_LIFECYCLE_ROUTES } from "./api-routes-source-lifecycle";

const EXPECTED_SOURCE_LIFECYCLE_ROUTE_LITERALS = [
  ["GET", "/api/source-revisions/:sourceRevisionId/content"],
  ["GET", "/api/source-items/:sourceItemId/delete-preview"],
  ["POST", "/api/source-items/:sourceItemId/soft-delete"],
  ["GET", "/api/source-items/:sourceItemId/restore-preview"],
  ["POST", "/api/source-items/:sourceItemId/restore"],
  ["GET", "/api/source-items/:sourceItemId/purge-preview"],
  ["DELETE", "/api/source-items/:sourceItemId/purge"],
  ["GET", "/api/source-items/:sourceItemId/origins"],
  ["POST", "/api/source-items/:sourceItemId/origins"],
  ["PATCH", "/api/source-origin-bindings/:originBindingId"],
  ["POST", "/api/external-data/content-gc"],
] as const;

test("SOURCE_LIFECYCLE_ROUTES has exactly the 11 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(SOURCE_LIFECYCLE_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_SOURCE_LIFECYCLE_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(SOURCE_LIFECYCLE_ROUTES)).toHaveLength(11);
});

test("apiPath fills the single-param source-item/source-revision paths", () => {
  expect(apiPath(SOURCE_LIFECYCLE_ROUTES.sourceItemSoftDelete, { sourceItemId: "id 1" })).toBe(
    "/api/source-items/id%201/soft-delete",
  );
  expect(
    apiPath(SOURCE_LIFECYCLE_ROUTES.getSourceRevisionContent, { sourceRevisionId: "rev/1" }),
  ).toBe("/api/source-revisions/rev%2F1/content");
  expect(
    apiPath(SOURCE_LIFECYCLE_ROUTES.updateSourceOriginBinding, { originBindingId: "bind-1" }),
  ).toBe("/api/source-origin-bindings/bind-1");
});

test("matchApiRoute distinguishes same-prefix source-item literal suffixes (soft-delete vs restore vs purge)", () => {
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemSoftDelete,
      "POST",
      "/api/source-items/id-1/restore",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemRestore,
      "POST",
      "/api/source-items/id-1/restore",
    ),
  ).toEqual({ sourceItemId: "id-1" });
});

test("matchApiRoute distinguishes GET origins (list) from POST origins (create) at the same path", () => {
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemOrigins,
      "GET",
      "/api/source-items/id-1/origins",
    ),
  ).toEqual({ sourceItemId: "id-1" });
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.createSourceItemOrigin,
      "POST",
      "/api/source-items/id-1/origins",
    ),
  ).toEqual({ sourceItemId: "id-1" });
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemOrigins,
      "POST",
      "/api/source-items/id-1/origins",
    ),
  ).toBeNull();
});

test("matchApiRoute rejects trailing/extra segments", () => {
  expect(
    matchApiRoute(SOURCE_LIFECYCLE_ROUTES.sourceItemPurge, "DELETE", "/api/source-items/id-1"),
  ).toBeNull();
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemPurge,
      "DELETE",
      "/api/source-items/id-1/purge/extra",
    ),
  ).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values — the daemon decodes and validates them itself", () => {
  expect(
    matchApiRoute(
      SOURCE_LIFECYCLE_ROUTES.sourceItemDeletePreview,
      "GET",
      "/api/source-items/id%201/delete-preview",
    ),
  ).toEqual({ sourceItemId: "id%201" });
});
