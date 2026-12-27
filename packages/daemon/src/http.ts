import type { IncomingMessage, ServerResponse } from "node:http";
import type { SseDelta } from "@agent-canvas/shared";
import type { ApiRoute, RequestOf } from "@agent-canvas/shared/api-routes";
import { sessionReadJsonReplacer } from "./sessions/read-serialization";

const requestBodyCache = new WeakMap<IncomingMessage, string>();
const requestRawBodyCache = new WeakMap<IncomingMessage, Buffer>();
const responsePolicies = new WeakMap<ServerResponse, (body: unknown, stream: boolean) => unknown>();
const sessionReadResponses = new WeakSet<ServerResponse>();
/** Browser status reads do not need durable resolved observation receipts. */
export function useSessionReadProjection(response: ServerResponse) {
  sessionReadResponses.add(response);
}
export function setResponsePolicy(
  response: ServerResponse,
  policy: (body: unknown, stream: boolean) => unknown,
) {
  responsePolicies.set(response, policy);
}
/** Only middleware after authentication may replace a validated JSON request. */
export function replaceRequestJson(request: IncomingMessage, body: unknown) {
  requestRawBodyCache.delete(request);
  requestBodyCache.set(request, JSON.stringify(body));
}
export const REQUEST_BODY_LIMIT_BYTES = 64 * 1024 * 1024;

export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

export async function readBody(
  request: IncomingMessage,
  limitBytes = REQUEST_BODY_LIMIT_BYTES,
): Promise<string> {
  const rawCached = requestRawBodyCache.get(request);
  if (rawCached !== undefined) {
    if (rawCached.byteLength > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    return rawCached.toString("utf8");
  }
  const cached = requestBodyCache.get(request);
  if (cached !== undefined) {
    if (Buffer.byteLength(cached) > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    return cached;
  }
  const declaredLength = Number(request.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
    throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    chunks.push(buffer);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  requestBodyCache.set(request, body);
  return body;
}

/**
 * Read a body under a hard memory bound, draining anything past the bound
 * instead of abandoning the upload mid-flight.
 *
 * `readBody` throws the moment a stream crosses its limit, which is correct for
 * memory but means the handler answers while the client is still sending. Some
 * runtimes cannot serialize a real status in that race and put a bare `200` on
 * the wire, so the caller's 413 becomes unobservable. Draining costs bandwidth
 * we were already receiving and keeps memory bounded at `limitBytes`, and the
 * refusal is raised once the request has finished, where it can be reported.
 *
 * An oversized DECLARED content-length is still refused up front — there is no
 * reason to accept bytes a caller has already announced are too many.
 *
 * Under-limit bodies are cached exactly as `readBody` would cache them, so a
 * later reader (signed-request verification) canonicalizes the same bytes.
 */
export async function readBoundedBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<string> {
  const rawCached = requestRawBodyCache.get(request);
  if (rawCached !== undefined) {
    if (rawCached.byteLength > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    return rawCached.toString("utf8");
  }
  const cached = requestBodyCache.get(request);
  if (cached !== undefined) {
    if (Buffer.byteLength(cached) > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    return cached;
  }
  const declaredLength = Number(request.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
    throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > limitBytes) {
      // Past the bound: keep draining so the request completes, but never
      // retain the bytes.
      exceeded = true;
      continue;
    }
    chunks.push(buffer);
  }
  if (exceeded) throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
  const body = Buffer.concat(chunks).toString("utf8");
  requestBodyCache.set(request, body);
  return body;
}

/**
 * Exact-byte counterpart to `readBoundedBody` for provider signatures.
 *
 * This must be the first body reader at an external webhook boundary: decoding
 * untrusted bytes to a string and encoding them again can change invalid UTF-8,
 * which would make the HMAC cover different bytes from those GitHub sent.
 */
export async function readBoundedRawBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<Buffer> {
  const cached = requestRawBodyCache.get(request);
  if (cached !== undefined) {
    if (cached.byteLength > limitBytes) {
      throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
    }
    return cached;
  }
  if (requestBodyCache.has(request)) {
    throw httpError(500, "Exact request bytes are unavailable after text decoding.");
  }
  const declaredLength = Number(request.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
    throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > limitBytes) {
      exceeded = true;
      continue;
    }
    chunks.push(buffer);
  }
  if (exceeded) throw httpError(413, `Request body exceeds ${limitBytes} bytes.`);
  const body = Buffer.concat(chunks);
  requestRawBodyCache.set(request, body);
  return body;
}

export async function readJson<T>(request: IncomingMessage, limitBytes?: number): Promise<T> {
  return JSON.parse(await readBody(request, limitBytes)) as T;
}

/**
 * A validator this module accepts: exactly zod's `.parse` surface, duck-typed
 * so `http.ts` never has to import zod itself. Throws on an invalid value —
 * `readValidatedJson` below turns that throw into the repo's `{status: 400}`
 * httpError shape rather than letting it surface as an uncaught 500.
 */
export type BodyValidator<T> = { parse(value: unknown): T };

const MAX_VALIDATION_ERROR_MESSAGE_LENGTH = 500;

/**
 * Parse-don't-cast counterpart to `readJson` for trust-boundary routes (issue
 * #9 item 5(b)): the body is JSON-parsed exactly like `readJson`, then run
 * through `schema.parse` before the handler ever sees it, so a malformed or
 * hostile payload from a paired remote daemon, an MCP client, or the
 * human-control browser handoff cannot reach domain logic under a cast the
 * type system merely asserts is safe.
 *
 * Same-origin UI routes are explicitly out of scope for this helper — they
 * keep `readJson<T>` casts, per the issue's decision to scope validation to
 * non-local callers only.
 */
export async function readValidatedJson<T>(
  request: IncomingMessage,
  schema: BodyValidator<T>,
  limitBytes?: number,
): Promise<T> {
  const body = await readBody(request, limitBytes);
  let parsed: unknown;
  try {
    parsed = body.trim().length ? JSON.parse(body) : undefined;
  } catch {
    throw httpError(400, "Request body must be valid JSON.");
  }
  try {
    return schema.parse(parsed);
  } catch (error) {
    throw httpError(400, validationErrorMessage(error));
  }
}

function validationErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const bounded = message.slice(0, MAX_VALIDATION_ERROR_MESSAGE_LENGTH);
  return `Request body failed validation: ${bounded}`;
}

/**
 * Table-driven counterpart to `readJson`: the request body type is derived
 * from the route (`RequestOf<R>`) instead of a call-site `<T>`, so a route's
 * `TRequest` and the handler that reads its body can never drift apart. The
 * `as T` cast this replaces still exists — it moves into `readJson`, which
 * this wraps — this only binds it to the route table (item 5(a); becomes
 * `schema.parse` under item 5(b), scoped separately).
 */
export async function readRouteJson<R extends ApiRoute<unknown, unknown, unknown, unknown>>(
  _route: R,
  request: IncomingMessage,
  limitBytes?: number,
): Promise<RequestOf<R>> {
  return readJson<RequestOf<R>>(request, limitBytes);
}

export function forgetRequestBody(request: IncomingMessage) {
  requestBodyCache.delete(request);
  requestRawBodyCache.delete(request);
}

export function sendJson(
  response: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  const policy = responsePolicies.get(response);
  if (policy) body = policy(body, false);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers":
      "content-type,content-range,x-agent-canvas-upload-capability,x-agent-canvas-actor-id,x-agent-canvas-host-id,x-agent-canvas-timestamp,x-agent-canvas-nonce,x-agent-canvas-signature",
    ...headers,
  });
  response.end(
    JSON.stringify(
      body,
      sessionReadResponses.has(response) ? sessionReadJsonReplacer : undefined,
      2,
    ),
  );
}

export function sendText(response: ServerResponse, body: string, status = 200) {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers":
      "content-type,x-agent-canvas-host-id,x-agent-canvas-timestamp,x-agent-canvas-nonce,x-agent-canvas-signature",
  });
  response.end(body);
}

export function sendHtml(response: ServerResponse, body: string, status = 200) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

export function sendNotFound(response: ServerResponse) {
  sendJson(response, { error: "Not found" }, 404);
}

export function writeSse(response: ServerResponse, delta: SseDelta) {
  const policy = responsePolicies.get(response);
  if (policy) {
    const filtered = policy(delta, true);
    if (filtered === undefined) return;
    delta = filtered as SseDelta;
  }
  response.write(
    `data: ${JSON.stringify(delta, sessionReadResponses.has(response) ? sessionReadJsonReplacer : undefined)}\n\n`,
  );
}

// Exhaustive over `SseDelta["kind"]` by construction: the `Record<...,
// true>` below fails to compile the moment the union gains or loses a kind,
// so this can't silently drift from `SseDelta` again the way it did before
// (missing "session_relocation" and "pull_request" — issue #9 section 0).
const SSE_DELTA_KINDS: Record<SseDelta["kind"], true> = {
  deployment_access_changed: true,
  hello: true,
  work_updated: true,
  event: true,
  runtime_event: true,
  session_activity: true,
  usage: true,
  session_status: true,
  session_launch: true,
  session_relocation: true,
  workspace_cleanup: true,
  session_deleted: true,
  host_status: true,
  attention: true,
  pull_request: true,
  canvas: true,
  preview: true,
  resync: true,
};

export function isSseDelta(value: unknown): value is SseDelta {
  if (!value || typeof value !== "object" || !("kind" in value)) return false;
  return Object.hasOwn(SSE_DELTA_KINDS, String((value as { kind: unknown }).kind));
}
