import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import type { RuntimeEventCommit } from "./runtime-event-commit";
import { runDbOp } from "../db/worker/db-ops";
import {
  conversationHistory,
  deleteConversation,
  projectConversationEvent,
} from "./conversation-store";
import { conversationToolOutputPage, TOOL_OUTPUT_INLINE_BYTES } from "./conversation-tool-output";
import { migrateConversationToolOutput } from "../db/conversation-tool-output-migration";

const tool = {
  sessionId: "s",
  providerInstanceId: "codex",
  providerKind: "codex-cli",
  runtimeGenerationId: "g",
  timestamp: "now",
  threadId: "root",
  turnId: "turn",
  type: "tool_call",
  toolCallId: "call",
  name: "shell",
  status: "in_progress",
  outputMode: "delta",
} as const;
type Tool = Extract<RuntimeEvent, { type: "tool_call" }>;
function full(db: Database, event: Tool): string {
  if (!event.outputRef) return event.output as string;
  let afterChunk: number | undefined,
    text = "";
  do {
    const page = conversationToolOutputPage(db, {
      sessionId: event.sessionId,
      outputId: event.outputRef.id,
      version: event.outputRef.version,
      afterChunk,
    })!;
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(64 * 1024);
    text += page.text;
    afterChunk = page.afterChunk;
  } while (afterChunk !== undefined);
  return text;
}
test("explicit conversation deletion removes bulk output only for that session", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const output = "retained result\n".repeat(10_000);
    projectConversationEvent(db, { ...tool, output }, 1);
    const other = projectConversationEvent(db, { ...tool, sessionId: "other", output }, 1) as Tool;
    deleteConversation(db, "s");
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM conversation_tool_output_chunks WHERE session_id = 's'")
        .get(),
    ).toEqual({ n: 0 });
    expect(conversationHistory(db, "s").events).toEqual([]);
    expect(full(db, other)).toBe(output);
  } finally {
    db.close();
  }
});
test("legacy projection receipts replay the retained preview without duplicating chunks", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const event = { ...tool, eventId: "legacy", output: "native output\n".repeat(10_000) };
    const retained = projectConversationEvent(db, event, 1) as Tool;
    const chunks = db
      .prepare("SELECT * FROM conversation_tool_output_chunks ORDER BY chunk_index")
      .all();
    const replayed = runDbOp(db, "append_runtime_event", { event }) as RuntimeEventCommit;
    expect(replayed.event).toEqual(retained);
    expect(full(db, replayed.event as Tool)).toBe(event.output);
    expect(
      db.prepare("SELECT * FROM conversation_tool_output_chunks ORDER BY chunk_index").all(),
    ).toEqual(chunks);
  } finally {
    db.close();
  }
});
test("streamed output spills without growing timeline JSON or rewriting prior chunks; snapshots replace exactly", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const delta = "😀 hello\n".repeat(300);
    let output = "",
      snapshot!: Tool;
    for (let i = 0; i < 100; i++) {
      output += delta;
      const committed = runDbOp(db, "append_runtime_event", {
        event: { ...tool, eventId: `e${i}`, output: delta },
      });
      snapshot = (committed as RuntimeEventCommit).event as Tool;
      expect(Buffer.byteLength(String(snapshot.output))).toBeLessThanOrEqual(
        TOOL_OUTPUT_INLINE_BYTES,
      );
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(
        TOOL_OUTPUT_INLINE_BYTES + 1500,
      );
    }
    expect(snapshot.outputRef?.byteLength).toBe(Buffer.byteLength(output));
    expect(full(db, snapshot)).toBe(output);
    const chunks = db
      .prepare("SELECT * FROM conversation_tool_output_chunks ORDER BY chunk_index")
      .all();
    const complete = projectConversationEvent(db, { ...tool, status: "completed" }, 101) as Tool;
    expect(complete.outputRef).toEqual(snapshot.outputRef);
    expect(
      db.prepare("SELECT * FROM conversation_tool_output_chunks ORDER BY chunk_index").all(),
    ).toEqual(chunks);
    const replacement = projectConversationEvent(
      db,
      { ...tool, outputMode: "snapshot", output: "replacement\n".repeat(20_000), status: "failed" },
      102,
    ) as Tool;
    expect(full(db, replacement)).toBe("replacement\n".repeat(20_000));
    expect(
      conversationToolOutputPage(db, {
        sessionId: "s",
        outputId: snapshot.outputRef!.id,
        version: snapshot.outputRef!.version,
      }),
    ).toBeUndefined();
    const empty = projectConversationEvent(
      db,
      { ...tool, outputMode: "snapshot", output: "" },
      103,
    ) as Tool;
    expect(empty.output).toBe("");
    expect(empty.outputRef).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM conversation_tool_output_chunks").get()).toEqual({
      n: 0,
    });
  } finally {
    db.close();
  }
});
test("legacy output migration is lossless, repeatable and respects session/rewind boundaries", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const original = { ...tool, outputMode: "snapshot", output: { lines: "x😀\n".repeat(20_000) } };
    db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
      "s",
      "legacy:tool",
      1,
      1,
      JSON.stringify(original),
    );
    migrateConversationToolOutput(db);
    const event = conversationHistory(db, "s").events[0]!.event as Tool;
    expect(JSON.parse(full(db, event))).toEqual(original.output);
    const before = db.prepare("SELECT * FROM conversation_tool_output_chunks").all();
    migrateConversationToolOutput(db);
    expect(db.prepare("SELECT * FROM conversation_tool_output_chunks").all()).toEqual(before);
    expect(
      conversationToolOutputPage(db, {
        sessionId: "other",
        outputId: event.outputRef!.id,
        version: 1,
      }),
    ).toBeUndefined();
    db.prepare("INSERT INTO conversation_hidden_turns VALUES (?, ?, ?, ?)").run(
      "s",
      "root",
      "turn",
      "now",
    );
    expect(
      conversationToolOutputPage(db, { sessionId: "s", outputId: event.outputRef!.id, version: 1 }),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});
