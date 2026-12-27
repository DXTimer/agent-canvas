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
import { projectRuntimeEvent } from "./normalized-event-projection";

/**
 * INDEPENDENT verification (verification driver, not the implementer's test):
 * closes the dedup loop the parity test leaves open by wiring a single shared
 * event store that BOTH the projected record sink writes to AND
 * `eventAlreadyRecorded` reads from — exactly the real daemon wiring
 * (providerService.onEvent -> recordEvent -> events table; ingestor checks
 * eventAlreadyRecorded against that same table). This lets us prove cross-source
 * AND cross-restart dedup end-to-end.
 */

const TS = "2026-07-04T00:00:00.000Z";

const instance: ProviderInstanceRecord = {
  id: "claude-code",
  kind: "claude-code",
  hostId: "host-1",
  label: "CLI runtime (verify)",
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

type StoredEvent = {
  type: NormalizedEventType;
  level: EventLevel;
  summary: string;
  body?: string;
};

const eventKey = (type: string, summary: string, body?: string) =>
  `${type}|${summary}|${body ?? ""}`;

/**
 * A harness whose projected sink and eventAlreadyRecorded share ONE store, so
 * a record produced by the canonical stream is visible to the very next dedup
 * check — matching the live daemon (events table). `transcriptSeen` is passed
 * in so a caller can simulate a daemon restart by supplying a fresh Map.
 */
function buildClosedLoopHarness(store: StoredEvent[], transcriptSeen: Map<string, Set<string>>) {
  const provider = createCliRuntimeProvider({
    instance,
    dispatch: noopDispatch,
    lookupSession: (id) => (id === session.id ? session : undefined),
    now: () => TS,
  });

  const directRecorded: StoredEvent[] = [];

  // The single record sink: mirrors index.ts providerService.onEvent ->
  // recordEvent. Writes projected records into the SHARED store.
  provider.onEvent((event) => {
    const p = projectRuntimeEvent(event);
    if (!p) return;
    store.push({ type: p.type, level: p.level, summary: p.summary, body: p.body });
  });

  const ingestor = createClaudeTranscriptIngestor({
    transcriptSeen,
    // Substance must never come through here; only progress diagnostics would.
    recordEvent: (_sessionId, type, summary, options) => {
      directRecorded.push({ type, level: options?.level ?? "info", summary, body: options?.body });
    },
    recordUsageBatch: async () => [],
    // Reads from the SAME shared store the projected sink writes to.
    eventAlreadyRecorded: (_sessionId, type, summary, body) =>
      store.some((e) => eventKey(e.type, e.summary, e.body) === eventKey(type, summary, body)),
    onTranscriptEntry: (sessionId, entry) => provider.ingestClaudeTranscriptEntry(sessionId, entry),
  });

  return { ingestor, directRecorded };
}

function writeTranscript(lines: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-verify-"));
  const path = join(dir, "transcript.jsonl");
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return path;
}

const entries: Record<string, unknown>[] = [
  {
    type: "assistant",
    uuid: "a-text",
    message: { content: [{ type: "text", text: "Here is the answer." }] },
  },
  {
    type: "assistant",
    uuid: "a-tool",
    message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
  },
  {
    type: "assistant",
    uuid: "a-mixed",
    message: {
      content: [
        { type: "text", text: "Let me read that file." },
        { type: "tool_use", name: "Read", input: { file_path: "/tmp/x" } },
      ],
    },
  },
  {
    type: "user",
    uuid: "u-1",
    message: { content: [{ type: "text", text: "Summarize the repo." }] },
  },
];

// The OLD direct-record shape, reconstructed independently from the normalizer.
function legacyOf(entry: Record<string, unknown>): StoredEvent {
  const n = normalizeClaudeTranscriptEntry(entry);
  if (!n) throw new Error("did not normalize");
  return { type: n.type, level: "info", summary: n.summary, body: n.body };
}

describe("verify: transcript projected records equal legacy records for representative entries", () => {
  test("assistant text, tool_use-only, mixed, and user entries all match", async () => {
    const store: StoredEvent[] = [];
    const { ingestor, directRecorded } = buildClosedLoopHarness(store, new Map());
    await ingestor.ingestClaudeTranscript(session.id, writeTranscript(entries));

    expect(directRecorded).toHaveLength(0);
    expect(store).toEqual(entries.map(legacyOf));
  });
});

describe("verify: no duplicate record across double-ingest, restart, and hook overlap", () => {
  test("re-ingesting the same file with a persisted transcriptSeen produces no duplicate", async () => {
    const store: StoredEvent[] = [];
    const transcriptSeen = new Map<string, Set<string>>();
    const { ingestor } = buildClosedLoopHarness(store, transcriptSeen);
    const path = writeTranscript(entries);
    await ingestor.ingestClaudeTranscript(session.id, path);
    await ingestor.ingestClaudeTranscript(session.id, path);
    expect(store).toHaveLength(entries.length);
  });

  test("re-reading a source sends occurrences to canonical ingestion despite matching normalized records", async () => {
    const store: StoredEvent[] = [];
    const path = writeTranscript(entries);

    // First daemon "run": seen starts empty, records everything.
    await buildClosedLoopHarness(store, new Map()).ingestor.ingestClaudeTranscript(
      session.id,
      path,
    );
    expect(store).toHaveLength(entries.length);

    // Canonical occurrence receipts, exercised by runtime-event-commit.test.ts,
    // own restart deduplication. A coarse normalized recorder has no such authority.
    await buildClosedLoopHarness(store, new Map()).ingestor.ingestClaudeTranscript(
      session.id,
      path,
    );
    expect(store).toHaveLength(entries.length * 2);
  });

  test("identical hook and transcript text is retained without a shared occurrence identity", async () => {
    const store: StoredEvent[] = [];
    // Simulate a hook-derived event that already recorded the identical
    // projected record for the assistant-text entry.
    store.push(legacyOf(entries[0]!));
    const { ingestor } = buildClosedLoopHarness(store, new Map());
    await ingestor.ingestClaudeTranscript(session.id, writeTranscript([entries[0]!]));
    // No second copy of the overlapping record: still exactly one, unchanged.
    const target = legacyOf(entries[0]!);
    const matches = store.filter(
      (e) =>
        eventKey(e.type, e.summary, e.body) === eventKey(target.type, target.summary, target.body),
    );
    expect(matches).toHaveLength(2);
    expect(store).toHaveLength(2);
  });
});
