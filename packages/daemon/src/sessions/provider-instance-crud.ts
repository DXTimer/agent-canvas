import type {
  CreateProviderInstanceRequest,
  DeleteProviderInstanceResponse,
  ProviderInstanceMutationResponse,
  ProviderInstanceRecord,
  ProviderTransport,
  RuntimeAdapter,
  UpdateProviderInstanceRequest,
} from "@agent-canvas/shared";
import {
  RUNTIME_ADAPTERS,
  isSeededProviderInstanceId,
  isValidProviderInstanceId,
  isValidTransportForKind,
  validTransportsForKind,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  deleteProviderInstance,
  getProviderInstance,
  insertProviderInstance,
  listProviderInstances,
  updateProviderInstance,
} from "./store";
import type { SessionStoreDatabase } from "./store";
import { tokenizeCodexLaunchArgs } from "./provider-runtime/codex-app-server/codex-launch-args";
import { decodeClaudeProfileConfig } from "./provider-runtime/claude/claude-profile-config";

export type ProviderInstanceCrudOptions = {
  db: SessionStoreDatabase;
  /** Default host for created instances (the local daemon host). */
  hostId: string;
  now: () => string;
  /**
   * Invalidate a running provider registration so the live daemon picks up the
   * change with NO restart. Called after update (config may have changed) and
   * delete (the id must stop resolving). Create needs no invalidation — the
   * service lazily resolves an unknown id from the DB on first route.
   */
  onInvalidate?: (instanceId: string) => void;
  assertCanChangeRuntime?: (instanceId: string) => void;
  assertWritable?: () => void;
  /** Host adapter normalizes a newly entered Claude directory before storage. */
  normalizeClaudeConfig?: (config: Record<string, unknown>) => Record<string, unknown>;
};

export type ProviderInstanceCrud = {
  listAll(): ProviderInstanceRecord[];
  create(request: CreateProviderInstanceRequest): ProviderInstanceMutationResponse;
  update(id: string, request: UpdateProviderInstanceRequest): ProviderInstanceMutationResponse;
  remove(id: string): DeleteProviderInstanceResponse;
};

function isRuntimeAdapter(value: unknown): value is RuntimeAdapter {
  return typeof value === "string" && (RUNTIME_ADAPTERS as readonly string[]).includes(value);
}

function assertConfigObject(config: unknown): Record<string, unknown> {
  if (config === undefined) return {};
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw httpError(400, "config must be a JSON object.");
  }
  return config as Record<string, unknown>;
}

function validateConfig(
  kind: RuntimeAdapter,
  transport: ProviderTransport,
  config: Record<string, unknown>,
) {
  if (kind === "claude-code") decodeClaudeProfileConfig(config);
  if (transport === "opencode-sdk" && config.baseUrl !== undefined) {
    try {
      const url = new URL(String(config.baseUrl));
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    } catch {
      throw httpError(400, "OpenCode baseUrl must be an HTTP or HTTPS URL.");
    }
  }
  if (kind !== "codex-cli" || transport !== "codex-app-server") return;
  try {
    tokenizeCodexLaunchArgs(config.launchArgs);
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : "Codex launchArgs are invalid.");
  }
}

/**
 * The single validated write path for the provider-instance catalog. Validates
 * id slug / kind / transport (per kind) / config, guards deletion of seeded
 * defaults, persists via the store, and invalidates the running registry so a
 * created/updated/deleted instance is honored WITHOUT a daemon restart. All
 * rejections throw `httpError(4xx, …)` so the HTTP layer maps them to a status.
 */
export function createProviderInstanceCrud({
  db,
  hostId,
  now,
  onInvalidate,
  assertCanChangeRuntime,
  assertWritable,
  normalizeClaudeConfig,
}: ProviderInstanceCrudOptions): ProviderInstanceCrud {
  const listAll = () => listProviderInstances(db).filter((instance) => instance.hostId === hostId);

  const create = (request: CreateProviderInstanceRequest): ProviderInstanceMutationResponse => {
    assertWritable?.();
    if (request.hostId && request.hostId !== hostId)
      throw httpError(403, "Create the profile on its owning host.");
    const id = typeof request.id === "string" ? request.id.trim() : "";
    if (!isValidProviderInstanceId(id)) {
      throw httpError(
        400,
        "Instance id must be a lowercase slug (letters, digits, dashes), start with a letter, max 64 chars.",
      );
    }
    if (!isRuntimeAdapter(request.kind)) {
      throw httpError(400, `Unknown driver kind: ${String(request.kind)}`);
    }
    const transport = request.transport as ProviderTransport;
    if (!isValidTransportForKind(request.kind, transport)) {
      throw httpError(
        400,
        `Transport '${String(transport)}' is not valid for kind '${request.kind}'. Valid: ${validTransportsForKind(
          request.kind,
        ).join(", ")}.`,
      );
    }
    if (getProviderInstance(db, id)) {
      throw httpError(409, `A provider instance with id '${id}' already exists.`);
    }
    let config = assertConfigObject(request.config);
    validateConfig(request.kind, transport, config);
    if (request.kind === "claude-code") config = normalizeClaudeConfig?.(config) ?? config;
    const label =
      typeof request.label === "string" && request.label.trim() ? request.label.trim() : id;
    const at = now();
    const record: ProviderInstanceRecord = {
      id,
      kind: request.kind,
      hostId,
      label,
      transport,
      config,
      enabled: request.enabled !== false,
      createdAt: at,
      updatedAt: at,
    };
    insertProviderInstance(db, record);
    onInvalidate?.(record.id);
    return { instance: record, instances: listAll() };
  };

  const update = (
    id: string,
    request: UpdateProviderInstanceRequest,
  ): ProviderInstanceMutationResponse => {
    assertWritable?.();
    const existing = getProviderInstance(db, id);
    if (!existing) throw httpError(404, `No provider instance with id '${id}'.`);
    if (existing.hostId !== hostId) throw httpError(403, "The profile belongs to another host.");
    const transport = (request.transport ?? existing.transport) as ProviderTransport;
    if (!isValidTransportForKind(existing.kind, transport)) {
      throw httpError(
        400,
        `Transport '${String(transport)}' is not valid for kind '${existing.kind}'. Valid: ${validTransportsForKind(
          existing.kind,
        ).join(", ")}.`,
      );
    }
    let config =
      request.config === undefined ? existing.config : assertConfigObject(request.config);
    validateConfig(existing.kind, transport, config);
    if (
      existing.kind === "claude-code" &&
      request.config !== undefined &&
      config.homePath !== existing.config.homePath
    )
      config = normalizeClaudeConfig?.(config) ?? config;
    const label =
      request.label === undefined ? existing.label : request.label.trim() || existing.label;
    const record: ProviderInstanceRecord = {
      ...existing,
      label,
      transport,
      config,
      enabled: request.enabled === undefined ? existing.enabled : request.enabled === true,
      updatedAt: now(),
    };
    const runtimeChanged =
      transport !== existing.transport ||
      JSON.stringify(config) !== JSON.stringify(existing.config);
    if (runtimeChanged) assertCanChangeRuntime?.(id);
    updateProviderInstance(db, record);
    // Labels/enabled flags do not replace connections that existing sessions own.
    if (runtimeChanged) onInvalidate?.(record.id);
    return { instance: record, instances: listAll() };
  };

  const remove = (id: string): DeleteProviderInstanceResponse => {
    assertWritable?.();
    const existing = getProviderInstance(db, id);
    if (!existing) throw httpError(404, `No provider instance with id '${id}'.`);
    if (existing.hostId !== hostId) throw httpError(403, "The profile belongs to another host.");
    if (isSeededProviderInstanceId(id)) {
      throw httpError(
        400,
        `'${id}' is a built-in default profile and cannot be deleted (it re-seeds on restart). Disable it instead.`,
      );
    }
    assertCanChangeRuntime?.(id);
    deleteProviderInstance(db, id);
    onInvalidate?.(id);
    return { ok: true, deletedInstanceId: id, instances: listAll() };
  };

  return { listAll, create, update, remove };
}
