/**
 * Shared HTTP route table (Issue #9 item 5(a)).
 *
 * A single source of truth for daemon HTTP path templates. `defineRoute`
 * binds a method + `:param` path template to phantom `TParams` / `TQuery` /
 * `TRequest` / `TResponse` type parameters (never populated at runtime — they
 * exist purely so TypeScript can derive the client call and the daemon
 * matcher from the exact same literal). `apiPath` (control) and
 * `matchApiRoute` (daemon) both walk the same `route.path` template, so a
 * path literal is only ever typed once and drift between client and daemon
 * becomes a compile error instead of a silent mismatch.
 *
 * This is the PILOT: only `sessions` and `usage` are wired through the table
 * so far (see `api-routes-sessions.ts` / `api-routes-usage.ts`). The rollout
 * to the remaining ~15 subsystems is a separate unit — see
 * docs/plans/issue-9-structural-refactor.md item 5(a) / U13.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export { CONVERSATION_ROUTES } from "./api-routes-conversation";
export { CODEX_RUNTIME_ROUTES } from "./api-routes-codex-runtime";

/**
 * TParams: path parameters, one per `:name` template segment.
 * TQuery: the query-string object `apiPath` encodes into `?...`. NOT parsed
 * out again by `matchApiRoute` — daemon route files keep reading
 * `url.searchParams` themselves exactly as before; only path segments are
 * table-driven in this pilot.
 * TRequest / TResponse: JSON body types (existing `@agent-canvas/shared`
 * types).
 */
export type ApiRoute<TParams, TQuery, TRequest, TResponse> = {
  method: HttpMethod;
  /** Template with :named segments, e.g. "/api/sessions/:sessionId/rename". */
  path: string;
  /** Phantom fields for type transport; never populated at runtime. */
  _types?: { params: TParams; query: TQuery; request: TRequest; response: TResponse };
};

export function defineRoute<TParams = void, TQuery = void, TRequest = void, TResponse = void>(
  method: HttpMethod,
  path: string,
): ApiRoute<TParams, TQuery, TRequest, TResponse> {
  return { method, path };
}

export type ParamsOf<R> =
  R extends ApiRoute<infer TParams, unknown, unknown, unknown> ? TParams : never;
export type QueryOf<R> =
  R extends ApiRoute<unknown, infer TQuery, unknown, unknown> ? TQuery : never;
export type RequestOf<R> =
  R extends ApiRoute<unknown, unknown, infer TRequest, unknown> ? TRequest : never;
export type ResponseOf<R> =
  R extends ApiRoute<unknown, unknown, unknown, infer TResponse> ? TResponse : never;

/**
 * Build a concrete URL: fills `:param` segments with `encodeURIComponent`
 * (byte-identical to every existing `` `/api/x/${encodeURIComponent(id)}` ``
 * call site) and appends a `URLSearchParams` built from `query`, omitting
 * only keys whose value is `undefined` — every other value (including `0`,
 * `false`, `""`) is encoded via `String(value)`. Callers that need a field
 * omitted conditionally (e.g. `refresh` only when true) pass `undefined` for
 * the whole `query` object, or omit the field from the object they build,
 * rather than relying on `apiPath` to drop falsy values.
 */
export function apiPath<TParams, TQuery>(
  route: ApiRoute<TParams, TQuery, unknown, unknown>,
  params: TParams,
  query?: TQuery,
): string {
  const filledPath = route.path
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) return segment;
      const key = segment.slice(1);
      const value = (params as Record<string, unknown> | undefined)?.[key];
      return encodeURIComponent(String(value));
    })
    .join("/");
  if (!query) return filledPath;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined) continue;
    search.set(key, String(value));
  }
  const queryString = search.toString();
  return queryString ? `${filledPath}?${queryString}` : filledPath;
}

/**
 * Match a pathname against the template for the given method. Returns the
 * RAW (still percent-encoded) path-parameter strings — mirroring the capture
 * groups of the regexes it replaces. Most existing daemon handlers call
 * `decodeURIComponent` on a captured id themselves; a few don't. Auto-
 * decoding here would silently change behavior for the latter, so callers
 * decode exactly as they did before matching moved into this table.
 *
 * Returns `null` when the method doesn't match, the segment count differs,
 * a static segment differs, or a `:param` segment lines up with an empty
 * path segment (parity with the `[^/]+` — one-or-more — regex groups it
 * replaces).
 */
export function matchApiRoute<TParams>(
  route: ApiRoute<TParams, unknown, unknown, unknown>,
  method: string,
  pathname: string,
): TParams | null {
  if (route.method !== method) return null;
  const templateSegments = route.path.split("/");
  const pathSegments = pathname.split("/");
  if (templateSegments.length !== pathSegments.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < templateSegments.length; index += 1) {
    const templateSegment = templateSegments[index];
    const pathSegment = pathSegments[index];
    if (templateSegment.startsWith(":")) {
      if (!pathSegment) return null;
      params[templateSegment.slice(1)] = pathSegment;
    } else if (templateSegment !== pathSegment) {
      return null;
    }
  }
  return params as TParams;
}

import { ATTENTION_ROUTES } from "./api-routes-attention";
import { CREDENTIAL_BACKEND_ROUTES, HUMAN_CONTROL_ROUTES } from "./api-routes-human-control";
import { BACKUP_ROUTES } from "./api-routes-backup";
import { CANVAS_ROUTES } from "./api-routes-canvas";
import { EVENTS_ROUTES } from "./api-routes-events";
import { EXTERNAL_DATA_ROUTES } from "./api-routes-external-data";
import { FILE_IMPORT_ROUTES } from "./api-routes-file-import";
import { HOST_ROUTES } from "./api-routes-hosts";
import { INTEGRATION_ROUTES } from "./api-routes-integrations";
import { LIBRARY_ROUTES } from "./api-routes-library";
import { PREVIEW_ROUTES } from "./api-routes-preview";
import { PROJECT_ROUTES } from "./api-routes-projects";
import { SECRETS_ROUTES } from "./api-routes-secrets";
import { SECRET_ACCESS_ROUTES } from "./api-routes-secret-access";
import { PROJECT_ENVIRONMENT_ROUTES } from "./api-routes-project-environments";
import { SOURCE_LIFECYCLE_ROUTES } from "./api-routes-source-lifecycle";
import { SYSTEM_ROUTES } from "./api-routes-system";
import { WORK_ROUTES } from "./api-routes-work";
import { WORKFLOW_ROUTES } from "./api-routes-workflow";
import { SESSION_ROUTES } from "./api-routes-sessions";
import { USAGE_ROUTES } from "./api-routes-usage";

export { ATTENTION_ROUTES } from "./api-routes-attention";
export { CREDENTIAL_BACKEND_ROUTES, HUMAN_CONTROL_ROUTES } from "./api-routes-human-control";
export { BACKUP_ROUTES } from "./api-routes-backup";
export { CANVAS_ROUTES } from "./api-routes-canvas";
export { EVENTS_ROUTES } from "./api-routes-events";
export { EXTERNAL_DATA_ROUTES } from "./api-routes-external-data";
export { FILE_IMPORT_ROUTES } from "./api-routes-file-import";
export { HOST_ROUTES } from "./api-routes-hosts";
export { INTEGRATION_ROUTES } from "./api-routes-integrations";
export { LIBRARY_ROUTES } from "./api-routes-library";
export { PREVIEW_ROUTES } from "./api-routes-preview";
export { PROJECT_ROUTES } from "./api-routes-projects";
export { SECRETS_ROUTES } from "./api-routes-secrets";
export { SECRET_ACCESS_ROUTES } from "./api-routes-secret-access";
export { PROJECT_ENVIRONMENT_ROUTES } from "./api-routes-project-environments";
export { SOURCE_LIFECYCLE_ROUTES } from "./api-routes-source-lifecycle";
export { SYSTEM_ROUTES } from "./api-routes-system";
export { WORK_ROUTES } from "./api-routes-work";
export { WORKFLOW_ROUTES } from "./api-routes-workflow";
export { SESSION_ROUTES } from "./api-routes-sessions";
export { USAGE_ROUTES } from "./api-routes-usage";
export { CODE_REVIEW_ROUTES, SOURCE_CONTROL_ROUTES } from "./api-routes-code-review";

export const API_ROUTES = {
  attention: ATTENTION_ROUTES,
  credentialBackends: CREDENTIAL_BACKEND_ROUTES,
  humanControl: HUMAN_CONTROL_ROUTES,
  backup: BACKUP_ROUTES,
  canvas: CANVAS_ROUTES,
  events: EVENTS_ROUTES,
  externalData: EXTERNAL_DATA_ROUTES,
  fileImport: FILE_IMPORT_ROUTES,
  hosts: HOST_ROUTES,
  integrations: INTEGRATION_ROUTES,
  library: LIBRARY_ROUTES,
  preview: PREVIEW_ROUTES,
  projects: PROJECT_ROUTES,
  secrets: SECRETS_ROUTES,
  secretAccess: SECRET_ACCESS_ROUTES,
  projectEnvironments: PROJECT_ENVIRONMENT_ROUTES,
  sourceLifecycle: SOURCE_LIFECYCLE_ROUTES,
  system: SYSTEM_ROUTES,
  work: WORK_ROUTES,
  workflow: WORKFLOW_ROUTES,
  sessions: SESSION_ROUTES,
  usage: USAGE_ROUTES,
} as const;

export { WORK_INSPECTION_ROUTES } from "./api-routes-work-inspection";
export { AUTOMATION_ROUTES } from "./api-routes-automations";
