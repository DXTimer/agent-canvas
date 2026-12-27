import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import {
  listPendingConversationSubmissions,
  conversationActiveTurn,
} from "../sessions/conversation-store";
import { createBackupActions } from "./actions";
import { insertSession, getSession } from "../sessions/store";
import { createPersistentRuntimeEventBuffer } from "../sessions/runtime-event-persistence";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { conversationHistory } from "../sessions/conversation-store";
import { projectConversationEvent } from "../sessions/conversation-store";
import { conversationToolOutputPage } from "../sessions/conversation-tool-output";

test("older inline tool backups reimport without rewriting history or accepting changes in hidden output", () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  try {
    for (const db of [source, target]) initializeDaemonDatabase(db);
    const structured = { z: "last", a: { text: "structured\n".repeat(10_000), n: 2 } };
    const outputs = [
      "head\n" + "😀 middle\n".repeat(100_000) + "tail\n",
      structured,
      "short",
      undefined,
    ];
    outputs.forEach((output, i) => {
      source.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
        "s",
        `tool-${i}`,
        i + 1,
        i + 1,
        JSON.stringify({
          sessionId: "s",
          providerInstanceId: "p",
          providerKind: "codex-cli",
          timestamp: "now",
          type: "tool_call",
          toolCallId: `call-${i}`,
          name: "shell",
          status: "completed",
          output,
        }),
      );
    });
    const actions = (db: Database) =>
      createBackupActions({
        db,
        localHostId: "local",
        daemonVersion: "test",
        now: () => "2026-10-07T00:00:00Z",
        assertLocalWritable() {},
      });
    const bundle = actions(source).exportBackup();
    // Legacy bundles contain inline output and no chunk table.
    Reflect.deleteProperty(bundle.tables, "conversation_tool_output_chunks");
    const restore = actions(target);
    restore.importBackup({ bundle });
    const before = target
      .prepare("SELECT event_json FROM conversation_items ORDER BY item_key")
      .all();
    let itemUpdates = 0,
      maximumReadBytes = 0;
    const traced = {
      exec: (sql: string) => target.exec(sql),
      prepare(sql: string) {
        const statement = target.prepare(sql);
        return {
          get: (...args: unknown[]) => statement.get(...(args as never[])),
          all: (...args: unknown[]) => {
            const rows = statement.all(...(args as never[]));
            if (sql.includes("SELECT chunk_index, content"))
              maximumReadBytes = Math.max(
                maximumReadBytes,
                rows.reduce(
                  (bytes: number, row: unknown) =>
                    bytes + Buffer.byteLength((row as { content: string }).content),
                  0,
                ),
              );
            return rows;
          },
          run: (...args: unknown[]) => {
            if (sql.startsWith("UPDATE conversation_items")) itemUpdates++;
            return statement.run(...(args as never[]));
          },
        };
      },
    };
    createBackupActions({
      db: traced,
      localHostId: "local",
      daemonVersion: "test",
      now: () => "2026-10-07T00:00:00Z",
      assertLocalWritable() {},
    }).importBackup({ bundle });
    expect(itemUpdates).toBe(0);
    expect(maximumReadBytes).toBeGreaterThan(0);
    expect(maximumReadBytes).toBeLessThanOrEqual(256 * 1024);
    expect(
      target.prepare("SELECT event_json FROM conversation_items ORDER BY item_key").all(),
    ).toEqual(before);
    const reordered = structuredClone(bundle);
    const row = reordered.tables.conversation_items!.find((row) => row.item_key === "tool-1")!;
    const event = JSON.parse(String(row.event_json));
    event.output = {
      a: { n: 2, text: structured.a.text },
      z: "last",
    };
    row.event_json = JSON.stringify(event);
    restore.importBackup({ bundle: reordered });
    const damaged = structuredClone(bundle);
    const textRow = damaged.tables.conversation_items!.find((row) => row.item_key === "tool-0")!;
    const textEvent = JSON.parse(String(textRow.event_json));
    const original = textEvent.output as string;
    const middle = original.indexOf("middle", Math.floor(original.length / 2));
    textEvent.output = textEvent.output.slice(0, middle) + "X" + textEvent.output.slice(middle + 1);
    textRow.event_json = JSON.stringify(textEvent);
    expect(Buffer.byteLength(textEvent.output)).toBe(Buffer.byteLength(original));
    expect(() => restore.importBackup({ bundle: damaged })).toThrow("Backup identity collision");
    expect(
      target.prepare("SELECT event_json FROM conversation_items ORDER BY item_key").all(),
    ).toEqual(before);
  } finally {
    source.close();
    target.close();
  }
});

test("portable tool output keeps every chunk, rejects incomplete bundles and remains inert/idempotent", () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:"),
    broken = new Database(":memory:");
  try {
    for (const db of [source, target, broken]) initializeDaemonDatabase(db);
    const output = "saved output 😀\n".repeat(20_000);
    const event = projectConversationEvent(
      source,
      {
        sessionId: "s",
        providerInstanceId: "p",
        providerKind: "codex-cli",
        timestamp: "now",
        type: "tool_call",
        toolCallId: "tool",
        name: "shell",
        status: "completed",
        output,
        outputMode: "snapshot",
      },
      1,
    ) as Extract<import("@agent-canvas/shared").RuntimeEvent, { type: "tool_call" }>;
    const actions = (db: Database) =>
      createBackupActions({
        db,
        localHostId: "local",
        daemonVersion: "test",
        now: () => "2026-10-07T00:00:00Z",
        assertLocalWritable() {},
      });
    const bundle = actions(source).exportBackup();
    const damaged = structuredClone(bundle);
    damaged.tables.conversation_tool_output_chunks!.pop();
    expect(() => actions(broken).importBackup({ bundle: damaged })).toThrow(
      "missing retained tool output",
    );
    expect(broken.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual({ n: 0 });
    const restore = actions(target);
    restore.importBackup({ bundle });
    restore.importBackup({ bundle });
    let text = "",
      afterChunk: number | undefined;
    do {
      const page = conversationToolOutputPage(target, {
        sessionId: "s",
        outputId: event.outputRef!.id,
        version: 1,
        afterChunk,
      })!;
      text += page.text;
      afterChunk = page.afterChunk;
    } while (afterChunk !== undefined);
    expect(text).toBe(output);
    expect(restore.exportBackup().tables.conversation_tool_output_chunks).toEqual(
      bundle.tables.conversation_tool_output_chunks,
    );
  } finally {
    for (const db of [source, target, broken]) db.close();
  }
});

test("portable final replies expand references, restore compactly and remain idempotent", async () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  const at = "2026-10-07T00:00:00Z";
  try {
    initializeDaemonDatabase(source);
    initializeDaemonDatabase(target);
    insertSession(source, {
      id: "s",
      hostId: "source",
      contextId: "c",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: "Final reply",
      prompt: "",
      createdAt: at,
      updatedAt: at,
    });
    const buffer = createPersistentRuntimeEventBuffer(source, createLoopbackDbClient(source));
    const base = {
      sessionId: "s",
      providerInstanceId: "p",
      providerKind: "codex-cli" as const,
      runtimeGenerationId: "g",
      threadId: "thread",
      turnId: "turn",
      timestamp: at,
    };
    await buffer.commit({
      ...base,
      eventId: "message",
      type: "message_chunk",
      role: "assistant",
      itemId: "native",
      text: "One authoritative final reply",
      contentMode: "snapshot",
    });
    await buffer.commit({
      ...base,
      eventId: "finish",
      type: "turn_finished",
      stopReason: "end_turn",
      assistantTextSnapshot: "One authoritative final reply",
    });
    const actions = (db: Database, localHostId: string) =>
      createBackupActions({
        db,
        localHostId,
        daemonVersion: "test",
        now: () => at,
        assertLocalWritable() {},
      });
    const bundle = actions(source, "source").exportBackup();
    expect(JSON.stringify(bundle)).not.toContain("assistantTextItemKey");
    const restore = actions(target, "target");
    restore.importBackup({ bundle });
    restore.importBackup({ bundle });
    const stored = target
      .prepare(
        "SELECT event_json FROM conversation_items WHERE json_extract(event_json,'$.type') = 'turn_finished'",
      )
      .get() as { event_json: string };
    expect(JSON.parse(stored.event_json).assistantTextItemKey).toBeString();
    expect(conversationHistory(target, "s").events.at(-1)?.event).toMatchObject({
      assistantTextSnapshot: "One authoritative final reply",
    });
    const reexported = restore.exportBackup();
    expect(reexported.tables.conversation_items).toEqual(bundle.tables.conversation_items);
    const damaged = structuredClone(bundle);
    const final = damaged.tables.conversation_items!.find(
      (row) => JSON.parse(String(row.event_json)).type === "turn_finished",
    )!;
    final.event_json = JSON.stringify({
      ...JSON.parse(String(final.event_json)),
      assistantTextSnapshot: "Different final",
    });
    expect(() => restore.importBackup({ bundle: damaged })).toThrow("Backup identity collision");
  } finally {
    source.close();
    target.close();
  }
});

test("portable restore keeps canonical snapshots and summaries as history until fresh activation", async () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  const at = "2026-10-02T00:00:00Z";
  try {
    initializeDaemonDatabase(source);
    initializeDaemonDatabase(target);
    insertSession(source, {
      id: "s",
      hostId: "source",
      contextId: "c",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: "Canonical history",
      prompt: "",
      createdAt: at,
      updatedAt: at,
    });
    const buffer = createPersistentRuntimeEventBuffer(source, createLoopbackDbClient(source));
    const base = {
      sessionId: "s",
      providerInstanceId: "p",
      providerKind: "codex-cli" as const,
      runtimeGenerationId: "g",
      timestamp: at,
    };
    await buffer.commit({
      ...base,
      eventId: "message",
      type: "message_chunk",
      itemId: "native",
      role: "assistant",
      text: "Retained canonical output",
      contentMode: "snapshot",
    });
    const actions = (db: Database, localHostId: string) =>
      createBackupActions({
        db,
        localHostId,
        daemonVersion: "test",
        now: () => at,
        assertLocalWritable: () => {},
      });
    const bundle = actions(source, "source").exportBackup();
    actions(target, "target").importBackup({ bundle });
    expect(getSession(target, "s")?.runtimeSummary).toMatchObject({
      historyOnly: true,
      lastRootMessage: "Retained canonical output",
      sequence: 1,
    });
    expect(conversationHistory(target, "s").events[0]?.event).toMatchObject({
      text: "Retained canonical output",
      itemId: "native",
    });
    const restored = createPersistentRuntimeEventBuffer(target, createLoopbackDbClient(target));
    expect(
      (
        await restored.commit({
          ...base,
          eventId: "late",
          type: "session_status",
          status: "running",
        })
      ).inserted,
    ).toBe(false);
    await restored.commit({
      ...base,
      runtimeGenerationId: "fresh",
      eventId: "start",
      type: "session_status",
      status: "starting",
    });
    expect(getSession(target, "s")?.runtimeSummary?.historyOnly).toBeUndefined();
  } finally {
    source.close();
    target.close();
  }
});

test("portable history preserves conversation and authoring intent without replaying native work", () => {
  const source = new Database(":memory:");
  const target = new Database(":memory:");
  const at = "2026-09-23T00:00:00.000Z";
  try {
    initializeDaemonDatabase(source);
    initializeDaemonDatabase(target);
    const attachment = {
      id: "attachment",
      type: "resource",
      name: "notes.txt",
      path: "/private/host/notes.txt",
      url: "/api/sessions/session/conversation/attachments/attachment",
    };
    source.prepare("INSERT INTO conversation_items VALUES(?,?,?,?,?)").run(
      "session",
      "message",
      1,
      1,
      JSON.stringify({
        type: "user_message",
        text: "Review the release",
        attachments: [attachment, { type: "local_image", path: "/private/host/image.png" }],
      }),
    );
    source
      .prepare("INSERT INTO conversation_state VALUES(?,?,?,?)")
      .run("session", 1, "native-turn", JSON.stringify({ currentModel: "host-model" }));
    source.prepare("INSERT INTO conversation_submissions VALUES(?,?,?,?)").run(
      "session",
      "submission",
      at,
      JSON.stringify({
        id: "submission",
        sessionId: "session",
        state: "delivery_unknown",
        input: { text: "Review the release", attachments: [attachment] },
        createdAt: at,
        updatedAt: at,
      }),
    );
    source
      .prepare("INSERT INTO conversation_attachments VALUES(?,?,?,?)")
      .run("attachment", "session", JSON.stringify(attachment), at);
    source.prepare("INSERT INTO conversation_answers VALUES(?,?,?,?)").run(
      "session",
      "question",
      "intent-digest",
      JSON.stringify({
        prompt: "Choose scope",
        questions: [{ id: "scope", answers: ["release"] }],
        answeredAt: at,
      }),
    );
    source
      .prepare("INSERT INTO conversation_hidden_turns VALUES(?,?,?,?)")
      .run("session", "thread", "old-turn", at);
    source
      .prepare("INSERT INTO session_source_control_links VALUES(?,?,?,?)")
      .run(
        "session",
        "pr:1",
        JSON.stringify({ url: "https://github.com/example/test/pull/1" }),
        at,
      );
    source
      .prepare(
        "INSERT INTO workflow_authoring_proposals(id,goal,host_id,runtime_adapter,provider_instance_id,session_id,launch_operation_id,revision,mutations_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "proposal",
        "Build a cumulative release plan",
        "source",
        "claude-sdk",
        "source-provider",
        "session",
        "launch",
        2,
        "[]",
        at,
        at,
      );
    source
      .prepare("INSERT INTO workflow_authoring_session_bindings VALUES(?,?,?)")
      .run("session", "proposal", "source");
    source
      .prepare("INSERT INTO conversation_operations VALUES(?,?,?)")
      .run("session", "rewind", '{"state":"dispatching"}');
    const actions = (db: Database, localHostId: string) =>
      createBackupActions({
        db,
        localHostId,
        daemonVersion: "test",
        now: () => at,
        assertLocalWritable: () => {},
      });
    const bundle = actions(source, "source").exportBackup();
    expect(JSON.stringify(bundle)).not.toContain("/private/host/");
    expect(bundle.tables.conversation_items).toHaveLength(1);
    expect(bundle.tables.conversation_answers).toHaveLength(1);
    expect(bundle.tables).not.toHaveProperty("conversation_operations");
    expect(bundle.tables).not.toHaveProperty("workflow_authoring_session_bindings");
    const restore = actions(target, "target");
    restore.importBackup({ bundle });
    restore.importBackup({ bundle });
    expect(listPendingConversationSubmissions(target, "session")).toEqual([]);
    expect(conversationActiveTurn(target, "session")).toBeUndefined();
    const submission = target.prepare("SELECT record_json FROM conversation_submissions").get() as {
      record_json: string;
    };
    expect(JSON.parse(submission.record_json)).toMatchObject({
      state: "cancelled",
      input: { text: "Review the release" },
    });
    expect(
      target
        .prepare(
          "SELECT goal,host_id,session_id,launch_operation_id FROM workflow_authoring_proposals",
        )
        .get(),
    ).toEqual({
      goal: "Build a cumulative release plan",
      host_id: "target",
      session_id: null,
      launch_operation_id: null,
    });
    expect(target.prepare("SELECT COUNT(*) AS count FROM conversation_answers").get()).toEqual({
      count: 1,
    });
    expect(target.prepare("SELECT COUNT(*) AS count FROM conversation_hidden_turns").get()).toEqual(
      { count: 1 },
    );
    expect(
      target.prepare("SELECT COUNT(*) AS count FROM session_source_control_links").get(),
    ).toEqual({ count: 1 });
    expect(
      target.prepare("SELECT COUNT(*) AS count FROM workflow_authoring_session_bindings").get(),
    ).toEqual({ count: 0 });
    expect(target.prepare("SELECT COUNT(*) AS count FROM conversation_operations").get()).toEqual({
      count: 0,
    });
  } finally {
    source.close();
    target.close();
  }
});
