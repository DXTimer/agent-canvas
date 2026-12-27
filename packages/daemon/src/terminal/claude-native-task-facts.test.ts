import { expect, test } from "bun:test";
import { claudeNativeTaskFacts } from "./claude-native-task-facts";
import { mapClaudeTranscriptEntry } from "../sessions/provider-runtime/runtime-event-mappers";

const prompt = (status: string, id = "native-task") =>
  `<task-notification><task-id>${id}</task-id><tool-use-id>native-tool</tool-use-id><status>${status}</status><summary>Native result</summary></task-notification>`;
const native = (status: string) => ({
  type: "attachment",
  attachment: {
    type: "queued_command",
    origin: { kind: "task-notification", producer: "session-task" },
    prompt: prompt(status),
  },
});

test("queued native task completions reach the runtime before a conversation message, including killed tasks", () => {
  for (const [status, expected] of [
    ["completed", "completed"],
    ["failed", "failed"],
    ["killed", "cancelled"],
    ["stopped", "cancelled"],
  ]) {
    const facts = mapClaudeTranscriptEntry(native(status!), {
      sessionId: "s",
      providerInstanceId: "claude",
      providerKind: "claude-code",
      timestamp: "2026-10-18T00:00:00Z",
    });
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      type: "child_work_status",
      workId: "native-task",
      status: expected,
    });
  }
});

test("a native enqueue closes a task before delivery, with its complete tool and output identity", () => {
  const content =
    "<task-notification><task-id>shell-task</task-id><tool-use-id>toolu_native</tool-use-id><status>completed</status><output-file>/private/tmp/claude/tasks/shell-task.output</output-file></task-notification>";
  const entry = { type: "queue-operation", operation: "enqueue", sessionId: "native", content };
  expect(claudeNativeTaskFacts(entry)).toEqual([
    { workId: "shell-task", workKind: "background", status: "completed" },
  ]);
  expect(claudeNativeTaskFacts({ ...entry, operation: "remove" })).toEqual([]);
  expect(
    claudeNativeTaskFacts({
      ...entry,
      content: content.replace("shell-task.output", "other.output"),
    }),
  ).toEqual([]);
  expect(claudeNativeTaskFacts({ ...entry, content: `Can you explain this? ${content}` })).toEqual(
    [],
  );
  expect(claudeNativeTaskFacts({ type: "user", message: { content } })).toEqual([]);
});

test("user text, unproven queue records and unrelated attachments cannot impersonate task completion", () => {
  expect(
    claudeNativeTaskFacts({ type: "user", message: { content: prompt("completed") } }),
  ).toEqual([]);
  expect(
    claudeNativeTaskFacts({
      type: "queue-operation",
      operation: "enqueue",
      content: prompt("completed"),
    }),
  ).toEqual([]);
  expect(
    claudeNativeTaskFacts({
      type: "attachment",
      attachment: { type: "queued_command", prompt: prompt("completed"), origin: { kind: "user" } },
    }),
  ).toEqual([]);
  expect(claudeNativeTaskFacts(native("unrecognized"))).toEqual([]);
});

test("typed native task snapshots distinguish shell, agent and workflow activity without treating metadata as conversation text", () => {
  for (const [taskType, kind] of [
    ["local_bash", "background"],
    ["local_agent", "subagent"],
    ["local_workflow", "workflow"],
  ] as const) {
    expect(
      claudeNativeTaskFacts({
        type: "attachment",
        attachment: { type: "task_status", taskType, taskId: "task", status: "running" },
      }),
    ).toEqual([{ workId: "task", workKind: kind, status: "in_progress" }]);
  }
});
