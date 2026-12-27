import { PROJECT_ENVIRONMENT_ROUTES as routes, apiPath, type ApiRoute, type ParamsOf, type RequestOf, type ResponseOf } from "@agent-canvas/shared/api-routes";
import type { ProjectEnvironments, EnvironmentSelection, EnvironmentMutationInput } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";
import { protectedControlRequest } from "./client-integrations";
const mutation = <R extends ApiRoute<unknown, unknown, unknown, unknown>>(route: R, params: ParamsOf<R>, body: RequestOf<R>) => protectedControlRequest<ResponseOf<R>>(apiPath(route, params), { method: route.method, body: JSON.stringify(body) });
export const projectEnvironmentApi = {
  enable: (checkoutId: string, revision: string) => mutation(routes.enable, { checkoutId }, { revision }),
  list: (projectId: string) => routeRequest(routes.list, { query: { projectId } }),
  document: (checkoutId: string) => routeRequest(routes.document, { params: { checkoutId } }),
  save: (checkoutId: string, revision: string | null, specification: ProjectEnvironments) => mutation(routes.save, { checkoutId }, { revision, specification }),
  inspect: (checkoutId: string, selection: EnvironmentSelection, fresh = false) => mutation(fresh ? routes.refresh : routes.inspect, { checkoutId }, selection),
  render: (checkoutId: string, selection: EnvironmentSelection & { adopt?: boolean }) => mutation(routes.render, { checkoutId }, selection),
  reveal: (checkoutId: string, selection: EnvironmentSelection & { target: string; key: string }) => mutation(routes.reveal, { checkoutId }, selection),
  propose: (checkoutId: string, input: EnvironmentMutationInput) => mutation(routes.propose, { checkoutId }, input),
  review: (requestId: string) => routeRequest(routes.review, { params: { requestId } }),
};
