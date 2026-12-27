import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { RuntimeEvent, RuntimeEventBase } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createGraphManager } from "./graph-manager";
import {
  backfillClaudeArtifactHarnessOutputs,
  backfillClaudePlanHarnessOutputs,
  upsertHarnessOutputFromRuntimeEvent,
} from "./harness-outputs";
import { listCanvasLinks, listCanvasNodes } from "./canvas-store-queries";

function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Harness outputs",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "session-object-1",
    kind: "session",
    referencedRecordKind: "session",
    referencedRecordId: "session-1",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "session-node-1",
    canvasId: "canvas-1",
    objectId: "session-object-1",
    kind: "card",
    x: 100,
    y: 120,
    width: 260,
    height: 132,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  return db;
}

const base: RuntimeEventBase = {
  sessionId: "session-1",
  providerInstanceId: "codex-app-server",
  providerKind: "codex-cli",
  timestamp: "2026-01-01T00:01:00.000Z",
};

test("Codex turn plans become one revisioned harness output with produced lineage", () => {
  const db = fixture();
  const first: RuntimeEvent = {
    ...base,
    type: "codex_turn_plan",
    threadId: "thread-1",
    turnId: "turn-1",
    explanation: "Implement the typed boundary.",
    plan: [
      { step: "Inspect", status: "completed" },
      { step: "Implement", status: "inProgress" },
    ],
  };
  const created = upsertHarnessOutputFromRuntimeEvent(db, first);
  expect(created.changed).toBe(true);

  const graph = createGraphManager(db);
  const output = graph.listObjects().find((object) => object.kind === "harness_output");
  expect(output).toMatchObject({
    kind: "harness_output",
    title: "Codex turn plan",
    referencedRecordKind: "codex.turn-plan@1",
    referencedRecordId: "turn-1",
  });
  expect(output?.content?.harnessOutput).toMatchObject({
    schema: "codex.turn-plan@1",
    revision: 1,
    payload: {
      threadId: "thread-1",
      turnId: "turn-1",
      explanation: "Implement the typed boundary.",
    },
  });
  expect(listCanvasLinks(db, "canvas-1")).toContainEqual(
    expect.objectContaining({
      from: "session-node-1",
      kind: "produced",
    }),
  );

  const updated = upsertHarnessOutputFromRuntimeEvent(db, {
    ...first,
    timestamp: "2026-01-01T00:02:00.000Z",
    plan: [
      { step: "Inspect", status: "completed" },
      { step: "Implement", status: "completed" },
    ],
  });
  expect(updated.objectId).toBe(created.objectId);
  const revised = graph.getObject(created.objectId!);
  expect(revised?.content?.harnessOutput).toMatchObject({
    revision: 2,
    history: [expect.objectContaining({ revision: 1 })],
  });
  expect(listCanvasNodes(db).filter((node) => node.nodeType === "harness_output")).toHaveLength(1);
});

test("Claude todo lists, plan documents, and artifacts retain distinct identities", () => {
  const db = fixture();
  const claudeBase = {
    ...base,
    providerInstanceId: "claude-sdk",
    providerKind: "claude-code" as const,
  };

  upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    type: "claude_todo_list",
    toolUseId: "todo-1",
    todos: [{ content: "Implement", status: "in_progress", activeForm: "Implementing" }],
  });
  upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    type: "claude_plan_document",
    toolUseId: "plan-1",
    plan: "# Plan\n\nImplement without flattening provider semantics.",
  });
  const requested = upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    type: "claude_artifact",
    toolUseId: "artifact-1",
    phase: "requested",
    input: {
      filePath: "/repo/report.html",
      favicon: "📊",
      description: "Interactive report",
    },
  });
  upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    timestamp: "2026-01-01T00:02:00.000Z",
    type: "claude_artifact",
    toolUseId: "artifact-1",
    phase: "completed",
    input: {
      filePath: "/repo/report.html",
      favicon: "📊",
      description: "Interactive report",
    },
    output: {
      url: "https://claude.ai/artifacts/report",
      path: "/repo/report.html",
      title: "Report",
      version: "v1",
    },
  });

  const graph = createGraphManager(db);
  const outputs = graph.listObjects().filter((object) => object.kind === "harness_output");
  expect(outputs.map((object) => object.referencedRecordKind).sort()).toEqual([
    "claude.artifact@1",
    "claude.plan-document@1",
    "claude.todo-list@1",
  ]);
  expect(graph.getObject(requested.objectId!)?.content?.harnessOutput).toMatchObject({
    state: "completed",
    revision: 2,
    payload: {
      output: {
        url: "https://claude.ai/artifacts/report",
        title: "Report",
      },
    },
  });
});

test("real Claude plan-file Writes backfill once per native path without replay revisions", () => {
  const db = fixture();
  const claudeBase = {
    ...base,
    providerInstanceId: "claude-code",
    providerKind: "claude-code" as const,
  };
  const planPath = "/Users/test/.claude/plans/prancy-swimming-llama.md";
  const events: RuntimeEvent[] = [
    {
      ...claudeBase,
      type: "tool_call",
      toolCallId: "write-1",
      name: "Write",
      status: "in_progress",
      input: { file_path: planPath, content: "# First plan" },
    },
    {
      ...claudeBase,
      timestamp: "2026-01-01T00:02:00.000Z",
      type: "tool_call",
      toolCallId: "write-2",
      name: "Write",
      status: "in_progress",
      input: { file_path: planPath, content: "# Revised plan\n\nUse the exact Write event." },
    },
  ];

  expect(backfillClaudePlanHarnessOutputs(db, events, "/Users/test/.claude/plans")).toEqual({
    matched: 1,
    changed: 1,
  });
  const outputs = createGraphManager(db)
    .listObjects()
    .filter((object) => object.kind === "harness_output");
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toMatchObject({
    title: "Revised plan",
    referencedRecordId: planPath,
    content: {
      harnessOutput: {
        revision: 1,
        payload: {
          planPath,
          plan: "# Revised plan\n\nUse the exact Write event.",
        },
      },
    },
  });

  expect(backfillClaudePlanHarnessOutputs(db, events, "/Users/test/.claude/plans")).toEqual({
    matched: 1,
    changed: 0,
  });
  expect(outputs[0]?.content?.harnessOutput).toMatchObject({ revision: 1 });
});

test("retained Claude Artifact hook events backfill the latest publication once", () => {
  const db = fixture();
  const artifactBase = {
    ...base,
    providerInstanceId: "claude-code",
    providerKind: "claude-code" as const,
  };
  const input = {
    file_path: "/tmp/canvas-reskin.html",
    favicon: "🎨",
    description: "Canvas reskin showcase",
  };
  const events: RuntimeEvent[] = [
    {
      ...artifactBase,
      type: "tool_call",
      toolCallId: "artifact-1",
      name: "Artifact",
      status: "in_progress",
      input,
    },
    {
      ...artifactBase,
      timestamp: "2026-01-01T00:02:00.000Z",
      type: "tool_call",
      toolCallId: "artifact-1",
      name: "Artifact",
      status: "completed",
      input,
      output: {
        url: "https://claude.ai/code/artifact/published-1",
        title: "Canvas Reskin",
        version: "v1",
      },
    },
  ];

  expect(backfillClaudeArtifactHarnessOutputs(db, events)).toEqual({
    matched: 1,
    changed: 1,
  });
  const output = createGraphManager(db)
    .listObjects()
    .find((object) => object.referencedRecordKind === "claude.artifact@1");
  expect(output).toMatchObject({
    title: "Canvas Reskin",
    referencedRecordId: "artifact-1",
    content: {
      harnessOutput: {
        revision: 1,
        state: "completed",
        payload: {
          input: {
            filePath: "/tmp/canvas-reskin.html",
            favicon: "🎨",
          },
          output: {
            url: "https://claude.ai/code/artifact/published-1",
            title: "Canvas Reskin",
          },
        },
      },
    },
  });
  expect(backfillClaudeArtifactHarnessOutputs(db, events)).toEqual({
    matched: 1,
    changed: 0,
  });
});

test("Claude task updates revise the native task object without losing create fields", () => {
  const db = fixture();
  const claudeBase = {
    ...base,
    providerInstanceId: "claude-sdk",
    providerKind: "claude-code" as const,
  };
  const created = upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    type: "claude_task",
    toolUseId: "task-create-1",
    operation: "create",
    task: {
      taskId: "1",
      subject: "Inspect harness semantics",
      description: "Read the exact Claude task contract.",
      activeForm: "Inspecting harness semantics",
      status: "pending",
    },
    result: { task: { id: "1", subject: "Inspect harness semantics" } },
  });
  upsertHarnessOutputFromRuntimeEvent(db, {
    ...claudeBase,
    timestamp: "2026-01-01T00:02:00.000Z",
    type: "claude_task",
    toolUseId: "task-update-1",
    operation: "update",
    task: { taskId: "1", status: "in_progress", owner: "claude" },
    result: {
      success: true,
      taskId: "1",
      updatedFields: ["status", "owner"],
    },
  });

  expect(createGraphManager(db).getObject(created.objectId!)).toMatchObject({
    kind: "harness_output",
    title: "Inspect harness semantics",
    referencedRecordKind: "claude.task@1",
    referencedRecordId: "1",
    content: {
      harnessOutput: {
        revision: 2,
        state: "in_progress",
        payload: {
          operation: "update",
          task: {
            taskId: "1",
            subject: "Inspect harness semantics",
            description: "Read the exact Claude task contract.",
            activeForm: "Inspecting harness semantics",
            status: "in_progress",
            owner: "claude",
          },
        },
      },
    },
  });
});

test("legacy generic plans and file changes never become harness output objects", () => {
  const db = fixture();
  expect(
    upsertHarnessOutputFromRuntimeEvent(db, {
      ...base,
      type: "plan",
      entries: [{ text: "legacy", status: "pending" }],
    }).changed,
  ).toBe(false);
  expect(
    upsertHarnessOutputFromRuntimeEvent(db, {
      ...base,
      type: "file_changed",
      path: "PLAN.md",
      changeKind: "created",
    }).changed,
  ).toBe(false);
  expect(
    createGraphManager(db)
      .listObjects()
      .filter((object) => object.kind === "harness_output"),
  ).toEqual([]);
});

test("child current plans cannot overwrite root or sibling plans", () => {
  const db = fixture();
  const plan: RuntimeEvent = {
    ...base,
    type: "claude_todo_list",
    todos: [{ content: "Root", status: "pending", activeForm: "Working" }],
  };
  upsertHarnessOutputFromRuntimeEvent(db, plan);
  for (const threadId of ["child-a", "child-b"]) {
    upsertHarnessOutputFromRuntimeEvent(db, {
      ...plan,
      threadId,
      parentThreadId: "root",
      todos: [{ content: threadId, status: "pending", activeForm: "Working" }],
    });
  }
  const outputs = createGraphManager(db)
    .listObjects()
    .filter((object) => object.kind === "harness_output");
  expect(outputs).toHaveLength(3);
  expect(outputs.map((output) => output.content?.body).sort()).toEqual([
    "☐ Root",
    "☐ child-a",
    "☐ child-b",
  ]);
  expect(
    outputs.find((output) => output.content?.body === "☐ child-a")?.metadata?.harnessOutput,
  ).toMatchObject({ threadId: "child-a", parentThreadId: "root" });
});
