import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EventLevel,
  NormalizedEventType,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { createMemoryJsonlCursorStore } from "../../terminal/jsonl-cursor-store";
import { createCodexJsonLineIngestor } from "../../runtime/codex-json-line-ingestion";
import type { LiveTerminalBackend } from "../../terminal/terminal-backend-types";
import { createClaudeHookEventIngestor } from "../../terminal/claude-hook-events";
import { createPtyTerminalRegistration } from "../../terminal/pty-terminal-registration";
import { createCliRuntimeProvider, type CliRuntimeDispatch } from "./cli-runtime-provider";
import { projectRuntimeEvent } from "./normalized-event-projection";

/**
 * Unified-pipeline guard: the source ingestors (Claude hooks, Codex JSON, PTY
 * chunks + terminal exit) are the SOLE producers of `RuntimeEvent`s, and the
 * `NormalizedEventRecord` is DERIVED from those events by the projection — never
 * recorded directly by the ingestor for a source event. Each case wires a real
 * production ingestor to a real `CliRuntimeProvider` via the tap callbacks
 * (exactly as `index.ts` does), subscribes the SAME projection consumer
 * `index.ts` wires, and asserts (a) the ingestor's own `recordEvent` is NOT
 * called for the source event and (b) the projected record preserves the coarse
 * type + level the legacy direct path produced.
 */

const instance: ProviderInstanceRecord = {
  id: "cli-test",
  kind: "codex-cli",
  hostId: "host-1",
  label: "CLI runtime (test)",
  transport: "codex-pty",
  config: {},
  enabled: true,
  createdAt: "2026-07-04T00:00:00.000Z",
  updatedAt: "2026-07-04T00:00:00.000Z",
};

const noopDispatch: CliRuntimeDispatch = {
  start: () => {},
  resume: () => {},
  followUp: () => {},
  cleanup: () => {},
  fork: () => {},
};

type RecordedEvent = {
  sessionId: string;
  type: NormalizedEventType;
  level: EventLevel;
  summary: string;
};

function buildPipeline(lookupSession: (id: string) => SessionRecord | undefined = () => undefined) {
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: noopDispatch,
    lookupSession,
    now: () => "2026-07-04T00:00:00.000Z",
  });
  const runtimeEvents: RuntimeEvent[] = [];
  // Mirror the single index.ts consumer: project every RuntimeEvent and derive
  // the NormalizedEventRecord from non-null projections.
  const projected: RecordedEvent[] = [];
  provider.onEvent((event) => {
    runtimeEvents.push(event);
    const p = projectRuntimeEvent(event);
    if (p)
      projected.push({
        sessionId: event.sessionId,
        type: p.type,
        level: p.level,
        summary: p.summary,
      });
  });
  return { provider, runtimeEvents, projected };
}

describe("unified pipeline: NormalizedEventRecord derived from the RuntimeEvent stream", () => {
  test("Claude hook ingestor emits a RuntimeEvent and does NOT record directly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-tap-"));
    const hookLog = join(dir, "hooks.jsonl");
    writeFileSync(
      hookLog,
      `${JSON.stringify({
        input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1" },
      })}\n`,
    );

    const { provider, runtimeEvents, projected } = buildPipeline();
    const directRecorded: RecordedEvent[] = [];

    const ingestClaudeHookEvents = createClaudeHookEventIngestor({
      state: { hookOffsets: createMemoryJsonlCursorStore(), hookSeen: new Map() },
      recordEvent: (sessionId, type, summary, options) => {
        directRecorded.push({ sessionId, type, level: options?.level ?? "info", summary });
      },
      updateSessionAdapterSessionId: () => {},
      ingestTranscriptFromHookRecord: () => {},
      // Same wiring as index.ts.
      onHookRecord: (sid, rec) => provider.ingestClaudeHookRecord(sid, rec),
    });

    await ingestClaudeHookEvents("session-1", hookLog);

    // The ingestor no longer records the source hook directly.
    expect(directRecorded).toHaveLength(0);

    // The canonical RuntimeEvent fires...
    expect(runtimeEvents).toHaveLength(1);
    expect(runtimeEvents[0]!.type).toBe("tool_call");
    if (runtimeEvents[0]!.type !== "tool_call") throw new Error("narrow");
    expect(runtimeEvents[0]!.name).toBe("Bash");
    expect(runtimeEvents[0]!.toolCallId).toBe("tu_1");

    // ...and the projected record preserves the legacy type/level.
    expect(projected).toHaveLength(1);
    expect(projected[0]!.type).toBe("tool_activity");
    expect(projected[0]!.level).toBe("info");
    expect(projected[0]!.sessionId).toBe("session-1");
  });

  test("Codex JSON ingestor emits a RuntimeEvent and does NOT record directly", async () => {
    const { provider, runtimeEvents, projected } = buildPipeline();
    const directRecorded: RecordedEvent[] = [];

    const { ingestCodexJsonLine } = createCodexJsonLineIngestor({
      recordEvent: (sessionId, type, summary, options) => {
        directRecorded.push({ sessionId, type, level: options?.level ?? "info", summary });
      },
      recordUsage: () => {},
      // Same wiring as index.ts, including the raw line for usage-id parity.
      onJsonEvent: (sid, event, rawLine) => provider.ingestCodexJsonEvent(sid, event, rawLine),
    });

    const rawLine = JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", id: "c1", command: "ls -la", exit_code: 0 },
    });
    ingestCodexJsonLine("session-1", rawLine);

    // No direct record for the source event.
    expect(directRecorded).toHaveLength(0);

    // Canonical RuntimeEvent + projected record.
    expect(runtimeEvents.map((e) => e.type)).toEqual(["tool_call"]);
    if (runtimeEvents[0]!.type !== "tool_call") throw new Error("narrow");
    expect(runtimeEvents[0]!.name).toBe("ls -la");
    expect(runtimeEvents[0]!.status).toBe("completed");
    expect(projected.map((p) => `${p.type}/${p.level}`)).toEqual(["tool_activity/info"]);
  });

  test("PTY registration derives chunk + exit records from the canonical stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pty-tap-"));
    const sessionRuntimeDir = join(dir, "runtime");
    mkdirSync(sessionRuntimeDir, { recursive: true });

    const session: SessionRecord = {
      id: "session-1",
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "claude-code",
      status: "running",
      title: "t",
      prompt: "p",
      createdAt: "2026-07-04T00:00:00.000Z",
      updatedAt: "2026-07-04T00:00:00.000Z",
    };

    const { provider, runtimeEvents, projected } = buildPipeline((id) =>
      id === session.id ? session : undefined,
    );
    const directRecorded: RecordedEvent[] = [];

    const hookIngestions: Array<{ recordHooks?: boolean }> = [];
    const registration = createPtyTerminalRegistration({
      liveTerminalSessions: new Map(),
      getSession: () => session,
      updateSessionAdapterSessionId: () => {},
      emitRuntimeEvent: (sessionId, event) => provider.ingestRuntimeEvent(sessionId, event),
      ingestClaudeHookEvents: (_sessionId, _hookLog, options) => {
        hookIngestions.push(options ?? {});
      },
      ingestCodexTerminalJsonLines: () => {},
      findCodexSessionId: () => "",
      // Same wiring as index.ts.
      onChunk: (sid, chunk) => provider.ingestPtyChunk(sid, chunk),
      onExit: (sid, outcome) => provider.ingestTerminalExit(sid, outcome.exitCode),
    });

    let dataListener: ((text: string) => void) | undefined;
    let exitListener: ((info: { exitCode: number | null }) => void) | undefined;
    const term: LiveTerminalBackend = {
      source: "test",
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: (listener) => {
        dataListener = listener;
      },
      onExit: (listener) => {
        exitListener = listener;
      },
    };

    registration.registerClaudeTerminal(
      session,
      term,
      { sessionRuntimeDir, hookLog: join(sessionRuntimeDir, "hooks.jsonl") },
      { summary: "connected", raw: {} },
    );

    expect(directRecorded).toHaveLength(0);
    expect(
      runtimeEvents.some((event) => event.type === "notice" && event.text.includes("connected")),
    ).toBe(true);
    directRecorded.length = 0;
    runtimeEvents.length = 0;
    projected.length = 0;

    // A terminal chunk: no direct record; derived via the projection instead. A
    // generic permission-looking chunk is now a soft notice (projects to
    // progress), not a phantom approval_request.
    expect(dataListener).toBeDefined();
    dataListener!("Claude needs your permission to run Bash. Approve? (y/n)");
    expect(directRecorded).toHaveLength(0);
    expect(runtimeEvents).toHaveLength(1);
    expect(runtimeEvents[0]!.type).toBe("notice");
    expect(projected.map((p) => `${p.type}/${p.level}`)).toEqual(["progress/info"]);
    await Bun.sleep(150);
    expect(hookIngestions).toEqual([{}, {}]);

    // A clean terminal exit derives session_finished/info from the stream.
    directRecorded.length = 0;
    runtimeEvents.length = 0;
    projected.length = 0;
    expect(exitListener).toBeDefined();
    exitListener!({ exitCode: 0 });
    await Bun.sleep(0);
    expect(directRecorded).toHaveLength(0);
    expect(projected.map((p) => `${p.type}/${p.level}`)).toEqual(["session_finished/info"]);
    expect(hookIngestions.slice(-2)).toEqual([{}, {}]);

    // A terminal backend exits only once. Register a fresh backend before
    // checking that a separate failure exit derives session_failed/error.
    registration.registerClaudeTerminal(
      session,
      term,
      { sessionRuntimeDir, hookLog: join(sessionRuntimeDir, "hooks.jsonl") },
      { summary: "reconnected", raw: {} },
    );
    projected.length = 0;
    exitListener!({ exitCode: 1 });
    await Bun.sleep(0);
    expect(projected.map((p) => `${p.type}/${p.level}`)).toEqual(["session_failed/error"]);
  });
});
