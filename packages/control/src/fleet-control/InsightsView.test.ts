import { strict as assert } from "node:assert";
import test from "node:test";
import type { InsightsUsageRecordRow } from "./insights-model";
import { visibleInsightsUsageRows } from "./InsightsView";

const row = (index: number): InsightsUsageRecordRow => ({
  id: `usage-${index}`,
  timestamp: `2026-07-26T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
  source: "claude-code-transcript",
  scope: "turn",
  inputTokens: 1,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  outputTokens: 1,
  reasoningOutputTokens: 0,
  totalTokens: 2,
  usageRelation: "child",
});

test("Insights usage drilldown materializes only the requested row window", () => {
  const rows = Array.from({ length: 8_990 }, (_, index) => row(index));

  assert.equal(visibleInsightsUsageRows(rows, 100).length, 100);
  assert.equal(visibleInsightsUsageRows(rows, 200).length, 200);
  assert.equal(visibleInsightsUsageRows(rows, 10_000).length, 8_990);
  assert.equal(visibleInsightsUsageRows(rows, -1).length, 0);
});
