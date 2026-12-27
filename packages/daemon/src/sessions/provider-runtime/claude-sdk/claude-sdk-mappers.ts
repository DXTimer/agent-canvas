import type {
  ClaudeTaskSnapshot,
  RuntimeEvent,
  RuntimeEventBase,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { stableId } from "../../../system/ids";
import { claudeArtifactInput, claudeArtifactOutput } from "../claude-artifacts";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import {
  claudePlanDirectory,
  claudePlanDocumentEvent,
  claudePlanFileWrite,
} from "./claude-plan-files";

/**
 * Pure translations from `@anthropic-ai/claude-agent-sdk` `query()` stream
 * messages into canonical `RuntimeEvent`s. No I/O: the `ClaudeSdkProvider` drives
 * the SDK async generator, captures the `session_id` and permission-request side
 * of the protocol itself, and forwards each streamed message here — mirroring
 * `mapAcpSessionUpdate` for the ACP transport and `mapClaudeHookRecord` for the
 * PTY transport.
 *
 * Streaming granularity: the provider runs with `includePartialMessages: true`,
 * so assistant text/thinking arrive as incremental `stream_event` deltas and the
 * terminal full-content `assistant` message fills in text/thinking not already
 * delivered for that message/block. Synthetic API errors may never stream.
 * Correlation includes the parent tool so subagent streams cannot consume the
 * primary assistant's text or mark its turn as failed.
 *
 *   system (init)              -> notice
 *   system (permission_denied) -> notice
 *   stream_event text_delta    -> message_chunk (assistant)   [incremental]
 *   stream_event thinking_delta-> message_chunk (thought)     [incremental]
 *   assistant tool_use         -> tool_call (in_progress) | exact harness output
 *   user tool_result           -> tool_call (completed/failed, output)
 *   result (success)           -> turn_finished (+ usage)
 *   result (error_*)           -> error + turn_finished (+ usage)
 * Every other message type / content block has no richer canonical shape and is
 * intentionally dropped (`[]`).
 */

/** Claude tool names with explicit plan-like output contracts. */
const PLAN_TOOL_NAMES = new Set(["TodoWrite", "ExitPlanMode"]);
const ARTIFACT_TOOL_NAME = "Artifact";
const TASK_TOOL_NAMES = new Set(["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"]);

type PendingClaudeTool = {
  name: string;
  input: unknown;
};

/**
 * Correlation state belongs to one Claude SDK connection. The SDK's
 * `tool_result` block carries only `tool_use_id`, so preserving the Artifact
 * tool's exact lifecycle requires correlating it with the preceding native
 * `tool_use` block inside the adapter rather than guessing from result content.
 */
export type ClaudeSdkMapperState = {
  pendingTools: Map<string, PendingClaudeTool>;
  planDirectory: string;
  activeMessages: Map<string, string>;
  finalizedMessages: Set<string>;
  deliveredBlocks: Map<string, Map<number, { role: "assistant" | "thought"; text: string }>>;
  assistantError?: string;
  assistantTextSnapshot?: string;
};

export function createClaudeSdkMapperState(
  options: { planDirectory?: string } = {},
): ClaudeSdkMapperState {
  return {
    pendingTools: new Map(),
    planDirectory: options.planDirectory ?? claudePlanDirectory(),
    activeMessages: new Map(),
    finalizedMessages: new Set(),
    deliveredBlocks: new Map(),
  };
}

/** Project a `RuntimeEventEnvelope` down to the base fields every event carries. */
export function sdkEventBase(envelope: RuntimeEventEnvelope): RuntimeEventBase {
  return {
    runtimeGenerationId: envelope.runtimeGenerationId,
    sessionId: envelope.sessionId,
    providerInstanceId: envelope.providerInstanceId,
    providerKind: envelope.providerKind,
    timestamp: envelope.timestamp,
    ...(envelope.rawRef ? { rawRef: envelope.rawRef } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rateLimitResetText(value: unknown): string {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  // Claude SDK versions have exposed both Unix seconds and milliseconds.
  const date = new Date(timestamp < 1_000_000_000_000 ? timestamp * 1_000 : timestamp);
  return Number.isNaN(date.getTime()) ? "" : ` Resets at ${date.toISOString()}.`;
}

export function mapClaudeSdkMessage(
  message: SDKMessage,
  envelope: RuntimeEventEnvelope,
  state: ClaudeSdkMapperState = createClaudeSdkMapperState(),
): RuntimeEvent[] {
  const base = sdkEventBase(envelope);
  switch (message.type) {
    case "system":
      return mapSystemMessage(message, base);
    case "assistant":
      return mapAssistantMessage(message, base, state);
    case "user":
      return mapUserMessage(message, base, state);
    case "stream_event":
      return mapStreamEvent(message, base, state);
    case "result":
      return mapResultMessage(message, base, state);
    case "prompt_suggestion":
      return [
        {
          ...base,
          type: "notice",
          text: `Suggested next prompt: ${message.suggestion}`,
          level: "debug",
        },
      ];
    case "auth_status":
      return message.error
        ? [{ ...base, type: "error", message: message.error, fatal: false }]
        : Array.isArray(message.output) && message.output.length
          ? [{ ...base, type: "notice", text: message.output.join("\n") }]
          : [];
    case "rate_limit_event": {
      const info = message.rate_limit_info;
      if (info.status === "allowed" && info.overageStatus !== "rejected") return [];
      const reset = rateLimitResetText(info.resetsAt);
      return [
        {
          ...base,
          type: "notice",
          text: `Claude rate limit: ${info.status}.${reset}`,
          level: info.status === "rejected" ? "error" : "warning",
        },
      ];
    }
    case "tool_progress":
      return [
        {
          ...base,
          type: "tool_call",
          toolCallId: message.tool_use_id,
          name: message.tool_name,
          status: "in_progress",
          output: { elapsedSeconds: message.elapsed_time_seconds, taskId: message.task_id },
        },
      ];
    case "tool_use_summary":
      return [{ ...base, type: "notice", text: message.summary, level: "debug" }];
    default:
      return [];
  }
}

function mapSystemMessage(
  message: Extract<SDKMessage, { type: "system" }>,
  base: RuntimeEventBase,
): RuntimeEvent[] {
  if (message.subtype === "init") {
    const model =
      typeof (message as { model?: unknown }).model === "string"
        ? (message as { model: string }).model
        : "";
    return [
      {
        ...base,
        type: "notice",
        text: model
          ? `Claude SDK session started (model ${model}).`
          : "Claude SDK session started.",
      },
    ];
  }
  if (message.subtype === "permission_denied") {
    const detail =
      typeof (message as { message?: unknown }).message === "string"
        ? (message as { message: string }).message
        : "";
    return [
      {
        ...base,
        type: "notice",
        text: detail ? `Permission denied: ${detail}` : "Permission denied.",
      },
    ];
  }
  const value = message as Extract<SDKMessage, { type: "system" }> & Record<string, unknown>;
  switch (value.subtype) {
    case "hook_started":
    case "hook_progress":
    case "hook_response": {
      if (typeof value.hook_id !== "string" || !value.hook_id) return [];
      // Names, commands and output can contain credentials. The native event
      // category and exact execution id are sufficient for lifecycle display.
      const eventName =
        typeof value.hook_event === "string" &&
        /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value.hook_event)
          ? value.hook_event
          : "Provider";
      return [
        {
          ...base,
          type: "hook_activity",
          itemId: value.hook_id,
          hookId: value.hook_id,
          eventName,
          status:
            value.subtype !== "hook_response"
              ? "running"
              : value.outcome === "success"
                ? "completed"
                : value.outcome === "cancelled"
                  ? "cancelled"
                  : "failed",
          ...(typeof value.exit_code === "number" && Number.isSafeInteger(value.exit_code)
            ? { exitCode: value.exit_code }
            : {}),
        },
      ];
    }
    case "api_retry": {
      const attempt = Number(value.attempt ?? 0);
      const maximum = Number(value.max_retries ?? 0);
      const delay = Number(value.retry_delay_ms ?? 0);
      return [
        {
          ...base,
          type: "notice",
          text: `Claude API retry ${attempt}/${maximum} in ${delay} ms (${String(value.error ?? "retryable error")}).`,
          level: "warning",
        },
      ];
    }
    case "session_state_changed": {
      const state = String(value.state ?? "");
      if (state === "running") return [{ ...base, type: "session_status", status: "running" }];
      if (state === "requires_action") {
        return [{ ...base, type: "session_status", status: "needs_attention" }];
      }
      return state === "idle"
        ? [{ ...base, type: "notice", text: "Claude session is idle.", level: "debug" }]
        : [];
    }
    case "status": {
      const status = value.status;
      if (status === "compacting") {
        return [{ ...base, type: "notice", text: "Claude is compacting context." }];
      }
      if (status === "requesting") {
        return [
          {
            ...base,
            type: "notice",
            text: "Claude is requesting a model response.",
            level: "debug",
          },
        ];
      }
      if (value.compact_result === "failed") {
        return [
          {
            ...base,
            type: "notice",
            text: `Claude context compaction failed: ${String(value.compact_error ?? "unknown error")}`,
            level: "warning",
          },
        ];
      }
      return [];
    }
    case "notification":
      return [
        {
          ...base,
          type: "notice",
          text: String(value.text ?? "Claude notification"),
          level: value.priority === "high" || value.priority === "immediate" ? "warning" : "info",
        },
      ];
    case "informational":
      return [
        {
          ...base,
          type: "notice",
          text: String(value.content ?? "Claude information"),
          level: value.level === "warning" ? "warning" : "info",
        },
      ];
    case "task_started":
      return [
        {
          ...base,
          type: "notice",
          text: `Claude task ${String(value.task_id)} started: ${String(value.description ?? "")}`.trim(),
        },
      ];
    case "task_progress":
      return [
        {
          ...base,
          type: "notice",
          text: `Claude task ${String(value.task_id)}: ${String(value.description ?? value.summary ?? "in progress")}`,
          level: "debug",
        },
      ];
    case "task_updated": {
      const patch = isRecord(value.patch) ? value.patch : {};
      return [
        {
          ...base,
          type: "notice",
          text: `Claude task ${String(value.task_id)} updated${patch.status ? `: ${String(patch.status)}` : ""}${patch.error ? ` (${String(patch.error)})` : ""}.`,
          level: patch.error ? "warning" : "debug",
        },
      ];
    }
    case "task_notification":
      return [
        {
          ...base,
          type: "notice",
          text: `Claude task ${String(value.task_id)} ${String(value.status)}: ${String(value.summary ?? "")}`.trim(),
          level: value.status === "failed" ? "warning" : "info",
        },
      ];
    case "plugin_install":
      return value.status === "failed"
        ? [
            {
              ...base,
              type: "notice",
              text: `Claude plugin install failed${value.name ? ` (${String(value.name)})` : ""}: ${String(value.error ?? "unknown error")}`,
              level: "warning",
            },
          ]
        : [];
    case "mirror_error":
      return [
        {
          ...base,
          type: "error",
          message: `Claude transcript mirror failed: ${String(value.error ?? "unknown error")}`,
          fatal: false,
        },
      ];
    case "model_refusal_fallback":
      return [
        {
          ...base,
          type: "notice",
          text: String(value.content ?? "Claude retried a refusal with a fallback model."),
          level: "warning",
        },
      ];
    case "model_refusal_no_fallback":
      return [
        {
          ...base,
          type: "error",
          message: String(
            value.content ?? "Claude refused the request and no fallback is available.",
          ),
          fatal: false,
        },
      ];
    case "worker_shutting_down":
      return [
        {
          ...base,
          type: "notice",
          text: `Claude worker is shutting down (${String(value.reason ?? "unknown")}).`,
          level: "warning",
        },
      ];
    case "local_command_output":
      return [
        { ...base, type: "message_chunk", role: "assistant", text: String(value.content ?? "") },
      ];
    // Known housekeeping/progress messages that do not belong in the primary
    // session timeline. Keeping the classification explicit prevents SDK
    // additions from being mistaken for malformed provider output.
    case "commands_changed":
    case "compact_boundary":
    case "elicitation_complete":
    case "files_persisted":
    case "memory_recall":
    case "thinking_tokens":
      return [];
    default:
      return [];
  }
}

function mapAssistantMessage(
  message: Extract<SDKMessage, { type: "assistant" }>,
  base: RuntimeEventBase,
  state: ClaudeSdkMapperState,
): RuntimeEvent[] {
  const content = (message.message as { content?: unknown })?.content;
  const events: RuntimeEvent[] = [];
  const blocks = Array.isArray(content) ? content : [];
  const scope = message.parent_tool_use_id ?? "";
  const key = assistantMessageKey(scope, message.message?.id);
  state.finalizedMessages.add(key);
  const value = message as typeof message & Record<string, unknown>;
  const apiError =
    Boolean(message.error) ||
    value.isApiErrorMessage === true ||
    (typeof value.apiErrorStatus === "number" && value.apiErrorStatus >= 400);
  const errorText = apiError
    ? blocks
        .filter(isRecord)
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n") || `Claude API error: ${message.error ?? value.apiErrorStatus ?? "unknown"}.`
    : undefined;
  if (!scope) state.assistantError = errorText;
  // The final root message is authoritative even if provisional deltas were
  // reordered. Do not concatenate a conflicting snapshot into the display
  // stream, and never let a child message supply the parent's final result.
  if (!scope)
    state.assistantTextSnapshot = blocks
      .filter(isRecord)
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
  for (const [index, block] of blocks.entries()) {
    if (!isRecord(block)) continue;
    const role = block.type === "text" ? "assistant" : "thought";
    const text = block.type === "text" ? block.text : block.thinking;
    if ((block.type === "text" || block.type === "thinking") && typeof text === "string") {
      events.push(assistantTextEvent(base, scope, role, text, key, index, "snapshot"));
      rememberAssistantText(state, key, index, role, text);
      continue;
    }
    if (block.type !== "tool_use") continue;
    const name = typeof block.name === "string" ? block.name : "tool";
    const toolCallId =
      typeof block.id === "string"
        ? block.id
        : stableId(`sdk-tool:${base.sessionId}:${base.timestamp}:${name}`);
    state.pendingTools.set(toolCallId, { name, input: block.input });
    if (PLAN_TOOL_NAMES.has(name)) {
      events.push(...planEventsForTool(name, toolCallId, block.input, base));
      continue;
    }
    if (name === "Write") {
      const planWrite = claudePlanFileWrite(block.input, state.planDirectory);
      if (planWrite) {
        events.push(claudePlanDocumentEvent(base, toolCallId, planWrite));
      }
    }
    if (name === ARTIFACT_TOOL_NAME) {
      const input = claudeArtifactInput(block.input);
      if (input) {
        events.push({
          ...base,
          type: "claude_artifact",
          toolUseId: toolCallId,
          phase: "requested",
          input,
        });
      }
    }
    events.push({
      ...base,
      type: "tool_call",
      toolCallId,
      name,
      status: "in_progress",
      ...(block.input !== undefined ? { input: block.input } : {}),
    });
  }
  if (errorText) {
    events.push(
      scope
        ? { ...base, type: "notice", level: "error", text: `Subagent ${scope}: ${errorText}` }
        : { ...base, type: "error", message: errorText, fatal: false },
    );
  }
  return events;
}

function assistantTextEvent(
  base: RuntimeEventBase,
  scope: string,
  role: "assistant" | "thought",
  text: string,
  key: string,
  index: number,
  contentMode: "delta" | "snapshot",
): Extract<RuntimeEvent, { type: "message_chunk" }> {
  return {
    ...base,
    type: "message_chunk",
    role,
    text,
    contentMode,
    itemId: key,
    streamId: `${key}:${index}`,
    ...(scope
      ? {
          parentToolUseId: scope,
          summary: `Subagent ${scope} ${role === "thought" ? "thinking" : "message"}.`,
        }
      : {}),
  };
}

function assistantMessageKey(scope: string, id: unknown): string {
  return JSON.stringify([scope, typeof id === "string" ? id : null]);
}

function rememberAssistantText(
  state: ClaudeSdkMapperState,
  key: string,
  index: number,
  role: "assistant" | "thought",
  text: string,
): void {
  let blocks = state.deliveredBlocks.get(key);
  if (!blocks) {
    blocks = new Map();
    state.deliveredBlocks.set(key, blocks);
  }
  blocks.set(index, { role, text });
}

/**
 * Build a `plan` event from a plan-shaped tool call:
 *   TodoWrite    -> `todos: [{ content, status }]` -> one entry per todo
 *   ExitPlanMode -> `plan: string` (markdown) -> a single entry
 * Reuses the ACP `{ text, status }[]` plan shape.
 */
function planEventsForTool(
  name: string,
  toolUseId: string,
  input: unknown,
  base: RuntimeEventBase,
): RuntimeEvent[] {
  if (name === "TodoWrite") {
    const todos = isRecord(input) && Array.isArray(input.todos) ? input.todos : [];
    const entries = todos
      .filter((todo): todo is Record<string, unknown> => isRecord(todo))
      .map((todo) => ({
        content: typeof todo.content === "string" ? todo.content : "",
        status: typeof todo.status === "string" ? todo.status : "pending",
        ...(typeof todo.activeForm === "string" ? { activeForm: todo.activeForm } : {}),
      }))
      .filter((entry) => entry.content.length > 0);
    return entries.length > 0
      ? [{ ...base, type: "claude_todo_list", toolUseId, todos: entries }]
      : [];
  }
  // ExitPlanMode is a prose plan document, not a todo list.
  const planText = isRecord(input) && typeof input.plan === "string" ? input.plan.trim() : "";
  return planText ? [{ ...base, type: "claude_plan_document", toolUseId, plan: planText }] : [];
}

function mapUserMessage(
  message: Extract<SDKMessage, { type: "user" }>,
  base: RuntimeEventBase,
  state: ClaudeSdkMapperState,
): RuntimeEvent[] {
  const content = (message.message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return [];
  const events: RuntimeEvent[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result") continue;
    const toolCallId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
    if (!toolCallId) continue;
    // The SDK exposes the native structured tool output separately from the
    // display-oriented tool_result content. Prefer that exact adapter boundary;
    // content is only a fallback for older SDK recordings.
    const structuredOutput = (message as { tool_use_result?: unknown }).tool_use_result;
    const output =
      structuredOutput !== undefined ? structuredOutput : toolResultOutput(block.content);
    const pending = state.pendingTools.get(toolCallId);
    // TodoWrite and ExitPlanMode are represented exclusively by their exact
    // harness-output events. Their assistant-side tool_use intentionally did
    // not create an in-progress tool row, so do not create an orphan completion.
    if (!pending || !PLAN_TOOL_NAMES.has(pending.name)) {
      events.push({
        ...base,
        type: "tool_call",
        toolCallId,
        // Native tool_result blocks only carry tool_use_id. Preserve the exact
        // tool name/input from the preceding tool_use so non-timeline consumers
        // (for example PR detection) can reason about the completed operation.
        name: pending?.name ?? "",
        status: block.is_error === true ? "failed" : "completed",
        ...(pending?.input !== undefined ? { input: pending.input } : {}),
        output,
      });
    }
    if (pending?.name === ARTIFACT_TOOL_NAME) {
      const input = claudeArtifactInput(pending.input);
      if (input) {
        events.push({
          ...base,
          type: "claude_artifact",
          toolUseId: toolCallId,
          phase: block.is_error === true ? "failed" : "completed",
          input,
          output: claudeArtifactOutput(output),
        });
      }
    } else if (pending && TASK_TOOL_NAMES.has(pending.name) && block.is_error !== true) {
      events.push(...claudeTaskEvents(pending.name, pending.input, output, toolCallId, base));
    }
    state.pendingTools.delete(toolCallId);
  }
  return events;
}

/** Flatten a tool_result's `content` (string | ContentBlock[]) to display text. */
function toolResultOutput(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .filter(isRecord)
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("\n");
    return text || content;
  }
  return content;
}

function decodePossibleJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function claudeTaskEvents(
  toolName: string,
  inputValue: unknown,
  outputValue: unknown,
  toolUseId: string,
  base: RuntimeEventBase,
): RuntimeEvent[] {
  const input = isRecord(inputValue) ? inputValue : {};
  const output = decodePossibleJsonRecord(outputValue) ?? {};
  if (toolName === "TaskCreate") {
    const taskOutput = isRecord(output.task) ? output.task : {};
    const taskId = stringValue(taskOutput.id);
    if (!taskId) return [];
    return [
      {
        ...base,
        type: "claude_task",
        toolUseId,
        operation: "create",
        task: {
          taskId,
          ...(stringValue(taskOutput.subject) || stringValue(input.subject)
            ? { subject: stringValue(taskOutput.subject) || stringValue(input.subject) }
            : {}),
          ...(stringValue(input.description)
            ? { description: stringValue(input.description) }
            : {}),
          ...(stringValue(input.activeForm) ? { activeForm: stringValue(input.activeForm) } : {}),
          status: "pending",
          ...(recordValue(input.metadata) ? { metadata: recordValue(input.metadata) } : {}),
        },
        result: output,
      },
    ];
  }
  if (toolName === "TaskUpdate") {
    const taskId = stringValue(input.taskId);
    if (!taskId) return [];
    return [
      {
        ...base,
        type: "claude_task",
        toolUseId,
        operation: "update",
        task: taskSnapshotFrom(input, taskId),
        result: output,
      },
    ];
  }
  if (toolName === "TaskGet") {
    const taskOutput = isRecord(output.task) ? output.task : {};
    const taskId = stringValue(taskOutput.id) || stringValue(input.taskId);
    if (!taskId || Object.keys(taskOutput).length === 0) return [];
    return [
      {
        ...base,
        type: "claude_task",
        toolUseId,
        operation: "get",
        task: taskSnapshotFrom(taskOutput, taskId),
        result: output,
      },
    ];
  }
  if (toolName === "TaskList") {
    const tasks = Array.isArray(output.tasks) ? output.tasks : [];
    return tasks.filter(isRecord).flatMap((task) => {
      const taskId = stringValue(task.id);
      if (!taskId) return [];
      return [
        {
          ...base,
          type: "claude_task" as const,
          toolUseId,
          operation: "list" as const,
          task: taskSnapshotFrom(task, taskId),
          result: output,
        },
      ];
    });
  }
  return [];
}

function taskSnapshotFrom(value: Record<string, unknown>, taskId: string): ClaudeTaskSnapshot {
  return {
    taskId,
    ...(stringValue(value.subject) ? { subject: stringValue(value.subject) } : {}),
    ...(stringValue(value.description) ? { description: stringValue(value.description) } : {}),
    ...(stringValue(value.activeForm) ? { activeForm: stringValue(value.activeForm) } : {}),
    ...(stringValue(value.status) ? { status: stringValue(value.status) } : {}),
    ...(stringValue(value.owner) ? { owner: stringValue(value.owner) } : {}),
    ...(stringArrayValue(value.blocks).length ? { blocks: stringArrayValue(value.blocks) } : {}),
    ...(stringArrayValue(value.blockedBy).length
      ? { blockedBy: stringArrayValue(value.blockedBy) }
      : {}),
    ...(recordValue(value.metadata) ? { metadata: recordValue(value.metadata) } : {}),
  };
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function stringArrayValue(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function recordValue(value: unknown) {
  return isRecord(value) ? value : undefined;
}

function mapStreamEvent(
  message: Extract<SDKMessage, { type: "stream_event" }>,
  base: RuntimeEventBase,
  state: ClaudeSdkMapperState,
): RuntimeEvent[] {
  const event = (message as { event?: unknown }).event;
  if (!isRecord(event)) return [];
  const scope = message.parent_tool_use_id ?? "";
  if (event.type === "message_start") {
    const key = assistantMessageKey(scope, isRecord(event.message) ? event.message.id : undefined);
    state.activeMessages.set(scope, key);
    return [];
  }
  if (event.type !== "content_block_delta") return [];
  const delta = event.delta;
  if (!isRecord(delta)) return [];
  const role = delta.type === "text_delta" ? "assistant" : "thought";
  const text = delta.type === "text_delta" ? delta.text : delta.thinking;
  if (
    (delta.type === "text_delta" || delta.type === "thinking_delta") &&
    typeof text === "string" &&
    text.length > 0
  ) {
    const key = state.activeMessages.get(scope) ?? assistantMessageKey(scope, undefined);
    if (state.finalizedMessages.has(key)) return [];
    const index = typeof event.index === "number" ? event.index : 0;
    const previous = state.deliveredBlocks.get(key)?.get(index);
    rememberAssistantText(state, key, index, role, (previous?.text ?? "") + text);
    return [assistantTextEvent(base, scope, role, text, key, index, "delta")];
  }
  return [];
}

function mapResultMessage(
  message: Extract<SDKMessage, { type: "result" }>,
  base: RuntimeEventBase,
  state: ClaudeSdkMapperState,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const usageRecords = buildUsageRecords(message, base);

  const providerError =
    state.assistantError ||
    (message.subtype === "success" && (message.is_error || (message.api_error_status ?? 0) >= 400));
  if (providerError) {
    // A native assistant error is already visible in this turn. The result adds
    // a terminal classification, not a second identical session-failure event.
    if (!state.assistantError)
      events.push({
        ...base,
        type: "error",
        message:
          state.assistantError ||
          (message.subtype === "success" ? message.result : message.errors?.join("; ")) ||
          "Claude SDK reported a provider API error.",
        fatal: false,
      });
    events.push({ ...base, type: "turn_finished", stopReason: "error_provider" });
  } else if (message.subtype === "success") {
    events.push({
      ...base,
      type: "turn_finished",
      stopReason: message.stop_reason || "end_turn",
      ...(state.assistantTextSnapshot !== undefined
        ? { assistantTextSnapshot: state.assistantTextSnapshot }
        : {}),
    });
  } else {
    // error_during_execution | error_max_turns | error_max_budget_usd | ...
    const detail = Array.isArray((message as { errors?: unknown }).errors)
      ? (
          (message as { errors: unknown[] }).errors.filter((e) => typeof e === "string") as string[]
        ).join("; ")
      : "";
    events.push({
      ...base,
      type: "error",
      message: detail || `Claude SDK turn ended: ${message.subtype}.`,
      fatal: false,
    });
    events.push({ ...base, type: "turn_finished", stopReason: message.subtype });
  }

  events.push(...usageRecords.map((usage) => ({ ...base, type: "usage" as const, usage })));
  state.assistantError = undefined;
  state.assistantTextSnapshot = undefined;
  state.activeMessages.clear();
  state.finalizedMessages.clear();
  state.deliveredBlocks.clear();
  return events;
}

/**
 * Build reportable usage records from a Claude SDK result.
 *
 * Current SDK results include `modelUsage`, with tokens and cost attributed to
 * each model. Prefer those records so Insights can aggregate by model without
 * estimating cost allocation. Older/partial result shapes fall back to the
 * aggregate `usage` + `total_cost_usd` fields.
 */
function buildUsageRecords(
  message: Extract<SDKMessage, { type: "result" }>,
  base: RuntimeEventBase,
): SessionUsageRecord[] {
  const usage = (message as { usage?: unknown }).usage;
  if (!isRecord(usage)) return [];
  const num = (value: unknown): number => (typeof value === "number" ? value : 0);
  const durationMs = num((message as { duration_ms?: unknown }).duration_ms) || undefined;
  const numTurns = num((message as { num_turns?: unknown }).num_turns) || undefined;
  const modelUsage = (message as { modelUsage?: unknown }).modelUsage;

  if (isRecord(modelUsage) && Object.keys(modelUsage).length > 0) {
    return Object.entries(modelUsage).flatMap(([model, value]) => {
      if (!isRecord(value)) return [];
      const inputTokens = num(value.inputTokens);
      const outputTokens = num(value.outputTokens);
      const cacheReadInputTokens = num(value.cacheReadInputTokens);
      const cacheCreationInputTokens = num(value.cacheCreationInputTokens);
      const totalCostUsd = num(value.costUSD);
      return [
        {
          id: stableId(`sdk-usage:${base.sessionId}:${base.timestamp}:${model}`),
          sessionId: base.sessionId,
          source: "claude-code-result",
          scope: "run",
          inputTokens,
          cachedInputTokens: cacheReadInputTokens,
          cacheCreationInputTokens,
          cacheReadInputTokens,
          cacheWriteInputTokens: cacheCreationInputTokens,
          outputTokens,
          reasoningOutputTokens: 0,
          totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens,
          totalCostUsd,
          durationMs,
          numTurns,
          model,
          metadata: {
            contextWindow: num(value.contextWindow),
            maxOutputTokens: num(value.maxOutputTokens),
            webSearchRequests: num(value.webSearchRequests),
          },
          timestamp: base.timestamp,
        } satisfies SessionUsageRecord,
      ];
    });
  }

  const inputTokens = num(usage.input_tokens);
  const outputTokens = num(usage.output_tokens);
  const cacheReadInputTokens = num(usage.cache_read_input_tokens);
  const cacheCreationInputTokens = num(usage.cache_creation_input_tokens);
  const totalCostUsd =
    typeof (message as { total_cost_usd?: unknown }).total_cost_usd === "number"
      ? (message as { total_cost_usd: number }).total_cost_usd
      : undefined;
  return [
    {
      id: stableId(`sdk-usage:${base.sessionId}:${base.timestamp}`),
      sessionId: base.sessionId,
      source: "claude-code-result",
      scope: "run",
      inputTokens,
      cachedInputTokens: cacheReadInputTokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
      cacheWriteInputTokens: cacheCreationInputTokens,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens,
      ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(numTurns !== undefined ? { numTurns } : {}),
      timestamp: base.timestamp,
    },
  ];
}
