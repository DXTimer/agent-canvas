import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionEventRecorder, type EventRecorderDatabase } from "../sessions/event-recorder";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { listUsage } from "../sessions/store";
import { recordRuntimeEventUsage } from "./runtime-event-usage";

const runLive = process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE === "1" ? test : test.skip;

runLive(
  "real Claude SDK cost and model usage reaches the reporting store",
  async () => {
    const now = () => new Date().toISOString();
    const session: SessionRecord = {
      id: `live-insights-${Date.now()}`,
      hostId: "local",
      contextId: "ctx-live-insights",
      runtimeAdapter: "claude-code",
      status: "running",
      title: "Claude SDK insights acceptance",
      prompt: "Reply with exactly one word: pong",
      createdAt: now(),
      updatedAt: now(),
    };
    const context: FilesystemContextRecord = {
      id: session.contextId,
      hostId: session.hostId,
      path: process.cwd(),
      type: "repo_worktree",
      label: "worktree",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-sdk-insights-live",
      kind: "claude-code",
      hostId: session.hostId,
      label: "Claude SDK insights (live)",
      transport: "claude-sdk",
      config: {},
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };

    const sqlite = new Database(":memory:");
    initializeDaemonDatabase(sqlite);
    const db = sqlite as unknown as EventRecorderDatabase;
    const recorder = createSessionEventRecorder({
      db,
      client: createLoopbackDbClient(db),
      rawEventDir: mkdtempSync(join(tmpdir(), "agent-canvas-live-insights-")),
      getSession: (sessionId) => (sessionId === session.id ? session : undefined),
      emitDelta: () => undefined,
      createAttentionFromEventAsync: async () => undefined,
      now,
    });
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: (sessionId) => (sessionId === session.id ? session : undefined),

      updateAdapterSessionId: () => undefined,
      now,
    });
    let finished = false;
    provider.onEvent((event) => {
      recordRuntimeEventUsage(event, recorder.recordUsage);
      if (event.type === "turn_finished") finished = true;
    });

    const binding = provider.startSession({
      session,
      context,
      request: { runtimeAdapter: "claude-code", prompt: session.prompt },
    });
    try {
      expect(await waitFor(() => finished, 80_000)).toBe(true);
      const rows = listUsage(db, session.id);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.runtimeAdapter === "claude-code")).toBe(true);
      expect(rows.some((row) => row.model && row.model !== "unknown")).toBe(true);
      expect(rows.some((row) => typeof row.totalCostUsd === "number")).toBe(true);
      expect(rows.reduce((sum, row) => sum + (row.totalCostUsd ?? 0), 0)).toBeGreaterThan(0);
    } finally {
      await provider.stopSession(binding);
      sqlite.close();
    }
  },
  90_000,
);

async function waitFor(predicate: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}
