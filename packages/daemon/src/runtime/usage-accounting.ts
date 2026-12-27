import type { SessionUsageRecord } from "@agent-canvas/shared";
import { numberField, objectField, stringField } from "./record-fields";

export type UsageAccountingRecord = Omit<
  SessionUsageRecord,
  "id" | "sessionId" | "timestamp" | "rawRef"
>;

export type ClaudeUsageContext = {
  usageRelation?: "child";
  childSessionId?: string;
  parentAdapterSessionId?: string;
  childAgentType?: string;
  workflowRunId?: string;
  workflowTaskId?: string;
  workflowName?: string;
};

export function extractCodexUsageRecord(
  event: Record<string, unknown>,
): UsageAccountingRecord | undefined {
  const eventType = stringField(event, "type") || stringField(event, "event");
  if (eventType === "event_msg") return extractCodexTokenCountUsage(event);
  const usage = objectField(event, "usage");
  if (eventType !== "turn.completed" || !usage) return undefined;

  const inputTokens = intField(usage, "input_tokens");
  const outputTokens = intField(usage, "output_tokens");
  const cachedInputTokens = intField(usage, "cached_input_tokens");
  const reasoningOutputTokens = intField(usage, "reasoning_output_tokens");
  const totalTokens = intField(usage, "total_tokens") || inputTokens + outputTokens;

  return {
    source: "codex-cli-json",
    scope: "turn",
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    model: stringField(event, "model") || undefined,
    metadata: compactMetadata({
      eventType,
      rawUsageKeys: Object.keys(usage).sort(),
    }),
  };
}

export function extractClaudeUsageRecord(
  entry: Record<string, unknown>,
  context: ClaudeUsageContext = {},
): UsageAccountingRecord | undefined {
  const entryType = stringField(entry, "type");
  const message = objectField(entry, "message");
  const childUsage = extractClaudeChildUsageRecord(entry);
  if (childUsage) return childUsage;
  const usage =
    entryType === "result" ? objectField(entry, "usage") : objectField(message ?? {}, "usage");
  if ((entryType !== "result" && entryType !== "assistant") || !usage) return undefined;

  const inputTokens = intField(usage, "input_tokens");
  const outputTokens = intField(usage, "output_tokens");
  const cacheCreationInputTokens = intField(usage, "cache_creation_input_tokens");
  const cacheReadInputTokens = intField(usage, "cache_read_input_tokens");
  const cacheWriteInputTokens =
    intField(usage, "cache_write_input_tokens") || cacheCreationInputTokens;
  const totalTokens =
    intField(usage, "total_tokens") ||
    inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens;
  const childSessionId =
    context.childSessionId ||
    stringField(entry, "agentId") ||
    stringField(entry, "agent_id") ||
    undefined;
  const isChild =
    context.usageRelation === "child" || entry.isSidechain === true || !!childSessionId;

  return {
    source: "claude-code-transcript",
    scope: entryType === "result" ? "run" : "turn",
    inputTokens,
    cachedInputTokens: 0,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    totalTokens,
    totalCostUsd: numberField(entry, "total_cost_usd"),
    durationMs: intField(entry, "duration_ms") || undefined,
    numTurns: intField(entry, "num_turns") || undefined,
    serviceTier: stringField(usage, "service_tier") || undefined,
    model: stringField(usage, "model") || stringField(message ?? {}, "model") || undefined,
    metadata: compactMetadata({
      entryType,
      usageRelation: isChild ? "child" : undefined,
      childSessionId,
      parentAdapterSessionId:
        context.parentAdapterSessionId ||
        stringField(entry, "session_id") ||
        stringField(entry, "sessionId") ||
        undefined,
      childAgentType:
        context.childAgentType ||
        stringField(entry, "attributionAgent") ||
        stringField(entry, "agentType") ||
        undefined,
      workflowRunId: context.workflowRunId,
      workflowTaskId: context.workflowTaskId,
      workflowName: context.workflowName,
      usageKind: isChild ? "child_request" : undefined,
      subtype: stringField(entry, "subtype") || undefined,
      messageId: stringField(message ?? {}, "id") || undefined,
      requestId: stringField(entry, "requestId") || undefined,
      terminalReason: stringField(entry, "terminal_reason") || undefined,
      speed: stringField(usage, "speed") || undefined,
      inferenceGeo: stringField(usage, "inference_geo") || undefined,
      serverToolUse: objectField(usage, "server_tool_use"),
      rawUsageKeys: Object.keys(usage).sort(),
    }),
  };
}

function extractClaudeChildUsageRecord(
  entry: Record<string, unknown>,
): UsageAccountingRecord | undefined {
  if (stringField(entry, "type") !== "user") return undefined;
  const result = objectField(entry, "toolUseResult");
  const usage = objectField(result ?? {}, "usage");
  const childSessionId = stringField(result ?? {}, "agentId");
  if (!result || !usage || !childSessionId || stringField(result, "status") !== "completed") {
    return undefined;
  }

  const inputTokens = intField(usage, "input_tokens");
  const outputTokens = intField(usage, "output_tokens");
  const cacheCreationInputTokens = intField(usage, "cache_creation_input_tokens");
  const cacheReadInputTokens = intField(usage, "cache_read_input_tokens");
  const totalTokens =
    intField(result, "totalTokens") ||
    inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens;

  return {
    source: "claude-code-transcript",
    scope: "run",
    inputTokens,
    cachedInputTokens: 0,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens: cacheCreationInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    totalTokens,
    durationMs: intField(result, "totalDurationMs") || undefined,
    serviceTier: stringField(usage, "service_tier") || undefined,
    model: stringField(result, "resolvedModel") || undefined,
    metadata: compactMetadata({
      usageRelation: "child",
      usageKind: "child_aggregate",
      childSessionId,
      parentAdapterSessionId:
        stringField(entry, "session_id") || stringField(entry, "sessionId") || undefined,
      childAgentType: stringField(result, "agentType") || undefined,
      description: stringField(result, "description") || undefined,
      totalToolUseCount: intField(result, "totalToolUseCount") || undefined,
      sourceToolAssistantUuid: stringField(entry, "sourceToolAssistantUUID") || undefined,
      speed: stringField(usage, "speed") || undefined,
      inferenceGeo: stringField(usage, "inference_geo") || undefined,
      serverToolUse: objectField(usage, "server_tool_use"),
      rawUsageKeys: Object.keys(usage).sort(),
    }),
  };
}

export function codexUsageRecordId(sessionId: string, rawEventJson: string) {
  return `codex-usage:${sessionId}:${stableUsageKey(rawEventJson)}`;
}

export function claudeUsageRecordId(
  sessionId: string,
  entry: Record<string, unknown>,
  rawLine?: string,
) {
  const entryType = stringField(entry, "type") || "entry";
  const childResult = objectField(entry, "toolUseResult");
  const childSessionId = stringField(childResult ?? {}, "agentId");
  const sourceToolAssistantUuid = stringField(entry, "sourceToolAssistantUUID");
  if (childSessionId && sourceToolAssistantUuid) {
    return `claude-usage:${sessionId}:child:${childSessionId}:${sourceToolAssistantUuid}`;
  }
  const message = objectField(entry, "message");
  const messageId = stringField(message ?? {}, "id");
  if (messageId) return `claude-usage:${sessionId}:${entryType}:${messageId}`;

  const requestId = stringField(entry, "requestId");
  const timestamp = stringField(entry, "timestamp");
  if (requestId && timestamp)
    return `claude-usage:${sessionId}:${entryType}:${requestId}:${timestamp}`;

  const uuid = stringField(entry, "uuid");
  if (uuid) return `claude-usage:${sessionId}:${entryType}:${uuid}`;

  return `claude-usage:${sessionId}:${stableUsageKey(rawLine ?? JSON.stringify(entry))}`;
}

function extractCodexTokenCountUsage(event: Record<string, unknown>) {
  const payload = objectField(event, "payload");
  if (stringField(payload ?? {}, "type") !== "token_count") return undefined;

  const info = objectField(payload ?? {}, "info");
  const usage = objectField(info ?? {}, "last_token_usage");
  if (!usage) return undefined;

  const inputTokens = intField(usage, "input_tokens");
  const outputTokens = intField(usage, "output_tokens");
  const cachedInputTokens = intField(usage, "cached_input_tokens");
  const reasoningOutputTokens = intField(usage, "reasoning_output_tokens");
  const totalTokens = intField(usage, "total_tokens") || inputTokens + outputTokens;

  return {
    source: "codex-cli-json",
    scope: "turn",
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    metadata: compactMetadata({
      eventType: "event_msg",
      payloadType: "token_count",
      modelContextWindow: intField(info ?? {}, "model_context_window") || undefined,
      rawUsageKeys: Object.keys(usage).sort(),
    }),
  } satisfies UsageAccountingRecord;
}

function intField(value: Record<string, unknown>, key: string) {
  const number = numberField(value, key);
  return Number.isFinite(number) && number !== undefined ? Math.max(0, Math.round(number)) : 0;
}

function compactMetadata(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function stableUsageKey(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16);
}
