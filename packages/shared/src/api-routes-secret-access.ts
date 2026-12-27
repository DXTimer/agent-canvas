import { defineRoute } from "./api-routes";
import type {
  ApproveSecretAccessRequest,
  SecretAccessOperation,
  SecretAccessResult,
  SecretAccessReview,
  SecretAccessSnapshot,
  SecretReference,
  SecretProjectAccessSnapshot,
  SecretMachineIdentity,
  SecretCatalog,
  SecretScope,
} from "./secret-environments";

export const SECRET_ACCESS_ROUTES = {
  catalog: defineRoute<void, void, void, SecretCatalog>("GET", "/api/secrets/access/catalog"),
  keys: defineRoute<void, SecretScope, void, SecretReference[]>("GET", "/api/secrets/access/keys"),
  identities: defineRoute<void, { connection?: string }, void, SecretMachineIdentity[]>(
    "GET",
    "/api/secrets/access/identities",
  ),
  projectAccess: defineRoute<
    { projectId: string },
    { connection?: string },
    void,
    SecretProjectAccessSnapshot
  >("GET", "/api/secrets/access/projects/:projectId"),
  references: defineRoute<void, { connection?: string }, void, SecretReference[]>(
    "GET",
    "/api/secrets/access/references",
  ),
  status: defineRoute<void, { connection?: string }, void, SecretAccessSnapshot>(
    "GET",
    "/api/secrets/access",
  ),
  propose: defineRoute<void, void, SecretAccessOperation, SecretAccessReview>(
    "POST",
    "/api/secrets/access/proposals",
  ),
  review: defineRoute<{ requestId: string }, void, void, SecretAccessReview>(
    "GET",
    "/api/secrets/access/proposals/:requestId",
  ),
  approve: defineRoute<{ requestId: string }, void, ApproveSecretAccessRequest, SecretAccessResult>(
    "POST",
    "/api/human-control/secret-access/:requestId/approve",
  ),
} as const;
