import { defineRoute } from "./api-routes";
import type { ProjectEnvironments, ApproveSecretAccessRequest } from "./secret-environments";
import type {
  EnvironmentCheckout,
  EnvironmentDocument,
  EnvironmentSelection,
  EnvironmentReadiness,
  EnvironmentRenderResult,
  EnvironmentMutationInput,
  EnvironmentMutationReview,
  EnvironmentMutationResult,
} from "./project-environment-management";
type Checkout = { checkoutId: string };
export const PROJECT_ENVIRONMENT_ROUTES = {
  list: defineRoute<void, { projectId: string }, void, EnvironmentCheckout[]>(
    "GET",
    "/api/project-environments",
  ),
  document: defineRoute<Checkout, void, void, EnvironmentDocument>(
    "GET",
    "/api/project-environments/:checkoutId",
  ),
  save: defineRoute<
    Checkout,
    void,
    { revision: string | null; specification: ProjectEnvironments },
    EnvironmentDocument
  >("PUT", "/api/project-environments/:checkoutId"),
  enable: defineRoute<Checkout, void, { revision: string }, EnvironmentDocument>(
    "POST",
    "/api/project-environments/:checkoutId/enable",
  ),
  inspect: defineRoute<Checkout, void, EnvironmentSelection, EnvironmentReadiness>(
    "POST",
    "/api/project-environments/:checkoutId/inspect",
  ),
  refresh: defineRoute<Checkout, void, EnvironmentSelection, EnvironmentReadiness>(
    "POST",
    "/api/project-environments/:checkoutId/refresh",
  ),
  render: defineRoute<
    Checkout,
    void,
    EnvironmentSelection & { adopt?: boolean },
    EnvironmentRenderResult
  >("POST", "/api/project-environments/:checkoutId/render"),
  reveal: defineRoute<
    Checkout,
    void,
    EnvironmentSelection & { target: string; key: string },
    { value: string }
  >("POST", "/api/project-environments/:checkoutId/reveal"),
  propose: defineRoute<Checkout, void, EnvironmentMutationInput, EnvironmentMutationReview>(
    "POST",
    "/api/project-environments/:checkoutId/mutations",
  ),
  review: defineRoute<{ requestId: string }, void, void, EnvironmentMutationReview>(
    "GET",
    "/api/project-environment-mutations/:requestId",
  ),
  approve: defineRoute<
    { requestId: string },
    void,
    ApproveSecretAccessRequest,
    EnvironmentMutationResult
  >("POST", "/api/human-control/project-environments/:requestId/approve"),
} as const;
