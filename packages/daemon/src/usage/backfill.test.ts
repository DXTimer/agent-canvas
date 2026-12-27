import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { createUsageBackfillActions } from "./backfill";
import type { UsageAccountingRecord } from "../runtime/usage-accounting";

const session = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  title: "Codex",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  ...overrides,
});

await test("usage backfill scans Codex runtime logs without duplicating stable ids", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-backfill-"));
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  const runDir = join(runtimeDir, "codex-cli", "session-1", "run-1");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "events.jsonl"),
    `${JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30 },
    })}\n`,
  );

  const records = new Map<string, UsageAccountingRecord>();
  const actions = createUsageBackfillActions({
    rawEventDir,
    runtimeDir,
    listSessions: () => [session()],
    ingestKnownClaudeRuntimeFiles: () => undefined,
    recordUsage: (_sessionId, usage, options) => {
      if (options?.idSeed) records.set(options.idSeed, usage);
    },
  });

  await actions.backfillUsage();
  await actions.backfillUsage();

  assert.equal(records.size, 1);
  assert.equal([...records.values()][0].totalTokens, 130);
});

await test("usage backfill scans raw events only for Codex sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-backfill-"));
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  const rawEvent = JSON.stringify({
    value: {
      event: {
        type: "turn.completed",
        usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30 },
      },
    },
  });
  writeFileSync(join(rawEventDir, "codex-session.jsonl"), `${rawEvent}\n`);
  writeFileSync(join(rawEventDir, "claude-session.jsonl"), `${rawEvent}\n`);

  const records: Array<{ sessionId: string; usage: UsageAccountingRecord }> = [];
  const actions = createUsageBackfillActions({
    rawEventDir,
    runtimeDir,
    listSessions: () => [
      session({ id: "codex-session" }),
      session({ id: "claude-session", runtimeAdapter: "claude-code" }),
    ],
    ingestKnownClaudeRuntimeFiles: () => undefined,
    recordUsage: (sessionId, usage) => records.push({ sessionId, usage }),
  });

  await actions.backfillUsage();

  assert.equal(records.length, 1);
  assert.equal(records[0].sessionId, "codex-session");
  assert.equal(records[0].usage.totalTokens, 130);
});

await test("usage backfill reads a final Codex JSONL record without a trailing newline", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-backfill-"));
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  const runDir = join(runtimeDir, "codex-cli", "session-1", "run-1");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "events.jsonl"),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 9, cached_input_tokens: 4, output_tokens: 2 },
    }),
  );

  const records: UsageAccountingRecord[] = [];
  const actions = createUsageBackfillActions({
    rawEventDir,
    runtimeDir,
    listSessions: () => [session()],
    ingestKnownClaudeRuntimeFiles: () => undefined,
    recordUsage: (_sessionId, usage) => records.push(usage),
  });

  await actions.backfillUsage();

  assert.equal(records.length, 1);
  assert.equal(records[0].totalTokens, 11);
});

await test("usage backfill scans Codex rollout files by adapter session id", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-backfill-"));
  const previousCodexHome = process.env.CODEX_HOME;
  const codexHome = join(root, "codex-home");
  process.env.CODEX_HOME = codexHome;
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  const sessionDir = join(codexHome, "sessions", "2026", "07", "02");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "rollout.jsonl"),
    `${JSON.stringify({
      type: "session_meta",
      payload: {
        session_id: "codex-adapter-session",
        cwd: "/tmp/project",
      },
    })}\n${JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 400,
            cached_input_tokens: 100,
            output_tokens: 25,
            reasoning_output_tokens: 5,
            total_tokens: 425,
          },
        },
      },
    })}\n`,
  );

  const records = new Map<string, UsageAccountingRecord>();
  const actions = createUsageBackfillActions({
    rawEventDir,
    runtimeDir,
    listSessions: () => [session({ adapterSessionId: "codex-adapter-session" })],
    ingestKnownClaudeRuntimeFiles: () => undefined,
    recordUsage: (_sessionId, usage, options) => {
      if (options?.idSeed) records.set(options.idSeed, usage);
    },
  });

  try {
    await actions.backfillUsage();
    await actions.backfillUsage();
  } finally {
    if (previousCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousCodexHome;
    }
  }

  assert.equal(records.size, 1);
  assert.equal([...records.values()][0].totalTokens, 425);
});
