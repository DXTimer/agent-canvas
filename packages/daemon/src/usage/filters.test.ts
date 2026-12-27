import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionRecord, SessionUsageRecord } from "@agent-canvas/shared";
import { filterUsageRecords, usageQueryFromUrl } from "./filters";

const session = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  title: "Run Codex",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
  ...overrides,
});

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
  timestamp: "2026-07-01T00:04:00.000Z",
  ...overrides,
});

await test("usageQueryFromUrl parses supported API filters", async () => {
  const query = usageQueryFromUrl(
    new URL(
      "http://local/api/usage?sessionId=session-1&hostId=host-1&adapter=codex-cli&status=finished&from=2026-07-01T00:00:00.000Z&to=2026-07-02T00:00:00.000Z",
    ),
  );

  assert.deepEqual(query, {
    sessionId: "session-1",
    hostId: "host-1",
    adapter: "codex-cli",
    status: "finished",
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-07-02T00:00:00.000Z",
  });
});

await test("filterUsageRecords applies session metadata and time filters", async () => {
  const records = [
    usage({ id: "usage-codex" }),
    usage({ id: "usage-claude", sessionId: "session-2", source: "claude-code-transcript" }),
    usage({ id: "usage-old", timestamp: "2026-06-01T00:00:00.000Z" }),
  ];
  const sessions = [session(), session({ id: "session-2", runtimeAdapter: "claude-code" })];

  assert.deepEqual(
    filterUsageRecords({
      usage: records,
      sessions,
      query: {
        adapter: "codex-cli",
        hostId: "host-1",
        status: "finished",
        from: "2026-07-01T00:00:00.000Z",
      },
    }).map((record) => record.id),
    ["usage-codex"],
  );
});

await test("filterUsageRecords uses denormalized usage metadata when session is deleted", async () => {
  const records = [
    usage({
      id: "deleted-session-usage",
      hostId: "host-archive",
      runtimeAdapter: "codex-cli",
      sessionStatus: "finished",
      sessionTitle: "Deleted but counted",
    }),
  ];

  assert.deepEqual(
    filterUsageRecords({
      usage: records,
      sessions: [],
      query: { adapter: "codex-cli", hostId: "host-archive", status: "finished" },
    }).map((record) => record.id),
    ["deleted-session-usage"],
  );
});
