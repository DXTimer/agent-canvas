import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  RuntimeEvent,
} from "@agent-canvas/shared";

export const TRANSPORT_TEXT_LIMITS = {
  eventSummaryBytes: 512,
  eventBodyBytes: 8 * 1024,
  attentionTitleBytes: 512,
  attentionBodyBytes: 4 * 1024,
} as const;

/**
 * Runtime events cross three expensive boundaries (SQLite, SSE, and HTTP
 * replay). A count-bounded ring is not sufficient when one tool result can be
 * megabytes, so every event is projected to a bounded transport shape before
 * any of those boundaries see it.
 */
export const RUNTIME_EVENT_MAX_BYTES = 64 * 1024;
const RUNTIME_TEXT_MAX_BYTES = 16 * 1024;
const RUNTIME_DOCUMENT_MAX_BYTES = 32 * 1024;
const RUNTIME_UNKNOWN_MAX_BYTES = 16 * 1024;
const RUNTIME_COLLECTION_MAX_ITEMS = 64;

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
const TRUNCATED_SUFFIX = "\n… [truncated]";

export function limitUtf8Text(value: string, maxBytes: number): string;
export function limitUtf8Text(value: string | undefined, maxBytes: number): string | undefined;
export function limitUtf8Text(value: string | undefined, maxBytes: number): string | undefined {
  if (value === undefined) return undefined;
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;

  const suffix = validUtf8Prefix(TRUNCATED_SUFFIX, maxBytes);
  const suffixBytes = encoder.encode(suffix).byteLength;
  return `${validUtf8Prefix(value, maxBytes - suffixBytes)}${suffix}`;
}

function validUtf8Prefix(value: string, maxBytes: number) {
  const bytes = encoder.encode(value);
  let prefixEnd = Math.min(bytes.byteLength, Math.max(0, maxBytes));
  while (prefixEnd > 0) {
    try {
      return fatalDecoder.decode(bytes.subarray(0, prefixEnd));
    } catch {
      prefixEnd -= 1;
    }
  }
  return "";
}

export function limitEventRecord(event: NormalizedEventRecord): NormalizedEventRecord {
  return {
    ...event,
    summary: limitUtf8Text(event.summary, TRANSPORT_TEXT_LIMITS.eventSummaryBytes),
    body: limitUtf8Text(event.body, TRANSPORT_TEXT_LIMITS.eventBodyBytes),
  };
}

export function limitAttentionItem(item: AttentionItemRecord): AttentionItemRecord {
  return {
    ...item,
    title: limitUtf8Text(item.title, TRANSPORT_TEXT_LIMITS.attentionTitleBytes),
    body: limitUtf8Text(item.body, TRANSPORT_TEXT_LIMITS.attentionBodyBytes),
  };
}

export function limitRuntimeEvent(event: RuntimeEvent): RuntimeEvent {
  const common = {
    ...(event.runtimeGenerationId
      ? { runtimeGenerationId: limitUtf8Text(event.runtimeGenerationId, 512) }
      : {}),
    ...(event.textBatch ? { textBatch: event.textBatch } : {}),
    ...(event.eventId ? { eventId: limitUtf8Text(event.eventId, 512) } : {}),
    ...(event.submissionId ? { submissionId: limitUtf8Text(event.submissionId, 512) } : {}),
    ...(event.threadId ? { threadId: limitUtf8Text(event.threadId, 512) } : {}),
    ...(event.turnId ? { turnId: limitUtf8Text(event.turnId, 512) } : {}),
    ...(event.itemId ? { itemId: limitUtf8Text(event.itemId, 512) } : {}),
    ...(event.nativeItemId ? { nativeItemId: limitUtf8Text(event.nativeItemId, 512) } : {}),
    ...(event.streamId ? { streamId: limitUtf8Text(event.streamId, 512) } : {}),
    ...(event.parentThreadId ? { parentThreadId: limitUtf8Text(event.parentThreadId, 512) } : {}),
    ...(event.parentTurnId ? { parentTurnId: limitUtf8Text(event.parentTurnId, 512) } : {}),
    sessionId: limitUtf8Text(event.sessionId, 512),
    providerInstanceId: limitUtf8Text(event.providerInstanceId, 512),
    providerKind: event.providerKind,
    timestamp: limitUtf8Text(event.timestamp, 128),
    ...(event.rawRef ? { rawRef: limitUtf8Text(event.rawRef, 2 * 1024) } : {}),
    ...(event.level ? { level: event.level } : {}),
    ...(event.summary ? { summary: limitUtf8Text(event.summary, 2 * 1024) } : {}),
  };

  let bounded: RuntimeEvent;
  switch (event.type) {
    case "turn_started":
      bounded = { ...common, type: event.type, turnId: limitUtf8Text(event.turnId, 512) };
      break;
    case "message_chunk":
      bounded = {
        ...common,
        type: event.type,
        role: event.role,
        ...(event.contentMode ? { contentMode: event.contentMode } : {}),
        ...(event.messagePhase === "commentary" || event.messagePhase === "final_answer"
          ? { messagePhase: event.messagePhase }
          : {}),
        ...(event.parentToolUseId
          ? { parentToolUseId: limitUtf8Text(event.parentToolUseId, 512) }
          : {}),
        text: limitUtf8Text(event.text, RUNTIME_TEXT_MAX_BYTES),
      };
      break;
    case "tool_call":
      bounded = {
        ...common,
        type: event.type,
        toolCallId: limitUtf8Text(event.toolCallId, 512),
        name: limitUtf8Text(event.name, 1024),
        status: event.status,
        ...(event.outputMode ? { outputMode: event.outputMode } : {}),
        ...(event.outputRef ? { outputRef: event.outputRef } : {}),
        ...(event.input !== undefined
          ? { input: limitUnknown(event.input, RUNTIME_UNKNOWN_MAX_BYTES) }
          : {}),
        ...(event.output !== undefined
          ? { output: limitUnknown(event.output, RUNTIME_UNKNOWN_MAX_BYTES) }
          : {}),
      };
      break;
    case "hook_activity":
      bounded = {
        ...common,
        type: event.type,
        hookId: limitUtf8Text(event.hookId, 512),
        eventName: limitUtf8Text(event.eventName, 128),
        status: event.status,
        ...(typeof event.exitCode === "number" && Number.isSafeInteger(event.exitCode)
          ? { exitCode: event.exitCode }
          : {}),
      };
      break;
    case "claude_todo_list":
      bounded = {
        ...common,
        type: event.type,
        ...(event.toolUseId ? { toolUseId: limitUtf8Text(event.toolUseId, 512) } : {}),
        todos: event.todos.slice(0, RUNTIME_COLLECTION_MAX_ITEMS).map((todo) => ({
          content: limitUtf8Text(todo.content, 768),
          status: limitUtf8Text(todo.status, 128),
          ...(todo.activeForm ? { activeForm: limitUtf8Text(todo.activeForm, 768) } : {}),
        })),
      };
      break;
    case "claude_plan_document":
      bounded = {
        ...common,
        type: event.type,
        ...(event.toolUseId ? { toolUseId: limitUtf8Text(event.toolUseId, 512) } : {}),
        ...(event.planPath ? { planPath: limitUtf8Text(event.planPath, 2 * 1024) } : {}),
        plan: limitUtf8Text(event.plan, RUNTIME_DOCUMENT_MAX_BYTES),
      };
      break;
    case "claude_artifact":
      bounded = {
        ...common,
        type: event.type,
        toolUseId: limitUtf8Text(event.toolUseId, 512),
        phase: event.phase,
        input: limitUnknown(event.input, 8 * 1024) as typeof event.input,
        ...(event.output
          ? { output: limitUnknown(event.output, 24 * 1024) as typeof event.output }
          : {}),
      };
      break;
    case "claude_task":
      bounded = {
        ...common,
        type: event.type,
        toolUseId: limitUtf8Text(event.toolUseId, 512),
        operation: event.operation,
        task: limitUnknown(event.task, 16 * 1024) as typeof event.task,
        ...(event.result
          ? { result: limitUnknown(event.result, 16 * 1024) as Record<string, unknown> }
          : {}),
      };
      break;
    case "child_work_status":
      bounded = {
        ...common,
        type: event.type,
        workId: limitUtf8Text(event.workId, 512),
        workKind: event.workKind,
        status: event.status,
        ...(event.startOrigin === "handoff" ? { startOrigin: "handoff" as const } : {}),
        ...(event.label ? { label: limitUtf8Text(event.label, 256) } : {}),
      };
      break;
    case "codex_turn_plan":
      bounded = {
        ...common,
        type: event.type,
        threadId: limitUtf8Text(event.threadId, 512),
        turnId: limitUtf8Text(event.turnId, 512),
        ...(event.explanation ? { explanation: limitUtf8Text(event.explanation, 4 * 1024) } : {}),
        plan: event.plan.slice(0, RUNTIME_COLLECTION_MAX_ITEMS).map((item) => ({
          step: limitUtf8Text(item.step, 768),
          status: limitUtf8Text(item.status, 128),
        })),
      };
      break;
    case "codex_plan_item":
      bounded = {
        ...common,
        type: event.type,
        itemId: limitUtf8Text(event.itemId, 512),
        ...(event.threadId ? { threadId: limitUtf8Text(event.threadId, 512) } : {}),
        ...(event.turnId ? { turnId: limitUtf8Text(event.turnId, 512) } : {}),
        text: limitUtf8Text(event.text, RUNTIME_DOCUMENT_MAX_BYTES),
      };
      break;
    case "acp_session_plan":
      bounded = {
        ...common,
        type: event.type,
        entries: event.entries.slice(0, RUNTIME_COLLECTION_MAX_ITEMS).map((item) => ({
          content: limitUtf8Text(item.content, 768),
          status: limitUtf8Text(item.status, 128),
          ...(item.priority ? { priority: limitUtf8Text(item.priority, 128) } : {}),
        })),
      };
      break;
    case "plan":
      bounded = {
        ...common,
        type: event.type,
        entries: event.entries.slice(0, RUNTIME_COLLECTION_MAX_ITEMS).map((item) => ({
          text: limitUtf8Text(item.text, 768),
          status: limitUtf8Text(item.status, 128),
        })),
      };
      break;
    case "approval_request":
      bounded = {
        ...common,
        type: event.type,
        requestId: limitUtf8Text(event.requestId, 512),
        ...(event.approvalId ? { approvalId: event.approvalId, bindingId: event.bindingId } : {}),
        tool: limitUtf8Text(event.tool, 1024),
        ...(event.choices ? { choices: event.choices } : {}),
        ...(event.detail !== undefined
          ? { detail: limitUnknown(event.detail, RUNTIME_DOCUMENT_MAX_BYTES) }
          : {}),
      };
      break;
    case "approval_resolved":
    case "approval_updated":
      bounded = {
        ...common,
        type: event.type,
        approval: {
          ...event.approval,
          detail: limitUnknown(event.approval.detail, RUNTIME_DOCUMENT_MAX_BYTES),
        },
      };
      break;
    case "user_input_request":
      bounded = {
        ...common,
        type: event.type,
        requestId: limitUtf8Text(event.requestId, 512),
        ...(event.responseMode ? { responseMode: event.responseMode } : {}),
        prompt: limitUtf8Text(event.prompt, RUNTIME_TEXT_MAX_BYTES),
        ...(event.questions
          ? {
              questions: event.questions.map((question) => ({
                ...question,
                question: limitUtf8Text(question.question, RUNTIME_TEXT_MAX_BYTES),
                ...(question.options
                  ? {
                      options: question.options.map((option) => ({
                        label: limitUtf8Text(option.label, 512),
                        description: limitUtf8Text(option.description, 2000),
                      })),
                    }
                  : {}),
              })),
            }
          : {}),
      };
      break;
    case "user_input_resolved":
      bounded = {
        ...common,
        type: event.type,
        requestId: limitUtf8Text(event.requestId, 512),
        ...(event.response ? { response: event.response } : {}),
      };
      if (runtimeEventBytes(bounded) > 32 * 1024 && event.response) {
        bounded = {
          ...common,
          type: event.type,
          requestId: limitUtf8Text(event.requestId, 512),
          response: {
            truncated: true,
            prompt: limitUtf8Text(event.response.prompt, 512),
            answeredAt: limitUtf8Text(event.response.answeredAt, 100),
            questions: event.response.questions.slice(0, 6).map((question) => ({
              id: limitUtf8Text(question.id, 200),
              header: limitUtf8Text(question.header, 128),
              question: limitUtf8Text(question.question, 256),
              ...(question.isSecret ? { isSecret: true } : {}),
              answers: question.isSecret
                ? []
                : question.answers.slice(0, 3).map((answer) => limitUtf8Text(answer, 512)),
              attachments: question.isSecret
                ? []
                : question.attachments?.slice(0, 8).map((attachment) => ({
                    id: attachment.id,
                    type: attachment.type,
                    name: limitUtf8Text(attachment.name, 128),
                    mimeType: limitUtf8Text(attachment.mimeType, 128),
                    sizeBytes: attachment.sizeBytes,
                    url: limitUtf8Text(attachment.url, 512),
                  })),
            })),
          },
        };
      }
      break;
    case "provider_catalog":
      bounded = { ...common, type: event.type, catalog: event.catalog };
      break;
    case "turn_diff":
      bounded = {
        ...common,
        type: event.type,
        diff: limitUtf8Text(event.diff, RUNTIME_DOCUMENT_MAX_BYTES),
      };
      break;
    case "usage":
      bounded = {
        ...common,
        type: event.type,
        ...(event.replaceExisting ? { replaceExisting: true } : {}),
        usage: {
          ...event.usage,
          ...(event.usage.metadata
            ? {
                metadata: limitUnknown(event.usage.metadata, RUNTIME_UNKNOWN_MAX_BYTES) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      };
      break;
    case "file_changed":
      bounded = {
        ...common,
        type: event.type,
        path: limitUtf8Text(event.path, 4 * 1024),
        changeKind: event.changeKind,
        ...(event.diff !== undefined
          ? { diff: limitUtf8Text(event.diff, RUNTIME_DOCUMENT_MAX_BYTES) }
          : {}),
      };
      break;
    case "notice":
      bounded = {
        ...common,
        type: event.type,
        text: limitUtf8Text(event.text, RUNTIME_TEXT_MAX_BYTES),
        ...(event.providerResponse
          ? {
              providerResponse: {
                ...event.providerResponse,
                answer: limitUtf8Text(event.providerResponse.answer, RUNTIME_TEXT_MAX_BYTES),
              },
            }
          : {}),
      };
      break;
    case "turn_finished":
      bounded = {
        ...common,
        type: event.type,
        stopReason: limitUtf8Text(event.stopReason, 2 * 1024),
        ...(event.assistantTextSnapshot !== undefined
          ? { assistantTextSnapshot: event.assistantTextSnapshot }
          : {}),
      };
      if (
        event.assistantTextSnapshot !== undefined &&
        runtimeEventBytes(bounded) > RUNTIME_EVENT_MAX_BYTES
      ) {
        // Never truncate an authoritative result into a valid-looking prefix or
        // drop the field and fall back to provisional chunks. Empty is explicit
        // authority for "no usable final text"; keep the terminal boundary too.
        bounded = {
          ...bounded,
          assistantTextSnapshot: "",
          level: "warning",
          summary: "Authoritative assistant text exceeded the transport limit and was omitted.",
        };
      }
      break;
    case "session_status":
      bounded = {
        ...common,
        type: event.type,
        status: event.status,
        ...(event.termination ? { termination: event.termination } : {}),
      };
      break;
    case "runtime_observation":
      bounded = {
        ...common,
        type: event.type,
        source: event.source,
        ...(event.activity ? { activity: event.activity } : {}),
        ...(event.attention
          ? { attention: { ...event.attention, id: limitUtf8Text(event.attention.id, 1024) } }
          : {}),
        ...(event.reason ? { reason: limitUtf8Text(event.reason, 4096) } : {}),
        ...(event.rootWaitsResolved ? { rootWaitsResolved: true } : {}),
        ...(event.workKind ? { workKind: event.workKind } : {}),
      };
      break;
    case "error":
      bounded = {
        ...common,
        type: event.type,
        message: limitUtf8Text(event.message, RUNTIME_TEXT_MAX_BYTES),
        fatal: event.fatal,
      };
      break;
  }

  if (runtimeEventBytes(bounded) <= RUNTIME_EVENT_MAX_BYTES) return bounded;

  // This is a defense-in-depth path for future variants or unexpectedly large
  // scalar metadata. Preserve routing and the original event kind while making
  // the omission explicit instead of allowing an unbounded write/broadcast.
  return {
    ...common,
    type: "notice",
    level: "warning",
    summary: `Oversized ${event.type} event bounded for transport.`,
    text: `The ${event.type} payload exceeded ${RUNTIME_EVENT_MAX_BYTES} bytes and was omitted.`,
  };
}

export function runtimeEventBytes(event: RuntimeEvent): number {
  return encoder.encode(JSON.stringify(event)).byteLength;
}

function limitUnknown(value: unknown, maxBytes: number): unknown {
  let serialized: string;
  try {
    serialized = JSON.stringify(value, (_key, candidate) =>
      typeof candidate === "bigint" ? candidate.toString() : candidate,
    );
  } catch {
    return { truncated: true, preview: "[unserializable provider payload]" };
  }
  if (serialized === undefined) return String(value);
  if (encoder.encode(serialized).byteLength <= maxBytes) return value;
  return {
    truncated: true,
    originalBytes: encoder.encode(serialized).byteLength,
    preview: limitUtf8Text(serialized, Math.max(0, maxBytes - 128)),
  };
}
