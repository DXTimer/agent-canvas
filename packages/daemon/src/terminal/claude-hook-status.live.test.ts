import { expect, test } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";
import { createClaudeHookRecordMapper } from "../sessions/provider-runtime/runtime-event-mappers";
import { createClaudeRuntimeFiles } from "./claude-runtime-files";
import { createMemoryJsonlCursorStore } from "./jsonl-cursor-store";
import type { ClaudeHookRecord } from "./claude-hook-events";

const live = process.env.AGENT_CANVAS_LIVE_CLAUDE_HOOK_STATUS === "1" ? test : test.skip;

live(
  "actual Claude Code hooks preserve native question and failed-tool lifecycle",
  async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "canvas-claude-hook-status-")));
    const timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "hook-status-proof",
      runtimeAdapter: "claude-code",
      status: "starting",
      title: "Disposable hook status check",
      prompt: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const files = createClaudeRuntimeFiles(directory, session, {
      hookOffsets: createMemoryJsonlCursorStore(),
      hookSeen: new Map(),
      transcriptSeen: new Map(),
    });
    const command = process.env.AGENT_CANVAS_CLAUDE_BIN;
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 90_000);
    let questionObservedBeforeAnswer = false;
    let approvalObservedBeforeAnswer = false;
    const permissionCalls: Array<{ tool: string; filePath?: unknown; hooks: unknown[] }> = [];
    const envelope = {
      sessionId: session.id,
      providerInstanceId: "claude-hook-status-proof",
      providerKind: "claude-code" as const,
      timestamp,
    };
    const readHooks = (): ClaudeHookRecord[] =>
      readFileSync(files.hookLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ClaudeHookRecord);
    const stream = query({
      prompt:
        "This is an isolated hook acceptance check. First use Read exactly once to read /tmp/canvas-hook-proof-file-does-not-exist. Then use Write exactly once to write status-proof.txt in the current directory containing 'original'. Then call AskUserQuestion exactly once with question 'Which status?' and two options 'Ready' and 'Waiting'. Wait for its answer, then finish with HOOK_STATUS_PROOF. Do not use any other tools.",
      options: {
        cwd: directory,
        model: "haiku",
        effort: "low",
        maxBudgetUsd: 0.5,
        maxTurns: 5,
        settingSources: [],
        settings: files.settingsPath,
        strictMcpConfig: true,
        mcpServers: {},
        tools: ["Read", "Write", "AskUserQuestion"],
        allowedTools: ["Read"],
        persistSession: false,
        pathToClaudeCodeExecutable: command,
        abortController,
        env: { ...process.env, CLAUDECODE: "" },
        canUseTool: async (tool, input) => {
          const observedEvents = () => {
            const map = createClaudeHookRecordMapper();
            return readHooks().flatMap((hook) => map(hook, envelope));
          };
          const events = observedEvents();
          permissionCalls.push({
            tool,
            filePath: input.file_path,
            hooks: readHooks().map((hook) => hook.input?.hook_event_name),
          });
          if (
            tool === "Write" &&
            typeof input.file_path === "string" &&
            resolve(directory, input.file_path) === join(directory, "status-proof.txt")
          ) {
            approvalObservedBeforeAnswer = events.some(
              (event) =>
                event.type === "runtime_observation" &&
                event.attention?.kind === "approval" &&
                event.attention.state === "waiting",
            );
            // CLI hook commands can finish just after the SDK callback arrives.
            const deadline = Date.now() + 2_000;
            while (!approvalObservedBeforeAnswer && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 25));
              approvalObservedBeforeAnswer = observedEvents().some(
                (event) =>
                  event.type === "runtime_observation" &&
                  event.attention?.kind === "approval" &&
                  event.attention.state === "waiting",
              );
            }
            return { behavior: "allow", updatedInput: { ...input, content: "reviewed" } };
          }
          if (tool !== "AskUserQuestion")
            return { behavior: "deny", message: "Only the disposable question is approved." };
          questionObservedBeforeAnswer = events.some(
            (event) =>
              event.type === "runtime_observation" &&
              event.attention?.kind === "input" &&
              event.attention.state === "waiting",
          );
          const questions = input.questions as Array<{ question: string }>;
          return {
            behavior: "allow",
            updatedInput: {
              ...input,
              answers: Object.fromEntries(
                questions.map((question) => [question.question, "Ready"]),
              ),
            },
          };
        },
      },
    });
    try {
      for await (const message of stream) {
        if (message.type === "result") expect(message.is_error).toBe(false);
      }
      const hooks = readFileSync(files.hookLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ClaudeHookRecord);
      expect(
        hooks.some((hook) => hook.input?.hook_event_name === "UserPromptSubmit"),
        "Expected actual UserPromptSubmit hook",
      ).toBe(true);
      const failedRead = hooks.find(
        (hook) =>
          hook.input?.hook_event_name === "PostToolUseFailure" && hook.input?.tool_name === "Read",
      );
      expect(failedRead, hooks.map((hook) => hook.input?.hook_event_name).join(", ")).toBeDefined();
      const questionStart = hooks.find(
        (hook) =>
          hook.input?.hook_event_name === "PreToolUse" &&
          hook.input?.tool_name === "AskUserQuestion",
      );
      expect(questionStart).toBeDefined();
      const map = createClaudeHookRecordMapper();
      const events = hooks.flatMap((hook) => map(hook, envelope));
      expect(
        events.some(
          (event) =>
            event.type === "tool_call" &&
            event.toolCallId === failedRead!.input?.tool_use_id &&
            event.status === "failed",
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "runtime_observation" &&
            event.attention?.kind === "input" &&
            event.attention.state === "waiting",
        ),
      ).toBe(true);
      expect(questionObservedBeforeAnswer).toBe(true);
      expect(approvalObservedBeforeAnswer, JSON.stringify(permissionCalls)).toBe(true);
      expect(readFileSync(join(directory, "status-proof.txt"), "utf8")).toBe("reviewed");
      const pending = new Set<string>();
      for (const event of events) {
        if (event.type !== "runtime_observation" || !event.attention) continue;
        if (event.attention.state === "waiting") pending.add(event.attention.id);
        else pending.delete(event.attention.id);
      }
      expect([...pending]).toEqual([]);
      expect(
        events.some(
          (event) =>
            event.type === "runtime_observation" &&
            event.attention?.kind === "input" &&
            event.attention.state === "resolved",
        ),
      ).toBe(true);
      expect(events.some((event) => event.type === "turn_finished")).toBe(true);
      console.log(
        JSON.stringify({
          acceptance: "Actual Claude Code CLI hook logger to runtime mapper",
          executable: command,
          nativeSessionId: hooks.find((hook) => hook.input?.session_id)?.input?.session_id,
          hookNames: hooks.map((hook) => hook.input?.hook_event_name),
          failedReadToolId: failedRead!.input?.tool_use_id,
          questionToolId: questionStart!.input?.tool_use_id,
          observations: events.filter((event) => event.type === "runtime_observation"),
        }),
      );
    } finally {
      clearTimeout(timeout);
      stream.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  100_000,
);
