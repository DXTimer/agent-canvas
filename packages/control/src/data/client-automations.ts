import { AUTOMATION_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "./client-request";
import type { AutomationDefinition, AutomationInput } from "@agent-canvas/shared";

export const automationClient = {
  list: () => routeRequest(AUTOMATION_ROUTES.list),
  create: (hostId: string, input: AutomationInput) => routeRequest(AUTOMATION_ROUTES.create, { query: { hostId }, body: input }),
  edit: (definition: AutomationDefinition, input: AutomationInput) => routeRequest(AUTOMATION_ROUTES.edit, { params: { id: definition.id }, query: { hostId: definition.hostId }, body: { ...input, expectedRevision: definition.revision } }),
  history: (definition: Pick<AutomationDefinition, "id" | "hostId">) => routeRequest(AUTOMATION_ROUTES.history, { params: { id: definition.id }, query: { hostId: definition.hostId } }),
  action: (definition: AutomationDefinition, action: "pause" | "resume" | "complete" | "run" | "remove") => routeRequest(AUTOMATION_ROUTES[action], { params: { id: definition.id }, query: { hostId: definition.hostId } }),
};
