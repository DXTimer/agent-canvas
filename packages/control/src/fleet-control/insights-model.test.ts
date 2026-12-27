import { strict as assert } from "node:assert";
import test from "node:test";
import type {
  HostRecord,
  SessionRecord,
  SessionUsageRecord,
  UsageSummaryResponse,
} from "@agent-canvas/shared";
import { buildInsightsModel, buildInsightsModelFromSummary } from "./insights-model";

const host = (overrides: Partial<HostRecord> = {}): HostRecord => ({
  id: "host-1",
  name: "local",
  address: "127.0.0.1",
  daemonVersion: "test",
  capabilities: [],
  lastSeen: "2026-07-01T00:00:00.000Z",
  status: "online",
  ...overrides,
});

const session = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  title: "Codex run",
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

const totals = (totalTokens: number, records = 1) => ({
  records,
  costRecords: 0,
  inputTokens: totalTokens,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens,
  totalCostUsd: 0,
});

test("buildInsightsModel aggregates by adapter, host, and session", () => {
  const model = buildInsightsModel({
    usage: [
      usage({ model: "gpt-5.6-codex" }),
      usage({
        id: "usage-2",
        sessionId: "session-2",
        source: "claude-code-transcript",
        inputTokens: 200,
        outputTokens: 40,
        totalTokens: 240,
        totalCostUsd: 0.12,
        model: "claude-sonnet-5",
      }),
    ],
    sessions: [
      session(),
      session({
        id: "session-2",
        title: "Claude run",
        hostId: "host-2",
        runtimeAdapter: "claude-code",
      }),
    ],
    hosts: [host(), host({ id: "host-2", name: "remote" })],
    filters: {
      adapter: "all",
      model: "all",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "session-2",
    },
    referenceTime: Date.parse("2026-07-02T00:00:00.000Z"),
  });

  assert.equal(model.totals.totalTokens, 365);
  assert.deepEqual(
    model.adapterRows.map((row) => [row.id, row.totalTokens]),
    [
      ["claude-code", 240],
      ["codex-cli", 125],
    ],
  );
  assert.deepEqual(
    model.hostRows.map((row) => [row.label, row.totalTokens]),
    [
      ["remote", 240],
      ["local", 125],
    ],
  );
  assert.deepEqual(
    model.modelRows.map((row) => [row.id, row.totalTokens, row.totalCostUsd]),
    [
      ["claude-sonnet-5", 240, 0.12],
      ["gpt-5.6-codex", 125, 0],
    ],
  );
  assert.equal(model.selectedSession?.id, "session-2");
  assert.equal(model.selectedUsageRows.length, 1);
  assert.equal(model.hasCost, true);
  assert.equal(model.totals.costRecords, 1);
  assert.equal(model.costReporting.status, "partial");
});

test("buildInsightsModel applies adapter and time-window filters", () => {
  const model = buildInsightsModel({
    usage: [
      usage({ id: "fresh-codex" }),
      usage({
        id: "old-codex",
        timestamp: "2026-06-01T00:00:00.000Z",
        totalTokens: 500,
      }),
      usage({
        id: "fresh-claude",
        sessionId: "session-2",
        source: "claude-code-transcript",
        totalTokens: 240,
      }),
    ],
    sessions: [session(), session({ id: "session-2", runtimeAdapter: "claude-code" })],
    hosts: [host()],
    filters: {
      adapter: "codex-cli",
      model: "all",
      hostId: "all",
      status: "all",
      window: "24h",
      selectedSessionId: "",
    },
    referenceTime: Date.parse("2026-07-01T12:00:00.000Z"),
  });

  assert.equal(model.totals.totalTokens, 125);
  assert.deepEqual(
    model.sessionRows.map((row) => row.id),
    ["session-1"],
  );
});

test("buildInsightsModel uses usage metadata for deleted sessions", () => {
  const model = buildInsightsModel({
    usage: [
      usage({
        id: "deleted-session-usage",
        sessionId: "deleted-session",
        hostId: "host-2",
        runtimeAdapter: "codex-cli",
        sessionTitle: "Deleted session",
        sessionStatus: "finished",
        totalTokens: 300,
      }),
    ],
    sessions: [],
    hosts: [host({ id: "host-2", name: "archive host" })],
    filters: {
      adapter: "codex-cli",
      model: "all",
      hostId: "host-2",
      status: "finished",
      window: "all",
      selectedSessionId: "deleted-session",
    },
    referenceTime: Date.parse("2026-07-02T00:00:00.000Z"),
  });

  assert.equal(model.totals.totalTokens, 300);
  assert.equal(model.selectedSession?.title, "Deleted session");
  assert.equal(model.selectedSession?.host, "archive host");
  assert.equal(model.selectedSession?.adapter, "codex-cli");
  assert.equal(model.selectedSession?.status, "finished");
});

test("buildInsightsModelFromSummary uses bounded server aggregates and page rows", () => {
  const summary: UsageSummaryResponse = {
    generatedAt: "2026-07-31T00:00:00.000Z",
    partial: true,
    failures: [{ hostId: "host-2", address: "remote", message: "offline" }],
    totals: totals(500, 5),
    directTotals: totals(400, 4),
    childTotals: totals(100, 1),
    adapters: [{ id: "codex-cli", ...totals(500, 5) }],
    models: [{ id: "gpt-5", ...totals(500, 5) }],
    hosts: [{ id: "host-1", ...totals(500, 5) }],
    sessions: [
      {
        id: "session-1",
        title: "Server-ranked session",
        hostId: "host-1",
        adapter: "codex-cli",
        status: "finished",
        updatedAt: "2026-07-31T00:00:00.000Z",
        directTokens: 400,
        childTokens: 100,
        ...totals(500, 5),
      },
    ],
    sessionsTruncated: true,
    options: {
      adapters: ["codex-cli"],
      models: ["gpt-5"],
      hostIds: ["host-1"],
      statuses: ["finished"],
    },
  };

  const model = buildInsightsModelFromSummary({
    summary,
    usage: [usage({ id: "page-row", totalTokens: 125 })],
    hosts: [host()],
    filters: {
      adapter: "all",
      model: "all",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "session-1",
    },
  });

  assert.equal(model.totals.totalTokens, 500);
  assert.equal(model.selectedSession?.title, "Server-ranked session");
  assert.deepEqual(
    model.selectedUsageRows.map((row) => row.id),
    ["page-row"],
  );
  assert.equal(model.partial, true);
  assert.equal(model.sessionsTruncated, true);
  assert.deepEqual(model.failureMessages, ["host-2: offline"]);
});

test("buildInsightsModel separates direct and child usage without losing inclusive totals", () => {
  const model = buildInsightsModel({
    usage: [
      usage({ id: "direct", totalTokens: 125 }),
      usage({
        id: "child",
        source: "claude-code-transcript",
        totalTokens: 75,
        model: "claude-opus-4-8",
        metadata: {
          usageRelation: "child",
          usageKind: "child_request",
          childSessionId: "child-agent-1",
          childAgentType: "general-purpose",
          parentAdapterSessionId: "parent-adapter-session",
          workflowRunId: "wf-live",
          workflowName: "live-workflow",
        },
      }),
      usage({
        id: "child-aggregate",
        source: "claude-code-transcript",
        scope: "run",
        totalTokens: 75,
        model: "claude-opus-4-8",
        metadata: {
          usageRelation: "child",
          usageKind: "child_aggregate",
          childSessionId: "child-agent-1",
          totalToolUseCount: 22,
        },
      }),
    ],
    sessions: [session({ runtimeAdapter: "claude-code" })],
    hosts: [host()],
    filters: {
      adapter: "all",
      model: "all",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "session-1",
    },
  });

  assert.equal(model.totals.totalTokens, 200);
  assert.equal(model.directTotals.totalTokens, 125);
  assert.equal(model.childTotals.totalTokens, 75);
  assert.equal(model.hasChildUsage, true);
  assert.equal(model.selectedSession?.directTokens, 125);
  assert.equal(model.selectedSession?.childTokens, 75);
  assert.equal(model.selectedUsageRows.find((row) => row.id === "child")?.usageRelation, "child");
  assert.equal(
    model.selectedUsageRows.some((row) => row.id === "child-aggregate"),
    false,
  );
  assert.equal(
    model.selectedUsageRows.find((row) => row.id === "child")?.childSessionId,
    "child-agent-1",
  );
  assert.equal(
    model.selectedUsageRows.find((row) => row.id === "child")?.workflowName,
    "live-workflow",
  );
});

test("buildInsightsModel explains that Claude PTY transcripts do not report cost", () => {
  const model = buildInsightsModel({
    usage: [
      usage({
        source: "claude-code-transcript",
        model: "claude-sonnet-5",
      }),
    ],
    sessions: [session({ runtimeAdapter: "claude-code" })],
    hosts: [host()],
    filters: {
      adapter: "all",
      model: "all",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "session-1",
    },
  });

  assert.equal(model.hasCost, false);
  assert.equal(model.costReporting.status, "not_reported");
  assert.match(model.costReporting.detail, /Claude Code PTY transcripts/);
});

test("buildInsightsModel filters by model and groups missing model attribution", () => {
  const model = buildInsightsModel({
    usage: [
      usage({ id: "known", model: "gpt-5.6-codex" }),
      usage({ id: "unknown", sessionId: "session-2", totalTokens: 20 }),
    ],
    sessions: [session(), session({ id: "session-2" })],
    hosts: [host()],
    filters: {
      adapter: "all",
      model: "gpt-5.6-codex",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "",
    },
  });

  assert.equal(model.totals.totalTokens, 125);
  assert.deepEqual(
    model.modelRows.map((row) => row.id),
    ["gpt-5.6-codex"],
  );
  assert.deepEqual(
    model.options.models.map((option) => option.id),
    ["all", "gpt-5.6-codex", "unknown"],
  );
});
