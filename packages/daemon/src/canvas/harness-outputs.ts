import type { RuntimeEvent } from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { objectRecord } from "../system/records";
import {
  claudePlanDirectory,
  claudePlanDocumentFromWriteToolCall,
} from "../sessions/provider-runtime/claude-sdk/claude-plan-files";
import { claudeArtifactFromToolCall } from "../sessions/provider-runtime/claude-artifacts";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { createGraphManager } from "./graph-manager";
import { listCanvasNodes, touchCanvas } from "./canvas-store-queries";

const MAX_REVISIONS = 24;

type HarnessOutputDescriptor = {
  schema: string;
  nativeId: string;
  title: string;
  summary: string;
  body: string;
  glyph: string;
  glyphColor: string;
  tool: string;
  state: string;
  payload: Record<string, unknown>;
};

type StoredRevision = {
  revision: number;
  updatedAt: string;
  state: string;
  payload: Record<string, unknown>;
};

/**
 * Persist one exact harness-owned output and bridge it into the common graph.
 *
 * This function owns only shared mechanics: stable identity, revision history,
 * session provenance, produced relation, and card placement. `descriptorFor`
 * below is deliberately exhaustive over explicit harness event variants; it
 * never infers plans or artifacts from messages, filenames, or generic tools.
 */
export function upsertHarnessOutputFromRuntimeEvent(
  db: CanvasStoreDatabase,
  event: RuntimeEvent,
): { changed: boolean; canvasId?: string; objectId?: string } {
  let descriptor = descriptorFor(event);
  if (!descriptor) return { changed: false };

  const sessionNode = listCanvasNodes(db).find(
    (node) => node.nodeType === "session" && node.referencedRecordId === event.sessionId,
  );
  if (!sessionNode) return { changed: false };

  const graph = createGraphManager(db);
  const sessionPresentation = graph.getPresentation(sessionNode.id);
  if (!sessionPresentation?.objectId) return { changed: false };

  const objectId = stableId(
    `harness-output:${event.sessionId}:${descriptor.schema}:${descriptor.nativeId}${event.parentThreadId ? `:child:${event.threadId ?? event.parentThreadId}` : ""}`,
  );
  const presentationId = stableId(
    `harness-output-presentation:${sessionNode.canvasId}:${objectId}`,
  );
  const relationId = stableId(
    `harness-output-produced:${sessionPresentation.objectId}:${objectId}`,
  );
  const existing = graph.getObject(objectId);
  const previousOutput = objectRecord(existing?.content?.harnessOutput);
  const previousPayload = objectRecord(previousOutput.payload);
  descriptor = mergeDescriptorPayload(descriptor, previousPayload);
  const previousState = typeof previousOutput.state === "string" ? previousOutput.state : undefined;
  const unchanged =
    existing &&
    previousState === descriptor.state &&
    JSON.stringify(previousPayload) === JSON.stringify(descriptor.payload);

  if (!existing) {
    graph.createObject({
      id: objectId,
      kind: "harness_output",
      title: descriptor.title,
      referencedRecordKind: descriptor.schema,
      referencedRecordId: descriptor.nativeId,
      content: outputContent(descriptor, event, 1, []),
      metadata: outputMetadata(event, descriptor),
      createdBy: "harness",
      timestamp: event.timestamp,
    });
  } else if (!unchanged) {
    const previousRevision = positiveInteger(previousOutput.revision, 1);
    const history = revisionHistory(previousOutput.history);
    const priorSnapshot: StoredRevision = {
      revision: previousRevision,
      updatedAt:
        typeof previousOutput.updatedAt === "string"
          ? previousOutput.updatedAt
          : existing.updatedAt,
      state: previousState ?? "unknown",
      payload: previousPayload,
    };
    graph.updateObject({
      id: objectId,
      title: descriptor.title,
      referencedRecordKind: descriptor.schema,
      referencedRecordId: descriptor.nativeId,
      content: outputContent(
        descriptor,
        event,
        previousRevision + 1,
        [...history, priorSnapshot].slice(-MAX_REVISIONS),
      ),
      metadata: {
        ...existing.metadata,
        ...outputMetadata(event, descriptor),
      },
      timestamp: event.timestamp,
    });
  }

  if (!graph.getPresentation(presentationId)) {
    const outputIndex = graph.listPresentations(sessionNode.canvasId).filter((presentation) => {
      if (!presentation.objectId) return false;
      return graph.getObject(presentation.objectId)?.kind === "harness_output";
    }).length;
    graph.createPresentation({
      id: presentationId,
      canvasId: sessionNode.canvasId,
      objectId,
      kind: "card",
      x: sessionPresentation.x + sessionPresentation.width + 60,
      y: sessionPresentation.y + outputIndex * 154,
      width: 286,
      height: 136,
      metadata: {
        renderer: descriptor.schema,
        sessionId: event.sessionId,
      },
      createdBy: "harness",
      timestamp: event.timestamp,
    });
  }

  if (!graph.getRelation(relationId)) {
    graph.createRelation({
      id: relationId,
      sourceObjectId: sessionPresentation.objectId,
      targetObjectId: objectId,
      kind: "produced",
      status: "confirmed",
      origin: "agent",
      createdBy: "harness",
      timestamp: event.timestamp,
      rationale: `The ${event.providerInstanceId} harness emitted ${descriptor.schema}.`,
      metadata: {
        providerInstanceId: event.providerInstanceId,
        transportSchema: descriptor.schema,
        legacyPort: "green",
      },
    });
  }

  if (!unchanged || !existing) touchCanvas(db, sessionNode.canvasId, event.timestamp);
  return {
    changed: !unchanged || !existing,
    canvasId: sessionNode.canvasId,
    objectId,
  };
}

/**
 * Reconcile retained events from real Claude Code sessions after a daemon
 * upgrade. Only the latest native Write per exact plan path is projected, so
 * restart replay is idempotent and never manufactures revision history.
 */
export function backfillClaudePlanHarnessOutputs(
  db: CanvasStoreDatabase,
  events: Iterable<RuntimeEvent>,
  planDirectory: string = claudePlanDirectory(),
): { matched: number; changed: number } {
  const latestByPath = new Map<string, RuntimeEvent>();
  for (const event of events) {
    const planEvent = claudePlanDocumentFromWriteToolCall(event, planDirectory);
    if (planEvent?.type === "claude_plan_document" && planEvent.planPath) {
      latestByPath.set(planEvent.planPath, planEvent);
    }
  }

  let changed = 0;
  for (const event of latestByPath.values()) {
    if (upsertHarnessOutputFromRuntimeEvent(db, event).changed) changed++;
  }
  return { matched: latestByPath.size, changed };
}

/**
 * Reconcile Artifact hook events retained before the Claude hook mapper gained
 * a dedicated `claude_artifact` variant. Only the latest lifecycle event per
 * native tool-use id is projected, keeping restart replay idempotent.
 */
export function backfillClaudeArtifactHarnessOutputs(
  db: CanvasStoreDatabase,
  events: Iterable<RuntimeEvent>,
): { matched: number; changed: number } {
  const latestByToolUseId = new Map<string, RuntimeEvent>();
  for (const event of events) {
    const artifact = claudeArtifactFromToolCall(event);
    if (artifact?.type === "claude_artifact") {
      latestByToolUseId.set(artifact.toolUseId, artifact);
    }
  }

  let changed = 0;
  for (const event of latestByToolUseId.values()) {
    if (upsertHarnessOutputFromRuntimeEvent(db, event).changed) changed++;
  }
  return { matched: latestByToolUseId.size, changed };
}

function outputContent(
  descriptor: HarnessOutputDescriptor,
  event: RuntimeEvent,
  revision: number,
  history: StoredRevision[],
) {
  return {
    type: "text",
    kind: kindForSchema(descriptor.schema),
    glyph: descriptor.glyph,
    glyphColor: descriptor.glyphColor,
    tool: descriptor.tool,
    title: descriptor.title,
    sub: descriptor.summary,
    body: descriptor.body,
    harnessOutput: {
      schema: descriptor.schema,
      nativeId: descriptor.nativeId,
      providerInstanceId: event.providerInstanceId,
      transport: transportForSchema(descriptor.schema),
      state: descriptor.state,
      revision,
      updatedAt: event.timestamp,
      payload: descriptor.payload,
      history,
    },
  };
}

function outputMetadata(event: RuntimeEvent, descriptor: HarnessOutputDescriptor) {
  return {
    harnessOutput: {
      schema: descriptor.schema,
      nativeId: descriptor.nativeId,
      sessionId: event.sessionId,
      providerInstanceId: event.providerInstanceId,
      providerKind: event.providerKind,
      rawRef: event.rawRef,
      ...(event.threadId ? { threadId: event.threadId } : {}),
      ...(event.parentThreadId ? { parentThreadId: event.parentThreadId } : {}),
      ...(event.turnId ? { turnId: event.turnId } : {}),
    },
  };
}

function descriptorFor(event: RuntimeEvent): HarnessOutputDescriptor | undefined {
  switch (event.type) {
    case "claude_todo_list": {
      const active = event.todos.find((todo) => todo.status === "in_progress");
      return {
        schema: "claude.todo-list@1",
        nativeId: "current",
        title: "Claude task list",
        summary:
          active?.activeForm ??
          active?.content ??
          `${event.todos.filter((todo) => todo.status === "completed").length}/${event.todos.length} complete`,
        body: event.todos
          .map((todo) => `${todo.status === "completed" ? "☑" : "☐"} ${todo.content}`)
          .join("\n"),
        glyph: "☷",
        glyphColor: "#d98a4f",
        tool: "claude",
        state: active ? "in_progress" : "current",
        payload: {
          ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}),
          todos: event.todos,
        },
      };
    }
    case "claude_plan_document":
      return {
        schema: "claude.plan-document@1",
        nativeId: event.planPath || event.toolUseId || "current",
        title: documentTitle(event.plan),
        summary: event.planPath ? fileBasename(event.planPath) : "Claude plan document",
        body: event.plan,
        glyph: "¶",
        glyphColor: "#d98a4f",
        tool: "claude",
        state: "current",
        payload: {
          ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}),
          ...(event.planPath ? { planPath: event.planPath } : {}),
          plan: event.plan,
        },
      };
    case "claude_artifact": {
      const outputTitle = event.output?.title;
      return {
        schema: "claude.artifact@1",
        nativeId: event.toolUseId,
        title:
          outputTitle ||
          event.input.label ||
          fileBasename(event.input.filePath) ||
          "Claude artifact",
        summary:
          event.output?.url ??
          event.input.description ??
          `${event.phase === "requested" ? "Publishing" : event.phase} ${event.input.filePath}`,
        body: [
          event.input.description,
          event.output?.url,
          event.output?.path || event.input.filePath,
          ...(event.output?.warnings ?? []),
        ]
          .filter((value): value is string => Boolean(value))
          .join("\n"),
        glyph: event.input.favicon || "◆",
        glyphColor: "#d98a4f",
        tool: "claude",
        state: event.phase,
        payload: {
          toolUseId: event.toolUseId,
          phase: event.phase,
          input: event.input,
          ...(event.output ? { output: event.output } : {}),
        },
      };
    }
    case "claude_task":
      return {
        schema: "claude.task@1",
        nativeId: event.task.taskId,
        title: event.task.subject || `Claude task ${event.task.taskId}`,
        summary:
          event.task.activeForm ??
          event.task.description ??
          event.task.status ??
          `Claude task ${event.task.taskId}`,
        body: [
          event.task.description,
          event.task.activeForm,
          event.task.owner ? `Owner: ${event.task.owner}` : undefined,
          event.task.blockedBy?.length
            ? `Blocked by: ${event.task.blockedBy.join(", ")}`
            : undefined,
        ]
          .filter((value): value is string => Boolean(value))
          .join("\n"),
        glyph: "◫",
        glyphColor: "#d98a4f",
        tool: "claude",
        state: event.task.status || "current",
        payload: {
          toolUseId: event.toolUseId,
          operation: event.operation,
          task: event.task,
          ...(event.result ? { result: event.result } : {}),
        },
      };
    case "codex_turn_plan":
      return {
        schema: "codex.turn-plan@1",
        nativeId: event.turnId || "current",
        title: "Codex turn plan",
        summary: event.explanation || activeCodexStep(event.plan) || `${event.plan.length} steps`,
        body: [
          event.explanation,
          ...event.plan.map((step) => `${step.status === "completed" ? "☑" : "☐"} ${step.step}`),
        ]
          .filter((value): value is string => Boolean(value))
          .join("\n"),
        glyph: "≣",
        glyphColor: "#7aa7e0",
        tool: "codex",
        state: event.plan.some((step) => step.status === "inProgress") ? "in_progress" : "current",
        payload: {
          threadId: event.threadId,
          turnId: event.turnId,
          ...(event.explanation ? { explanation: event.explanation } : {}),
          plan: event.plan,
        },
      };
    case "codex_plan_item":
      return {
        schema: "codex.plan-item@1",
        nativeId: event.itemId,
        title: "Codex plan item",
        summary: firstLine(event.text),
        body: event.text,
        glyph: "¶",
        glyphColor: "#7aa7e0",
        tool: "codex",
        state: "completed",
        payload: {
          itemId: event.itemId,
          ...(event.threadId ? { threadId: event.threadId } : {}),
          ...(event.turnId ? { turnId: event.turnId } : {}),
          text: event.text,
        },
      };
    case "acp_session_plan": {
      const active = event.entries.find((entry) => entry.status === "in_progress");
      return {
        schema: "acp.session-plan@1",
        nativeId: "current",
        title: "ACP session plan",
        summary: active?.content ?? `${event.entries.length} protocol plan entries`,
        body: event.entries
          .map((entry) => `${entry.status === "completed" ? "☑" : "☐"} ${entry.content}`)
          .join("\n"),
        glyph: "≣",
        glyphColor: "#a371f7",
        tool: "agent",
        state: active ? "in_progress" : "current",
        payload: { entries: event.entries },
      };
    }
    default:
      return undefined;
  }
}

/**
 * Some Claude task operations intentionally return partial snapshots. Merge
 * those fields only within the exact `claude.task@1` schema so a TaskUpdate
 * revision retains the TaskCreate/TaskGet subject and description. No
 * provider-neutral payload merging or semantic inference happens here.
 */
function mergeDescriptorPayload(
  descriptor: HarnessOutputDescriptor,
  previousPayload: Record<string, unknown>,
): HarnessOutputDescriptor {
  if (descriptor.schema !== "claude.task@1") return descriptor;
  const previousTask = objectRecord(previousPayload.task);
  const nextTask = objectRecord(descriptor.payload.task);
  const task = { ...previousTask, ...nextTask };
  const title = typeof task.subject === "string" && task.subject ? task.subject : descriptor.title;
  const summary = firstString(task.activeForm, task.description, task.status) || descriptor.summary;
  const body = [
    typeof task.description === "string" ? task.description : undefined,
    typeof task.activeForm === "string" ? task.activeForm : undefined,
    typeof task.owner === "string" && task.owner ? `Owner: ${task.owner}` : undefined,
    Array.isArray(task.blockedBy) && task.blockedBy.length > 0
      ? `Blocked by: ${task.blockedBy.filter((value) => typeof value === "string").join(", ")}`
      : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n");
  return {
    ...descriptor,
    title,
    summary,
    body,
    state: typeof task.status === "string" && task.status ? task.status : descriptor.state,
    payload: {
      ...previousPayload,
      ...descriptor.payload,
      task,
    },
  };
}

function revisionHistory(value: unknown): StoredRevision[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is StoredRevision => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    return (
      typeof record.revision === "number" &&
      typeof record.updatedAt === "string" &&
      typeof record.state === "string" &&
      !!record.payload &&
      typeof record.payload === "object" &&
      !Array.isArray(record.payload)
    );
  });
}

function positiveInteger(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function kindForSchema(schema: string) {
  return schema.replace("@1", "").replaceAll(".", "_").replaceAll("-", "_");
}

function transportForSchema(schema: string) {
  if (schema.startsWith("codex.")) return "codex-app-server";
  if (schema.startsWith("claude.")) return "claude-sdk-or-hooks";
  if (schema.startsWith("acp.")) return "acp";
  return "unknown";
}

function activeCodexStep(plan: { step: string; status: string }[]) {
  return plan.find((step) => step.status === "inProgress")?.step;
}

function firstLine(value: string) {
  return value.trim().split(/\r?\n/, 1)[0]?.slice(0, 180) || "Harness output";
}

function documentTitle(value: string) {
  return firstLine(value).replace(/^\s*#{1,6}\s+/, "") || "Claude plan document";
}

function firstString(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function fileBasename(value: string) {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}
