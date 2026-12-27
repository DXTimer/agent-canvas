import { controlDaemonOrigin } from "./control-daemon-origin";
import type { WorkItem, WorkPage, WorkQuery, WorkDecisions, HostHumanActions, FilesystemContextRecord } from "@agent-canvas/shared";
import { apiPath, WORK_INSPECTION_ROUTES } from "@agent-canvas/shared/api-routes";
import { jsonRequest } from "./client-request";
export function loadHostHumanActions(signal?: AbortSignal) {
  return jsonRequest<HostHumanActions>(
    controlDaemonOrigin() + apiPath(WORK_INSPECTION_ROUTES.humanActions, undefined),
    { signal, cache: "no-store" },
  );
}

export function loadWorkContext(contextId: string, signal: AbortSignal) {
  return jsonRequest<FilesystemContextRecord>(
    controlDaemonOrigin() + apiPath(WORK_INSPECTION_ROUTES.inspectContext, { contextId }),
    { signal, cache: "no-store" },
  );
}

export function loadWork(query: WorkQuery, signal: AbortSignal) {
  return jsonRequest<WorkPage>(
    controlDaemonOrigin() + apiPath(WORK_INSPECTION_ROUTES.listWork, undefined, query),
    { signal, cache: "no-store" },
  );
}
export function inspectWork(id: string, signal: AbortSignal) {
  return jsonRequest<WorkItem>(
    controlDaemonOrigin() + apiPath(WORK_INSPECTION_ROUTES.inspectWork, { id }),
    { signal, cache: "no-store" },
  );
}

export function loadWorkDecisions(id: string, signal: AbortSignal) {
  return jsonRequest<WorkDecisions>(
    controlDaemonOrigin() + apiPath(WORK_INSPECTION_ROUTES.workDecisions, { id }),
    { signal, cache: "no-store" },
  );
}
