import type {
  EventLevel,
  NormalizedEventRecord,
  NormalizedEventType,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  ProviderTransport,
  RuntimeAdapter,
  RuntimeEvent,
  SessionRecord,
  SessionStatus,
  SessionUsageRecord,
  UsageScope,
} from "@agent-canvas/shared";
import { SESSION_RUNTIME_MODES } from "@agent-canvas/shared";
import { limitEventRecord } from "../system/payload-limits";

function launchOptionsFromRow(value: unknown): SessionRecord["launchOptions"] {
  if (typeof value !== "string" || !value) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(value) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  let libraryOverlay: NonNullable<SessionRecord["launchOptions"]>["libraryOverlay"];
  let libraryOverlayError =
    typeof parsed.libraryOverlayError === "string" ? parsed.libraryOverlayError : undefined;
  try {
    if (parsed.libraryOverlay !== undefined) {
      const overlay = parsed.libraryOverlay as { presetId?: unknown; items?: unknown };
      if (
        !overlay ||
        typeof overlay !== "object" ||
        !Array.isArray(overlay.items) ||
        (overlay.presetId !== undefined && typeof overlay.presetId !== "string")
      )
        throw new Error("Persisted session Library overlay is invalid.");
      libraryOverlay = {
        ...(overlay.presetId ? { presetId: overlay.presetId as string } : {}),
        items: overlay.items.map((value: unknown) => {
          const item = value as {
            kind?: unknown;
            assetId?: unknown;
            revision?: unknown;
            digest?: unknown;
          };
          if (
            !item ||
            typeof item !== "object" ||
            !["skill", "mcp"].includes(String(item.kind)) ||
            typeof item.assetId !== "string" ||
            !item.assetId ||
            (item.revision !== undefined && typeof item.revision !== "string") ||
            (item.digest !== undefined && typeof item.digest !== "string")
          )
            throw new Error("Persisted session Library asset is invalid.");
          return {
            kind: item.kind as "skill" | "mcp",
            assetId: item.assetId,
            ...(item.revision !== undefined ? { revision: item.revision as string } : {}),
            ...(item.digest !== undefined ? { digest: item.digest as string } : {}),
          };
        }),
      };
    }
  } catch (error) {
    libraryOverlayError =
      error instanceof Error ? error.message : "Persisted Library overlay is invalid.";
  }
  const options: SessionRecord["launchOptions"] = {
    ...(libraryOverlayError ? { libraryOverlayError } : {}),
    ...(libraryOverlay ? { libraryOverlay } : {}),
    model: typeof parsed.model === "string" ? parsed.model.trim() || undefined : undefined,
    runtimeMode:
      typeof parsed.runtimeMode === "string" &&
      SESSION_RUNTIME_MODES.includes(parsed.runtimeMode as (typeof SESSION_RUNTIME_MODES)[number])
        ? (parsed.runtimeMode as (typeof SESSION_RUNTIME_MODES)[number])
        : undefined,
    bypassPermissions: parsed.bypassPermissions === true ? true : undefined,
    networkAccess: typeof parsed.networkAccess === "boolean" ? parsed.networkAccess : undefined,
    claudeChrome: parsed.claudeChrome === true ? true : undefined,
  };
  return options.libraryOverlayError ||
    options.libraryOverlay ||
    options.model ||
    options.runtimeMode ||
    options.bypassPermissions ||
    options.networkAccess !== undefined ||
    options.claudeChrome
    ? options
    : undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function providerInstanceFromRow(row: Record<string, unknown>): ProviderInstanceRecord {
  return {
    id: String(row.id),
    kind: row.kind as RuntimeAdapter,
    hostId: String(row.host_id),
    label: String(row.label),
    transport: row.transport as ProviderTransport,
    config: parseJsonObject(row.config) ?? {},
    enabled: Boolean(Number(row.enabled)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function providerSessionBindingFromRow(
  row: Record<string, unknown>,
): ProviderSessionBinding {
  return {
    sessionId: String(row.session_id),
    providerInstanceId: String(row.provider_instance_id),
    adapterSessionId: row.adapter_session_id ? String(row.adapter_session_id) : undefined,
    resumeCursor: row.resume_cursor ? String(row.resume_cursor) : undefined,
    runtimePayload: parseJsonObject(row.runtime_payload),
    status: row.status as SessionStatus,
  };
}

export function sessionFromRow(row: Record<string, unknown>): SessionRecord {
  const disposition =
    row.disposition === "done" || row.disposition === "discarded" ? row.disposition : "open";
  const contextSnapshot = parseJsonObject(row.context_snapshot_json) as
    | SessionRecord["contextSnapshot"]
    | undefined;
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    placement: {
      ownerHostId: row.placement_owner_host_id
        ? String(row.placement_owner_host_id)
        : String(row.host_id),
      epoch: Number.isSafeInteger(Number(row.placement_epoch))
        ? Math.max(0, Number(row.placement_epoch))
        : 0,
    },
    contextId: String(row.context_id),
    role: row.role === "maestro" ? "maestro" : undefined,
    runtimeAdapter: row.runtime_adapter as RuntimeAdapter,
    status: row.status as SessionStatus,
    title: String(row.title),
    prompt: String(row.prompt),
    contextMode: row.context_mode
      ? (String(row.context_mode) as SessionRecord["contextMode"])
      : undefined,
    contextPackageId: row.context_package_id ? String(row.context_package_id) : undefined,
    launchOptions: launchOptionsFromRow(row.launch_options_json),
    adapterSessionId: row.adapter_session_id ? String(row.adapter_session_id) : undefined,
    parentSessionId: row.parent_session_id ? String(row.parent_session_id) : undefined,
    adapterParentSessionId: row.adapter_parent_session_id
      ? String(row.adapter_parent_session_id)
      : undefined,
    forkedAt: row.forked_at ? String(row.forked_at) : undefined,
    disposition,
    dispositionAt: row.disposition_at ? String(row.disposition_at) : undefined,
    contextSnapshot,
    runtimeState: parseJsonObject(row.runtime_state_json) as SessionRecord["runtimeState"],
    runtimeSummary: parseJsonObject(row.runtime_summary_json) as SessionRecord["runtimeSummary"],
    externalClaudeBackground: parseJsonObject(
      row.external_claude_background_json,
    ) as SessionRecord["externalClaudeBackground"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    stoppedAt: row.stopped_at ? String(row.stopped_at) : undefined,
  };
}

export function eventFromRow(row: Record<string, unknown>): NormalizedEventRecord {
  return limitEventRecord({
    id: String(row.id),
    sessionId: String(row.session_id),
    type: row.type as NormalizedEventType,
    level: row.level as EventLevel,
    summary: String(row.summary),
    body: row.body ? String(row.body) : undefined,
    timestamp: String(row.timestamp),
    rawRef: row.raw_ref ? String(row.raw_ref) : undefined,
  });
}

/**
 * Rehydrate a persisted `runtime_events` row into its canonical `RuntimeEvent`.
 * The full event is stored verbatim as JSON in `event_json` (the `session_id` /
 * `seq` / `timestamp` columns are just the ordering + query keys), so the mapper
 * is a straight parse — mirroring how the in-memory buffer holds whole events.
 */
export function runtimeEventFromRow(row: Record<string, unknown>): RuntimeEvent {
  return JSON.parse(String(row.event_json)) as RuntimeEvent;
}

export function usageFromRow(row: Record<string, unknown>): SessionUsageRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    hostId: row.host_id ? String(row.host_id) : undefined,
    runtimeAdapter: row.runtime_adapter ? (row.runtime_adapter as RuntimeAdapter) : undefined,
    sessionTitle: row.session_title ? String(row.session_title) : undefined,
    sessionStatus: row.session_status ? (row.session_status as SessionStatus) : undefined,
    source: row.source as SessionUsageRecord["source"],
    scope: row.scope as UsageScope,
    inputTokens: Number(row.input_tokens) || 0,
    cachedInputTokens: Number(row.cached_input_tokens) || 0,
    cacheCreationInputTokens: Number(row.cache_creation_input_tokens) || 0,
    cacheReadInputTokens: Number(row.cache_read_input_tokens) || 0,
    cacheWriteInputTokens: Number(row.cache_write_input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    reasoningOutputTokens: Number(row.reasoning_output_tokens) || 0,
    totalTokens: Number(row.total_tokens) || 0,
    totalCostUsd:
      row.total_cost_usd === null || row.total_cost_usd === undefined
        ? undefined
        : Number(row.total_cost_usd),
    durationMs:
      row.duration_ms === null || row.duration_ms === undefined
        ? undefined
        : Number(row.duration_ms),
    numTurns:
      row.num_turns === null || row.num_turns === undefined ? undefined : Number(row.num_turns),
    serviceTier: row.service_tier ? String(row.service_tier) : undefined,
    model: row.model ? String(row.model) : undefined,
    metadata:
      typeof row.metadata_json === "string" && row.metadata_json
        ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
        : undefined,
    timestamp: String(row.timestamp),
    rawRef: row.raw_ref ? String(row.raw_ref) : undefined,
  };
}

export function sortSessions(items: SessionRecord[]) {
  return [...items].sort((left, right) => {
    const createdDelta = timestampMs(right.createdAt) - timestampMs(left.createdAt);
    if (createdDelta !== 0) return createdDelta;
    return left.id.localeCompare(right.id);
  });
}

export function sortEvents(items: NormalizedEventRecord[]) {
  return [...items].sort((left, right) => {
    const timestampDelta = timestampMs(left.timestamp) - timestampMs(right.timestamp);
    if (timestampDelta !== 0) return timestampDelta;
    return left.id.localeCompare(right.id);
  });
}

export function sortUsage(items: SessionUsageRecord[]) {
  return [...items].sort((left, right) => {
    const timestampDelta = timestampMs(left.timestamp) - timestampMs(right.timestamp);
    if (timestampDelta !== 0) return timestampDelta;
    return left.id.localeCompare(right.id);
  });
}

function timestampMs(value: string) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
