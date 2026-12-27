import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  RUNTIME_ADAPTERS,
  PROVIDER_PROFILES_CAPABILITY,
  checkClaudeProfileRequestSchema,
  claudeProfileSnapshotSchema,
  isValidTransportForKind,
  type HostRecord,
  type ClaudeProfileFailure,
} from "@agent-canvas/shared";
import { SESSION_ROUTES, matchApiRoute, apiPath } from "@agent-canvas/shared/api-routes";
import { readBoundedBody, sendJson } from "../http";
import type { ProviderInstanceCrud } from "./provider-instance-crud";
import type { ClaudeProfileStatusService } from "./provider-runtime/claude/claude-profile-status-service";
import {
  ClaudeProfileStatusError,
  profileFailure,
} from "./provider-runtime/claude/claude-profile-status-policy";
import { ClaudeConfigurationError } from "./provider-runtime/claude/claude-profile-config";

const transport = z.enum([
  "claude-sdk",
  "claude-pty",
  "codex-app-server",
  "codex-pty",
  "opencode-sdk",
]);
const fields = {
  label: z.string().optional(),
  transport: transport.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
};
const createSchema = z.strictObject({
  ...fields,
  label: z.string(),
  id: z.string(),
  kind: z.enum(RUNTIME_ADAPTERS),
  transport,
  hostId: z.string().optional(),
});
const updateSchema = z.strictObject(fields);
const statuses: Record<ClaudeProfileFailure["code"], number> = {
  invalid_configuration: 400,
  configuration_conflict: 409,
  login_required: 401,
  provider_unavailable: 503,
  busy: 409,
  identity_changed: 409,
  cancelled: 408,
  unsupported: 409,
  forbidden: 403,
  not_found: 404,
};

/** Called once behind the daemon's signed-request / local CSRF authorization. */
export function createProviderProfilesHttp(options: {
  hostId: string;
  catalog: ProviderInstanceCrud;
  status: ClaudeProfileStatusService;
  findHost(id: string): HostRecord | undefined;
  assertHostWritable(host: HostRecord, action: string): void;
  fetchRemote(host: HostRecord, path: string, init: RequestInit): Promise<Response>;
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    const method = request.method ?? "";
    const scopedCollection = matchApiRoute(
      method === "POST"
        ? SESSION_ROUTES.createHostProviderInstance
        : SESSION_ROUTES.listHostProviderInstances,
      method,
      url.pathname,
    );
    const scopedItem = matchApiRoute(
      method === "PATCH"
        ? SESSION_ROUTES.updateHostProviderInstance
        : SESSION_ROUTES.deleteHostProviderInstance,
      method,
      url.pathname,
    );
    const pathHost = scopedCollection?.hostId ?? scopedItem?.hostId;
    if (pathHost) {
      const canonicalPath = scopedItem
        ? apiPath(SESSION_ROUTES.updateProviderInstance, {
            providerInstanceId: decodeURIComponent(scopedItem.providerInstanceId),
          })
        : SESSION_ROUTES.listProviderInstances.path;
      url = new URL(canonicalPath + url.search, url);
    }
    const statusParams = matchApiRoute(
      method === "POST" ? SESSION_ROUTES.checkClaudeProfile : SESSION_ROUTES.claudeProfileStatus,
      method,
      url.pathname,
    );
    const updateParams = matchApiRoute(SESSION_ROUTES.updateProviderInstance, method, url.pathname);
    const deleteParams = matchApiRoute(SESSION_ROUTES.deleteProviderInstance, method, url.pathname);
    const collection = url.pathname === SESSION_ROUTES.listProviderInstances.path;
    if (!statusParams && !updateParams && !deleteParams && !collection) return false;
    response.setHeader("cache-control", "no-store");
    const operation = statusParams ? (method === "GET" ? "read" : "check") : "manage";
    const abort = new AbortController();
    const disconnect = () => {
      if (!response.writableEnded) abort.abort();
    };
    if (statusParams) response.once("close", disconnect);
    try {
      if (collection && method !== "GET" && method !== "POST")
        throw new ClaudeProfileStatusError(
          profileFailure("unsupported", "Unsupported profile operation.", "manage"),
        );
      let body: unknown;
      if (["POST", "PATCH"].includes(method)) {
        try {
          body = JSON.parse(await readBoundedBody(request, statusParams ? 2048 : 65_536));
        } catch {
          throw new ClaudeProfileStatusError(
            profileFailure(
              "invalid_configuration",
              "Profile request must be valid bounded JSON.",
              statusParams ? "check" : "manage",
            ),
          );
        }
      }
      const schema =
        statusParams && method === "POST"
          ? checkClaudeProfileRequestSchema
          : collection && method === "POST"
            ? createSchema
            : updateParams
              ? updateSchema
              : undefined;
      if (schema) {
        const parsed = schema.safeParse(body);
        if (!parsed.success)
          throw new ClaudeProfileStatusError(
            profileFailure(
              "invalid_configuration",
              "Profile request is invalid.",
              statusParams ? "check" : "manage",
            ),
          );
        body = parsed.data;
      }
      const bodyHost =
        collection && method === "POST" ? (body as z.infer<typeof createSchema>).hostId : undefined;
      const queryHost = url.searchParams.get("hostId");
      const target = pathHost
        ? decodeURIComponent(pathHost)
        : (queryHost ?? bodyHost ?? options.hostId);
      if (pathHost && queryHost && queryHost !== target)
        throw new ClaudeProfileStatusError(
          profileFailure("configuration_conflict", "Profile host references disagree.", "manage"),
        );
      if (bodyHost && bodyHost !== target)
        throw new ClaudeProfileStatusError(
          profileFailure("configuration_conflict", "Profile host references disagree.", "manage"),
        );
      if (target !== options.hostId) {
        const host = options.findHost(target);
        if (!host)
          throw new ClaudeProfileStatusError(
            profileFailure("not_found", "Owning host was not found.", operation),
          );
        if (
          !host.capabilities.some(
            (c) =>
              c.id === PROVIDER_PROFILES_CAPABILITY &&
              c.available &&
              (!c.values || c.values.includes("1")),
          )
        )
          throw new ClaudeProfileStatusError(
            profileFailure(
              "unsupported",
              "Update the owning daemon to use profile management and Claude account status.",
              operation,
            ),
          );
        if (method !== "GET") {
          try {
            options.assertHostWritable(host, "Provider profiles and account checks");
          } catch {
            throw new ClaudeProfileStatusError(
              profileFailure("forbidden", "The owning host is read-only.", operation),
            );
          }
        }
        const forwarded = new URL(url.pathname + url.search, "http://owner");
        forwarded.searchParams.set("hostId", target);
        const remote = await options.fetchRemote(host, forwarded.pathname + forwarded.search, {
          method,
          headers: { "content-type": "application/json" },
          signal: abort.signal,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (remote.ok && statusParams) {
          const snapshot = claudeProfileSnapshotSchema.safeParse(await remote.json());
          if (
            !snapshot.success ||
            snapshot.data.profile.hostId !== target ||
            snapshot.data.profile.instanceId !==
              decodeURIComponent(statusParams.providerInstanceId) ||
            snapshot.data.identity.profile.hostId !== target ||
            snapshot.data.identity.profile.instanceId !== snapshot.data.profile.instanceId
          )
            throw new ClaudeProfileStatusError(
              profileFailure(
                "identity_changed",
                "The owning host returned a different profile identity.",
                method === "GET" ? "read" : "check",
              ),
            );
          sendJson(response, snapshot.data);
        } else {
          response.statusCode = remote.status;
          response.setHeader("content-type", "application/json");
          response.end(Buffer.from(await remote.arrayBuffer()));
        }
        return true;
      }
      if (statusParams) {
        const instanceId = decodeURIComponent(statusParams.providerInstanceId);
        const contextId =
          method === "POST"
            ? (body as z.infer<typeof checkClaudeProfileRequestSchema>).contextId
            : (url.searchParams.get("contextId") ?? undefined);
        const ref = { hostId: target, instanceId, contextId };
        sendJson(
          response,
          method === "GET"
            ? await options.status.read(ref)
            : await options.status.check(ref, abort.signal),
        );
      } else if (collection && method === "GET") {
        const instances = options.catalog
          .listAll()
          .filter((p) => isValidTransportForKind(p.kind, p.transport))
          .filter((p) => url.searchParams.get("scope") === "all" || p.enabled);
        sendJson(response, { instances });
      } else if (collection)
        sendJson(response, options.catalog.create(body as z.infer<typeof createSchema>), 201);
      else if (updateParams)
        sendJson(
          response,
          options.catalog.update(
            decodeURIComponent(updateParams.providerInstanceId),
            body as z.infer<typeof updateSchema>,
          ),
        );
      else if (deleteParams)
        sendJson(
          response,
          options.catalog.remove(decodeURIComponent(deleteParams.providerInstanceId)),
        );
    } catch (error) {
      const failure =
        error instanceof ClaudeProfileStatusError
          ? error.failure
          : error instanceof ClaudeConfigurationError
            ? profileFailure(error.code, error.message, "manage")
            : undefined;
      if (failure) sendJson(response, { error: failure.message, failure }, statuses[failure.code]);
      else if (error instanceof Error && "status" in error) {
        const status = Number(error.status);
        const code =
          status === 403
            ? "forbidden"
            : status === 404
              ? "not_found"
              : status === 409
                ? "busy"
                : "invalid_configuration";
        sendJson(
          response,
          { error: error.message, failure: profileFailure(code, error.message, "manage") },
          status,
        );
      } else
        sendJson(
          response,
          {
            error: "Provider profile operation failed.",
            failure: profileFailure(
              "provider_unavailable",
              "Provider profile operation failed.",
              statusParams ? "check" : "manage",
            ),
          },
          503,
        );
    } finally {
      response.off("close", disconnect);
    }
    return true;
  };
}
