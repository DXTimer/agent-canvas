import { defineRoute } from "./api-routes";
import type {
  WorkItem,
  WorkDecisions,
  WorkPage,
  WorkQuery,
  WorkInspectQuery,
  HostHumanActions,
} from "./work";
import type { FilesystemContextRecord } from "./projects";

export const WORK_INSPECTION_ROUTES = {
  humanActions: defineRoute<void, void, void, HostHumanActions>(
    "GET",
    "/api/work/inspection/human-actions",
  ),
  workDecisions: defineRoute<{ id: string }, Omit<WorkInspectQuery, "id">, void, WorkDecisions>(
    "GET",
    "/api/work/inspection/work/:id/decisions",
  ),
  inspectContext: defineRoute<{ contextId: string }, void, void, FilesystemContextRecord>(
    "GET",
    "/api/work/inspection/contexts/:contextId",
  ),
  listWork: defineRoute<void, WorkQuery, void, WorkPage>("GET", "/api/work/inspection/work"),
  inspectWork: defineRoute<{ id: string }, Omit<WorkInspectQuery, "id">, void, WorkItem>(
    "GET",
    "/api/work/inspection/work/:id",
  ),
};
