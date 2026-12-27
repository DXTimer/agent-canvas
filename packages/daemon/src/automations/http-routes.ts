import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson, sendJson, httpError } from "../http";
import type { AutomationService } from "./service";
import type { AutomationsResponse } from "@agent-canvas/shared";

export type AutomationHttpOptions = {
  service: AutomationService;
  hostId: string;
  assertWritable: () => void;
  hosts: () => string[];
  relay: (hostId: string, method: string, path: string, body?: unknown) => Promise<unknown>;
};
/** Runs inside the daemon's existing origin and signed-host authentication. */
export async function handleAutomationHttpRoute({
  request,
  response,
  url,
  options,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  options: AutomationHttpOptions;
}) {
  if (url.pathname !== "/api/automations" && !url.pathname.startsWith("/api/automations/"))
    return false;
  if (request.headers.authorization)
    throw httpError(403, "Use the scoped automation tools with agent credentials.");
  const method = request.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean);
  const body =
    method === "PUT" || (method === "POST" && parts.length === 2)
      ? await readJson<Record<string, unknown>>(request, 256_000)
      : undefined;
  const hostId = url.searchParams.get("hostId");
  if (hostId && hostId !== options.hostId) {
    sendJson(response, await options.relay(hostId, method, url.pathname, body));
    return true;
  }
  if (method !== "GET") options.assertWritable();
  const id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
  const operation = parts[3];
  if (!id && method === "GET") {
    const payload: AutomationsResponse = { automations: options.service.list() };
    if (!hostId) {
      const remoteIds = options.hosts().filter((id) => id !== options.hostId);
      const remotes = await Promise.allSettled(
        remoteIds.map(async (id) => ({
          id,
          response: (await options.relay(
            id,
            "GET",
            `/api/automations?hostId=${encodeURIComponent(id)}`,
          )) as AutomationsResponse,
        })),
      );
      remotes.forEach((result, index) => {
        if (result.status === "fulfilled")
          payload.automations.push(...result.value.response.automations);
        else
          (payload.failures ??= []).push({
            hostId: remoteIds[index]!,
            error: String(result.reason),
          });
      });
    }
    sendJson(response, payload);
    return true;
  }
  if (!id && method === "POST") {
    sendJson(response, { automation: await options.service.create(body) }, 201);
    return true;
  }
  if (id && parts.length === 3) {
    if (method === "GET") sendJson(response, { automation: options.service.get(id) });
    else if (method === "DELETE")
      sendJson(response, { automation: await options.service.delete(id) });
    else if (method === "PUT") {
      const { expectedRevision, ...input } = body ?? {};
      if (expectedRevision !== undefined && typeof expectedRevision !== "number")
        throw httpError(400, "Invalid automation revision.");
      sendJson(response, { automation: await options.service.edit(id, input, expectedRevision) });
    } else throw httpError(405, "Method not allowed.");
    return true;
  }
  if (id && parts.length === 4) {
    if (method === "GET" && operation === "runs")
      sendJson(response, { runs: options.service.runs(id) });
    else if (method === "POST" && operation === "run")
      sendJson(response, { run: options.service.runNow(id) });
    else if (
      method === "POST" &&
      (operation === "pause" || operation === "resume" || operation === "complete")
    )
      sendJson(response, { automation: await options.service[operation](id) });
    else throw httpError(404, "Unknown automation operation.");
    return true;
  }
  throw httpError(404, "Unknown automation route.");
}
