import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiRoute, HttpMethod } from "@agent-canvas/shared/api-routes";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { WORK_ROUTES } from "@agent-canvas/shared/api-routes";
import { readRouteJson, sendJson } from "../http";
import type { createContextWorkActions } from "./actions";

const KNOWN_RUN_OPERATION_ROUTES: ApiRoute<unknown, unknown, unknown, unknown>[] = [
  WORK_ROUTES.rerunWorkRun,
  WORK_ROUTES.reproduceWorkRun,
  WORK_ROUTES.continueWorkRun,
  WORK_ROUTES.listWorkRunOutputs,
  WORK_ROUTES.recordWorkRunOutput,
  WORK_ROUTES.setWorkRunStatus,
];

/**
 * Path-shape-only test: does `pathname` match one of the runId/operation
 * routes above, for *some* method — regardless of which method the caller
 * actually used? Reuses `matchApiRoute`'s own segment comparison (by
 * substituting the actual request method into a copy of the route so its
 * built-in method check is a tautology) instead of hand-rolling a second
 * shape matcher, so this stays in lockstep with the table above. This is the
 * mechanical replacement for the old
 * `/^\/api\/work\/runs\/([^/]+)\/(rerun|reproduce|continue|outputs|status)$/`
 * regex: it draws the same 404-vs-405 line (unknown operation segment -> 404;
 * known operation segment, wrong method -> 405) without re-enumerating the
 * literal operation words by hand.
 */
function matchesKnownRunOperationShape(method: string, pathname: string): boolean {
  return KNOWN_RUN_OPERATION_ROUTES.some((route) =>
    matchApiRoute({ ...route, method: method as HttpMethod }, method, pathname),
  );
}

/** Called after the daemon HTTP server authenticates the request. */
export async function handleContextWorkHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ReturnType<typeof createContextWorkActions>;
}) {
  if (!url.pathname.startsWith("/api/work")) return false;
  const method = request.method ?? "";

  if (matchApiRoute(WORK_ROUTES.listWorkTemplates, method, url.pathname)) {
    sendJson(response, actions.listTemplates());
    return true;
  }
  if (matchApiRoute(WORK_ROUTES.createWorkTemplate, method, url.pathname)) {
    sendJson(
      response,
      actions.createTemplate(await readRouteJson(WORK_ROUTES.createWorkTemplate, request)),
      201,
    );
    return true;
  }
  if (matchApiRoute(WORK_ROUTES.listWorkRuns, method, url.pathname)) {
    sendJson(response, actions.listRuns());
    return true;
  }
  if (matchApiRoute(WORK_ROUTES.listWorkDependencyHealth, method, url.pathname)) {
    sendJson(response, actions.listDependencyHealth());
    return true;
  }
  if (matchApiRoute(WORK_ROUTES.startWorkRun, method, url.pathname)) {
    sendJson(
      response,
      await actions.start(await readRouteJson(WORK_ROUTES.startWorkRun, request)),
      201,
    );
    return true;
  }

  const runParams = matchApiRoute(WORK_ROUTES.getWorkRun, method, url.pathname);
  if (runParams) {
    const run = actions.getRun(decodeURIComponent(runParams.runId));
    sendJson(response, run ?? { error: "Not found" }, run ? 200 : 404);
    return true;
  }
  const healthParams = matchApiRoute(WORK_ROUTES.getWorkRunDependencyHealth, method, url.pathname);
  if (healthParams) {
    sendJson(response, actions.getDependencyHealth(decodeURIComponent(healthParams.runId)));
    return true;
  }
  const promoteParams = matchApiRoute(WORK_ROUTES.promoteWorkOutput, method, url.pathname);
  if (promoteParams) {
    sendJson(
      response,
      await actions.promoteOutput(
        decodeURIComponent(promoteParams.runId),
        decodeURIComponent(promoteParams.outputId),
        await readRouteJson(WORK_ROUTES.promoteWorkOutput, request),
      ),
      201,
    );
    return true;
  }

  if (!matchesKnownRunOperationShape(method, url.pathname)) {
    sendJson(response, { error: "Not found" }, 404);
    return true;
  }

  const rerunParams = matchApiRoute(WORK_ROUTES.rerunWorkRun, method, url.pathname);
  if (rerunParams) {
    sendJson(
      response,
      await actions.rerun(
        decodeURIComponent(rerunParams.runId),
        await readRouteJson(WORK_ROUTES.rerunWorkRun, request),
      ),
      201,
    );
    return true;
  }
  const reproduceParams = matchApiRoute(WORK_ROUTES.reproduceWorkRun, method, url.pathname);
  if (reproduceParams) {
    sendJson(response, await actions.reproduce(decodeURIComponent(reproduceParams.runId)), 201);
    return true;
  }
  const continueParams = matchApiRoute(WORK_ROUTES.continueWorkRun, method, url.pathname);
  if (continueParams) {
    const body = await readRouteJson(WORK_ROUTES.continueWorkRun, request);
    sendJson(
      response,
      await actions.continueRun(decodeURIComponent(continueParams.runId), body),
      201,
    );
    return true;
  }
  const listOutputsParams = matchApiRoute(WORK_ROUTES.listWorkRunOutputs, method, url.pathname);
  if (listOutputsParams) {
    sendJson(response, actions.listOutputs(decodeURIComponent(listOutputsParams.runId)));
    return true;
  }
  const recordOutputParams = matchApiRoute(WORK_ROUTES.recordWorkRunOutput, method, url.pathname);
  if (recordOutputParams) {
    sendJson(
      response,
      actions.recordOutput(
        decodeURIComponent(recordOutputParams.runId),
        await readRouteJson(WORK_ROUTES.recordWorkRunOutput, request),
      ),
      201,
    );
    return true;
  }
  const setStatusParams = matchApiRoute(WORK_ROUTES.setWorkRunStatus, method, url.pathname);
  if (setStatusParams) {
    const body = await readRouteJson(WORK_ROUTES.setWorkRunStatus, request);
    sendJson(
      response,
      await actions.setStatus(decodeURIComponent(setStatusParams.runId), body.status),
    );
    return true;
  }

  sendJson(response, { error: "Method not allowed" }, 405);
  return true;
}
