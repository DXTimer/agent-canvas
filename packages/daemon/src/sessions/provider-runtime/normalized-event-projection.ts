import type {
  NormalizedEventRecord,
  NormalizedEventType,
  RuntimeEvent,
  SessionStatus,
} from "@agent-canvas/shared";

/**
 * The projection of a canonical `RuntimeEvent` down onto the coarse
 * `NormalizedEventRecord` shape (minus the fields the recorder owns:
 * `id`, `sessionId`, `timestamp`). Phase 2 of the ProviderRuntime plan.
 *
 * This is the inverse direction of the mappers: it lets a richer canonical
 * stream feed the existing UI/persistence type without rewiring it. The
 * `type` and `level` produced here match what the live pipeline records for
 * the equivalent source event; summaries are canonical (provider-neutral).
 * Variants with no `NormalizedEventRecord` equivalent (usage, harness-owned
 * outputs, legacy plan, and status deltas that aren't lifecycle transitions)
 * project to `null`.
 */
export type ProjectedNormalizedEvent = Omit<
  NormalizedEventRecord,
  "id" | "sessionId" | "timestamp"
>;

// stopReasons that indicate the whole session (not just a turn) has ended.
const SESSION_TERMINAL_STOP_REASONS = new Set(["session_finished", "session_ended", "end_session"]);

export function projectRuntimeEvent(event: RuntimeEvent): ProjectedNormalizedEvent | null {
  if (event.parentThreadId) {
    if (event.type === "message_chunk")
      return withRaw(event, {
        type: "tool_activity",
        level: "info",
        summary: "Child agent output.",
        body: event.text || undefined,
      });
    if (["turn_started", "turn_finished", "session_status", "error"].includes(event.type))
      return withRaw(event, {
        type: "progress",
        level: event.type === "error" ? "error" : "info",
        summary: event.type === "error" ? "Child agent failed." : "Child agent activity.",
        body: event.type === "error" ? event.message : event.threadId,
      });
  }
  switch (event.type) {
    case "turn_started":
      return withRaw(event, {
        type: "progress",
        level: "info",
        summary: "Turn started.",
        body: event.turnId || undefined,
      });
    case "message_chunk":
      return withRaw(event, {
        type: "message",
        level: "info",
        summary: messageSummary(event.role),
        body: event.text || undefined,
      });
    case "tool_call":
      return withRaw(event, {
        type: "tool_activity",
        level: "info",
        summary: toolCallSummary(event.name, event.status),
        body: toolCallBody(event.input, event.output),
      });
    case "hook_activity":
      return withRaw(event, {
        type: "progress",
        level: event.status === "failed" ? "warning" : "info",
        summary: `${event.eventName} hook ${event.status === "running" ? "running" : event.status}.`,
        body: event.exitCode === undefined ? undefined : `Exit code: ${event.exitCode}`,
      });
    case "approval_request":
      if (event.approvalId) return null; // Exact lifecycle owns its attention item.
      return withRaw(event, {
        type: "approval_needed",
        level: "warning",
        summary: `Permission requested${event.tool ? ` for ${event.tool}` : ""}.`,
        body: describeDetail(event.detail),
      });
    case "user_input_request":
      return withRaw(event, {
        type: "question",
        level: "info",
        summary: event.prompt || "Input requested.",
      });
    case "file_changed":
      return withRaw(event, {
        type: "file_changed",
        level: "info",
        summary: event.path ? `File changed: ${event.path}` : "File changed.",
        body: event.path || undefined,
      });
    case "child_work_status":
      return withRaw(event, {
        type: "progress",
        level: event.status === "failed" ? "error" : "info",
        summary: `${event.label || (event.workKind === "workflow" ? "Workflow" : event.workKind === "background" ? "Background task" : "Subagent")} ${
          event.status === "in_progress"
            ? "started."
            : event.status === "completed"
              ? "finished."
              : event.status === "cancelled"
                ? "cancelled."
                : event.status === "paused"
                  ? "paused."
                  : event.status === "inactive"
                    ? "is no longer reported active."
                    : "failed."
        }`,
        body: event.workId,
      });
    case "notice":
      return withRaw(event, {
        type: "progress",
        level: "info",
        summary: event.text || "Progress.",
        body: event.text || undefined,
      });
    case "turn_finished":
      return projectTurnFinished(event);
    case "session_status":
      return projectSessionStatus(event, event.status);
    case "error":
      return withRaw(event, {
        type: event.fatal ? "session_failed" : "progress",
        level: "error",
        summary: event.message || "Runtime error.",
      });
    case "usage":
    case "runtime_observation":
    case "provider_catalog":
    case "turn_diff":
    case "user_input_resolved":
    case "claude_todo_list":
    case "claude_plan_document":
    case "claude_artifact":
    case "claude_task":
    case "codex_turn_plan":
    case "codex_plan_item":
    case "acp_session_plan":
    case "plan":
    case "approval_resolved":
    case "approval_updated":
      // No NormalizedEventRecord equivalent (usage is its own record type;
      // harness outputs retain their native semantics outside the coarse log).
      return null;
    default:
      return assertNever(event);
  }
}

function projectTurnFinished(
  event: Extract<RuntimeEvent, { type: "turn_finished" }>,
): ProjectedNormalizedEvent {
  if (SESSION_TERMINAL_STOP_REASONS.has(event.stopReason)) {
    return withRaw(event, {
      type: "session_finished",
      level: "info",
      summary: "Session finished.",
    });
  }
  return withRaw(event, {
    type: "turn_finished",
    level: "info",
    summary: `Turn finished${event.stopReason ? ` (${event.stopReason})` : ""}.`,
  });
}

function projectSessionStatus(
  event: RuntimeEvent,
  status: SessionStatus,
): ProjectedNormalizedEvent | null {
  const lifecycle = lifecycleForStatus(status);
  if (!lifecycle) return null;
  return withRaw(event, lifecycle);
}

function lifecycleForStatus(
  status: SessionStatus,
): { type: NormalizedEventType; level: "info" | "error"; summary: string } | null {
  switch (status) {
    case "finished":
      return { type: "session_finished", level: "info", summary: "Session finished." };
    case "failed":
      return { type: "session_failed", level: "error", summary: "Session failed." };
    case "stopped":
      return { type: "session_stopped", level: "info", summary: "Session stopped." };
    case "created":
    case "queued":
    case "starting":
    case "running":
    case "stopping":
    case "needs_attention":
    case "archived":
      // Status deltas with no coarse lifecycle event equivalent.
      return null;
    default:
      return assertNeverStatus(status);
  }
}

function messageSummary(role: "assistant" | "user" | "thought"): string {
  switch (role) {
    case "user":
      return "User message.";
    case "thought":
      return "Assistant thinking.";
    case "assistant":
      return "Assistant message.";
    default:
      return assertNeverRole(role);
  }
}

function toolCallSummary(
  name: string,
  status: "pending" | "in_progress" | "completed" | "failed",
): string {
  switch (status) {
    case "completed":
      return `Finished ${name}.`;
    case "failed":
      return `${name} failed.`;
    case "pending":
    case "in_progress":
      return `Running ${name}.`;
    default:
      // All four tool_call statuses are covered above, so `status` is `never`
      // here — no cast needed. A new union member would fail the compile.
      return assertNever(status);
  }
}

function toolCallBody(input: unknown, output: unknown): string | undefined {
  const parts: string[] = [];
  if (input !== undefined) parts.push(describeDetail(input) ?? "");
  if (output !== undefined) parts.push(describeDetail(output) ?? "");
  const body = parts.filter(Boolean).join(" ").trim();
  return body ? body.slice(0, 2000) : undefined;
}

function describeDetail(detail: unknown): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  if (typeof detail === "string") return detail || undefined;
  if (typeof detail === "number" || typeof detail === "boolean") return String(detail);
  try {
    return JSON.stringify(detail).slice(0, 2000);
  } catch {
    return undefined;
  }
}

function withRaw(
  event: RuntimeEvent,
  projected: ProjectedNormalizedEvent,
): ProjectedNormalizedEvent {
  // The event may carry a source-derived level hint (PTY text heuristics) that
  // overrides the variant's default level; otherwise the variant default stands.
  // This is the single choke point every non-null projection flows through, so
  // the level/summary overrides and rawRef propagation all live here.
  const leveled: ProjectedNormalizedEvent =
    event.level && event.level !== projected.level
      ? { ...projected, level: event.level }
      : projected;
  // A source-derived summary override (Claude transcript entries, whose summary
  // is real "Claude: …"/"User: …" content, not a variant label) replaces the
  // canonical summary verbatim so the projected record is byte-identical to the
  // legacy direct-record output.
  const summarized: ProjectedNormalizedEvent =
    event.summary && event.summary !== leveled.summary
      ? { ...leveled, summary: event.summary }
      : leveled;
  return event.rawRef ? { ...summarized, rawRef: event.rawRef } : summarized;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled RuntimeEvent variant: ${JSON.stringify(value)}`);
}

function assertNeverStatus(value: never): never {
  throw new Error(`Unhandled SessionStatus: ${String(value)}`);
}

function assertNeverRole(value: never): never {
  throw new Error(`Unhandled message role: ${String(value)}`);
}
