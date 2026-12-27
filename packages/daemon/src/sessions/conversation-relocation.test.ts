import {
  createConversationRelocation,
  portableConversationSubmission,
  portableConversationValue,
} from "./conversation-relocation";
import { createContentStore } from "../external-data/content-store";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDaemonDatabase } from "../db/schema";
import {
  validateConversationRelocationRow,
  conversationRelocationPage,
  importConversationRelocation,
  CONVERSATION_RELOCATION_TABLES,
} from "./conversation-relocation-store";
import { insertSession, insertRuntimeEvent } from "./store";
import { projectConversationEvent, conversationHistory } from "./conversation-store";
import { createPersistentRuntimeEventBuffer } from "./runtime-event-persistence";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { conversationToolOutputPage } from "./conversation-tool-output";

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  insertSession(db, {
    id: "s",
    hostId: "target",
    placement: { ownerHostId: "target", epoch: 1 },
    contextId: "c",
    runtimeAdapter: "codex-cli",
    status: "stopped",
    title: "Relocation",
    prompt: "",
    createdAt: "now",
    updatedAt: "now",
  });
  return db;
}
const input = {
  operationId: "op",
  sessionId: "s",
  targetHostId: "target",
  epoch: 1,
  digest: "a".repeat(64),
};
function event(n: number) {
  return {
    sessionId: "s",
    providerInstanceId: "codex",
    providerKind: "codex-cli" as const,
    timestamp: "now",
    type: "message_chunk" as const,
    role: "assistant" as const,
    itemId: `item-${n}`,
    eventId: `event-${n}`,
    threadId: "native",
    turnId: "turn",
    contentMode: "snapshot" as const,
    text: `Historical item ${n}`,
  };
}
async function exported(db: Database, path: string) {
  const rows = [];
  for (const table of Object.keys(
    CONVERSATION_RELOCATION_TABLES,
  ) as (keyof typeof CONVERSATION_RELOCATION_TABLES)[]) {
    let cursor = 0;
    for (;;) {
      const page = conversationRelocationPage(db, { sessionId: "s", table, afterRowid: cursor });
      expect(page.length).toBeLessThanOrEqual(16);
      if (!page.length) break;
      for (const { cursor: next, ...row } of page) {
        cursor = next;
        rows.push({ table, row });
      }
    }
  }
  await writeFile(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
}

test("relocation retains paged tool output and rolls back imports with missing chunks", async () => {
  const root = await mkdtemp(join(tmpdir(), "tool-output-relocation-"));
  const source = database(),
    target = database(),
    broken = database();
  try {
    const output = "😀 actual-shaped command output\n".repeat(20_000);
    const retained = projectConversationEvent(
      source,
      {
        ...event(1),
        type: "tool_call",
        toolCallId: "bulk",
        name: "shell",
        status: "completed",
        outputMode: "snapshot",
        output,
      },
      1,
    ) as Extract<import("@agent-canvas/shared").RuntimeEvent, { type: "tool_call" }>;
    expect(retained.outputRef).toBeDefined();
    const path = join(root, "complete.ndjson");
    await exported(source, path);
    expect(importConversationRelocation(target, { ...input, path }).imported).toBe(true);
    let restored = "",
      afterChunk: number | undefined;
    do {
      const page = conversationToolOutputPage(target, {
        sessionId: "s",
        outputId: retained.outputRef!.id,
        version: retained.outputRef!.version,
        afterChunk,
      })!;
      restored += page.text;
      afterChunk = page.afterChunk;
    } while (afterChunk !== undefined);
    expect(restored).toBe(output);
    source.prepare("DELETE FROM conversation_tool_output_chunks WHERE chunk_index = 0").run();
    const incomplete = join(root, "incomplete.ndjson");
    await exported(source, incomplete);
    expect(() => importConversationRelocation(broken, { ...input, path: incomplete })).toThrow(
      "missing retained tool output chunks",
    );
    expect(broken.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual({ n: 0 });
    expect(
      broken.prepare("SELECT COUNT(*) AS n FROM conversation_tool_output_chunks").get(),
    ).toEqual({ n: 0 });
  } finally {
    source.close();
    target.close();
    broken.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real SQLite relocation preserves 2505 identified items, receipts and sequence; retry never erases newer target events", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-relocation-store-")),
    source = database(),
    target = database();
  try {
    source.transaction(() => {
      for (let n = 1; n <= 2505; n++) {
        const value = event(n);
        const seq = insertRuntimeEvent(source, value);
        projectConversationEvent(source, value, seq);
      }
      source
        .prepare("INSERT INTO conversation_answers VALUES(?,?,?,?)")
        .run("s", "answer", "immutable-intent", JSON.stringify({ ok: true }));
      source
        .prepare("INSERT INTO conversation_hidden_turns VALUES(?,?,?,?)")
        .run("s", "native", "old-turn", "now");
      source
        .prepare("INSERT INTO conversation_operations VALUES(?,?,?)")
        .run("s", "rewind", JSON.stringify({ id: "rewind", state: "confirmed" }));
    })();
    const client = createLoopbackDbClient(target),
      buffer = createPersistentRuntimeEventBuffer(target, client);
    expect(await buffer.list("s")).toHaveLength(0);
    const path = join(root, "rows.ndjson");
    await exported(source, path);
    expect(importConversationRelocation(target, { ...input, path })).toMatchObject({
      imported: true,
    });
    buffer.invalidate("s");
    expect(conversationHistory(target, "s", undefined, 10).lastSequence).toBe(2505);
    expect(target.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual({
      n: 2505,
    });
    expect(target.prepare("SELECT COUNT(*) AS n FROM conversation_event_receipts").get()).toEqual({
      n: 2505,
    });
    expect(target.prepare("SELECT intent_hash FROM conversation_answers").get()).toEqual({
      intent_hash: "immutable-intent",
    });
    const sequence = await buffer.append(event(2506));
    expect(sequence).toBe(2506);
    expect(importConversationRelocation(target, { ...input, path })).toEqual({ imported: false });
    expect(
      target
        .prepare("SELECT last_sequence AS n FROM conversation_state WHERE session_id = 's'")
        .get(),
    ).toEqual({ n: 2506 });
    expect(() =>
      importConversationRelocation(target, { ...input, path, digest: "b".repeat(64) }),
    ).toThrow("identity changed");
  } finally {
    source.close();
    target.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("relocation carries constituent receipts and active work after the replay tail is pruned", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonical-relocation-")),
    source = database(),
    target = database();
  try {
    const buffer = createPersistentRuntimeEventBuffer(source, createLoopbackDbClient(source), 1);
    const value = {
      ...event(1),
      runtimeGenerationId: "generation",
      contentMode: "delta" as const,
      text: "é🦋",
      textBatch: [
        { eventId: "one", timestamp: "now", bytes: 2 },
        { eventId: "two", timestamp: "now", bytes: 4 },
      ],
    };
    await buffer.commit(value);
    await buffer.commit({
      ...event(2),
      runtimeGenerationId: "generation",
      type: "tool_call",
      toolCallId: "native-call",
      name: "shell",
      status: "in_progress",
    });
    const path = join(root, "rows.ndjson");
    await exported(source, path);
    importConversationRelocation(target, { ...input, path });
    expect(target.prepare("SELECT COUNT(*) AS n FROM runtime_event_receipts").get()).toEqual({
      n: 3,
    });
    expect(target.prepare("SELECT COUNT(*) AS n FROM runtime_active_work").get()).toEqual({ n: 1 });
    const restored = createPersistentRuntimeEventBuffer(target, createLoopbackDbClient(target), 1);
    expect((await restored.commit(value)).inserted).toBe(false);
    expect(
      conversationHistory(target, "s").events.find(({ event }) => event.type === "message_chunk")
        ?.event,
    ).toMatchObject({ text: "é🦋" });
  } finally {
    source.close();
    target.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("relocation preserves final reply references and sequence heads without a SQL replay tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "lean-history-relocation-")),
    source = database(),
    target = database();
  try {
    const buffer = createPersistentRuntimeEventBuffer(source, createLoopbackDbClient(source));
    await buffer.commit(event(1));
    await buffer.commit({
      ...event(2),
      type: "turn_finished",
      stopReason: "end_turn",
      assistantTextSnapshot: event(1).text,
    });
    await buffer.commit({ ...event(3), type: "session_status", status: "running" });
    expect(source.prepare("SELECT COUNT(*) AS n FROM runtime_events").get()).toEqual({ n: 0 });
    const path = join(root, "rows.ndjson");
    await exported(source, path);
    importConversationRelocation(target, { ...input, path });
    expect(conversationHistory(target, "s").lastSequence).toBe(3);
    expect(conversationHistory(target, "s").events.at(-1)?.event).toMatchObject({
      assistantTextSnapshot: event(1).text,
    });
    const restored = createPersistentRuntimeEventBuffer(target, createLoopbackDbClient(target));
    expect((await restored.replay("s", 2)).reset).toBe(true);
    expect(await restored.append(event(4))).toBe(4);
  } finally {
    source.close();
    target.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("malformed and foreign-session imports roll back old target history; stale ownership is fenced", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-relocation-rollback-")),
    db = database();
  try {
    const value = event(1);
    projectConversationEvent(db, value, insertRuntimeEvent(db, value));
    const path = join(root, "rows.ndjson");
    await writeFile(
      path,
      JSON.stringify({
        table: "conversation_state",
        row: { session_id: "other", last_sequence: 1, active_turn_id: null, catalog_json: null },
      }) + "\n",
    );
    expect(() => importConversationRelocation(db, { ...input, path })).toThrow("another session");
    expect(conversationHistory(db, "s").events).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM conversation_relocation_imports").get()).toEqual({
      n: 0,
    });
    expect(() => importConversationRelocation(db, { ...input, path, epoch: 2 })).toThrow(
      "ownership fence",
    );
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("sidecar rejects scalar JSON, foreign event identities and mismatched attachment identifiers", () => {
  for (const payload of [null, 42, { ...event(1), sessionId: "other" }])
    expect(() =>
      validateConversationRelocationRow(
        {
          table: "runtime_events",
          row: { session_id: "s", seq: 1, event_json: JSON.stringify(payload), timestamp: "now" },
        },
        "s",
      ),
    ).toThrow();
  expect(() =>
    validateConversationRelocationRow(
      {
        table: "conversation_attachments",
        row: {
          session_id: "s",
          attachment_id: "id-a",
          created_at: "now",
          record_json: JSON.stringify({ id: "id-b", type: "resource" }),
        },
      },
      "s",
    ),
  ).toThrow("identity");
});

test("activation retry preserves live in-memory admission and host-global skill paths fail preflight", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-relocation-idempotency-")),
    db = database();
  const context = {
    operation: {
      id: "op",
      attempt: 0,
      sourceHostId: "target",
      targetHostId: "target",
      targetPlacementEpoch: 1,
      targetWorkspacePath: "/target",
    },
    session: { id: "s" },
    signal: new AbortController().signal,
  } as SessionRelocationAdapterContext;
  let imports = 0;
  const service = createConversationRelocation({
    db,
    client: createLoopbackDbClient(db),
    dataDir: root,
    localHostId: "target",
    contentStore: createContentStore({
      db,
      rootDir: join(root, "cas"),
      locationId: "target",
      now: () => "now",
    }),
    grants: {
      grantTransfer: () => {
        throw new Error("unused");
      },
    },
    listHosts: () => [],
    signedRequestHeaders: () => new Headers(),
    sourceWorkspace: () => "/source",
    afterImport: () => {
      imports++;
    },
  });
  try {
    const directory = join(
      root,
      "conversation-relocations",
      "import",
      createHash("sha256").update("op:0").digest("hex"),
    );
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "ready.json"), JSON.stringify({ digest: input.digest }));
    await writeFile(join(directory, "rows.ndjson"), "");
    await Promise.all([service.activate(context), service.activate(context)]);
    expect(imports).toBe(1);
    db.prepare("INSERT INTO conversation_submissions VALUES(?,?,?,?)").run(
      "s",
      "selected",
      "now",
      JSON.stringify({
        id: "selected",
        state: "queued",
        sessionId: "s",
        input: {
          text: "Skill",
          skills: [{ name: "secret-host-skill", path: "/outside/SKILL.md" }],
        },
      }),
    );
    await expect(service.preflight(context)).rejects.toThrow("host-global selected skills");
    db.prepare("UPDATE conversation_submissions SET record_json=?").run(
      JSON.stringify({
        id: "selected",
        state: "queued",
        sessionId: "s",
        input: {
          text: "Skill",
          skills: [{ name: "local", path: "/source/.agents/skills/local/SKILL.md" }],
        },
      }),
    );
    await service.preflight(context);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("large history page export seeks the session and rowid without sorting its full history", () => {
  const db = database();
  try {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT rowid, event_json FROM conversation_items WHERE session_id=? AND rowid>? ORDER BY rowid LIMIT 16",
      )
      .all("s", 100) as { detail: string }[];
    expect(plan.some((row) => row.detail.includes("session_id=? AND rowid>?"))).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
  } finally {
    db.close();
  }
});

test("portable history leaves arbitrary tool skills/images and completed global skill provenance unchanged", () => {
  const tool = {
    type: "tool_call",
    input: {
      skills: ["typescript"],
      image: { id: "not-canonical", type: "image", path: "/tool/arbitrary" },
    },
  };
  expect(portableConversationValue(tool, "s", new Set())).toEqual(tool);
  const completed = {
    state: "sent",
    input: { text: "Past", skills: [{ name: "global", path: "/host/global/SKILL.md" }] },
  };
  expect(
    portableConversationSubmission(completed, () => {
      throw new Error("must not rebind historical skill");
    }),
  ).toEqual(completed);
  const queued = { ...completed, state: "queued" };
  expect(() =>
    portableConversationSubmission(queued, () => {
      throw new Error("target mapping required");
    }),
  ).toThrow("mapping required");
  expect(
    portableConversationSubmission(
      { state: "queued", input: { skills: [{ name: "local", path: "/old/.agents/SKILL.md" }] } },
      (path) => path.replace("/old/", "/new/"),
    ),
  ).toMatchObject({ input: { skills: [{ path: "/new/.agents/SKILL.md" }] } });
  expect(
    portableConversationValue(
      { id: "real", type: "resource", path: "/source/private", uri: "file:///source/private" },
      "s",
      new Set(["real"]),
    ),
  ).toEqual({ id: "real", type: "resource", url: "/api/sessions/s/conversation/attachments/real" });
});
