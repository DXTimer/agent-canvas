import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EventLevel,
  NormalizedEventType,
  ProviderInstanceRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { normalizeClaudeTranscriptEntry } from "../../terminal/claude-transcript-events";
import { createClaudeTranscriptIngestor } from "../../terminal/claude-transcript-ingestion";
import { createCliRuntimeProvider, type CliRuntimeDispatch } from "./cli-runtime-provider";
import { mapClaudeTranscriptEntry, type RuntimeEventEnvelope } from "./runtime-event-mappers";
import { projectRuntimeEvent, type ProjectedNormalizedEvent } from "./normalized-event-projection";

/**
 * HARD PARITY guard for the Claude transcript migration: transcript
 * summaries/bodies are REAL user/assistant content, so the projected
 * NormalizedEventRecord for a transcript entry MUST be byte-identical to the
 * legacy direct-record output. Here "legacy output" is reconstructed straight
 * from `normalizeClaudeTranscriptEntry` — exactly the {type, summary, body} the
 * old ingestor fed to `recordEvent`, with the recorder's default level "info" —
 * and compared field-for-field against `projectRuntimeEvent(mapClaudeTranscriptEntry(...))`.
 */

const TS = "2026-07-04T00:00:00.000Z";

const envelope: RuntimeEventEnvelope = {
  sessionId: "session-1",
  providerInstanceId: "claude-code",
  providerKind: "claude-code",
  timestamp: TS,
};

// The legacy direct-record shape for a transcript entry: normalize -> the exact
// {type, summary, body} passed to recordEvent, plus the recorder's default level.
function legacyRecord(entry: Record<string, unknown>): ProjectedNormalizedEvent {
  const normalized = normalizeClaudeTranscriptEntry(entry);
  if (!normalized) throw new Error("entry did not normalize");
  return {
    type: normalized.type,
    level: "info",
    summary: normalized.summary,
    body: normalized.body,
  };
}

function projectedRecord(entry: Record<string, unknown>): ProjectedNormalizedEvent {
  const events = mapClaudeTranscriptEntry(entry, envelope);
  expect(events).toHaveLength(1);
  const event = events[0]!;
  expect(event.type).toBe("message_chunk");
  expect(event.providerKind).toBe("claude-code");
  const projected = projectRuntimeEvent(event);
  if (!projected) throw new Error("event did not project");
  return projected;
}

describe("Claude transcript parity: projected record is byte-identical to the legacy direct record", () => {
  const assistantText = {
    type: "assistant",
    uuid: "u-text",
    message: { content: [{ type: "text", text: "Here is the answer you asked for." }] },
  };
  const toolUseOnly = {
    type: "assistant",
    uuid: "u-tool",
    message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
  };
  const mixedTextAndTool = {
    type: "assistant",
    uuid: "u-mixed",
    message: {
      content: [
        { type: "text", text: "Let me read that file." },
        { type: "tool_use", name: "Read", input: { file_path: "/tmp/x" } },
      ],
    },
  };
  const userText = {
    type: "user",
    uuid: "u-user",
    message: { content: [{ type: "text", text: "Please summarize the repo." }] },
  };

  test("assistant text entry", async () => {
    expect(projectedRecord(assistantText)).toEqual(legacyRecord(assistantText));
  });

  test("tool_use-only entry (folded into [tool: name] body)", async () => {
    const projected = projectedRecord(toolUseOnly);
    expect(projected).toEqual(legacyRecord(toolUseOnly));
    // The tool_use block is carried through as inline body text, exactly as
    // extractClaudeMessageText renders it (no standalone tool_call record).
    expect(projected.body).toContain("[tool: Bash]");
  });

  test("mixed text + tool_use entry", async () => {
    const projected = projectedRecord(mixedTextAndTool);
    expect(projected).toEqual(legacyRecord(mixedTextAndTool));
    expect(projected.body).toBe("Let me read that file.\n[tool: Read]");
  });

  test("user text entry", async () => {
    const projected = projectedRecord(userText);
    expect(projected).toEqual(legacyRecord(userText));
    expect(projected.summary.startsWith("User: ")).toBe(true);
  });

  test("non-content entry (meta) yields no event", async () => {
    expect(mapClaudeTranscriptEntry({ type: "assistant", isMeta: true }, envelope)).toHaveLength(0);
  });
});

// --- Integration: real ingestor -> real provider -> projection --------------

const instance: ProviderInstanceRecord = {
  id: "claude-code",
  kind: "claude-code",
  hostId: "host-1",
  label: "CLI runtime (test)",
  transport: "claude-pty",
  config: {},
  enabled: true,
  createdAt: TS,
  updatedAt: TS,
};

const noopDispatch: CliRuntimeDispatch = {
  start: () => {},
  resume: () => {},
  followUp: () => {},
  cleanup: () => {},
  fork: () => {},
};

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "context-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "t",
  prompt: "p",
  createdAt: TS,
  updatedAt: TS,
};

type RecordedEvent = {
  type: NormalizedEventType;
  level: EventLevel;
  summary: string;
  body?: string;
};

function buildHarness() {
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: noopDispatch,
    lookupSession: (id) => (id === session.id ? session : undefined),
    now: () => TS,
  });
  const projected: RecordedEvent[] = [];
  provider.onEvent((event) => {
    const p = projectRuntimeEvent(event);
    if (p) projected.push({ type: p.type, level: p.level, summary: p.summary, body: p.body });
  });
  // The ingestor's own recordEvent — must NEVER fire for transcript substance.
  const directRecorded: RecordedEvent[] = [];
  // A stand-in for the recorder's dedup store; seeded to simulate a
  // hook-derived event that already recorded the identical projected record.
  const alreadyRecorded = new Set<string>();
  const key = (type: string, summary: string, body?: string) => `${type}|${summary}|${body ?? ""}`;

  const transcriptSeen = new Map<string, Set<string>>();
  const ingestor = createClaudeTranscriptIngestor({
    transcriptSeen,
    recordEvent: (_sessionId, type, summary, options) => {
      directRecorded.push({ type, level: options?.level ?? "info", summary, body: options?.body });
    },
    recordUsageBatch: async () => [],
    eventAlreadyRecorded: (_sessionId, type, summary, body) =>
      alreadyRecorded.has(key(type, summary, body)),
    onTranscriptEntry: (sessionId, entry) => provider.ingestClaudeTranscriptEntry(sessionId, entry),
  });

  return { ingestor, projected, directRecorded, alreadyRecorded, key };
}

function writeTranscript(lines: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-parity-"));
  const path = join(dir, "transcript.jsonl");
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return path;
}

describe("Claude transcript ingestion: substance flows the canonical stream, not a direct record", () => {
  const entry = {
    type: "assistant",
    uuid: "u1",
    message: { content: [{ type: "text", text: "Hello from Claude." }] },
  };
  const expected = legacyRecord(entry);

  test("derives the message record via the projection and never records substance directly", async () => {
    const { ingestor, projected, directRecorded } = buildHarness();
    await ingestor.ingestClaudeTranscript(session.id, writeTranscript([entry]));

    // No direct record for transcript substance.
    expect(directRecorded).toHaveLength(0);
    // The projection derives the byte-identical `message` record.
    expect(projected).toHaveLength(1);
    expect(projected[0]).toEqual(expected);
  });

  test("transcriptSeen suppresses re-ingesting the same line", async () => {
    const { ingestor, projected } = buildHarness();
    const path = writeTranscript([entry]);
    await ingestor.ingestClaudeTranscript(session.id, path);
    expect(projected).toHaveLength(1);
    // Re-read the identical transcript: the per-session Set keys on the entry
    // uuid, so the line is skipped and no second event is emitted.
    await ingestor.ingestClaudeTranscript(session.id, path);
    expect(projected).toHaveLength(1);
  });

  test("historical normalized text cannot suppress a distinct source occurrence", async () => {
    const { ingestor, projected, alreadyRecorded, key } = buildHarness();
    // Simulate a previously-recorded event (e.g. a hook-derived one) with the
    // identical projected type/summary/body.
    alreadyRecorded.add(key(expected.type, expected.summary, expected.body));
    await ingestor.ingestClaudeTranscript(session.id, writeTranscript([entry]));
    expect(projected).toHaveLength(1);
  });
});
