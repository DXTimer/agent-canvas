import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryJsonlCursorStore } from "./jsonl-cursor-store";
import { createClaudeHookEventIngestor } from "./claude-hook-events";
import { consumeAppendedJsonl } from "./jsonl-tail";
import { readRuntimeJsonlPage } from "./runtime-jsonl-reader";
import { claudeNativeTaskFacts } from "./claude-native-task-facts";
import type { DbClient } from "../db/worker/db-client";
import {
  type ClaudeUsageEntry,
  claudeTranscriptStateKey,
  createClaudeTranscriptIngestor,
} from "./claude-transcript-ingestion";

function tempFile(name: string) {
  return join(mkdtempSync(join(tmpdir(), "claude-incremental-")), name);
}

function transcriptEntry(uuid: string, text: string) {
  return {
    type: "assistant",
    uuid,
    message: { content: [{ type: "text", text }] },
  };
}

describe("Claude transcript ingestion cursors", () => {
  test("interrupted metadata repair finishes after known jobs clear and discovers surviving native work beyond the tail", async () => {
    const path = tempFile("interrupted-task-repair.jsonl");
    writeFileSync(
      path,
      [
        {
          type: "attachment",
          uuid: "finished-proof",
          attachment: {
            type: "queued_command",
            origin: { kind: "task-notification" },
            prompt:
              "<task-notification><task-id>finished</task-id><status>completed</status></task-notification>",
          },
        },
        {
          type: "attachment",
          uuid: "surviving-proof",
          attachment: {
            type: "task_status",
            taskId: "surviving",
            taskType: "local_bash",
            status: "running",
          },
        },
        ...Array.from({ length: 160 }, () => ({
          type: "assistant",
          message: { content: [{ type: "text", text: "x".repeat(2048) }] },
        })),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const offsets = createMemoryJsonlCursorStore();
    const key = claudeTranscriptStateKey("s", path);
    await offsets.persist(key, consumeAppendedJsonl(path, 0, () => {}).cursor);
    const delivered: string[] = [];
    let pending = true,
      fail = true;
    const make = () =>
      createClaudeTranscriptIngestor({
        transcriptSeen: new Map(),
        transcriptOffsets: offsets,
        recordEvent() {},
        async recordUsageBatch() {
          return [];
        },
        eventAlreadyRecorded: () => false,
        taskFactRecoveryIds: () => (pending ? ["finished"] : []),
        onTranscriptEntry(_id, entry) {
          if (entry.uuid === "finished-proof") pending = false;
          if (entry.uuid === "surviving-proof" && fail)
            throw new Error("interrupted after a committed completion");
          delivered.push(String(entry.uuid));
        },
      });
    await make().ingestClaudeTranscript("s", path);
    expect(pending).toBe(false);
    expect(offsets.get(key)?.claudeTaskFactsVersion).toBeUndefined();
    fail = false;
    await make().ingestClaudeTranscript("s", path);
    expect(delivered).toEqual(["finished-proof", "surviving-proof"]);
    expect(offsets.get(key)?.claudeTaskFactsVersion).toBe(2);
  });
  test("legacy commands launched inside subagents repair in their child scope without reopening the session", async () => {
    const root = tempFile("parent.jsonl");
    const directory = join(root.slice(0, -".jsonl".length), "subagents");
    mkdirSync(directory, { recursive: true });
    const child = join(directory, "agent-child.jsonl");
    writeFileSync(root, JSON.stringify({ type: "system" }) + "\n");
    writeFileSync(
      child,
      JSON.stringify({
        type: "attachment",
        uuid: "nested-proof",
        attachment: {
          type: "queued_command",
          origin: { kind: "task-notification", producer: "session-task" },
          prompt:
            "<task-notification><task-id>nested-shell</task-id><status>completed</status></task-notification>",
        },
      }) + "\n",
    );
    const offsets = createMemoryJsonlCursorStore();
    for (const path of [root, child])
      await offsets.persist(
        claudeTranscriptStateKey("s", path),
        consumeAppendedJsonl(path, 0, () => {}).cursor,
      );
    const delivered: unknown[] = [];
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: offsets,
      recordEvent() {},
      async recordUsageBatch() {
        return [];
      },
      eventAlreadyRecorded: () => false,
      taskFactRecoveryIds: (_id, childId) => (childId === "child" ? ["nested-shell"] : []),
      onTranscriptEntry(_id, entry, _source, options) {
        expect(options?.runtimeStatusOnly).toBe(true);
        expect(entry).toMatchObject({ isSidechain: true, agentId: "child", sessionId: "parent" });
        delivered.push(entry.uuid);
      },
    });
    await ingestor.ingestClaudeTranscript("s", root);
    await ingestor.ingestClaudeTranscript("s", root);
    expect(delivered).toEqual(["nested-proof"]);
  });
  test("legacy native task repair uses bounded metadata pages once and keeps failure retries durable", async () => {
    const path = tempFile("legacy-native-tasks.jsonl");
    const completion = {
      type: "attachment",
      uuid: "old-task-proof",
      timestamp: "2026-10-18T00:00:01Z",
      attachment: {
        type: "queued_command",
        origin: { kind: "task-notification", producer: "session-task" },
        prompt:
          "<task-notification><task-id>finished</task-id><status>completed</status></task-notification>",
      },
    };
    writeFileSync(
      path,
      [
        completion,
        ...Array.from({ length: 300 }, (_, index) => ({
          type: "assistant",
          uuid: `old-${index}`,
          message: { content: [{ type: "text", text: "x".repeat(2048) }] },
        })),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const offsets = createMemoryJsonlCursorStore();
    const key = claudeTranscriptStateKey("s", path);
    await offsets.persist(key, consumeAppendedJsonl(path, 0, () => {}).cursor);
    const operations: { ids?: string[]; records: number; bytes: number }[] = [];
    const emitted: string[] = [];
    let lookups = 0,
      usage = 0,
      fail = true;
    const make = () =>
      createClaudeTranscriptIngestor({
        transcriptSeen: new Map(),
        transcriptOffsets: offsets,
        reader: {
          async call(_operation: string, input: Parameters<typeof readRuntimeJsonlPage>[0]) {
            const page = readRuntimeJsonlPage(input)!;
            operations.push({
              ids: input.taskFactIds,
              records: page.result.linesRead,
              bytes: page.result.bytesRead,
            });
            return page;
          },
        } as unknown as DbClient,
        recordEvent() {},
        async recordUsageBatch() {
          usage++;
          return [];
        },
        eventAlreadyRecorded: () => false,
        taskFactRecoveryIds() {
          lookups++;
          return ["finished"];
        },
        onTranscriptEntry(_session, entry, _source, options) {
          expect(options).toMatchObject({ runtimeStatusOnly: true, rootWaitsMayResolve: false });
          expect(claudeNativeTaskFacts(entry)).toHaveLength(1);
          if (fail) throw new Error("simulated admission failure");
          emitted.push(String(entry.uuid));
        },
      });
    await make().ingestClaudeTranscript("s", path);
    expect(offsets.get(key)?.claudeTaskFactsVersion).toBeUndefined();
    fail = false;
    const repaired = make();
    await repaired.ingestClaudeTranscript("s", path);
    expect(emitted).toEqual(["old-task-proof"]);
    expect(offsets.get(key)?.claudeTaskFactsVersion).toBe(2);
    expect(usage).toBe(0);
    const recoveryReads = operations.filter((op) => op.ids).length;
    await repaired.ingestClaudeTranscript("s", path);
    await make().ingestClaudeTranscript("s", path);
    expect(lookups).toBe(2); // Failed admission retries; completed repair survives daemon recreation.
    expect(operations.filter((op) => op.ids)).toHaveLength(recoveryReads);
    expect(operations.every((op) => op.records <= 128)).toBe(true);
    expect(emitted).toEqual(["old-task-proof"]);
  });
  test("tool-result-only entries reach native ingestion and old waits get one bounded status repair without replaying usage", async () => {
    const path = tempFile("status-repair.jsonl");
    const final = {
      ...transcriptEntry("native-final", "Finished"),
      parentUuid: "native-result",
      sessionId: "native",
      timestamp: "2026-10-17T00:00:01Z",
      message: {
        id: "msg-real",
        model: "claude",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Finished" }],
      },
    };
    const result = {
      type: "user",
      uuid: "native-result",
      parentUuid: "prompt",
      message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "OK" }] },
    };
    const prompt = {
      type: "user",
      uuid: "prompt",
      promptSource: "sdk",
      message: { content: "Run the test" },
    };
    writeFileSync(
      path,
      JSON.stringify({ type: "system", padding: "x".repeat(128 * 1024) }) +
        "\n" +
        JSON.stringify(prompt) +
        "\n" +
        JSON.stringify({ type: "system", padding: "x".repeat(96 * 1024) }) +
        "\n" +
        JSON.stringify(result) +
        "\n" +
        JSON.stringify(final) +
        "\n",
    );
    const offsets = createMemoryJsonlCursorStore();
    const emitted: string[] = [];
    const common = {
      transcriptSeen: new Map<string, Set<string>>(),
      transcriptOffsets: offsets,
      recordEvent() {},
      async recordUsageBatch() {
        return [];
      },
      eventAlreadyRecorded() {
        return false;
      },
    };
    await createClaudeTranscriptIngestor({
      ...common,
      onTranscriptEntry: (_id, entry) => {
        emitted.push(String(entry.uuid));
      },
    }).ingestClaudeTranscript("s", path);
    expect(emitted).toEqual(["prompt", "native-result", "native-final"]);
    // An old cursor has no prompt ancestry. The real failing turn was 77 KiB,
    // just beyond the previous recovery window.
    const key = claudeTranscriptStateKey("s", path);
    await offsets.persist(key, { ...offsets.get(key)!, claudeTurnOrigin: undefined });
    emitted.length = 0;
    const repaired = createClaudeTranscriptIngestor({
      ...common,
      needsStatusReconciliation: () => true,
      onTranscriptEntry: (_id, entry, _source, options) => {
        expect(options?.runtimeStatusOnly).toBe(true);
        expect(options?.rootWaitsMayResolve).toBe(true);
        emitted.push(String(entry.uuid));
      },
    });
    await repaired.ingestClaudeTranscript("s", path);
    await repaired.ingestClaudeTranscript("s", path);
    expect(emitted).toEqual(["native-final"]);
    expect(offsets.get(key)?.claudeTurnOrigin?.kind).toBe("user");
  });
  test("background callback finals cannot resolve root input and genuine ancestry survives a cursor restart", async () => {
    const path = tempFile("causal-status.jsonl");
    const prompt = {
      type: "user",
      uuid: "prompt",
      promptSource: "sdk",
      message: { content: "Work" },
    };
    writeFileSync(
      path,
      JSON.stringify(prompt) +
        "\n" +
        JSON.stringify({ type: "attachment", uuid: "attachment", parentUuid: "prompt" }) +
        "\n",
    );
    const offsets = createMemoryJsonlCursorStore();
    const observed: { id: unknown; mayResolve: boolean }[] = [];
    const make = () =>
      createClaudeTranscriptIngestor({
        transcriptSeen: new Map(),
        transcriptOffsets: offsets,
        recordEvent() {},
        async recordUsageBatch() {
          return [];
        },
        eventAlreadyRecorded() {
          return false;
        },
        onTranscriptEntry: (_id, entry, _source, options) => {
          observed.push({ id: entry.uuid, mayResolve: Boolean(options?.rootWaitsMayResolve) });
        },
      });
    await make().ingestClaudeTranscript("s", path);
    const final = (uuid: string, parentUuid: string) => ({
      type: "assistant",
      uuid,
      parentUuid,
      message: { id: uuid, model: "claude", stop_reason: "end_turn", content: [] },
    });
    const rows = [
      final("main-final", "attachment"),
      {
        type: "user",
        uuid: "background",
        parentUuid: "main-final",
        promptSource: "system",
        origin: { kind: "task-notification" },
        message: { content: "Background work finished" },
      },
      final("notification-final", "background"),
    ];
    appendFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    await make().ingestClaudeTranscript("s", path);
    expect(observed).toEqual([
      { id: "prompt", mayResolve: true },
      { id: "main-final", mayResolve: true },
      { id: "background", mayResolve: false },
      { id: "notification-final", mayResolve: false },
    ]);
  });
  test("turn catch-up preserves future records behind the byte cursor", async () => {
    const path = tempFile("bounded-transcript.jsonl");
    const rows = [
      { ...transcriptEntry("first-turn", "first"), timestamp: "2026-10-02T00:00:01Z" },
      { ...transcriptEntry("second-turn", "second"), timestamp: "2026-10-02T00:00:03Z" },
    ];
    const lines = rows.map((row) => JSON.stringify(row) + "\n");
    writeFileSync(path, lines.join(""));
    const offsets = createMemoryJsonlCursorStore();
    const emitted: string[] = [];
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: offsets,
      recordEvent: () => {},
      recordUsageBatch: async () => [],
      eventAlreadyRecorded: () => false,
      onTranscriptEntry: (_id, entry) => {
        emitted.push(String(entry.uuid));
      },
    });
    await ingestor.ingestClaudeTranscript("s", path, "2026-10-02T00:00:02Z");
    expect(emitted).toEqual(["first-turn"]);
    expect(offsets.get(claudeTranscriptStateKey("s", path))?.offset).toBe(
      Buffer.byteLength(lines[0]!),
    );
    await ingestor.ingestClaudeTranscript("s", path);
    expect(emitted).toEqual(["first-turn", "second-turn"]);
    expect(offsets.get(claudeTranscriptStateKey("s", path))?.offset).toBe(
      Buffer.byteLength(lines.join("")),
    );
  });
  test("parses only appended records and resets safely after truncation", async () => {
    const path = tempFile("transcript.jsonl");
    const first = transcriptEntry("first", "héllo");
    const second = transcriptEntry("second", "next");
    const replacement = transcriptEntry("replacement", "after truncate");
    writeFileSync(path, `${JSON.stringify(first)}\n`);

    const emitted: string[] = [];
    const offsets = createMemoryJsonlCursorStore();
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: offsets,
      recordEvent: () => {},
      recordUsageBatch: async () => [],
      eventAlreadyRecorded: () => false,
      onTranscriptEntry: (_sessionId, entry) => emitted.push(String(entry.uuid)),
    });

    await ingestor.ingestClaudeTranscript("session-1", path);
    await ingestor.ingestClaudeTranscript("session-1", path);
    expect(emitted).toEqual(["first"]);

    appendFileSync(path, `${JSON.stringify(second)}\n`);
    await ingestor.ingestClaudeTranscript("session-1", path);
    expect(emitted).toEqual(["first", "second"]);
    expect(offsets.get(claudeTranscriptStateKey("session-1", path))?.offset).toBe(
      Buffer.byteLength(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
    );

    truncateSync(path, 0);
    appendFileSync(path, `${JSON.stringify(replacement)}\n`);
    await ingestor.ingestClaudeTranscript("session-1", path);
    expect(emitted).toEqual(["first", "second", "replacement"]);
  });

  test("discovers workflow children and refreshes their cumulative usage live", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-workflow-live-"));
    const parentId = "parent-adapter-session";
    const parentTranscript = join(root, `${parentId}.jsonl`);
    const workflowDir = join(root, parentId, "subagents", "workflows", "wf_live");
    const childTranscript = join(workflowDir, "agent-child-1.jsonl");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(
      parentTranscript,
      `${JSON.stringify({
        type: "user",
        sessionId: parentId,
        uuid: "workflow-launch",
        toolUseResult: {
          status: "async_launched",
          taskType: "local_workflow",
          taskId: "task-live",
          workflowName: "live-workflow",
          runId: "wf_live",
          transcriptDir: workflowDir,
        },
      })}\n`,
    );
    writeFileSync(
      join(workflowDir, "agent-child-1.meta.json"),
      JSON.stringify({ agentType: "general-purpose", model: "opus" }),
    );
    const childEntry = (uuid: string, outputTokens: number) => ({
      type: "assistant",
      uuid,
      sessionId: parentId,
      agentId: "child-1",
      isSidechain: true,
      message: {
        id: "msg-live",
        model: "claude-opus-4-8",
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 200,
          output_tokens: outputTokens,
        },
      },
    });
    writeFileSync(childTranscript, `${JSON.stringify(childEntry("fragment-1", 5))}\n`);

    const usage: Array<{
      record: ClaudeUsageEntry["usage"];
      options: ClaudeUsageEntry["options"];
    }> = [];
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: createMemoryJsonlCursorStore(),
      recordEvent: () => {},
      recordUsageBatch: async (entries) => {
        for (const entry of entries) usage.push({ record: entry.usage, options: entry.options });
      },
      eventAlreadyRecorded: () => false,
    });

    await ingestor.ingestClaudeTranscript("session-1", parentTranscript);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.record).toMatchObject({
      totalTokens: 307,
      model: "claude-opus-4-8",
      metadata: {
        usageRelation: "child",
        childSessionId: "child-1",
        childAgentType: "general-purpose",
        workflowRunId: "wf_live",
        workflowTaskId: "task-live",
        workflowName: "live-workflow",
      },
    });
    expect(usage[0]?.options?.replaceExisting).toBe(true);

    appendFileSync(childTranscript, `${JSON.stringify(childEntry("fragment-2", 80))}\n`);
    await ingestor.ingestClaudeTranscript("session-1", parentTranscript);
    expect(usage).toHaveLength(2);
    expect(usage[1]?.record.totalTokens).toBe(382);
    expect(usage[1]?.options?.idSeed).toBe(usage[0]?.options?.idSeed);

    await ingestor.ingestClaudeTranscript("session-1", parentTranscript);
    expect(usage).toHaveLength(2);
  });

  test("discovers direct subagents and tails their usage before completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-direct-child-live-"));
    const parentId = "parent-adapter-session";
    const parentTranscript = join(root, `${parentId}.jsonl`);
    const subagentsDir = join(root, parentId, "subagents");
    const childTranscript = join(subagentsDir, "agent-child-direct.jsonl");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(parentTranscript, `${JSON.stringify(transcriptEntry("parent", "working"))}\n`);
    writeFileSync(
      join(subagentsDir, "agent-child-direct.meta.json"),
      JSON.stringify({ agentType: "Explore", model: "sonnet" }),
    );
    writeFileSync(
      childTranscript,
      `${JSON.stringify({
        type: "assistant",
        uuid: "direct-fragment",
        sessionId: parentId,
        agentId: "child-direct",
        isSidechain: true,
        message: {
          id: "msg-direct",
          model: "claude-sonnet-5",
          usage: {
            input_tokens: 3,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 20,
            output_tokens: 7,
          },
        },
      })}\n`,
    );

    const usage: Array<ClaudeUsageEntry["usage"]> = [];
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: createMemoryJsonlCursorStore(),
      recordEvent: () => {},
      recordUsageBatch: async (entries) => {
        for (const entry of entries) usage.push(entry.usage);
      },
      eventAlreadyRecorded: () => false,
    });

    await ingestor.ingestClaudeTranscript("session-1", parentTranscript);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      totalTokens: 40,
      model: "claude-sonnet-5",
      metadata: {
        usageRelation: "child",
        usageKind: "child_request",
        childSessionId: "child-direct",
        childAgentType: "Explore",
        parentAdapterSessionId: parentId,
      },
    });
    expect(usage[0]?.metadata?.workflowRunId).toBeUndefined();
  });
});

describe("Claude hook transcript scheduling", () => {
  test("ingests a repeated transcript path once per batch and once per settled refresh", async () => {
    const hookLog = tempFile("hooks.jsonl");
    const transcriptPath = tempFile("transcript.jsonl");
    const hooks = Array.from({ length: 1_000 }, (_, index) => ({
      timestamp: `2026-07-25T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
      input: {
        session_id: "session-1",
        transcript_path: transcriptPath,
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_use_id: `tool-${index}`,
      },
    }));
    writeFileSync(hookLog, `${hooks.map((hook) => JSON.stringify(hook)).join("\n")}\n`);

    const transcriptIngestions: string[] = [];
    const hookRecords: string[] = [];
    const state = {
      hookOffsets: createMemoryJsonlCursorStore(),
      hookSeen: new Map<string, Set<string>>(),
    };
    const ingest = createClaudeHookEventIngestor({
      state,
      recordEvent: () => {},
      updateSessionAdapterSessionId: () => {},
      ingestTranscriptFromHookRecord: (_sessionId, hookRecord) => {
        transcriptIngestions.push(String(hookRecord.input?.transcript_path));
      },
      onHookRecord: (_sessionId, hookRecord) => {
        hookRecords.push(String(hookRecord.input?.tool_use_id));
      },
    });

    await ingest("session-1", hookLog);
    expect(hookRecords).toHaveLength(1_000);
    expect(transcriptIngestions).toEqual([transcriptPath]);

    await ingest("session-1", hookLog);
    expect(hookRecords).toHaveLength(1_000);
    expect(transcriptIngestions).toEqual([transcriptPath, transcriptPath]);

    await ingest("session-1", hookLog, { recordHooks: false });
    expect(transcriptIngestions).toEqual([transcriptPath, transcriptPath, transcriptPath]);

    const recoveredIngestions: string[] = [];
    const recovered = createClaudeHookEventIngestor({
      state: {
        hookOffsets: state.hookOffsets,
        hookSeen: new Map(),
      },
      recordEvent: () => {},
      updateSessionAdapterSessionId: () => {},
      ingestTranscriptFromHookRecord: (_sessionId, hookRecord) => {
        recoveredIngestions.push(String(hookRecord.input?.transcript_path));
      },
    });

    // A restarted daemon has the persisted byte cursor but not the in-memory
    // latest-path cache. It recovers that path from the final hook record and
    // can continue settled transcript refreshes without scanning 1,000 hooks.
    await recovered("session-1", hookLog);
    await recovered("session-1", hookLog, { recordHooks: false });
    expect(recoveredIngestions).toEqual([transcriptPath, transcriptPath]);
  });
});

describe("concurrent ingest coalescing", () => {
  // Sequential execution used to guarantee one pass at a time for nothing. Now
  // that a pass awaits its writes, a second trigger can arrive while the first
  // is suspended — and two passes reading the same un-advanced cursor would
  // process the same lines twice.

  test("a trigger arriving mid-pass coalesces into exactly one re-run", async () => {
    const directory = mkdtempSync(join(tmpdir(), "claude-coalesce-"));
    const transcriptPath = join(directory, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          content: [{ type: "text", text: "hello" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      })}\n`,
    );

    let inFlight = 0;
    let maxConcurrent = 0;
    let passes = 0;
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: createMemoryJsonlCursorStore(),
      recordEvent: () => {},
      recordUsageBatch: async () => {
        inFlight += 1;
        passes += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return [];
      },
      eventAlreadyRecorded: () => false,
    });

    // Three triggers for the same transcript, the last two arriving while the
    // first is still awaiting its write.
    const first = ingestor.ingestClaudeTranscript("session-1", transcriptPath);
    const second = ingestor.ingestClaudeTranscript("session-1", transcriptPath);
    const third = ingestor.ingestClaudeTranscript("session-1", transcriptPath);
    await Promise.all([first, second, third]);

    // Never two passes at once, and the two overlapping triggers coalesced into
    // one re-run rather than two.
    expect(maxConcurrent).toBe(1);
    expect(passes).toBeLessThanOrEqual(2);
  });

  test("a later trigger still runs once the first pass has finished", async () => {
    const directory = mkdtempSync(join(tmpdir(), "claude-coalesce-"));
    const transcriptPath = join(directory, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      })}\n`,
    );

    let passes = 0;
    const ingestor = createClaudeTranscriptIngestor({
      transcriptSeen: new Map(),
      transcriptOffsets: createMemoryJsonlCursorStore(),
      recordEvent: () => {},
      recordUsageBatch: async () => {
        passes += 1;
        return [];
      },
      eventAlreadyRecorded: () => false,
    });

    await ingestor.ingestClaudeTranscript("session-1", transcriptPath);
    // The guard must release, not latch: appending and re-triggering has to work.
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m2",
          content: [{ type: "text", text: "again" }],
          usage: { input_tokens: 2, output_tokens: 2 },
        },
      })}\n`,
    );
    await ingestor.ingestClaudeTranscript("session-1", transcriptPath);

    expect(passes).toBe(2);
  });
});

test("a transcript append with no new hook is consumed by the normal refresh", async () => {
  const hookLog = tempFile("hooks.jsonl");
  const transcript = tempFile("transcript.jsonl");
  writeFileSync(
    hookLog,
    JSON.stringify({
      input: { hook_event_name: "UserPromptSubmit", transcript_path: transcript },
    }) + "\n",
  );
  writeFileSync(transcript, JSON.stringify(transcriptEntry("first", "first")) + "\n");
  const emitted: string[] = [];
  const transcripts = createClaudeTranscriptIngestor({
    transcriptSeen: new Map(),
    recordEvent: () => {},
    recordUsageBatch: async () => [],
    eventAlreadyRecorded: () => false,
    onTranscriptEntry: (_id, entry) => {
      emitted.push(String(entry.uuid));
    },
  });
  const offsets = createMemoryJsonlCursorStore();
  const hooks = createClaudeHookEventIngestor({
    state: { hookOffsets: offsets, hookSeen: new Map() },
    recordEvent: () => {},
    updateSessionAdapterSessionId: () => {},
    ingestTranscriptFromHookRecord: (id, hook) =>
      transcripts.ingestClaudeTranscript(id, String(hook.input?.transcript_path)),
    onHookRecord: () => {},
  });
  await hooks("s", hookLog);
  appendFileSync(
    transcript,
    JSON.stringify({
      type: "user",
      uuid: "native-interruption",
      interruptedMessageId: "native-assistant",
      message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
    }) + "\n",
  );
  await hooks("s", hookLog);
  await hooks("s", hookLog);
  expect(emitted).toEqual(["first", "native-interruption"]);
});
