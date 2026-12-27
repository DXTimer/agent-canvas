import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { HostRecord } from "@agent-canvas/shared";
import { CODEX_RUNTIME_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readBoundedRawBody, sendJson } from "../http";
import type { CodexRuntimeService } from "./service";

const actionSchema = z.union([
  z.object({ action: z.enum(["discover", "setup", "update", "check", "refresh"]) }).strict(),
  z.object({ action: z.literal("login"), deviceCode: z.boolean() }).strict(),
  z.object({ action: z.literal("cancel"), jobId: z.string().uuid() }).strict(),
  z
    .object({
      action: z.literal("configure"),
      selectedId: z
        .string()
        .regex(/^[a-f0-9]{24}$/)
        .nullable()
        .optional(),
      automaticUpdates: z.boolean().optional(),
      pinnedVersion: z
        .string()
        .regex(/^\d+\.\d+\.\d+$/)
        .nullable()
        .optional(),
    })
    .strict(),
]);
export function createCodexRuntimeHttp(options: {
  hostId: string;
  service: CodexRuntimeService;
  findHost: (id: string) => HostRecord | undefined;
  assertWritable: () => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchRemote: (host: HostRecord, path: string, init: RequestInit) => Promise<Response>;
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (url.pathname !== CODEX_RUNTIME_ROUTES.state.path) return false;
    if (request.method !== "GET" && request.method !== "POST")
      throw httpError(405, "Unsupported Codex runtime operation.");
    response.setHeader("cache-control", "no-store");
    const id = url.searchParams.get("hostId");
    if (id && id !== options.hostId) {
      const host = options.findHost(id);
      if (!host) throw httpError(404, "Host not found.");
      if (
        !host.capabilities.some(
          (capability) => capability.id === "provider.codex-runtime.v1" && capability.available,
        )
      )
        throw httpError(409, "Update Agent Canvas on this host to set up Codex.");
      if (request.method === "POST") options.assertHostWritable(host, "Codex runtime management");
      const remote = await options.fetchRemote(host, CODEX_RUNTIME_ROUTES.state.path, {
        method: request.method,
        headers: { "content-type": "application/json" },
        body:
          request.method === "POST"
            ? new Uint8Array(await readBoundedRawBody(request, 4096))
            : undefined,
      });
      response.statusCode = remote.status;
      response.setHeader("content-type", "application/json");
      const reader = remote.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader)
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > 1024 * 1024)
              throw httpError(502, "Remote Codex inventory exceeds the response limit.");
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      response.end(Buffer.concat(chunks));
      return true;
    }
    if (request.method === "GET") {
      sendJson(response, options.service.state());
      return true;
    }
    options.assertWritable();
    let value: unknown;
    try {
      value = JSON.parse((await readBoundedRawBody(request, 4096)).toString("utf8"));
    } catch {
      throw httpError(400, "Invalid Codex runtime request.");
    }
    const parsed = actionSchema.safeParse(value);
    if (!parsed.success) throw httpError(400, "Invalid Codex runtime operation.");
    try {
      sendJson(response, options.service.act(parsed.data), 202);
    } catch (error) {
      throw httpError(409, error instanceof Error ? error.message : "Codex operation unavailable.");
    }
    return true;
  };
}
