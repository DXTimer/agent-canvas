import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionUsageRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const usage = (overrides: Partial<SessionUsageRecord> = {}): SessionUsageRecord => ({
  id: "usage-1",
  sessionId: "session-1",
  source: "codex-cli-json",
  scope: "turn",
  inputTokens: 100,
  cachedInputTokens: 50,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 25,
  reasoningOutputTokens: 10,
  totalTokens: 125,
  timestamp: "2026-07-01T00:00:00.000Z",
  ...overrides,
});

test("FleetStore does not accumulate unbounded usage SSE history", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "usage", usage: usage() });
  store.applyDelta({ kind: "usage", usage: usage({ outputTokens: 50, totalTokens: 150 }) });

  assert.equal(store.snapshot.usage.length, 0);
});
