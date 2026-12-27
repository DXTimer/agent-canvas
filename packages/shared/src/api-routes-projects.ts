/**
 * Route table for the `projects` subsystem (Issue #9 item 5(a) rollout).
 * Covers every endpoint `daemon/src/projects/http-routes.ts` handles today.
 *
 * `listProjects`'s response shape differs by `?scope=local` vs fleet (a bare
 * `{ projects, deployments }` set locally; the fleet-scope response also
 * carries `partial`/`failures`) and both response shapes are daemon-local
 * (`ProjectSet`, `AddProjectResponse`, `SetupDeploymentResponse` are declared
 * inline in `http-routes.ts`, not exported from `@agent-canvas/shared`), so
 * this table types them `unknown` rather than inventing shared names — this
 * matches the existing untyped `jsonRequest(...)` call sites in
 * `control/src/data/client.ts`, which never passed a response generic either.
 */

import { defineRoute } from "./api-routes";
import type { AddProjectRequest, SetupDeploymentRequest } from "./index";

export const PROJECT_ROUTES = {
  listProjects: defineRoute<void, { scope?: "local" }, void, unknown>("GET", "/api/projects"),
  addProject: defineRoute<void, void, AddProjectRequest, unknown>("POST", "/api/projects"),
  setupDeployment: defineRoute<{ projectId: string }, void, SetupDeploymentRequest, unknown>(
    "POST",
    "/api/projects/:projectId/deployments",
  ),
} as const;
