/** Local-file metadata inventory remains; value transfer and file CRUD are retired. */
import { defineRoute } from "./api-routes";
import type { FleetReadMeta, IgnoreSecretSourceResponse, SecretsSnapshotResponse } from "./index";
export const SECRETS_ROUTES = {
  listSecrets: defineRoute<
    void,
    { scope?: "local" },
    void,
    SecretsSnapshotResponse & FleetReadMeta
  >("GET", "/api/secrets"),
  ignoreSecretSource: defineRoute<{ sourceId: string }, void, void, IgnoreSecretSourceResponse>(
    "POST",
    "/api/secrets/sources/:sourceId/gitignore",
  ),
} as const;
