import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { recordRuntimeEventUsage } from "./runtime-event-usage";

const usageEvent: RuntimeEvent = {
  type: "usage",
  sessionId: "session-1",
  providerInstanceId: "claude-code-default",
  providerKind: "claude-code",
  timestamp: "2026-07-26T01:02:03.000Z",
  usage: {
    id: "sdk-usage-1",
    sessionId: "session-1",
    source: "claude-code-result",
    scope: "run",
    inputTokens: 100,
    cachedInputTokens: 80,
    cacheCreationInputTokens: 20,
    cacheReadInputTokens: 80,
    cacheWriteInputTokens: 20,
    outputTokens: 10,
    reasoningOutputTokens: 0,
    totalTokens: 210,
    totalCostUsd: 0.42,
    model: "claude-sonnet-5",
    timestamp: "2026-07-26T01:02:03.000Z",
  },
};

describe("recordRuntimeEventUsage", () => {
  test("persists cost, model, adapter, stable id, and provider timestamp", () => {
    const calls: unknown[][] = [];

    recordRuntimeEventUsage(usageEvent, (...args) => calls.push(args));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject([
      "session-1",
      {
        totalCostUsd: 0.42,
        model: "claude-sonnet-5",
        runtimeAdapter: "claude-code",
      },
      {
        idSeed: "sdk-usage-1",
        timestamp: "2026-07-26T01:02:03.000Z",
        raw: {
          source: "runtime-event-usage",
          providerInstanceId: "claude-code-default",
        },
      },
    ]);
  });

  test("ignores non-usage runtime events", () => {
    const calls: unknown[][] = [];
    recordRuntimeEventUsage(
      { ...usageEvent, type: "turn_finished", stopReason: "end_turn" },
      (...args) => calls.push(args),
    );
    expect(calls).toHaveLength(0);
  });

  test("uses reported or configured model context when the event omits it", () => {
    const calls: unknown[][] = [];
    const event = {
      ...usageEvent,
      usage: { ...usageEvent.usage, model: undefined },
    };

    recordRuntimeEventUsage(event, (...args) => calls.push(args), {
      model: "gpt-5.6-codex",
    });

    expect(calls[0]?.[1]).toMatchObject({ model: "gpt-5.6-codex" });
  });
});
