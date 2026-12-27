import type {
  ApprovalLifecycleRecord,
  StructuredTurnInput,
  RuntimeEvent,
  RuntimeUserInputQuestion,
  RuntimeUserInputResponse,
  SessionUsageRecord,
} from "@agent-canvas/shared";

// A single row in the rich session timeline. Derived purely from the ordered
// RuntimeEvent stream — no side effects, no clock, no store access. Identified
// provider items keep stable keys across paging, replay and streaming updates.
export type TimelineIdentity = { submissionId?: string; id?: string; threadId?: string; turnId?: string; itemId?: string; nativeItemId?: string; streamId?: string; parentThreadId?: string };

export type TimelineEntry = TimelineIdentity & (
  | { kind: "message"; role: "assistant" | "user" | "thought"; text: string; input?: StructuredTurnInput }
  | {
      kind: "tool_call";
      toolCallId: string;
      name: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      input?: unknown;
      output?: unknown;
      outputRef?: Extract<RuntimeEvent, { type: "tool_call" }>["outputRef"];
    }
  | { kind: "file_changed"; path: string; changeKind: "created" | "modified" | "deleted"; diff?: string }
  | { kind: "turn_diff"; diff: string }
  | { kind: "user_input_response"; requestId: string; response: RuntimeUserInputResponse }
  | { kind: "hook_activity"; hookId: string; eventName: string; status: "running" | "completed" | "failed" | "cancelled"; exitCode?: number }
  | { kind: "error"; message: string });

export type SessionTimelineModel = {
  entries: TimelineEntry[];
  pendingApprovals: ApprovalLifecycleRecord[];
  approvalHistory?: readonly ApprovalLifecycleRecord[];
  unverifiedApprovals?: { requestId: string; tool: string }[];
  pendingUserInputs: { requestId: string; prompt: string; responseMode?: "rpc" | "message"; questions?: RuntimeUserInputQuestion[] }[];
  plan?: {
    schema:
      | "legacy.plan"
      | "claude.todo-list"
      | "claude.plan-document"
      | "codex.turn-plan"
      | "codex.plan-item"
      | "acp.session-plan";
    title: string;
    explanation?: string;
    entries: { text: string; status: string }[];
  };
  usage?: SessionUsageRecord;
  activeTurn: boolean;
  activeTurnId?: string;
  finishedTurnId?: string;
};

/**
 * Fold an ordered `RuntimeEvent[]` into the rich per-session timeline view-model.
 *
 * Folding rules (pure, deterministic):
 * - `message_chunk`: accumulate CONSECUTIVE same-role chunks into one message
 *   entry; start a new entry when the role changes or any other entry-producing
 *   event / turn boundary intervenes.
 * - `tool_call`: upsert by `toolCallId`; later events update status/name and
 *   merge in input/output when present (a later event omitting input keeps the
 *   earlier value).
 * - `plan` / `usage`: latest wins.
 * - Approvals come only from the durable lifecycle projection; raw legacy
 *   requests are read-only. User inputs clear on `turn_finished`.
 * - `turn_started` sets `activeTurn` true, `turn_finished` sets it false.
 * - `file_changed` / `error`: append an entry.
 * - `notice` / `session_status`: ignored (no richer timeline shape here).
 *
 * `resolvedRequestIds` is an optimistic overlay for user inputs only. Approval
 * actions stay governed by the daemon's exact occurrence and durable receipt.
 */
export function deriveSessionTimeline(
  events: RuntimeEvent[],
  resolvedRequestIds?: ReadonlySet<string>,
  approvalRecords: readonly ApprovalLifecycleRecord[] = [],
): SessionTimelineModel {
  const entries: TimelineEntry[] = [];
  const toolCallIndex = new Map<string, number>();
  const messageIndex = new Map<string, number>();
  const messageBoundaries = new Map<string, number>();
  const responseIndex = new Map<string, number>();
  const hookIndex = new Map<string, number>();
  const seenEventIds = new Set<string>();
  const activeTurns = new Set<string>();
  const inputTurnKeys = new Map<string, string>();
  const pendingApprovals = approvalRecords.filter((record) => record.state === "pending");
  const unverifiedApprovals: { requestId: string; tool: string }[] = [];
  let pendingUserInputs: SessionTimelineModel["pendingUserInputs"] = [];
  let plan: SessionTimelineModel["plan"] | undefined;
  let usage: SessionUsageRecord | undefined;
  let activeTurn = false;
  let activeTurnId: string | undefined;
  let activeRootTurnKey: string | undefined;
  let activeRootThreadId: string | undefined;
  let finishedTurnId: string | undefined;

  // Index of the message entry currently accumulating chunks, or null when the
  // last thing folded was a boundary (tool_call / file_changed / error / turn).
  let activeMessageIndex: number | null = null;
  // Text of the last chunk folded into the active message, used to drop a
  // duplicated re-emission of the same text (see the message_chunk case).
  let activeMessageLastChunk = "";
  const endMessage = () => {
    activeMessageIndex = null;
    activeMessageLastChunk = "";
  };

  for (const event of events) {
    // Replay deduplication uses transport identity, never content. Equal deltas
    // are valid (for example two consecutive spaces or repeated words).
    if (event.eventId) {
      const eventKey = JSON.stringify([event.sessionId, event.providerInstanceId, event.runtimeGenerationId, event.threadId, event.eventId]);
      if (seenEventIds.has(eventKey)) continue;
      seenEventIds.add(eventKey);
    }
    const scopedKey = (id?: string, includeStream = true) => JSON.stringify([
      event.sessionId, event.providerInstanceId, event.runtimeGenerationId ?? "", event.threadId ?? "", event.turnId ?? "", id ?? "", includeStream ? event.streamId ?? "" : "",
    ]);
    const identity = (id: string): TimelineIdentity => ({
      id, submissionId: event.submissionId, threadId: event.threadId, turnId: event.turnId, itemId: event.itemId, nativeItemId: event.nativeItemId,
      streamId: event.streamId, parentThreadId: event.parentThreadId,
    });
    // Claude announces the local turn before its native thread identity is known.
    // A later native completion of that exact root turn must close the provisional key.
    const turnKey = !event.parentThreadId && event.turnId && event.turnId === activeTurnId && activeRootTurnKey && (!activeRootThreadId || activeRootThreadId === event.sessionId)
      ? activeRootTurnKey : JSON.stringify([event.threadId ?? "", event.turnId ?? ""]);
    const messageBoundaryKey = JSON.stringify([event.sessionId, event.threadId ?? "", event.turnId ?? ""]);
    switch (event.type) {
      case "hook_activity": {
        endMessage();
        // A hook can begin before a turn is assigned. Its provider execution
        // id and thread remain stable through progress and terminal updates.
        const key = JSON.stringify([event.sessionId, event.threadId ?? "", event.hookId]);
        const index = hookIndex.get(key);
        const entry: TimelineEntry = { ...identity(`hook:${key}`), kind: "hook_activity", hookId: event.hookId,
          eventName: event.eventName, status: event.status, ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}) };
        if (index === undefined) { hookIndex.set(key, entries.length); entries.push(entry); }
        else entries[index] = entry;
        break;
      }

      case "message_chunk": {
        const tagged = !!(event.itemId || event.streamId || event.threadId || event.turnId || event.contentMode);
        if (tagged) {
          // ACP reuses one assistant stream for the whole turn. A newly started
          // tool separates its surrounding text even when no item ID is sent.
          const key = `${scopedKey(event.itemId)}:${event.role}${event.itemId ? "" : `:${messageBoundaries.get(messageBoundaryKey) ?? 0}`}`;
          const index = messageIndex.get(key);
          if (index !== undefined) {
            const current = entries[index];
            if (current.kind === "message") {
              current.text = event.contentMode === "snapshot" ? event.text : current.text + event.text;
              if (event.nativeItemId) current.nativeItemId = event.nativeItemId;
              if (event.submissionId) current.submissionId = event.submissionId;
            }
          } else {
            entries.push({ kind: "message", role: event.role, text: event.text, ...identity(key) });
            messageIndex.set(key, entries.length - 1);
          }
          endMessage();
          break;
        }
        if (activeMessageIndex !== null) {
          const current = entries[activeMessageIndex];
          if (current.kind === "message" && current.role === event.role) {
            // Drop a duplicated emission of the same text: some source paths emit
            // one prompt as a message_chunk more than once (e.g. the Claude PTY
            // path's UserPromptSubmit hook AND the transcript entry), which would
            // otherwise concatenate into a doubled bubble ("say hellosay hello").
            // A chunk that repeats the immediately-previous chunk, or that equals
            // the whole accumulated bubble, adds nothing — skip it. Distinct
            // streaming chunks differ from both and still concatenate normally.
            const isDuplicate =
              !event.eventId && (event.text === activeMessageLastChunk || event.text === current.text);
            if (isDuplicate) break;
            current.text += event.text;
            activeMessageLastChunk = event.text;
            break;
          }
        }
        entries.push({ kind: "message", role: event.role, text: event.text });
        activeMessageIndex = entries.length - 1;
        activeMessageLastChunk = event.text;
        break;
      }
      case "tool_call": {
        endMessage();
        const key = scopedKey(event.toolCallId, false);
        const existingIndex = toolCallIndex.get(key);
        if (existingIndex !== undefined) {
          const current = entries[existingIndex];
          if (current.kind === "tool_call") {
            // Preserve the established name when an update omits it (empty). The
            // Claude SDK's tool_result completion carries no tool name — only the
            // earlier in_progress tool_use does — so a blank here must not clobber it.
            if (event.name) current.name = event.name;
            current.status = event.status;
            if (event.input !== undefined) current.input = event.input;
            if (event.output !== undefined) current.outputRef = event.outputRef;
            if (event.output !== undefined) {
              current.output = event.outputMode === "delta" && typeof event.output === "string"
                ? (typeof current.output === "string" ? current.output : "") + event.output
                : event.output;
            }
          }
        } else {
          messageBoundaries.set(messageBoundaryKey, (messageBoundaries.get(messageBoundaryKey) ?? 0) + 1);
          entries.push({
            kind: "tool_call",
            toolCallId: event.toolCallId,
            name: event.name,
            status: event.status,
            input: event.input,
            output: event.output,
            outputRef: event.outputRef,
            ...(event.threadId || event.turnId || event.itemId || event.streamId ? identity(key) : {}),
          });
          toolCallIndex.set(key, entries.length - 1);
        }
        break;
      }
      case "file_changed": {
        endMessage();
        entries.push({ kind: "file_changed", path: event.path, changeKind: event.changeKind, ...(event.diff ? { diff: event.diff } : {}), ...(event.itemId ? identity(scopedKey(event.itemId)) : {}) });
        break;
      }
      case "turn_diff": {
        endMessage();
        const key = `diff:${scopedKey()}`;
        const index = entries.findIndex((entry) => entry.id === key);
        const value: TimelineEntry = { kind: "turn_diff", diff: event.diff, ...identity(key) };
        if (index < 0) entries.push(value); else entries[index] = value;
        break;
      }
      case "error": {
        endMessage();
        entries.push({ kind: "error", message: event.message });
        break;
      }
      case "plan": {
        plan = {
          schema: "legacy.plan",
          title: "Plan",
          entries: event.entries.map((entry) => ({ text: entry.text, status: entry.status })),
        };
        break;
      }
      case "claude_todo_list": {
        plan = {
          schema: "claude.todo-list",
          title: "Claude task list",
          entries: event.todos.map((todo) => ({ text: todo.content, status: todo.status })),
        };
        break;
      }
      case "claude_plan_document": {
        plan = {
          schema: "claude.plan-document",
          title: "Claude plan document",
          entries: [{ text: event.plan, status: "document" }],
        };
        break;
      }
      case "codex_turn_plan": {
        plan = {
          schema: "codex.turn-plan",
          title: "Codex turn plan",
          explanation: event.explanation,
          entries: event.plan.map((step) => ({ text: step.step, status: step.status })),
        };
        break;
      }
      case "codex_plan_item": {
        plan = {
          schema: "codex.plan-item",
          title: "Codex plan item",
          entries: [{ text: event.text, status: "completed" }],
        };
        break;
      }
      case "acp_session_plan": {
        plan = {
          schema: "acp.session-plan",
          title: "ACP session plan",
          entries: event.entries.map((entry) => ({
            text: entry.content,
            status: entry.status,
          })),
        };
        break;
      }
      case "claude_artifact": {
        // Artifacts are durable harness outputs, but not plans. They are
        // presented on the canvas and do not replace the session's plan facet.
        break;
      }
      case "claude_task": {
        // Claude's native task system is distinct from TodoWrite and plan mode.
        // It is rendered as durable harness output cards, not folded into the
        // compatibility plan sidebar.
        break;
      }
      case "usage": {
        usage = event.usage;
        break;
      }
      case "approval_request": {
        if (
          !event.approvalId &&
          !unverifiedApprovals.some((request) => request.requestId === event.requestId)
        )
          unverifiedApprovals.push({ requestId: event.requestId, tool: event.tool });
        break;
      }
      case "user_input_request": {
        inputTurnKeys.set(event.requestId, !event.threadId && !event.turnId && !event.parentThreadId
          ? activeRootTurnKey ?? turnKey : turnKey);
        pendingUserInputs = pendingUserInputs
          .filter((input) => input.requestId !== event.requestId)
          .concat({ requestId: event.requestId, prompt: event.prompt, ...(event.responseMode ? {responseMode:event.responseMode} : {}), ...(event.questions ? { questions: event.questions } : {}) });
        break;
      }
      case "user_input_resolved": {
        inputTurnKeys.delete(event.requestId);
        pendingUserInputs = pendingUserInputs.filter((input) => input.requestId !== event.requestId);
        if(event.response) {
          const key=`answer:${event.sessionId}:${event.requestId}`;
          const row:TimelineEntry={...identity(key),kind:"user_input_response",requestId:event.requestId,response:event.response};
          const index=responseIndex.get(key);
          if(index===undefined){responseIndex.set(key,entries.length);entries.push(row);}else entries[index]=row;
          endMessage();
        }
        break;
      }
      case "turn_started": {
        endMessage();
        activeTurns.add(turnKey);
        activeTurn = true;
        if (!event.parentThreadId && event.turnId) {
          activeTurnId = event.turnId;
          activeRootTurnKey = turnKey;
          activeRootThreadId = event.threadId;
        }
        break;
      }
      case "turn_finished": {
        endMessage();
        // An unidentified legacy completion owns only its unidentified key.
        // It cannot prove that an identified native turn or question ended.
        activeTurns.delete(turnKey);
        activeTurn = activeTurns.size > 0;
        if (!event.parentThreadId && turnKey === activeRootTurnKey) {
          activeTurnId = undefined;
          activeRootTurnKey = undefined;
          activeRootThreadId = undefined;
        }
        if (!event.parentThreadId && event.turnId) finishedTurnId = event.turnId;
        pendingUserInputs = pendingUserInputs.filter(input =>
          input.responseMode === "message" || inputTurnKeys.get(input.requestId) !== turnKey);
        break;
      }
      case "notice":
      case "session_status":
        break;
      default:
        break;
    }
  }

  if (resolvedRequestIds && resolvedRequestIds.size > 0) {
    pendingUserInputs = pendingUserInputs.filter(
      (input) => !resolvedRequestIds.has(input.requestId),
    );
  }

  return {
    entries,
    pendingApprovals,
    approvalHistory: approvalRecords,
    unverifiedApprovals,
    pendingUserInputs,
    plan,
    usage,
    activeTurn,
    activeTurnId,
    finishedTurnId,
  };
}
