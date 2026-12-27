import { apiPath } from "@agent-canvas/shared/api-routes";
import {
  claudeProfileFailureSchema,
  providerContinuationFailureSchema,
  type ProviderContinuationFailure,
  type ClaudeProfileFailure,
} from "@agent-canvas/shared";
import type { ApiRoute, ParamsOf, QueryOf, RequestOf, ResponseOf } from "@agent-canvas/shared/api-routes";
import { sessionReadUrl } from "./session-read-url";
import { browserSession, clearBrowserMemberCache } from "../deployment/browser-access";

/**
 * A daemon failure. `status` carries the HTTP status so a caller can tell a
 * resource that disappeared (404) from a refused mutation (403) from a fault,
 * without re-requesting the path and racing the state it is trying to describe.
 * The message is unchanged: the daemon's own error envelope where present.
 */
export type JsonRequestError = Error & {
  status: number;
  failure?: ClaudeProfileFailure;
  continuationFailure?: ProviderContinuationFailure;
};

export function jsonRequestStatus(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error
    ? Number((error as { status: unknown }).status)
    : undefined;
}

export async function jsonRequest<TResponse>(
  path: string,
  init?: RequestInit,
): Promise<TResponse> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init?.headers,
      ...(browserSession()?.authenticated && !["GET", "HEAD"].includes(init?.method ?? "GET")
        ? { "x-agent-canvas-csrf": browserSession()!.csrfToken! } : {}),
    },
  });
  if (!response.ok) {
    if (response.status === 401 && browserSession()?.browser) {
      clearBrowserMemberCache(); window.location.assign("/");
    }
    const detail = await response.text();
    let safeMessage = "";
    let profileFailure: ClaudeProfileFailure | undefined;
    let continuationFailure: ProviderContinuationFailure | undefined;
    try {
      const parsed = JSON.parse(detail) as { error?: unknown; failure?: unknown };
      if (typeof parsed.error === "string") safeMessage = parsed.error;
      const typed = claudeProfileFailureSchema.safeParse(parsed.failure);
      if (typed.success) profileFailure = typed.data;
      const continuation = providerContinuationFailureSchema.safeParse(parsed.failure);
      if (continuation.success) continuationFailure = continuation.data;
    } catch {
      // Non-JSON responses retain their bounded status/detail fallback below.
    }
    const failure = new Error(
      safeMessage || `${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
    ) as JsonRequestError;
    failure.status = response.status;
    if (profileFailure) failure.failure = profileFailure;
    if (continuationFailure) failure.continuationFailure = continuationFailure;
    throw failure;
  }
  return (await response.json()) as TResponse;
}

/**
 * Table-driven counterpart to `jsonRequest`: builds the path from an
 * `ApiRoute` (via `apiPath`) instead of a hand-written template literal, and
 * infers the response type from the route instead of a call-site `<T>`. The
 * one remaining cast (`jsonRequest`'s `as TResponse`) stays exactly where it
 * already was — this only moves the URL-building cast (`apiPath`'s internal
 * `params`/`query` handling) to sit next to it, bound to the route table.
 *
 * `params`/`query`/`body` are typed off the route itself (`ParamsOf`/
 * `QueryOf`/`RequestOf`), so a route whose path template, query shape, or
 * request body changes fails to compile at every call site instead of at
 * runtime.
 */
export async function routeRequest<R extends ApiRoute<unknown, unknown, unknown, unknown>>(
  route: R,
  options: {
    params?: ParamsOf<R>;
    query?: QueryOf<R>;
    body?: RequestOf<R>;
    init?: RequestInit;
    sessionRead?: boolean;
  } = {},
): Promise<ResponseOf<R>> {
  const path = apiPath(
    route as ApiRoute<ParamsOf<R>, QueryOf<R>, unknown, unknown>,
    options.params as ParamsOf<R>,
    options.query,
  );
  return jsonRequest<ResponseOf<R>>(options.sessionRead ? sessionReadUrl(path) : path, {
    ...options.init,
    method: route.method,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}
