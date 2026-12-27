import { mcpApprovalChoices, mcpApprovalResponse } from "./codex-mcp-elicitation";
import { mcpForm } from "./codex-mcp-elicitation";
import type { RuntimeEvent, RuntimeEventBase, SessionUsageRecord } from "@agent-canvas/shared";
import { stableId } from "../../../system/ids";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import type { JsonRpcId } from "./json-rpc-stdio-client";
import type { ThreadItem } from "./protocol/v2/ThreadItem";
import type { ThreadTokenUsage } from "./protocol/v2/ThreadTokenUsage";
import type { TurnPlanStep } from "./protocol/v2/TurnPlanStep";
import { z } from "zod";

/**
 * Pure translations from `codex app-server` server notifications and
 * server-initiated requests into canonical `RuntimeEvent`s. No I/O: the provider
 * feeds decoded JSON-RPC payloads in and forwards the returned events out.
 *
 * The notification/method taxonomy comes straight from the generated protocol
 * bindings (`protocol/ServerNotification.ts`, `protocol/ServerRequest.ts`); the
 * concrete payload shapes were verified against a live `codex app-server` turn.
 */

/** Project a `RuntimeEventEnvelope` down to the base fields every event carries. */
export function runtimeEventBase(envelope: RuntimeEventEnvelope): RuntimeEventBase {
  return {
    runtimeGenerationId: envelope.runtimeGenerationId,
    sessionId: envelope.sessionId,
    providerInstanceId: envelope.providerInstanceId,
    providerKind: envelope.providerKind,
    timestamp: envelope.timestamp,
    ...(envelope.rawRef ? { rawRef: envelope.rawRef } : {}),
  };
}

const base = runtimeEventBase;

// --- Server notifications ---------------------------------------------------

type ThreadStartedParams = { thread?: { id?: string } };
type TurnParams = {
  threadId?: string;
  turn?: { id?: string; status?: string; error?: { message?: string } | null };
};
type ItemLifecycleParams = { item?: ThreadItem; threadId?: string; turnId?: string };
type TokenUsageParams = { threadId?: string; turnId?: string; tokenUsage?: ThreadTokenUsage };
type PlanUpdatedParams = {
  threadId?: string;
  turnId?: string;
  explanation?: string | null;
  plan?: TurnPlanStep[];
};
type ErrorParams = {
  error?: { message?: string };
  willRetry?: boolean;
  threadId?: string;
  turnId?: string;
};

export type CodexUsageAttribution = {
  model?: string;
  modelProvider?: string;
};

/**
 * Translate a single server notification into zero or more `RuntimeEvent`s.
 * Notifications with no canonical shape (mcp startup, rate limits, realtime
 * audio, fs watches, …) return `[]` and are intentionally dropped.
 */
export function mapCodexAppServerNotification(
  method: string,
  params: unknown,
  envelope: RuntimeEventEnvelope,
  usageAttribution: CodexUsageAttribution = {},
): RuntimeEvent[] {
  const p = (params ?? {}) as Record<string, unknown>;
  const b = { ...base(envelope), ...codexScope(p) };

  switch (method) {
    case "thread/status/changed":
      return mapCodexThreadStatus(p.threadId, p.status, envelope);
    case "item/agentMessage/delta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta": {
      if (typeof p.delta !== "string" || !p.delta) return [];
      const role = method === "item/agentMessage/delta" ? "assistant" : "thought";
      const stream =
        role === "assistant"
          ? "message"
          : method.includes("summary")
            ? `summary:${p.summaryIndex ?? 0}`
            : `reasoning:${p.contentIndex ?? 0}`;
      return [
        {
          ...b,
          type: "message_chunk",
          role,
          text: p.delta,
          contentMode: "delta",
          streamId: `${b.itemId ?? ""}:${stream}`,
        },
      ];
    }
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      return typeof p.delta === "string"
        ? [
            {
              ...b,
              type: "tool_call",
              toolCallId: b.itemId ?? "",
              name: method.includes("fileChange") ? "apply_patch" : "command",
              status: "in_progress",
              output: p.delta,
              outputMode: "delta",
            },
          ]
        : [];
    case "turn/diff/updated":
      return typeof p.diff === "string" ? [{ ...b, type: "turn_diff", diff: p.diff }] : [];
    case "thread/started": {
      const thread = (p as ThreadStartedParams).thread;
      return [
        {
          ...b,
          type: "notice",
          text: `Codex thread started${thread?.id ? ` (${thread.id})` : ""}.`,
        },
      ];
    }
    case "turn/started": {
      const turn = (p as TurnParams).turn;
      return [{ ...b, type: "turn_started", turnId: turn?.id ?? "" }];
    }
    case "turn/completed": {
      const turn = (p as TurnParams).turn;
      const events: RuntimeEvent[] = [
        { ...b, type: "turn_finished", stopReason: turn?.status || "completed" },
      ];
      if (turn?.error?.message) {
        events.unshift({ ...b, type: "error", message: turn.error.message, fatal: false });
      }
      return events;
    }
    case "error": {
      const err = p as ErrorParams;
      return [
        {
          ...b,
          type: "error",
          message: err.error?.message || "Codex reported an error.",
          // A retryable error is not fatal; the run continues.
          fatal: err.willRetry !== true,
        },
      ];
    }
    case "item/started":
      return mapThreadItem((p as ItemLifecycleParams).item, "started", b, p as ItemLifecycleParams);
    case "item/completed":
      return mapThreadItem(
        (p as ItemLifecycleParams).item,
        "completed",
        b,
        p as ItemLifecycleParams,
      );
    case "turn/plan/updated": {
      const update = p as PlanUpdatedParams;
      return [
        {
          ...b,
          type: "codex_turn_plan",
          threadId: update.threadId ?? "",
          turnId: update.turnId ?? "",
          ...(update.explanation ? { explanation: update.explanation } : {}),
          plan: (update.plan ?? []).map((step) => ({
            step: step.step,
            status: step.status,
          })),
        },
      ];
    }
    case "thread/tokenUsage/updated": {
      const usage = (p as TokenUsageParams).tokenUsage;
      if (!usage) return [];
      return [
        {
          ...b,
          type: "usage",
          usage: buildUsageRecord(usage, b, (p as TokenUsageParams).turnId, usageAttribution),
        },
      ];
    }
    default:
      return [];
  }
}

/** Native flags describe attention, independently of whether the thread is active.
 * These IDs are observations, never callable approval or user-input requests.
 * An unloaded/error state has no trustworthy flag inventory and cannot clear waits.
 */
export function mapCodexThreadStatus(
  threadId: unknown,
  status: unknown,
  envelope: RuntimeEventEnvelope,
): RuntimeEvent[] {
  if (typeof threadId !== "string" || !threadId || !status || typeof status !== "object") return [];
  const native = status as { type?: unknown; activeFlags?: unknown };
  const b = { ...base(envelope), threadId, source: "codex-app-server" as const };
  if (native.type === "notLoaded" || native.type === "systemError")
    return [
      {
        ...b,
        type: "runtime_observation",
        activity: "unavailable",
        reason:
          native.type === "notLoaded"
            ? "Codex thread is not loaded in the owning app-server."
            : "Codex reported a thread system error.",
      },
    ];
  if (native.type !== "idle" && native.type !== "active") return [];
  const events: RuntimeEvent[] = [
    {
      ...b,
      type: "runtime_observation",
      activity: native.type === "active" ? "running" : "idle",
      reason: `Codex reports the thread ${native.type}.`,
    },
  ];
  // Missing/invalid activeFlags is not evidence that a previously observed wait cleared.
  if (native.type === "active" && !Array.isArray(native.activeFlags)) return events;
  const flags = native.type === "active" ? (native.activeFlags as unknown[]) : [];
  for (const [flag, kind] of [
    ["waitingOnApproval", "approval"],
    ["waitingOnUserInput", "input"],
  ] as const) {
    const waiting = flags.includes(flag);
    events.push({
      ...b,
      type: "runtime_observation",
      attention: { id: `codex:${threadId}:${flag}`, kind, state: waiting ? "waiting" : "resolved" },
      reason: waiting
        ? `Codex is waiting for ${kind === "approval" ? "approval" : "user input"}.`
        : `Codex no longer reports waiting for ${kind === "approval" ? "approval" : "user input"}.`,
    });
  }
  return events;
}

/**
 * Translate a `ThreadItem` lifecycle event. Tool-like items (command execution,
 * file changes, MCP / dynamic / web-search tool calls) emit on BOTH `started`
 * (in_progress) and `completed` (terminal) so the timeline mirrors the Codex
 * JSON path, keyed by the stable item id. Message-like items (user/agent
 * messages, reasoning) emit completion snapshots using the same stream identity
 * as their deltas, so consumers replace the streamed text without duplication.
 */
export function mapThreadItem(
  item: ThreadItem | undefined,
  phase: "started" | "completed",
  b: RuntimeEventBase,
  scope: { threadId?: string; turnId?: string } = {},
): RuntimeEvent[] {
  if (!item) return [];
  b = {
    ...b,
    ...(scope.threadId ? { threadId: scope.threadId } : {}),
    ...(scope.turnId ? { turnId: scope.turnId } : {}),
    itemId: item.id,
  };
  const completed = phase === "completed";
  if (
    completed &&
    item.type === "agentMessage" &&
    item.delivery === "async" &&
    item.questions?.length &&
    b.threadId
  ) {
    const requestId = `codex-async:${b.threadId}:${item.id}`;
    return [
      {
        ...b,
        eventId: requestId,
        type: "user_input_request",
        requestId,
        responseMode: "message",
        prompt: item.questions.map((question) => question.title).join("\n"),
        questions: item.questions.map((question, index) => ({
          id: String(index),
          header: "Question",
          question: question.title,
          isOther: true,
          isSecret: false,
          options: (question.options ?? []).map((label) => ({ label, description: "" })),
        })),
      },
    ];
  }

  switch (item.type) {
    case "userMessage":
      return completed
        ? [
            {
              ...b,
              type: "message_chunk",
              role: "user",
              itemId: item.id,
              text: userInputText(item.content),
              contentMode: "snapshot",
              streamId: `${item.id}:message`,
            },
          ]
        : [];
    case "agentMessage":
      return completed
        ? [
            {
              ...b,
              type: "message_chunk",
              role: "assistant",
              text: item.text,
              ...(item.phase ? { messagePhase: item.phase } : {}),
              contentMode: "snapshot",
              streamId: `${item.id}:message`,
            },
          ]
        : [];
    case "reasoning":
      return completed
        ? [
            ...item.summary.map(
              (text, index): RuntimeEvent => ({
                ...b,
                type: "message_chunk",
                role: "thought",
                text,
                contentMode: "snapshot",
                streamId: `${item.id}:summary:${index}`,
              }),
            ),
            ...item.content.map(
              (text, index): RuntimeEvent => ({
                ...b,
                type: "message_chunk",
                role: "thought",
                text,
                contentMode: "snapshot",
                streamId: `${item.id}:reasoning:${index}`,
              }),
            ),
          ]
        : [];
    case "commandExecution":
      return [
        {
          ...b,
          type: "tool_call",
          toolCallId: item.id,
          name: item.command || "command",
          status: toolStatus(item.status, phase),
          input: item.command || undefined,
          outputMode: "snapshot",
          output: completed ? (item.aggregatedOutput ?? item.exitCode ?? undefined) : undefined,
        },
      ];
    case "fileChange":
      // One file_changed per change; only on completion (patch applied).
      return completed
        ? item.changes.map((change) => ({
            ...b,
            type: "file_changed" as const,
            path: change.path,
            changeKind: patchChangeKind(change.kind.type),
            diff: change.diff,
          }))
        : [];
    case "mcpToolCall":
      return [
        {
          ...b,
          type: "tool_call",
          toolCallId: item.id,
          name: `${item.server}/${item.tool}`,
          status: toolStatus(item.status, phase),
          input: item.arguments ?? undefined,
          outputMode: "snapshot",
          output: completed ? (item.result ?? item.error ?? undefined) : undefined,
        },
      ];
    case "dynamicToolCall":
      return [
        {
          ...b,
          type: "tool_call",
          toolCallId: item.id,
          name: item.tool,
          status: toolStatus(item.status, phase),
          input: item.arguments ?? undefined,
          outputMode: "snapshot",
          output: completed ? (item.contentItems ?? undefined) : undefined,
        },
      ];
    case "webSearch":
      return [
        {
          ...b,
          type: "tool_call",
          toolCallId: item.id,
          name: "web_search",
          status: completed ? "completed" : "in_progress",
          input: webSearchInput(item),
        },
      ];
    case "plan":
      return completed
        ? [
            {
              ...b,
              type: "codex_plan_item",
              itemId: item.id,
              ...(scope.threadId ? { threadId: scope.threadId } : {}),
              ...(scope.turnId ? { turnId: scope.turnId } : {}),
              text: item.text,
            },
          ]
        : [];
    default:
      // Remaining item kinds (collab/sub-agent activity, image views, review
      // mode markers, context compaction, …) have no richer canonical shape.
      return completed ? [{ ...b, type: "notice", text: `Codex item: ${item.type}` }] : [];
  }
}

function webSearchInput(item: Extract<ThreadItem, { type: "webSearch" }>) {
  const action = item.action;
  if (!action) return { query: item.query };
  switch (action.type) {
    case "search":
      return {
        query: action.query ?? item.query,
        ...(action.queries?.length ? { queries: action.queries } : {}),
      };
    case "openPage":
      return { query: item.query, action: "openPage", ...(action.url ? { url: action.url } : {}) };
    case "findInPage":
      return {
        query: item.query,
        action: "findInPage",
        ...(action.url ? { url: action.url } : {}),
        ...(action.pattern ? { pattern: action.pattern } : {}),
      };
    case "other":
      return { query: item.query, action: "other" };
  }
}

function userInputText(content: Array<{ type: string; text?: string }>): string {
  return content
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .filter(Boolean)
    .join("");
}

function toolStatus(
  raw: string,
  phase: "started" | "completed",
): "pending" | "in_progress" | "completed" | "failed" {
  if (phase === "started") return "in_progress";
  switch (raw) {
    case "completed":
      return "completed";
    case "failed":
    case "declined":
      return "failed";
    case "inProgress":
      return "in_progress";
    default:
      return "completed";
  }
}

function patchChangeKind(kind: "add" | "delete" | "update"): "created" | "modified" | "deleted" {
  if (kind === "add") return "created";
  if (kind === "delete") return "deleted";
  return "modified";
}

function buildUsageRecord(
  usage: ThreadTokenUsage,
  b: RuntimeEventBase,
  turnId: string | undefined,
  attribution: CodexUsageAttribution,
): SessionUsageRecord {
  const last = usage.last;
  return {
    // Dedup-stable per (session, turn) so a repeated tokenUsage notification for
    // the same turn collapses to one record.
    id: stableId(`codex-app-server-usage:${b.sessionId}:${turnId ?? ""}`),
    sessionId: b.sessionId,
    timestamp: b.timestamp,
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: last.inputTokens,
    cachedInputTokens: last.cachedInputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: last.cachedInputTokens,
    cacheWriteInputTokens: 0,
    outputTokens: last.outputTokens,
    reasoningOutputTokens: last.reasoningOutputTokens,
    totalTokens: last.totalTokens,
    ...(attribution.model ? { model: attribution.model } : {}),
    metadata: {
      total: usage.total,
      modelContextWindow: usage.modelContextWindow,
      ...(attribution.modelProvider ? { modelProvider: attribution.modelProvider } : {}),
    },
  };
}

// --- Server-initiated requests (approvals / user input) ---------------------

/** The app-server request methods that carry a real structured approve/deny. */
export const APPROVAL_REQUEST_METHODS = new Set<string>([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
  "mcpServer/elicitation/request",
]);

export type CodexServerRequestClassification =
  | { kind: "user_input"; questionIds: string[]; event: RuntimeEvent }
  | { kind: "approval"; approvalMethod: string; event: RuntimeEvent }
  | { kind: "unsupported"; method: string; event: RuntimeEvent };

/**
 * Classify a server-initiated request. The four command/file/legacy approval
 * methods, permission grants, and MCP tool elicitations become approval events via
 * `respondToApproval` with a real structured decision (see
 * `buildApprovalResult`). Native tool questions become structured user-input
 * events. Other requests (attestation, auth-token refresh, dynamic tool calls) are unsupported: the
 * provider answers it with a JSON-RPC error so the run never hangs, and surfaces
 * a `notice` for visibility.
 */
export function classifyCodexServerRequest(
  method: string,
  id: JsonRpcId,
  params: unknown,
  envelope: RuntimeEventEnvelope,
): CodexServerRequestClassification {
  const p = (params ?? {}) as Record<string, unknown>;
  const b = { ...base(envelope), ...codexScope(p) };
  const requestId = String(id);

  if (method === "item/tool/requestUserInput") {
    const parsed = z
      .object({
        questions: z
          .array(
            z.object({
              id: z.string().min(1).max(128),
              header: z.string().max(128).optional(),
              question: z.string().min(1).max(8000),
              isOther: z.boolean().optional(),
              isSecret: z.boolean().optional(),
              options: z
                .array(z.object({ label: z.string().max(512), description: z.string().max(2000) }))
                .max(32)
                .nullish(),
            }),
          )
          .min(1)
          .max(32),
      })
      .safeParse(p);
    if (
      parsed.success &&
      new Set(parsed.data.questions.map((question) => question.id)).size ===
        parsed.data.questions.length
    ) {
      const questions = parsed.data.questions.map(
        ({ id, header, question, options, isOther, isSecret }) => ({
          id,
          header: header ?? question.slice(0, 128),
          question,
          ...(isOther ? { isOther } : {}),
          ...(isSecret ? { isSecret } : {}),
          ...(options ? { options } : {}),
        }),
      );
      return {
        kind: "user_input",
        questionIds: questions.map((question) => question.id),
        event: {
          ...b,
          type: "user_input_request",
          requestId,
          prompt: questions.map((question) => question.question).join("\n\n"),
          questions,
        },
      };
    }
  }

  if (
    APPROVAL_REQUEST_METHODS.has(method) &&
    (method !== "mcpServer/elicitation/request" || isMcpToolApproval(p) || mcpForm(p) !== undefined)
  ) {
    return {
      kind: "approval",
      approvalMethod: method,
      event: {
        ...b,
        type: "approval_request",
        requestId,
        tool: approvalToolLabel(method, p),
        detail: p,
        choices: codexApprovalChoices(method, p),
      },
    };
  }

  return {
    kind: "unsupported",
    method,
    event: { ...b, type: "notice", text: `Codex requested unsupported action: ${method}.` },
  };
}

function isMcpToolApproval(params: Record<string, unknown>) {
  if (params.mode !== "form") return false;
  const metadata = params._meta;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>).codex_approval_kind === "mcp_tool_call";
}

function approvalToolLabel(method: string, params: Record<string, unknown>): string {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return typeof params.command === "string" ? params.command : "shell";
    case "execCommandApproval":
      return Array.isArray(params.command) ? params.command.join(" ") : "shell";
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return "apply_patch";
    case "mcpServer/elicitation/request": {
      const serverName = typeof params.serverName === "string" ? params.serverName : "MCP";
      const message = typeof params.message === "string" ? params.message : "authorization";
      return `${serverName}: ${message}`;
    }
    default:
      return method;
  }
}

/**
 * Build the structured result object for a resolved approval, matching the
 * generated response type for the originating method:
 *   command exec  -> CommandExecutionRequestApprovalResponse ("accept"|"decline")
 *   file change   -> FileChangeRequestApprovalResponse       ("accept"|"decline")
 *   legacy exec   -> ExecCommandApprovalResponse             ("approved"|"denied")
 *   legacy patch  -> ApplyPatchApprovalResponse              ("approved"|"denied")
 *   MCP elicitation -> McpServerElicitationRequestResponse    ("accept"|"decline")
 */
export function buildApprovalResult(
  approvalMethod: string,
  decision: "allow" | "deny",
  params: Record<string, unknown> = {},
  choiceId?: string,
): Record<string, unknown> {
  const allow = decision === "allow";
  if (choiceId) {
    const choice = codexApprovalChoices(approvalMethod, params).find(
      (choice) => choice.id === choiceId,
    );
    if (!choice || choice.decision !== decision)
      throw new Error("Native approval choice is not available.");
    if (choiceId.startsWith("native:"))
      return { decision: (params.availableDecisions as unknown[])[Number(choiceId.slice(7))] };
    if (choiceId === "cancel" && approvalMethod !== "mcpServer/elicitation/request")
      return { decision: "cancel" };
  }
  switch (approvalMethod) {
    case "item/permissions/requestApproval":
      return {
        permissions: allow ? (params.permissions ?? {}) : {},
        scope: choiceId === "session" ? "session" : "turn",
      };
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      if (choiceId === "policy")
        return {
          decision: {
            acceptWithExecpolicyAmendment: {
              execpolicy_amendment: params.proposedExecpolicyAmendment,
            },
          },
        };
      return {
        decision: allow ? (choiceId === "session" ? "acceptForSession" : "accept") : "decline",
      };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: allow ? "approved" : "denied" };
    case "mcpServer/elicitation/request":
      return mcpApprovalResponse(
        params,
        allow
          ? choiceId === "session" || choiceId === "always"
            ? choiceId
            : "once"
          : choiceId === "cancel"
            ? "cancel"
            : "deny",
      );
    default:
      return { decision: allow ? "approved" : "denied" };
  }
}

/** Preserve native correlation for root and child threads alike. */
function codexScope(params: Record<string, unknown>): Partial<RuntimeEventBase> {
  const turn = params.turn as { id?: string } | undefined;
  const thread = params.thread as { id?: string } | undefined;
  return {
    ...(typeof params.threadId === "string"
      ? { threadId: params.threadId }
      : thread?.id
        ? { threadId: thread.id }
        : {}),
    ...(typeof params.turnId === "string"
      ? { turnId: params.turnId }
      : turn?.id
        ? { turnId: turn.id }
        : {}),
    ...(typeof params.itemId === "string" ? { itemId: params.itemId } : {}),
  };
}

export function codexApprovalChoices(
  method: string,
  params: Record<string, unknown>,
): Array<{
  id: string;
  label: string;
  decision: "allow" | "deny";
  scope: "once" | "session" | "always";
}> {
  if (
    Array.isArray(params.availableDecisions) &&
    ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method)
  ) {
    return params.availableDecisions.flatMap(
      (value, index): ReturnType<typeof codexApprovalChoices> => {
        const id = `native:${index}`;
        if (value === "accept")
          return [{ id, label: "Allow once", decision: "allow" as const, scope: "once" as const }];
        if (value === "acceptForSession")
          return [
            {
              id,
              label: "Allow for session",
              decision: "allow" as const,
              scope: "session" as const,
            },
          ];
        if (value === "decline" || value === "cancel")
          return [
            {
              id,
              label: value === "cancel" ? "Cancel turn" : "Deny",
              decision: "deny" as const,
              scope: "once" as const,
            },
          ];
        if (
          value &&
          typeof value === "object" &&
          ("acceptWithExecpolicyAmendment" in value || "applyNetworkPolicyAmendment" in value)
        )
          return [
            {
              id,
              label:
                "acceptWithExecpolicyAmendment" in value
                  ? "Allow matching commands"
                  : value.applyNetworkPolicyAmendment?.network_policy_amendment?.action === "deny"
                    ? "Deny host permanently"
                    : "Allow host permanently",
              decision:
                "applyNetworkPolicyAmendment" in value &&
                value.applyNetworkPolicyAmendment?.network_policy_amendment?.action === "deny"
                  ? ("deny" as const)
                  : ("allow" as const),
              scope: "always" as const,
            },
          ];
        return [];
      },
    );
  }
  if (method === "mcpServer/elicitation/request") return mcpApprovalChoices(params);
  const choices: ReturnType<typeof codexApprovalChoices> = [
    { id: "once", label: "Allow once", decision: "allow", scope: "once" },
    { id: "deny", label: "Deny", decision: "deny", scope: "once" },
  ];
  if (
    [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
    ].includes(method)
  )
    choices.splice(1, 0, {
      id: "session",
      label: "Allow for session",
      decision: "allow",
      scope: "session",
    });
  if (method === "item/commandExecution/requestApproval" && params.proposedExecpolicyAmendment)
    choices.splice(2, 0, {
      id: "policy",
      label: "Allow matching commands",
      decision: "allow",
      scope: "always",
    });
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method))
    choices.push({ id: "cancel", label: "Cancel turn", decision: "deny", scope: "once" });
  return choices;
}
