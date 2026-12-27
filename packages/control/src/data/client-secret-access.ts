import type { SecretAccessOperation, SecretScope } from "@agent-canvas/shared";
import { SECRET_ACCESS_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "./client-request";

export const secretAccessApi = {
  catalog: () => routeRequest(SECRET_ACCESS_ROUTES.catalog, {}),
  keys: (scope: SecretScope) => routeRequest(SECRET_ACCESS_ROUTES.keys, { query: scope }),
  identities: (connection = "default") => routeRequest(SECRET_ACCESS_ROUTES.identities, { query: { connection } }),
  projectAccess: (connection: string, projectId: string) => routeRequest(SECRET_ACCESS_ROUTES.projectAccess, { params: { projectId }, query: { connection } }),
  references: (connection = "default") => routeRequest(SECRET_ACCESS_ROUTES.references, { query: { connection } }),
  status: (connection = "default") => routeRequest(SECRET_ACCESS_ROUTES.status, { query: { connection } }),
  propose: (body: SecretAccessOperation) => routeRequest(SECRET_ACCESS_ROUTES.propose, { body }),
  review: (requestId: string) => routeRequest(SECRET_ACCESS_ROUTES.review, { params: { requestId } }),
};
