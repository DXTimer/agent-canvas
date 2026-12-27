import { expect, test } from "bun:test";
import {
  claudeUsageRecordId,
  extractClaudeUsageRecord,
  extractCodexUsageRecord,
} from "./usage-accounting";

test("extracts Codex turn usage without double-counting cached input", () => {
  const record = extractCodexUsageRecord({
    type: "turn.completed",
    usage: {
      input_tokens: 1000,
      cached_input_tokens: 800,
      output_tokens: 120,
      reasoning_output_tokens: 40,
    },
  });

  expect(record).toMatchObject({
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 1000,
    cachedInputTokens: 800,
    outputTokens: 120,
    reasoningOutputTokens: 40,
    totalTokens: 1120,
  });
});

test("extracts Codex TUI token_count usage from rollout events", () => {
  const record = extractCodexUsageRecord({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 43_759,
          cached_input_tokens: 10_112,
          output_tokens: 1_307,
          reasoning_output_tokens: 859,
          total_tokens: 45_066,
        },
        model_context_window: 258_400,
      },
    },
  });

  expect(record).toMatchObject({
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 43_759,
    cachedInputTokens: 10_112,
    outputTokens: 1_307,
    reasoningOutputTokens: 859,
    totalTokens: 45_066,
  });
});

test("extracts Claude result usage, cache tokens, and reported cost", () => {
  const record = extractClaudeUsageRecord({
    type: "result",
    duration_ms: 14292,
    num_turns: 4,
    total_cost_usd: 0.258697,
    usage: {
      input_tokens: 8046,
      cache_creation_input_tokens: 27238,
      cache_read_input_tokens: 70709,
      output_tokens: 515,
      service_tier: "standard",
    },
  });

  expect(record).toMatchObject({
    source: "claude-code-transcript",
    scope: "run",
    inputTokens: 8046,
    cacheCreationInputTokens: 27238,
    cacheReadInputTokens: 70709,
    cacheWriteInputTokens: 27238,
    outputTokens: 515,
    totalTokens: 106508,
    totalCostUsd: 0.258697,
    durationMs: 14292,
    numTurns: 4,
    serviceTier: "standard",
  });
});

test("extracts Claude assistant message usage from transcript entries", () => {
  const record = extractClaudeUsageRecord({
    type: "assistant",
    requestId: "req_123",
    message: {
      id: "msg_123",
      model: "claude-opus-4-8",
      usage: {
        input_tokens: 4214,
        cache_creation_input_tokens: 4961,
        cache_read_input_tokens: 16680,
        output_tokens: 579,
        service_tier: "standard",
      },
    },
  });

  expect(record).toMatchObject({
    source: "claude-code-transcript",
    scope: "turn",
    inputTokens: 4214,
    cacheCreationInputTokens: 4961,
    cacheReadInputTokens: 16680,
    cacheWriteInputTokens: 4961,
    outputTokens: 579,
    totalTokens: 26434,
    serviceTier: "standard",
    model: "claude-opus-4-8",
  });
});

test("attributes live workflow child transcript usage with model and lineage", () => {
  const record = extractClaudeUsageRecord(
    {
      type: "assistant",
      sessionId: "parent-adapter-session",
      agentId: "agent-a8fec0dd197aa1be1",
      isSidechain: true,
      attributionAgent: "general-purpose",
      message: {
        id: "msg_child",
        model: "claude-opus-4-8",
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 45_547,
          cache_read_input_tokens: 0,
          output_tokens: 225,
        },
      },
    },
    {
      usageRelation: "child",
      workflowRunId: "wf_dba5c808-104",
      workflowTaskId: "wprq0nv2i",
      workflowName: "fever-desc-format-wiring",
    },
  );

  expect(record).toMatchObject({
    source: "claude-code-transcript",
    scope: "turn",
    totalTokens: 45_774,
    model: "claude-opus-4-8",
    metadata: {
      usageRelation: "child",
      usageKind: "child_request",
      childSessionId: "agent-a8fec0dd197aa1be1",
      parentAdapterSessionId: "parent-adapter-session",
      childAgentType: "general-purpose",
      workflowRunId: "wf_dba5c808-104",
      workflowTaskId: "wprq0nv2i",
      workflowName: "fever-desc-format-wiring",
    },
  });
});

test("extracts completed Claude child-agent usage with lineage and model", () => {
  const entry = {
    type: "user",
    session_id: "parent-adapter-session",
    sourceToolAssistantUUID: "parent-tool-message",
    toolUseResult: {
      status: "completed",
      agentId: "child-agent-1",
      agentType: "Explore",
      description: "Inspect the repository",
      resolvedModel: "claude-opus-4-8",
      totalDurationMs: 113_537,
      totalTokens: 73_907,
      totalToolUseCount: 22,
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 3_231,
        cache_read_input_tokens: 67_227,
        output_tokens: 3_447,
        service_tier: "standard",
        speed: "standard",
      },
    },
  };

  expect(extractClaudeUsageRecord(entry)).toMatchObject({
    source: "claude-code-transcript",
    scope: "run",
    inputTokens: 2,
    cacheCreationInputTokens: 3_231,
    cacheReadInputTokens: 67_227,
    outputTokens: 3_447,
    totalTokens: 73_907,
    durationMs: 113_537,
    serviceTier: "standard",
    model: "claude-opus-4-8",
    metadata: {
      usageRelation: "child",
      usageKind: "child_aggregate",
      childSessionId: "child-agent-1",
      parentAdapterSessionId: "parent-adapter-session",
      childAgentType: "Explore",
      totalToolUseCount: 22,
    },
  });
  expect(claudeUsageRecordId("session-1", entry)).toBe(
    "claude-usage:session-1:child:child-agent-1:parent-tool-message",
  );
});

test("deduplicates Claude assistant usage by message id across transcript rewrites", () => {
  const first = claudeUsageRecordId("session-1", {
    type: "assistant",
    uuid: "uuid-1",
    message: { id: "msg_123" },
  });
  const second = claudeUsageRecordId("session-1", {
    type: "assistant",
    uuid: "uuid-2",
    message: { id: "msg_123" },
  });

  expect(first).toBe(second);
});
