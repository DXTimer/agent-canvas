import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostRecord } from "@agent-canvas/shared";
import { httpError, readBoundedRawBody, sendJson } from "../http";
import type { ClaudeSubscriptionsService } from "./service";

/** Called behind the shared signed-request / loopback CSRF boundary. */
export function createClaudeSubscriptionsHttp(options: {
  hostId: string;
  service: ClaudeSubscriptionsService;
  findHost: (id: string) => HostRecord | undefined;
  assertWritable: () => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchRemote: (host: HostRecord, path: string, init: RequestInit) => Promise<Response>;
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    if (url.pathname !== "/api/claude-subscriptions") return false;
    if (request.method !== "GET" && request.method !== "POST")
      throw httpError(405, "Unsupported subscription operation.");
    response.setHeader("cache-control", "no-store");
    const hostId = url.searchParams.get("hostId");
    if (hostId && hostId !== options.hostId) {
      const host = options.findHost(hostId);
      if (!host) throw httpError(404, "Host not found.");
      if (
        !host.capabilities.some((c) => c.id === "provider.claude-subscriptions.v1" && c.available)
      )
        throw httpError(409, "Update this host's daemon to manage Claude subscriptions.");
      if (request.method === "POST")
        options.assertHostWritable(host, "Claude subscription management");
      const remote = await options.fetchRemote(host, "/api/claude-subscriptions", {
        method: request.method,
        headers: { "content-type": "application/json" },
        body:
          request.method === "POST"
            ? new Uint8Array(await readBoundedRawBody(request, 4096))
            : undefined,
      });
      response.statusCode = remote.status;
      response.setHeader("content-type", "application/json");
      response.end(Buffer.from(await remote.arrayBuffer()));
      return true;
    }
    if (request.method === "GET") {
      sendJson(response, await options.service.state());
      return true;
    }
    options.assertWritable();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readBoundedRawBody(request, 4096)).toString("utf8"));
    } catch {
      throw httpError(400, "Invalid subscription request.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw httpError(400, "Invalid subscription request.");
    const fields: Record<string, string[]> = {
      refresh: ["action"],
      capture: ["action", "source"],
      switch: ["action", "accountId"],
      remove: ["action", "accountId"],
      account: ["action", "accountId", "enabled"],
      configure: ["action", "automatic", "threshold"],
    };
    if (
      typeof body.action !== "string" ||
      !Object.hasOwn(fields, body.action) ||
      Object.keys(body).some((k) => !fields[body.action as string]!.includes(k))
    )
      throw httpError(400, "Invalid subscription operation.");
    if (
      ["switch", "remove", "account"].includes(body.action) &&
      (typeof body.accountId !== "string" || !/^[a-f0-9]{32}$/.test(body.accountId))
    )
      throw httpError(400, "Invalid subscription account ID.");
    try {
      let state;
      switch (body.action) {
        case "refresh":
          state = await options.service.refresh();
          break;
        case "capture":
          if (body.source !== "native" && body.source !== "ssh")
            throw httpError(400, "Choose a native or SSH login.");
          state = await options.service.capture(body.source);
          break;
        case "switch":
          state = await options.service.switchAccount(body.accountId as string);
          break;
        case "remove":
          state = await options.service.remove(body.accountId as string);
          break;
        case "account":
          if (typeof body.enabled !== "boolean")
            throw httpError(400, "Choose whether to include this account.");
          state = await options.service.setEnabled(body.accountId as string, body.enabled);
          break;
        case "configure":
          if (typeof body.automatic !== "boolean" || typeof body.threshold !== "number")
            throw httpError(400, "Invalid switching settings.");
          state = await options.service.configure(body.automatic, body.threshold);
          break;
      }
      sendJson(response, state);
    } catch (error) {
      if (error instanceof Error && "status" in error) throw error;
      throw httpError(
        409,
        error instanceof Error ? error.message : "Subscription operation failed.",
      );
    }
    return true;
  };
}
