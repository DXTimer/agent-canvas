import type {
  EventLevel,
  RuntimeAdapter,
  RuntimeEvent,
  RuntimeEventBase,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import { classifyCodexJsonEvent, codexCommandText } from "../../runtime/codex-json-events";
import { numberField, stringField } from "../../runtime/record-fields";
import { codexUsageRecordId, extractCodexUsageRecord } from "../../runtime/usage-accounting";
import { stableId } from "../../system/ids";
import { claudeNativeTaskFacts } from "../../terminal/claude-native-task-facts";
import { claudeArtifactFromToolCall } from "./claude-artifacts";
import {
  parseClaudeHookRecord,
  type ClaudeHookRecord,
  type ParsedClaudeHook,
} from "../../terminal/claude-hook-events";
import {
  normalizeClaudeTranscriptEntry,
  isClaudeNativeFinal,
} from "../../terminal/claude-transcript-events";
import {
  inferPtyApprovalPromptKind,
  inferPtyEventType,
  summarizeTerminalChunk,
  prepareTerminalText,
} from "../../terminal/text";

/**
 * Canonical `RuntimeEvent` mappers (Phase 2 of the ProviderRuntime plan).
 *
 * These are PURE translations from a provider-native event into zero or more
 * `RuntimeEvent`s. They perform no I/O and reuse the existing provider parsers
 * (`parseClaudeHookRecord`, `classifyCodexJsonEvent`, `extractCodexUsageRecord`,
 * `inferPtyEventType`) rather than forking parse logic.
 *
 * New provider facts enter canonical ingestion. The normalized projection is
 * retained only as a historical compatibility decoder; it is not a write path.
 */

/** The shared envelope every emitted `RuntimeEvent` carries. */
export type RuntimeEventEnvelope = {
  runtimeGenerationId?: string;
  sessionId: string;
  providerInstanceId: string;
  providerKind: RuntimeAdapter;
  timestamp: string;
  rawRef?: string;
  /**
   * The raw source line this event was parsed from, when available. Used only
   * to derive dedup-stable ids (e.g. Codex usage records) identical to the live
   * pipeline, which hashes the raw trimmed line rather than a re-serialization.
   */
  rawLine?: string;
  rootWaitsMayResolve?: boolean;
  nativeTurnOrigin?: "user" | "system";
};

function baseFrom(
  envelope: RuntimeEventEnvelope,
  timestamp?: string,
  level?: EventLevel,
): RuntimeEventBase {
  return {
    runtimeGenerationId: envelope.runtimeGenerationId,
    sessionId: envelope.sessionId,
    providerInstanceId: envelope.providerInstanceId,
    providerKind: envelope.providerKind,
    timestamp: timestamp ?? envelope.timestamp,
    rawRef: envelope.rawRef,
    ...(level ? { level } : {}),
  };
}

// --- Claude Code hooks ------------------------------------------------------

/** Correlate the native tool ID omitted by PermissionRequest when unambiguous. */
export function createClaudeHookRecordMapper() {
  const active = new Map<string, Map<string, { signature: string; agentId?: string }>>();
  const map = (hookRecord: ClaudeHookRecord, envelope: RuntimeEventEnvelope): RuntimeEvent[] => {
    const parsed = parseClaudeHookRecord(hookRecord);
    const tools =
      active.get(envelope.sessionId) ?? new Map<string, { signature: string; agentId?: string }>();
    if (parsed.hookName === "PreToolUse" && parsed.toolUseId) {
      tools.set(parsed.toolUseId, {
        signature: claudePermissionSignature(parsed, envelope),
        agentId: parsed.agentId,
      });
      active.set(envelope.sessionId, tools);
    }
    let correlated = hookRecord;
    if (parsed.hookName === "PermissionRequest" && !parsed.toolUseId) {
      const signature = claudePermissionSignature(parsed, envelope);
      const candidates = [...tools.entries()].filter(([, tool]) => tool.signature === signature);
      if (candidates.length === 1) {
        correlated = {
          ...hookRecord,
          input: { ...hookRecord.input, tool_use_id: candidates[0]![0] },
        };
      }
    }
    if (
      (parsed.hookName === "PostToolUse" || parsed.hookName === "PostToolUseFailure") &&
      parsed.toolUseId
    )
      tools.delete(parsed.toolUseId);
    if (parsed.hookName === "SubagentStop" && parsed.agentId) {
      for (const [id, tool] of tools) if (tool.agentId === parsed.agentId) tools.delete(id);
    }
    if (parsed.hookName === "Stop" || parsed.hookName === "StopFailure") {
      for (const [id, tool] of tools) if (tool.agentId === parsed.agentId) tools.delete(id);
    }
    if (parsed.hookName === "SessionEnd" || tools.size === 0) active.delete(envelope.sessionId);
    return mapClaudeHookRecord(correlated, envelope);
  };
  return Object.assign(map, { forget: (sessionId: string) => active.delete(sessionId) });
}

/**
 * Translate a single Claude Code hook record into canonical `RuntimeEvent`s.
 *   UserPromptSubmit          -> turn_started (transcript owns user text)
 *   Stop                      -> turn_finished
 *   Notification              -> typed notice (+ idle/auth observation when meaningful)
 *   PreToolUse(TodoWrite)     -> claude_todo_list (else tool_call in_progress)
 *   PostToolUse(TodoWrite)    -> claude_todo_list (else tool_call completed)
 *   PermissionRequest         -> observed approval wait (PTY has no RPC responder)
 *   FileChanged               -> file_changed
 *   SessionStart / SessionEnd / any other hook -> notice
 * Lifecycle/unknown hooks map to `notice`, which projects to a `progress`/`info`
 * record. Observational waits are persisted separately from actionable RPC
 * approvals. AskUserQuestion's PermissionRequest is redundant with its native
 * tool-ID wait, and empty TodoWrite payloads have no display event.
 *
 * The turn lifecycle is what makes the Claude PTY path behave: `UserPromptSubmit`
 * opens a turn (a synthesized `turnId`, derived from the record's timestamp,
 * since the hook carries none) and `Stop` closes it in the client timeline.
 * Stop is not an authoritative idle observation: another hook may block it. A
 * `TodoWrite` is surfaced with its own Claude payload rather than translated to
 * ACP's plan shape. It is not also emitted as a tool_call, so the timeline does
 * not gain an orphan completed row.
 */
export function mapClaudeHookRecord(
  hookRecord: ClaudeHookRecord,
  envelope: RuntimeEventEnvelope,
): RuntimeEvent[] {
  const parsed = parseClaudeHookRecord(hookRecord);
  const base = baseFrom(envelope, hookRecord.timestamp);
  const attentionBase: RuntimeEventBase = parsed.agentId
    ? {
        ...base,
        threadId: parsed.agentId,
        parentThreadId: parsed.adapterSessionId || base.sessionId,
      }
    : base;

  switch (parsed.hookName) {
    case "UserPromptSubmit":
      return [
        {
          ...base,
          type: "turn_started",
          turnId: stableId(`claude-turn:${base.sessionId}:${base.timestamp}`),
        },
      ];
    case "Stop":
      return [
        {
          ...base,
          type: "turn_finished",
          stopReason: "end_turn",
          ...(parsed.lastAssistantMessage !== undefined
            ? { assistantTextSnapshot: parsed.lastAssistantMessage }
            : {}),
        },
      ];
    case "StopFailure":
      if (parsed.agentId) {
        return [
          {
            ...base,
            type: "child_work_status",
            workId: parsed.agentId,
            workKind: "subagent",
            status: "failed",
            ...(parsed.agentType ? { label: parsed.agentType } : {}),
          },
        ];
      }
      return [
        {
          ...base,
          type: "turn_finished",
          stopReason: parsed.isInterrupt ? "interrupted" : "error",
        },
        {
          ...base,
          type: "error",
          message:
            parsed.errorDetails || parsed.error || "Claude Code could not finish responding.",
          fatal: false,
        },
        ...(parsed.error === "authentication_failed" || parsed.error === "oauth_org_not_allowed"
          ? [
              claudeAttention(
                attentionBase,
                "claude-authentication",
                "authentication",
                "waiting",
                parsed.error,
              ),
            ]
          : []),
      ];
    case "Notification":
      return [
        {
          ...base,
          type: "notice",
          text: parsed.notificationType
            ? `[${parsed.notificationType}] ${parsed.message || "Claude Code notification."}`
            : parsed.message || "Claude Code notification.",
        },
        // A delayed idle notification describes a finished response, not an
        // unanswered question. Child notifications never change parent activity.
        ...(parsed.notificationType === "idle_prompt" && !parsed.agentId
          ? [
              {
                ...base,
                type: "runtime_observation" as const,
                source: "claude-hooks" as const,
                activity: "idle" as const,
                reason: "Claude Code idle_prompt notification.",
              },
            ]
          : []),
        ...(parsed.notificationType === "auth_success"
          ? [
              claudeAttention(
                attentionBase,
                parsed.agentId
                  ? `claude-authentication:${parsed.agentId}`
                  : "claude-authentication",
                "authentication",
                "resolved",
                "Claude Code authentication succeeded.",
              ),
            ]
          : []),
      ];
    case "SessionStart":
      return [
        {
          ...base,
          type: "notice",
          text: parsed.transcriptPath
            ? `Transcript: ${parsed.transcriptPath}`
            : "Claude Code session started.",
        },
      ];
    case "SessionEnd":
      return [{ ...base, type: "notice", text: parsed.reason || "Claude Code session ended." }];
    case "SubagentStart":
      return parsed.agentId
        ? [
            {
              ...base,
              type: "child_work_status",
              workId: parsed.agentId,
              workKind: "subagent",
              status: "in_progress",
              ...(parsed.agentType ? { label: parsed.agentType } : {}),
            },
          ]
        : [];
    case "SubagentStop":
      return parsed.agentId
        ? [
            {
              ...base,
              type: "child_work_status",
              workId: parsed.agentId,
              workKind: parsed.agentTranscriptPath?.includes("/workflows/")
                ? "workflow"
                : "subagent",
              status: "completed",
              ...(parsed.agentType ? { label: parsed.agentType } : {}),
            },
          ]
        : [];
    case "PreToolUse":
      if (parsed.toolName === "TodoWrite") return todoWritePlanEvents(parsed, base);
      if (parsed.toolName === "ExitPlanMode") return exitPlanModeEvents(parsed, base);
      return [
        ...toolCallWithHarnessOutput({
          ...base,
          type: "tool_call",
          toolCallId: claudeToolCallId(parsed.toolUseId, base, "pre", parsed.toolName),
          name: parsed.toolName ?? "tool",
          status: "in_progress",
          input: parsed.toolInput,
        }),
        ...(parsed.toolName === "AskUserQuestion" && parsed.toolUseId
          ? [
              claudeAttention(
                attentionBase,
                claudeQuestionAttentionId(parsed),
                "input",
                "waiting",
                "Claude Code is waiting for an answer in its terminal.",
              ),
            ]
          : []),
      ];
    case "PostToolUse":
      // A TodoWrite carries the same `todos` on Post as on Pre; map it to the
      // exact Claude todo-list event (not a tool_call) so the timeline never shows an orphan completed
      // tool_call with no matching in_progress entry.
      if (parsed.toolName === "TodoWrite")
        return [
          ...todoWritePlanEvents(parsed, base),
          ...claudeToolAttentionResolutions(parsed, attentionBase),
        ];
      if (parsed.toolName === "ExitPlanMode")
        return [
          ...exitPlanModeEvents(parsed, base),
          ...claudeToolAttentionResolutions(parsed, attentionBase),
        ];
      return [
        ...toolCallWithHarnessOutput({
          ...base,
          type: "tool_call",
          toolCallId: claudeToolCallId(parsed.toolUseId, base, "post", parsed.toolName),
          name: parsed.toolName ?? "tool",
          status: "completed",
          input: parsed.toolInput,
          output: parsed.toolResponse,
        }),
        ...claudeToolAttentionResolutions(parsed, attentionBase),
        ...claudeNativeTaskStarted(parsed.toolResponse, attentionBase),
      ];
    case "PostToolUseFailure":
      return [
        {
          ...base,
          type: "tool_call",
          toolCallId: claudeToolCallId(parsed.toolUseId, base, "post", parsed.toolName),
          name: parsed.toolName ?? "tool",
          status: "failed",
          input: parsed.toolInput,
          output: parsed.error,
        },
        ...claudeToolAttentionResolutions(parsed, attentionBase),
        ...(parsed.isInterrupt && !parsed.agentId
          ? [{ ...base, type: "turn_finished" as const, stopReason: "interrupted" }]
          : []),
      ];
    case "PermissionRequest":
      // AskUserQuestion has its own native-ID wait from PreToolUse. Its
      // PermissionRequest is the same question, not a separate approval. The
      // completed input gains `answers`, so input hashing would strand it.
      if (parsed.toolName === "AskUserQuestion") return [];
      return [
        claudeAttention(
          attentionBase,
          claudePermissionAttentionId(parsed, base),
          "approval",
          "waiting",
          `Claude Code is waiting for permission to use ${parsed.toolName || "a tool"} in its terminal.`,
        ),
      ];
    case "Elicitation":
    case "ElicitationResult":
      // Older/form-mode hooks may omit elicitation_id. Do not invent an
      // unresolvable wait or clear another concurrent MCP server's question.
      return parsed.elicitationId
        ? [
            claudeAttention(
              attentionBase,
              `claude-elicitation:${parsed.agentId || "root"}:${parsed.mcpServerName || ""}:${parsed.elicitationId}`,
              parsed.elicitationMode === "url" ? "authentication" : "input",
              parsed.hookName === "Elicitation" ? "waiting" : "resolved",
              parsed.message || `Claude Code MCP ${parsed.hookName}.`,
            ),
          ]
        : [
            {
              ...base,
              type: "notice",
              text: `Claude Code ${parsed.hookName}: ${parsed.message || parsed.mcpServerName || "MCP input"}`,
            },
          ];
    case "FileChanged":
      return [
        {
          ...base,
          type: "file_changed",
          path: parsed.filePath,
          changeKind: "modified",
        },
      ];
    default:
      // Any other hook (the legacy path recorded these as `progress`).
      return [{ ...base, type: "notice", text: `Claude Code hook: ${parsed.hookName}` }];
  }
}

function claudeAttention(
  base: RuntimeEventBase,
  id: string,
  kind: "input" | "approval" | "authentication" | "other",
  state: "waiting" | "resolved",
  reason: string,
): RuntimeEvent {
  return {
    ...base,
    type: "runtime_observation",
    source: "claude-hooks",
    attention: { id, kind, state },
    reason,
  };
}

function claudeQuestionAttentionId(parsed: ParsedClaudeHook): string {
  return `claude-question:${parsed.agentId || "root"}:${parsed.toolUseId}`;
}

function canonicalHookInput(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalHookInput).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalHookInput(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function claudePermissionAttentionId(parsed: ParsedClaudeHook, base: RuntimeEventBase): string {
  if (parsed.toolUseId) return `claude-permission:${parsed.agentId || "root"}:${parsed.toolUseId}`;
  return claudePermissionSignature(parsed, base);
}

function claudePermissionSignature(
  parsed: ParsedClaudeHook,
  base: Pick<RuntimeEventBase, "sessionId">,
): string {
  // PermissionRequest does not include tool_use_id in Claude's documented
  // payload. Correlate its exact tool/input and agent scope with PostToolUse;
  // an unrelated result must never resolve this wait. Repeated identical calls
  // share an observational key; authoritative provider snapshots reconcile it.
  return stableId(
    `claude-permission:${base.sessionId}:${parsed.agentId || "root"}:${parsed.toolName || ""}:${canonicalHookInput(parsed.toolInput ?? { file_path: parsed.filePath })}`,
  );
}

function claudeToolAttentionResolutions(
  parsed: ParsedClaudeHook,
  base: RuntimeEventBase,
): RuntimeEvent[] {
  return [
    ...(parsed.toolName &&
    parsed.toolName !== "AskUserQuestion" &&
    (parsed.toolUseId || parsed.toolInput || parsed.filePath)
      ? [
          ...new Set([
            claudePermissionAttentionId(parsed, base),
            claudePermissionSignature(parsed, base),
          ]),
        ].map((id) =>
          claudeAttention(base, id, "approval", "resolved", "Claude Code tool returned."),
        )
      : []),
    ...(parsed.toolName === "AskUserQuestion" && parsed.toolUseId
      ? [
          claudeAttention(
            base,
            claudeQuestionAttentionId(parsed),
            "input",
            "resolved",
            "Claude Code question returned.",
          ),
        ]
      : []),
  ];
}

function toolCallWithHarnessOutput(
  toolCall: Extract<RuntimeEvent, { type: "tool_call" }>,
): RuntimeEvent[] {
  const artifact = claudeArtifactFromToolCall(toolCall);
  return artifact ? [artifact, toolCall] : [toolCall];
}

function claudeToolCallId(
  toolUseId: string | undefined,
  base: RuntimeEventBase,
  phase: "pre" | "post",
  toolName: string | undefined,
): string {
  if (toolUseId) return toolUseId;
  return stableId(`claude-tool:${base.sessionId}:${phase}:${toolName ?? ""}:${base.timestamp}`);
}

/**
 * Preserve a Claude `TodoWrite` tool call's native `todos` array, including
 * `activeForm`. An empty/absent list yields no event (nothing to show, and no
 * orphan tool_call is emitted either).
 */
function todoWritePlanEvents(parsed: ParsedClaudeHook, base: RuntimeEventBase): RuntimeEvent[] {
  const todos = Array.isArray(parsed.toolInput?.todos) ? parsed.toolInput.todos : [];
  const entries = todos
    .filter((todo): todo is Record<string, unknown> => !!todo && typeof todo === "object")
    .map((todo) => ({
      content: typeof todo.content === "string" ? todo.content : "",
      status: typeof todo.status === "string" ? todo.status : "pending",
      ...(typeof todo.activeForm === "string" ? { activeForm: todo.activeForm } : {}),
    }))
    .filter((entry) => entry.content.length > 0);
  if (entries.length === 0) return [];
  return [
    {
      ...base,
      type: "claude_todo_list",
      ...(parsed.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
      todos: entries,
    },
  ];
}

function exitPlanModeEvents(parsed: ParsedClaudeHook, base: RuntimeEventBase): RuntimeEvent[] {
  const plan =
    parsed.toolInput && typeof parsed.toolInput.plan === "string"
      ? parsed.toolInput.plan.trim()
      : "";
  if (!plan) return [];
  return [
    {
      ...base,
      type: "claude_plan_document",
      ...(parsed.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
      plan,
    },
  ];
}

// --- Claude Code transcript -------------------------------------------------

/** Native transcript snapshots and explicit interruption metadata become canonical facts. */
export function mapClaudeTranscriptEntry(
  entry: Record<string, unknown>,
  envelope: RuntimeEventEnvelope,
): RuntimeEvent[] {
  const normalized = normalizeClaudeTranscriptEntry(entry);
  const ancestry = {
    ...(typeof entry.parentUuid === "string" ? { nativeParentItemId: entry.parentUuid } : {}),
    ...(entry.isSidechain === true
      ? {
          parentThreadId:
            typeof entry.sessionId === "string" ? entry.sessionId : envelope.sessionId,
          ...(typeof entry.agentId === "string" ? { threadId: entry.agentId } : {}),
        }
      : {}),
  };
  // A native interruption marker carries the interrupted assistant message ID.
  // Identical user-entered text without that metadata never ends a turn.
  const interrupted =
    entry.type === "user" &&
    entry.isSidechain !== true &&
    typeof entry.interruptedMessageId === "string";
  const boundary: RuntimeEvent[] = interrupted
    ? [
        {
          ...baseFrom(envelope),
          ...ancestry,
          type: "turn_finished",
          stopReason: "interrupted",
          nativeItemId: entry.interruptedMessageId as string,
        },
      ]
    : [];
  const facts = claudeTranscriptRuntimeFacts(
    entry,
    { ...baseFrom(envelope), ...ancestry },
    envelope.rootWaitsMayResolve,
    envelope.nativeTurnOrigin,
  );
  if (!normalized) return [...boundary, ...facts];
  const role = entry.type === "user" ? "user" : "assistant";
  const message = entry.message as { id?: string } | undefined;
  return [
    {
      ...baseFrom(envelope),
      ...ancestry,
      type: "message_chunk",
      role,
      text: normalized.body,
      summary: normalized.summary,
      ...(typeof entry.uuid === "string" || typeof message?.id === "string"
        ? {
            itemId: String(message?.id ?? entry.uuid),
            streamId: `${String(message?.id ?? entry.uuid)}:text`,
            contentMode: "snapshot" as const,
          }
        : {}),
    },
    ...boundary,
    ...facts,
  ];
}

/** Tool results and provider finals also exist in transcripts when completion hooks were lost. */
function claudeTranscriptRuntimeFacts(
  entry: Record<string, unknown>,
  base: RuntimeEventBase,
  rootWaitsMayResolve = false,
  nativeTurnOrigin?: "user" | "system",
): RuntimeEvent[] {
  const events: RuntimeEvent[] = claudeNativeTaskFacts(entry).map((fact) => ({
    ...base,
    type: "child_work_status",
    ...fact,
  }));
  const message = entry.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") return events;
  if (entry.type === "user") events.push(...claudeNativeTaskStarted(entry.toolUseResult, base));
  if (entry.type === "user" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (
        !block ||
        typeof block !== "object" ||
        block.type !== "tool_result" ||
        typeof block.tool_use_id !== "string"
      )
        continue;
      // Empty name preserves the already recorded native tool name in the projection.
      events.push({
        ...base,
        type: "tool_call",
        toolCallId: block.tool_use_id,
        name: "",
        status: block.is_error ? "failed" : "completed",
      });
      for (const [prefix, kind] of [
        ["claude-permission", "approval"],
        ["claude-question", "input"],
      ] as const)
        events.push(
          claudeAttention(
            base,
            `${prefix}:${typeof entry.agentId === "string" ? entry.agentId : "root"}:${block.tool_use_id}`,
            kind,
            "resolved",
            "Claude Code native tool result.",
          ),
        );
    }
  }
  // API errors and synthetic local messages cannot attest that authentication or a turn recovered.
  if (isClaudeNativeFinal(entry)) {
    const occurrence = `${base.sessionId}:${base.runtimeGenerationId ?? ""}:${entry.agentId ?? "root"}:${message.id}`;
    events.push({
      ...base,
      eventId: stableId(`claude-final:${occurrence}`),
      type: "runtime_observation",
      source: "claude-hooks",
      activity: "idle",
      reason: "Claude Code native final assistant response.",
    });
    // An already ingested idle observation can later gain verified prompt
    // ancestry during bounded recovery. Give that proof its own receipt so it
    // can repair old waits without replaying the response or its activity.
    if (!base.parentThreadId && rootWaitsMayResolve)
      events.push({
        ...base,
        eventId: stableId(`claude-final-waits:${occurrence}`),
        type: "runtime_observation",
        source: "claude-hooks",
        rootWaitsResolved: true,
        reason: "Claude Code completed a verified user turn.",
      });
    if (base.parentThreadId && typeof entry.agentId === "string" && nativeTurnOrigin === "user")
      events.push({
        ...base,
        eventId: stableId(`claude-child-final:${occurrence}`),
        threadId: base.parentThreadId,
        parentThreadId: undefined,
        type: "child_work_status",
        workId: entry.agentId,
        workKind: "subagent",
        status: "completed",
      });
  }
  return events;
}

function claudeNativeTaskStarted(value: unknown, base: RuntimeEventBase): RuntimeEvent[] {
  if (!value || typeof value !== "object") return [];
  const result = value as Record<string, unknown>;
  const command = typeof result.backgroundTaskId === "string" ? result.backgroundTaskId : undefined;
  const agent =
    result.isAsync === true && typeof result.agentId === "string" ? result.agentId : undefined;
  const workId = command ?? agent;
  return workId
    ? [
        {
          ...base,
          type: "child_work_status",
          workId,
          workKind: command ? "background" : "subagent",
          status: "in_progress",
          startOrigin: "handoff",
        },
      ]
    : [];
}

// --- Codex JSON -------------------------------------------------------------

/**
 * Translate a single Codex JSON event into canonical `RuntimeEvent`s.
 *   command_execution -> tool_call
 *   file_change       -> file_changed
 *   message           -> message_chunk (role "assistant")
 *   turn.started      -> turn_started
 *   turn.completed    -> turn_finished (+ usage when the turn carries token usage)
 *   error / failed    -> error
 *   token usage       -> usage
 */
export function mapCodexJsonEvent(
  event: Record<string, unknown>,
  envelope: RuntimeEventEnvelope,
): RuntimeEvent[] {
  const base = baseFrom(envelope);
  const { eventType, item, itemType, status, text } = classifyCodexJsonEvent(event);
  const usage = extractCodexUsageRecord(event);
  const events: RuntimeEvent[] = [];

  if (eventType === "thread.started") {
    // Match thread.started BEFORE the text catch-all, so a thread.started
    // carrying a `text` field does NOT fall through to the message branch below.
    // It projects to `progress`/`info` via `notice`.
    events.push({ ...base, type: "notice", text: text || "Codex thread started." });
  } else if (eventType === "turn.started") {
    events.push({
      ...base,
      type: "turn_started",
      turnId: stringField(event, "turn_id") || stringField(item, "id") || "",
    });
  } else if (eventType === "turn.completed") {
    events.push({ ...base, type: "turn_finished", stopReason: status || "completed" });
  } else if (eventType === "error" || status === "failed" || status === "error") {
    events.push({
      ...base,
      type: "error",
      message: text || "Codex reported an error.",
      fatal: true,
    });
  } else if (itemType === "file_change" || eventType === "file_change") {
    events.push({
      ...base,
      type: "file_changed",
      path: stringField(item, "path") || stringField(item, "file_path") || "file",
      changeKind: codexChangeKind(
        stringField(item, "change") || stringField(item, "change_kind") || status,
      ),
    });
  } else if (itemType === "command_execution" || eventType === "command_execution") {
    const command = codexCommandText(item);
    const completed = eventType.includes("completed") || status === "completed";
    const exitCode = numberField(item, "exit_code");
    const commandOutput =
      stringField(item, "aggregated_output") ||
      stringField(item, "output") ||
      stringField(event, "aggregated_output") ||
      stringField(event, "output");
    events.push({
      ...base,
      type: "tool_call",
      toolCallId:
        stringField(item, "id") ||
        stableId(`codex-tool:${base.sessionId}:${base.timestamp}:${command}`),
      name: command || "command",
      status: completed
        ? exitCode !== undefined && exitCode !== 0
          ? "failed"
          : "completed"
        : "in_progress",
      input: command || undefined,
      output: completed
        ? commandOutput
          ? { output: commandOutput, exitCode }
          : exitCode
        : undefined,
    });
  } else if (itemType === "message" || eventType === "message" || text) {
    events.push({ ...base, type: "message_chunk", role: "assistant", text });
  } else if (eventType === "item.started" || eventType === "item.completed") {
    // Generic item lifecycle with no richer shape (reasoning, mcp calls, …). The
    // legacy path recorded these as `tool_activity`; a `tool_call` projects to
    // the same coarse type/level.
    const completed = eventType === "item.completed";
    events.push({
      ...base,
      type: "tool_call",
      toolCallId:
        stringField(item, "id") ||
        stableId(`codex-item:${base.sessionId}:${base.timestamp}:${itemType}`),
      name: itemType || "item",
      status: completed ? "completed" : "in_progress",
    });
  } else {
    // Any other Codex event (the legacy path recorded these as `progress`).
    events.push({ ...base, type: "notice", text: text || `Codex event: ${eventType}` });
  }

  if (usage) {
    events.push({
      ...base,
      type: "usage",
      usage: buildUsageRecord(usage, base, event, envelope.rawLine),
    });
  }

  return events;
}

function codexChangeKind(value: string): "created" | "modified" | "deleted" {
  const kind = value.toLowerCase();
  if (kind.includes("add") || kind.includes("create") || kind === "new") return "created";
  if (kind.includes("delete") || kind.includes("remove")) return "deleted";
  return "modified";
}

function buildUsageRecord(
  usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">,
  base: RuntimeEventBase,
  event: Record<string, unknown>,
  rawLine: string | undefined,
): SessionUsageRecord {
  return {
    // Prefer the raw source line so the id matches the live path
    // (`codexUsageRecordId(sessionId, trimmed)`) byte-for-byte; a
    // re-serialization only differs in whitespace/key order and would break
    // id-based dedup against records the legacy path already persisted.
    id: codexUsageRecordId(base.sessionId, rawLine ?? JSON.stringify(event)),
    sessionId: base.sessionId,
    timestamp: base.timestamp,
    ...usage,
  };
}

// --- PTY text heuristics ----------------------------------------------------

/**
 * Translate a chunk of raw PTY output into canonical `RuntimeEvent`s using the
 * same heuristics the live pipeline uses (`summarizeTerminalChunk` gate +
 * `inferPtyEventType`).
 *   folder-trust / external CLAUDE.md import dialogs -> approval_request
 *   any other attention-worthy chunk -> notice (projects to `progress`)
 * Non attention-worthy chunks (that fail the `summarizeTerminalChunk` gate)
 * yield an empty list, exactly as the legacy recorder skipped them.
 *
 * These startup trust dialogs are genuine, selectable TUI prompts. The generic
 * "permission"/"approve" and "?"-question heuristics no longer mint
 * approval_request / user_input_request events: the Claude PTY runs with
 * --dangerously-skip-permissions and rarely emits a real approval, so those
 * matches (the TUI "bypass permissions on" footer, the model's own questions)
 * produced phantom, never-deduping, never-clearing approvals that stuck the
 * composer at "pending approval N/M". They are demoted to soft notices here; the
 * PTY provider reports `structuredApprovals: false`, so the composer never
 * renders for it regardless. Structured approvals belong to the SDK/app-server
 * providers via a real answer channel (`canUseTool` / `session/request_permission`).
 *
 * The PTY recorder's level is text-derived (`warning` iff the raw chunk contains
 * "error", else `info`) and does NOT follow from the variant, so it is stamped
 * on the event envelope and the projection uses it verbatim — preserving the
 * legacy per-source level now that the projection is the sole record producer.
 */
export function mapPtyText(chunk: string, envelope: RuntimeEventEnvelope): RuntimeEvent[] {
  // Cleaned and folded once for every classifier below. They each used to start
  // from the raw chunk, so a single chunk was cleaned two or three times and
  // lowercased three or four — on the path that forwards terminal output.
  const text = prepareTerminalText(chunk);
  const summary = summarizeTerminalChunk(text);
  if (!summary) return [];

  // Matched on the RAW chunk, as before: an escape sequence carrying "error"
  // is a signal here even though the cleaner would strip it.
  const level: EventLevel = chunk.toLowerCase().includes("error") ? "warning" : "info";
  const base = baseFrom(envelope, undefined, level);

  if (inferPtyEventType(text) === "approval_needed") {
    const promptKind = inferPtyApprovalPromptKind(text);
    const detail =
      promptKind === "external_claude_md_import"
        ? "Allow external CLAUDE.md file imports?"
        : "Claude Code is asking whether this workspace is trusted.";
    return [
      {
        ...base,
        type: "approval_request",
        requestId: stableId(`pty-approval:${base.sessionId}:${promptKind}`),
        tool: "",
        detail,
      },
    ];
  }
  return [{ ...base, type: "notice", text: summary }];
}
