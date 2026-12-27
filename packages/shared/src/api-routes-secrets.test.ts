import { expect, test } from "bun:test";
import { SECRETS_ROUTES, apiPath, matchApiRoute } from "./api-routes";
test("secret file API exposes only metadata inventory and Git protection", () => {
  expect(Object.values(SECRETS_ROUTES).map((r) => r.method + " " + r.path)).toEqual([
    "GET /api/secrets",
    "POST /api/secrets/sources/:sourceId/gitignore",
  ]);
  expect(apiPath(SECRETS_ROUTES.ignoreSecretSource, { sourceId: "source 1" })).toBe(
    "/api/secrets/sources/source%201/gitignore",
  );
  for (const path of [
    "/api/secrets/sync",
    "/api/secrets/internal/export",
    "/api/secrets/internal/import",
    "/api/secrets/sources/s/keys/k",
  ]) {
    expect(
      Object.values(SECRETS_ROUTES).some((route) => matchApiRoute(route as never, "POST", path)),
    ).toBe(false);
  }
});
