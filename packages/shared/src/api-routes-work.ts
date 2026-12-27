/**
 * Route table for the `work` (context-enabled work) subsystem (Issue #9 item
 * 5(a) rollout). Covers every endpoint `daemon/src/work/http-routes.ts`
 * handles today — work templates, runs, dependency health, and the
 * runId/operation-suffixed run mutations (rerun/reproduce/continue/outputs/
 * status).
 *
 * `startWorkRun`, `rerunWorkRun`, `reproduceWorkRun`, and `continueWorkRun`
 * carry `unknown` response types: the daemon returns an ad hoc
 * `{ run, session, continuation? }` launch shape that is not a named shared
 * type. The standalone Work screen is retired; this API remains available to
 * agent tools, existing clients, and stored-run inspection.
 */

import { defineRoute } from "./api-routes";
import type {
  ContextWorkDependencyHealthRecord,
  ContextWorkOutputRecord,
  ContextWorkRunRecord,
  ContextWorkTemplateRecord,
  ContinueContextWorkRunRequest,
  CreateContextWorkOutputRequest,
  CreateContextWorkTemplateRequest,
  PromoteContextWorkOutputRequest,
  StartContextWorkRunRequest,
} from "./context-enabled-work";

export const WORK_ROUTES = {
  listWorkTemplates: defineRoute<void, void, void, ContextWorkTemplateRecord[]>(
    "GET",
    "/api/work/templates",
  ),
  createWorkTemplate: defineRoute<
    void,
    void,
    CreateContextWorkTemplateRequest,
    ContextWorkTemplateRecord
  >("POST", "/api/work/templates"),
  listWorkRuns: defineRoute<void, void, void, ContextWorkRunRecord[]>("GET", "/api/work/runs"),
  listWorkDependencyHealth: defineRoute<void, void, void, ContextWorkDependencyHealthRecord[]>(
    "GET",
    "/api/work/dependency-health",
  ),
  startWorkRun: defineRoute<void, void, StartContextWorkRunRequest, unknown>(
    "POST",
    "/api/work/runs",
  ),
  getWorkRun: defineRoute<{ runId: string }, void, void, ContextWorkRunRecord>(
    "GET",
    "/api/work/runs/:runId",
  ),
  getWorkRunDependencyHealth: defineRoute<
    { runId: string },
    void,
    void,
    ContextWorkDependencyHealthRecord
  >("GET", "/api/work/runs/:runId/dependency-health"),
  promoteWorkOutput: defineRoute<
    { runId: string; outputId: string },
    void,
    PromoteContextWorkOutputRequest,
    ContextWorkOutputRecord
  >("POST", "/api/work/runs/:runId/outputs/:outputId/promote"),
  rerunWorkRun: defineRoute<{ runId: string }, void, StartContextWorkRunRequest, unknown>(
    "POST",
    "/api/work/runs/:runId/rerun",
  ),
  reproduceWorkRun: defineRoute<{ runId: string }, void, void, unknown>(
    "POST",
    "/api/work/runs/:runId/reproduce",
  ),
  continueWorkRun: defineRoute<{ runId: string }, void, ContinueContextWorkRunRequest, unknown>(
    "POST",
    "/api/work/runs/:runId/continue",
  ),
  listWorkRunOutputs: defineRoute<{ runId: string }, void, void, ContextWorkOutputRecord[]>(
    "GET",
    "/api/work/runs/:runId/outputs",
  ),
  recordWorkRunOutput: defineRoute<
    { runId: string },
    void,
    CreateContextWorkOutputRequest,
    ContextWorkOutputRecord
  >("POST", "/api/work/runs/:runId/outputs"),
  setWorkRunStatus: defineRoute<
    { runId: string },
    void,
    { status: "completed" | "cancelled" | "archived" },
    ContextWorkRunRecord
  >("POST", "/api/work/runs/:runId/status"),
} as const;
