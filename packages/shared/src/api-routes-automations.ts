import { defineRoute } from "./api-routes";
import type {
  AutomationDefinition,
  AutomationInput,
  AutomationRun,
  AutomationRunsResponse,
  AutomationsResponse,
} from "./automations";

type Host = { hostId?: string };
export const AUTOMATION_ROUTES = {
  list: defineRoute<void, Host, void, AutomationsResponse>("GET", "/api/automations"),
  create: defineRoute<void, Host, AutomationInput, { automation: AutomationDefinition }>(
    "POST",
    "/api/automations",
  ),
  get: defineRoute<{ id: string }, Host, void, { automation: AutomationDefinition }>(
    "GET",
    "/api/automations/:id",
  ),
  edit: defineRoute<
    { id: string },
    Host,
    AutomationInput & { expectedRevision?: number },
    { automation: AutomationDefinition }
  >("PUT", "/api/automations/:id"),
  remove: defineRoute<{ id: string }, Host, void, { automation: AutomationDefinition }>(
    "DELETE",
    "/api/automations/:id",
  ),
  history: defineRoute<{ id: string }, Host, void, AutomationRunsResponse>(
    "GET",
    "/api/automations/:id/runs",
  ),
  pause: defineRoute<{ id: string }, Host, void, { automation: AutomationDefinition }>(
    "POST",
    "/api/automations/:id/pause",
  ),
  resume: defineRoute<{ id: string }, Host, void, { automation: AutomationDefinition }>(
    "POST",
    "/api/automations/:id/resume",
  ),
  complete: defineRoute<{ id: string }, Host, void, { automation: AutomationDefinition }>(
    "POST",
    "/api/automations/:id/complete",
  ),
  run: defineRoute<{ id: string }, Host, void, { run: AutomationRun }>(
    "POST",
    "/api/automations/:id/run",
  ),
};
