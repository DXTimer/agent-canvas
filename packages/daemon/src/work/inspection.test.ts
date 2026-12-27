import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { initializeDaemonDatabase } from "../db/schema";
import { persistContext } from "../contexts/store";
import { createWorkInspectionActions } from "./inspection";
import { projectConversationEvent } from "../sessions/conversation-store";
import { readWorkReportPage } from "./evidence";
import { retainedConversationEvent } from "../sessions/conversation-history-policy";
import type { RuntimeEvent } from "@agent-canvas/shared";

function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  for (const id of ["allowed", "denied"])
    persistContext(db, {
      id,
      hostId: "host",
      path: `/tmp/${id}`,
      label: id,
      type: "arbitrary_directory",
      createdAt: "now",
      lastUsedAt: "now",
    });
  for (const [id, context, role, status] of [
    ["worker", "allowed", null, "finished"],
    ["hidden", "denied", null, "running"],
    ["maestro", "allowed", "maestro", "running"],
  ])
    db.prepare(
      "INSERT INTO sessions(id,host_id,context_id,runtime_adapter,status,title,prompt,role,created_at,updated_at) VALUES (?, 'host', ?, 'codex-cli', ?, ?, '', ?, 'now', 'now')",
    ).run(id, context, status, id, role);
  db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
    "worker",
    "finished",
    1,
    1,
    JSON.stringify({
      type: "turn_finished",
      sessionId: "worker",
      turnId: "turn",
      timestamp: "2026-10-05T00:00:00Z",
      stopReason: "end_turn",
      assistantTextSnapshot: "Worker reported DONE",
    }),
  );
  return {
    db,
    actions: createWorkInspectionActions({
      db,
      localHostId: "host",
      isPathApproved: (path) => path === "/tmp/allowed",
      listProviderRequests: () => [],
    }),
  };
}

test("compacted final reports exclude progress and use one query with an indexed reply lookup", () => {
  const { db, actions } = fixture();
  try {
    const base = {
      sessionId: "worker",
      providerInstanceId: "p",
      providerKind: "codex-cli" as const,
      runtimeGenerationId: "g",
      timestamp: "2026-10-07T00:00:00Z",
      threadId: "thread",
      turnId: "compacted",
    };
    const final = "Final report 😀\n".repeat(500);
    for (let i = 0; i < 1000; i++)
      projectConversationEvent(
        db,
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          itemId: `progress-${i}`,
          text: `Progress ${i}`,
          contentMode: "snapshot",
        },
        i + 2,
      );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "message_chunk",
        role: "assistant",
        itemId: "final",
        text: final,
        contentMode: "snapshot",
      },
      1002,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "turn_finished",
        eventId: "compacted-report",
        stopReason: "end_turn",
        assistantTextSnapshot: final,
      },
      1003,
    );
    const stored = db
      .prepare(
        "SELECT event_json FROM conversation_items WHERE json_extract(event_json, '$.eventId') = 'compacted-report'",
      )
      .get() as { event_json: string };
    expect(JSON.parse(stored.event_json).assistantTextItemKey).toBeString();
    expect(actions.inspectStored({ id: "session:worker" }).latestReport?.excerpt).toBe(
      final.slice(0, 1200),
    );
    let received = "",
      offset: number | null = 0;
    while (offset !== null) {
      const statements: string[] = [];
      const traced = {
        prepare(sql: string) {
          statements.push(sql);
          return db.prepare(sql);
        },
      };
      const page = readWorkReportPage(traced, "worker", {
        reportId: "compacted-report",
        reportOffset: offset,
        reportLimit: 2000,
      });
      expect(statements).toHaveLength(1);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${statements[0]}`)
        .all("worker", "compacted-report") as { detail: string }[];
      expect(
        plan.some((row) => /SEARCH reply .*\(session_id=\? AND item_key=\?\)/.test(row.detail)),
      ).toBe(true);
      received += page.text;
      offset = page.nextOffset;
    }
    expect(received).toBe(final);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "message_chunk",
        role: "assistant",
        itemId: "final",
        text: "A late correction",
        contentMode: "snapshot",
      },
      1004,
    );
    expect(
      readWorkReportPage(db, "worker", { reportId: "compacted-report", reportLimit: 2000 }).text,
    ).toBe(final.slice(0, 2000));
  } finally {
    db.close();
  }
});

test("native final markers pin reports using the partial index while preserving commentary and scope", () => {
  const { db } = fixture();
  try {
    const base = {
      sessionId: "worker",
      providerInstanceId: "p",
      providerKind: "codex-cli" as const,
      runtimeGenerationId: "g",
      timestamp: "now",
      threadId: "thread",
      turnId: "native",
    };
    let sequence = 2;
    const message = (itemId: string, text: string, extra = {}) =>
      projectConversationEvent(
        db,
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          itemId,
          text,
          contentMode: "snapshot",
          messagePhase: "commentary",
          ...extra,
        },
        sequence++,
      );
    for (let n = 0; n < 1000; n++) message(`progress-${n}`, `Progress ${n}`);
    message("final", "Final only 😀", { messagePhase: "final_answer" });
    for (const scope of [
      { parentThreadId: "child" },
      { parentToolUseId: "tool" },
      { runtimeGenerationId: "other" },
      { providerInstanceId: "other" },
      { threadId: "other" },
      { role: "user" },
    ])
      message(`other-${sequence}`, "Foreign final", { messagePhase: "final_answer", ...scope });
    const reads: { sql: string; args: unknown[] }[] = [];
    const traced = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          run: statement.run.bind(statement),
          all: statement.all.bind(statement),
          get(...args: unknown[]) {
            reads.push({ sql, args });
            return statement.get(...(args as never[]));
          },
        };
      },
    };
    projectConversationEvent(
      traced,
      {
        ...base,
        type: "turn_finished",
        eventId: "native-report",
        stopReason: "completed",
      },
      sequence++,
    );
    const lookup = reads.find(({ sql }) => sql.includes("$.messagePhase"))!;
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${lookup.sql}`)
      .all(...(lookup.args as never[])) as { detail: string }[];
    expect(
      plan.some(({ detail }) => detail.includes("USING INDEX conversation_items_final_reply")),
    ).toBe(true);
    expect(plan.some(({ detail }) => detail.includes("TEMP B-TREE"))).toBe(false);
    const stored = db
      .prepare(
        "SELECT event_json FROM conversation_items WHERE json_extract(event_json, '$.eventId') = 'native-report'",
      )
      .get() as { event_json: string };
    const original = JSON.parse(stored.event_json) as RuntimeEvent & {
      assistantTextItemKey: string;
    };
    expect(original.assistantTextItemKey).toBeString();
    expect("assistantTextSnapshot" in original).toBe(false);
    const statements: string[] = [];
    const page = readWorkReportPage(
      {
        prepare(sql: string) {
          statements.push(sql);
          return db.prepare(sql);
        },
      },
      "worker",
      { reportId: "native-report" },
    );
    expect(page.text).toBe("Final only 😀");
    expect(statements).toHaveLength(1);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM conversation_items WHERE json_extract(event_json, '$.messagePhase') = 'commentary'",
        )
        .get(),
    ).toEqual({ n: 1000 });
    message("another-final", "Late unrelated final", { messagePhase: "final_answer" });
    expect(retainedConversationEvent(db, original).assistantTextItemKey).toBe(
      original.assistantTextItemKey,
    );
    expect(readWorkReportPage(db, "worker", { reportId: "native-report" }).text).toBe(
      "Final only 😀",
    );

    const other = {
      ...base,
      turnId: "no-final",
      type: "message_chunk" as const,
      role: "assistant" as const,
      itemId: "progress",
      text: "Still working",
      messagePhase: "commentary" as const,
    };
    projectConversationEvent(db, other, sequence++);
    projectConversationEvent(
      db,
      {
        ...base,
        turnId: "no-final",
        type: "turn_finished",
        eventId: "interrupted",
        stopReason: "interrupted",
      },
      sequence++,
    );
    expect(readWorkReportPage(db, "worker", { reportId: "interrupted" }).text).toBe("");
    projectConversationEvent(
      db,
      { ...other, itemId: "empty-final", text: "", messagePhase: "final_answer" },
      sequence++,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        turnId: "no-final",
        type: "turn_finished",
        eventId: "empty",
        stopReason: "completed",
      },
      sequence++,
    );
    expect(readWorkReportPage(db, "worker", { reportId: "empty" }).text).toBe("");
  } finally {
    db.close();
  }
});

test("work inspection runs without legacy tables, scopes before pagination, and reads canonical worker claims", async () => {
  const { db, actions } = fixture();
  try {
    expect((await actions.list({ limit: 1 })).items.map((item) => item.id)).toEqual([
      "session:worker",
    ]);
    expect(() => actions.inspectStored({ id: "session:hidden" })).toThrow("unavailable");
    const item = actions.inspectStored({ id: "session:worker" });
    expect(item.latestReport?.excerpt).toBe("Worker reported DONE");
    expect(item.evidence?.verification.status).toBe("not_recorded");
    expect(actions.humanActions()).toMatchObject({ status: "complete", count: 0 });
    expect((await actions.list({ needsAttention: true })).items).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM maestro_objectives").get()).toEqual({
      count: 0,
    });
  } finally {
    db.close();
  }
});

test("ordinary native questions remain human actions, and saved records without live requests remain stale", async () => {
  const { db, actions } = fixture();
  try {
    db.exec(
      "INSERT INTO attention_items(id,host_id,session_id,type,severity,title,created_at,state) VALUES ('question', 'host', 'worker', 'question', 'normal', 'Choose', 'now', 'open')",
    );
    expect((await actions.list({ needsAttention: true })).items.map((item) => item.id)).toEqual([
      "session:worker",
    ]);
    expect(actions.decisions({ id: "session:worker" }).providerSessions).toEqual([
      { id: "worker" },
    ]);
    expect(actions.humanActions()).toMatchObject({
      status: "complete",
      count: 0,
      staleProviderCount: 1,
    });
  } finally {
    db.close();
  }
});

function event(db: Database, session: string, key: string, sequence: number, value: object) {
  db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
    session,
    key,
    sequence,
    sequence,
    JSON.stringify({ sessionId: session, ...value }),
  );
}

test("listed report identities resolve to the same canonical report as inspection", async () => {
  for (const eventId of ["native-report-event", undefined]) {
    const { db, actions } = fixture();
    try {
      event(db, "worker", '["native-thread","completed-turn"]:turn_finished', 2, {
        type: "turn_finished",
        eventId,
        threadId: "native-thread",
        turnId: "completed-turn",
        parentThreadId: "",
        timestamp: "later",
        assistantTextSnapshot: "Complete native report",
      });
      event(db, "worker", "child-report", 3, {
        type: "turn_finished",
        eventId: "child-event",
        turnId: "child-turn",
        parentThreadId: "child",
        timestamp: "latest",
        assistantTextSnapshot: "Child report is not the worker report",
      });
      const listed = (await actions.list({})).items.find((item) => item.id === "session:worker")!;
      const inspected = actions.inspectStored({ id: listed.id });
      expect(listed.latestReport?.id).toBe(eventId ?? "turn:completed-turn");
      expect(listed.latestReport?.id).toBe(inspected.latestReport?.id);
      const page = actions.inspectStored({
        id: listed.id,
        reportId: listed.latestReport!.id,
      }).report!;
      expect(page.id).toBe(listed.latestReport!.id);
      expect(page.text).toBe("Complete native report");
    } finally {
      db.close();
    }
  }
});

test("identified report pages retrieve citations beyond the excerpt and stay pinned when newer reports arrive", () => {
  const { db, actions } = fixture();
  try {
    const text =
      "Intro\n" +
      "Evidence. ".repeat(450) +
      "SOURCE packages/daemon/src/maestro/store.ts:545\nTAIL";
    event(db, "worker", "long", 2, {
      type: "turn_finished",
      eventId: "long-report",
      turnId: "long-turn",
      timestamp: "then",
      assistantTextSnapshot: text,
    });
    const initial = actions.inspectStored({ id: "session:worker" });
    expect(initial.latestReport).toMatchObject({ id: "long-report", truncated: true });
    expect(initial.latestReport?.excerpt).not.toContain("SOURCE");
    expect(initial.report).toBeUndefined();
    const first = actions.inspectStored({
      id: "session:worker",
      reportId: "long-report",
      reportLimit: 2000,
    });
    expect(first.report).toMatchObject({ offset: 0, nextOffset: 2000, totalChars: text.length });
    for (let i = 0; i < 2100; i++)
      event(db, "worker", `noise-${i}`, i + 3, {
        type: "notice",
        text: "Newer event",
        timestamp: "later",
      });
    event(db, "worker", "new", 2103, {
      type: "turn_finished",
      eventId: "new-report",
      turnId: "new-turn",
      timestamp: "later",
      assistantTextSnapshot: "New report",
    });
    let received = first.report!.text;
    let offset = first.report!.nextOffset;
    while (offset !== null) {
      const item = actions.inspectStored({
        id: "session:worker",
        reportId: "long-report",
        reportOffset: offset,
        reportLimit: 2000,
      });
      expect(item.latestReport?.id).toBe("new-report");
      expect(item.report?.id).toBe("long-report");
      received += item.report!.text;
      offset = item.report!.nextOffset;
    }
    expect(received).toBe(text);
    expect(received).toContain("SOURCE packages/daemon/src/maestro/store.ts:545");
    expect(
      actions.inspectStored({
        id: "session:worker",
        reportId: "long-report",
        reportOffset: text.length,
      }).report,
    ).toMatchObject({ text: "", nextOffset: null });
    expect(() =>
      actions.inspectStored({
        id: "session:worker",
        reportId: "long-report",
        reportOffset: text.length + 1,
      }),
    ).toThrow("past the end");
  } finally {
    db.close();
  }
});

test("report pages preserve scope and do not grant control or reveal another worker's report", () => {
  const { db, actions } = fixture();
  try {
    event(db, "hidden", "hidden-report", 2, {
      type: "turn_finished",
      eventId: "secret-report",
      turnId: "hidden-turn",
      timestamp: "then",
      assistantTextSnapshot: "PRIVATE",
    });
    expect(() =>
      actions.inspectStored({ id: "session:hidden", reportId: "secret-report" }),
    ).toThrow("unavailable");
    expect(() =>
      actions.inspectStored({ id: "session:worker", reportId: "secret-report" }),
    ).toThrow("unavailable");
    expect(() =>
      actions.inspectStored({
        id: "session:worker",
        hostId: "another-host",
        reportId: "turn:turn",
      }),
    ).toThrow("outside");
    expect(() => actions.inspectStored({ id: "session:worker", reportOffset: 0 })).toThrow(
      "Invalid",
    );
    for (const query of [
      { reportLimit: 8001 },
      { reportLimit: 63 },
      { reportOffset: -1 },
      { reportOffset: 1.2 },
    ])
      expect(() =>
        actions.inspectStored({ id: "session:worker", reportId: "turn:turn", ...query }),
      ).toThrow("Invalid");
    expect(
      actions.inspectStored({ id: "session:worker", reportId: "turn:turn" }).evidence?.verification
        .status,
    ).toBe("not_recorded");
    expect(db.prepare("SELECT count(*) AS count FROM maestro_objectives").get()).toEqual({
      count: 0,
    });
    expect(db.prepare("SELECT count(*) AS count FROM maestro_operations").get()).toEqual({
      count: 0,
    });
  } finally {
    db.close();
  }
});

test("authoritative report pagination never splits a Unicode character", () => {
  const { db, actions } = fixture();
  try {
    const base = {
      type: "message_chunk",
      turnId: "unicode-turn",
      runtimeGenerationId: "epoch",
      role: "assistant",
      timestamp: "then",
      itemId: "message",
    };
    event(db, "worker", "delta", 2, { ...base, text: "duplicate", contentMode: "delta" });
    const text = "a".repeat(63) + "🎵" + "b".repeat(70);
    event(db, "worker", "snapshot", 3, { ...base, text, contentMode: "snapshot" });
    event(db, "worker", "old-epoch", 4, { ...base, runtimeGenerationId: "old", text: "OLD" });
    event(db, "worker", "child", 5, { ...base, parentThreadId: "child", text: "CHILD" });
    event(db, "worker", "unicode", 6, {
      type: "turn_finished",
      eventId: "unicode-report",
      runtimeGenerationId: "epoch",
      turnId: "unicode-turn",
      timestamp: "then",
      assistantTextSnapshot: text,
    });
    const first = actions.inspectStored({
      id: "session:worker",
      reportId: "unicode-report",
      reportLimit: 64,
    }).report!;
    expect(first.text).toBe("a".repeat(63));
    expect(first.nextOffset).toBe(63);
    expect(() =>
      actions.inspectStored({
        id: "session:worker",
        reportId: "unicode-report",
        reportOffset: 64,
      }),
    ).toThrow("splits a character");
    const rest = actions.inspectStored({
      id: "session:worker",
      reportId: "unicode-report",
      reportOffset: first.nextOffset!,
    }).report!;
    expect(first.text + rest.text).toBe(text);
    expect(rest.nextOffset).toBeNull();
  } finally {
    db.close();
  }
});

test("reports without captured final text never scan messages or adopt late final answers", () => {
  const { db, actions } = fixture();
  try {
    const base = {
      sessionId: "worker",
      providerInstanceId: "p",
      runtimeGenerationId: "g",
      threadId: "thread",
      turnId: "uncaptured",
      timestamp: "then",
    };
    for (let i = 0; i < 1000; i++)
      event(db, "worker", `progress-${i}`, i + 2, {
        ...base,
        type: "message_chunk",
        role: "assistant",
        itemId: `progress-${i}`,
        text: `Unclassified message ${i}`,
      });
    event(db, "worker", "uncaptured", 1002, {
      ...base,
      type: "turn_finished",
      eventId: "uncaptured-report",
      stopReason: "completed",
    });
    const statements: string[] = [];
    const traced = {
      prepare(sql: string) {
        statements.push(sql);
        return db.prepare(sql);
      },
    };
    const read = () => {
      statements.length = 0;
      const page = readWorkReportPage(traced, "worker", { reportId: "uncaptured-report" });
      expect(page).toMatchObject({ text: "", totalChars: 0, nextOffset: null });
      expect(statements).toHaveLength(1);
      expect(actions.inspectStored({ id: "session:worker" }).latestReport?.excerpt).toBe("");
    };
    read();
    projectConversationEvent(
      db,
      {
        ...base,
        providerKind: "codex-cli",
        type: "message_chunk",
        role: "assistant",
        itemId: "late-final",
        text: "Late final answer",
        messagePhase: "final_answer",
        contentMode: "snapshot",
      },
      1003,
    );
    read();
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE session_id = 'worker'").get(),
    ).toEqual({ n: 1003 });
  } finally {
    db.close();
  }
});
