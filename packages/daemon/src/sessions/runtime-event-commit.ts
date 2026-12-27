import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type {
  AttentionItemRecord,
  RuntimeEvent,
  RuntimeSessionSummary,
  SessionRecord,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import {
  allocateRuntimeEventSequence,
  getSession,
  updateSessionStatus,
  updateProviderSessionBindingStatus,
  insertUsageRow,
} from "./store";
import {
  projectConversationEvent,
  pendingConversationQuestions,
  conversationQuestionIdentity,
} from "./conversation-store";
import {
  projectApprovalRequest,
  listApprovals,
  getApproval,
  approvalAttentionItem,
} from "./approval-lifecycle-store";
import { persistAttention, resolveSessionAttentionItems } from "../attention/store";
import { attentionFromRow } from "../attention/records";
import { rebuildUsageRollupBuckets } from "../usage/rollup-store";
import {
  runtimeEventSessionState,
  isTerminalSessionStatus,
} from "./provider-runtime/runtime-event-session-state";
import { limitUtf8Text } from "../system/payload-limits";
import { stableId } from "../system/ids";
import { RUNTIME_EVENT_BUFFER_CAP } from "./runtime-event-buffer";

export type RuntimeEventCommit = {
  sequence: number;
  writeCount?: number;
  inserted: boolean;
  /** Closed generations remain readable but cannot dispatch live actions. */
  actionable: boolean;
  event: RuntimeEvent;
  session?: SessionRecord;
  stateChanged?: boolean;
  attention: AttentionItemRecord[];
  usage?: SessionUsageRecord;
};

/** Remove only proven repeated occurrences, including partial overlap after regrouping. */
function unseenEvent(db: Database, event: RuntimeEvent): RuntimeEvent | undefined {
  const seen = (id: string) =>
    !!db
      .prepare(
        "SELECT 1 FROM runtime_event_receipts WHERE session_id = ? AND provider_instance_id = ? AND runtime_generation_id = ? AND event_id = ?",
      )
      .get(event.sessionId, event.providerInstanceId, event.runtimeGenerationId ?? "", id);
  if (!event.textBatch) return event.eventId && seen(event.eventId) ? undefined : event;
  if (event.type !== "message_chunk" || event.contentMode !== "delta")
    throw new Error("Only text deltas can carry batch provenance.");
  const bytes = Buffer.from(event.text);
  if (
    event.textBatch.length > 64 ||
    event.textBatch.reduce((n, part) => n + part.bytes, 0) !== bytes.length
  )
    throw new Error("Invalid text batch byte boundaries.");
  let offset = 0;
  const local = new Set<string>();
  const accepted = event.textBatch.flatMap((part) => {
    if (!Number.isSafeInteger(part.bytes) || part.bytes < 0)
      throw new Error("Invalid constituent length.");
    const slice = bytes.subarray(offset, offset + part.bytes);
    const text = slice.toString("utf8");
    if (!part.eventId || !part.timestamp || !Buffer.from(text).equals(slice))
      throw new Error("Invalid constituent occurrence or UTF-8 boundary.");
    offset += part.bytes;
    if (local.has(part.eventId) || seen(part.eventId)) return [];
    local.add(part.eventId);
    return [{ part, text }];
  });
  if (!accepted.length) return undefined;
  return {
    ...event,
    eventId: accepted[0]!.part.eventId,
    timestamp: accepted[0]!.part.timestamp,
    text: accepted.map(({ text }) => text).join(""),
    textBatch: accepted.map(({ part }) => part),
  };
}

type ChildWorkProjection = {
  event: Extract<RuntimeEvent, { type: "child_work_status" }>;
  key: string;
  indexKey: string;
  rows: { kind: string; work_key: string; timestamp: string }[];
  fenceAt: string;
};

function knownChildWorkClosure(rows: ChildWorkProjection["rows"]) {
  const active = rows.filter(
    (row) => row.kind === "child" || row.kind === "agent" || row.kind === "background",
  );
  const closedAt = Math.max(
    0,
    ...rows.filter((row) => row.kind === "child:closed").map((row) => Date.parse(row.timestamp)),
  );
  return active.length > 0 &&
    closedAt >= Math.max(...active.map((row) => Date.parse(row.timestamp)))
    ? closedAt
    : 0;
}

function childWorkProjection(
  db: Database,
  event: RuntimeEvent,
  session: SessionRecord | undefined,
): ChildWorkProjection | undefined {
  if (event.type !== "child_work_status") return;
  const claudeWork = event.providerKind === "claude-code" && session;
  const rootClaudeWork = claudeWork && !event.parentThreadId;
  const workThreadId = claudeWork ? (session.adapterSessionId ?? session.id) : event.threadId;
  const threadId = rootClaudeWork ? workThreadId : event.threadId;
  const binding = claudeWork
    ? (db
        .prepare(
          "SELECT adapter_session_id FROM provider_session_bindings WHERE session_id = ? AND provider_instance_id = ?",
        )
        .get(event.sessionId, event.providerInstanceId) as
        | { adapter_session_id?: string }
        | undefined)
    : undefined;
  // Claude task IDs are session-wide. Their reporting thread is provenance,
  // not another execution of the same task.
  const indexKey = JSON.stringify([workThreadId, event.workId]);
  const key = stableId(indexKey);
  // Hooks retain the original root ID while a continued transcript uses the
  // current native ID. They describe one task, including any old indexed alias.
  const keys = [
    ...new Set([
      key,
      stableId(JSON.stringify([event.threadId, event.workId])),
      ...(binding?.adapter_session_id
        ? [stableId(JSON.stringify([binding.adapter_session_id, event.workId]))]
        : []),
    ]),
  ];
  const rows = db
    .prepare(
      `SELECT kind, work_key, timestamp FROM runtime_active_work WHERE session_id = ?
      AND kind IN ('child', 'child:closed', 'agent', 'background')
      AND work_key IN (${keys.map(() => "?").join(",")})`,
    )
    .all(event.sessionId, ...keys) as ChildWorkProjection["rows"];
  const terminalBackground =
    event.providerKind === "claude-code" &&
    event.workKind === "background" &&
    event.status !== "in_progress" &&
    event.status !== "paused" &&
    !rows.some((row) => row.kind === "agent");
  // A short native shell can finish before its async handoff result is written.
  // Preserve its real event time, but close every already-observed handoff too.
  const fenceAt =
    terminalBackground ||
    (claudeWork &&
      event.status !== "in_progress" &&
      event.status !== "paused" &&
      knownChildWorkClosure(rows) > 0)
      ? [event.timestamp, ...rows.map((row) => row.timestamp)].sort(
          (a, b) => Date.parse(b) - Date.parse(a),
        )[0]!
      : event.timestamp;
  return { event: { ...event, threadId }, key, indexKey, rows, fenceAt };
}

function staleChildWork(projection: ChildWorkProjection | undefined) {
  if (!projection) return false;
  const { event, rows } = projection;
  const timestamp = Date.parse(event.timestamp);
  const active = event.status === "in_progress" || event.status === "paused";
  if (!active && event.providerKind === "claude-code" && knownChildWorkClosure(rows) > 0)
    return false;
  if (active && event.startOrigin === "handoff") {
    const closed = Math.max(
      0,
      ...rows.filter((row) => row.kind === "child:closed").map((row) => Date.parse(row.timestamp)),
    );
    const running = Math.max(
      0,
      ...rows.filter((row) => row.kind === "child").map((row) => Date.parse(row.timestamp)),
    );
    if (closed > 0 && running <= closed) return true;
  }
  if (
    event.providerKind === "claude-code" &&
    event.workKind === "background" &&
    !active &&
    !rows.some((row) => row.kind === "agent")
  ) {
    // A shell can finish before its async handoff is timestamped.
    return false;
  }
  return rows.some(
    (row) =>
      (row.kind === "child" || row.kind === "child:closed") &&
      (Date.parse(row.timestamp) > timestamp ||
        (active && row.kind === "child:closed" && Date.parse(row.timestamp) === timestamp)),
  );
}

function reconcileChildWorkAliases(
  db: Database,
  sessionId: string,
  projection: Pick<ChildWorkProjection, "key" | "rows"> | undefined,
) {
  if (!projection) return;
  for (const row of projection.rows) {
    if (row.work_key === projection.key) continue;
    db.prepare(
      `INSERT INTO runtime_active_work VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id, kind, work_key) DO UPDATE SET timestamp = excluded.timestamp
      WHERE julianday(timestamp) < julianday(excluded.timestamp)`,
    ).run(sessionId, row.kind, projection.key, row.timestamp);
    db.prepare(
      "DELETE FROM runtime_active_work WHERE session_id = ? AND kind = ? AND work_key = ?",
    ).run(sessionId, row.kind, row.work_key);
  }
}

/** Repair old reporting-thread aliases using indexed native identities and compact task facts. */
function recoverClaudeWorkLedger(db: Database, session: SessionRecord) {
  if (session.runtimeAdapter !== "claude-code") return;
  const work = db
    .prepare(
      `SELECT kind, work_key, timestamp FROM runtime_active_work
    WHERE session_id = ? AND kind IN ('child', 'child:closed', 'agent', 'background')`,
    )
    .all(session.id) as ChildWorkProjection["rows"];
  if (!work.some((row) => row.kind === "agent" || row.kind === "background")) return;
  const binding = db
    .prepare(
      `SELECT adapter_session_id FROM provider_session_bindings
    WHERE session_id = ? AND adapter_session_id IS NOT NULL`,
    )
    .all(session.id) as { adapter_session_id: string }[];
  const identities = db
    .prepare(
      `SELECT DISTINCT json_extract(event_json, '$.threadId') AS threadId,
    json_extract(event_json, '$.workId') AS workId FROM conversation_items
    WHERE session_id = ? AND json_extract(event_json, '$.type') = 'child_work_status'`,
    )
    .all(session.id) as { threadId: string; workId: string }[];
  const groups = new Map<string, Set<string>>();
  for (const { threadId, workId } of identities) {
    const scopes = groups.get(workId) ?? new Set<string>();
    scopes.add(threadId);
    groups.set(workId, scopes);
  }
  for (const [workId, scopes] of groups) {
    const key = stableId(JSON.stringify([session.adapterSessionId ?? session.id, workId]));
    const keys = new Set([
      key,
      ...[...scopes, ...binding.map((row) => row.adapter_session_id)].map((thread) =>
        stableId(JSON.stringify([thread, workId])),
      ),
    ]);
    const rows = work.filter((row) => keys.has(row.work_key));
    if (
      !rows.some((row) => row.kind === "child" || row.kind === "agent" || row.kind === "background")
    )
      continue;
    const facts = [...scopes].flatMap((thread) => {
      const row = db
        .prepare(
          `SELECT event_json FROM conversation_items WHERE session_id = ?
        AND json_extract(event_json, '$.type') = 'child_work_status'
        AND COALESCE(json_extract(event_json, '$.threadId'), '') = ?
        AND json_extract(event_json, '$.workId') = ? ORDER BY last_sequence DESC LIMIT 1`,
        )
        .get(session.id, thread, workId) as { event_json: string } | undefined;
      const fact = row ? (JSON.parse(row.event_json) as ChildWorkProjection["event"]) : undefined;
      return fact?.providerKind === "claude-code" ? [fact] : [];
    });
    if (!facts.length) continue;
    const latest = facts.sort(
      (a, b) =>
        Date.parse(b.timestamp) - Date.parse(a.timestamp) ||
        Number(b.status !== "in_progress" && b.status !== "paused") -
          Number(a.status !== "in_progress" && a.status !== "paused"),
    )[0];
    reconcileChildWorkAliases(db, session.id, { key, rows });
    const closedAt = [
      ...(latest && latest.status !== "in_progress" && latest.status !== "paused"
        ? [latest.timestamp]
        : []),
      ...rows.filter((row) => row.kind === "child:closed").map((row) => row.timestamp),
    ].sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    if (!closedAt) continue;
    db.prepare(
      `DELETE FROM runtime_active_work WHERE session_id = ? AND work_key = ?
      AND kind IN ('child', 'agent', 'background') AND julianday(timestamp) <= julianday(?)`,
    ).run(session.id, key, closedAt);
    db.prepare(
      `INSERT INTO runtime_active_work VALUES (?, 'child:closed', ?, ?)
      ON CONFLICT(session_id, kind, work_key) DO UPDATE SET timestamp = excluded.timestamp
      WHERE julianday(timestamp) < julianday(excluded.timestamp)`,
    ).run(session.id, key, closedAt);
  }
}

function summarize(
  db: Database,
  previous: RuntimeSessionSummary | undefined,
  event: RuntimeEvent,
  sequence: number,
  childWork?: ChildWorkProjection,
): RuntimeSessionSummary {
  const starting =
    event.type === "session_status" &&
    event.status === "starting" &&
    event.runtimeGenerationId !== previous?.runtimeGenerationId;
  const summary: RuntimeSessionSummary = {
    ...(starting ? {} : previous),
    sequence,
    runtimeGenerationId: event.runtimeGenerationId ?? previous?.runtimeGenerationId,
    lastActivityAt: [
      previous?.lastActivityAt,
      event.textBatch?.at(-1)?.timestamp ?? event.timestamp,
    ]
      .filter((value): value is string => !!value)
      .sort()
      .at(-1)!,
    activeTools: { ...(starting ? {} : previous?.activeTools) },
    activeChildren: { ...(starting ? {} : previous?.activeChildren) },
    ...(starting ? { activeAgentCount: 0, activeBackgroundCommandCount: 0 } : {}),
    ...(starting ? { pendingAttentionIds: [], pendingInteractionCount: 0 } : {}),
  };
  const root = !event.parentThreadId && !(event.type === "message_chunk" && event.parentToolUseId);
  if (root && !summary.terminalStatus && event.type === "turn_started") {
    summary.lastRootTurnStartedAt = event.timestamp;
    summary.lastRootTurnId = event.turnId;
    summary.lastRootMessage = undefined;
  }
  const currentRootTurn =
    !event.turnId || !summary.lastRootTurnId || event.turnId === summary.lastRootTurnId;
  if (root && currentRootTurn && event.type === "turn_finished") {
    summary.lastRootTurnFinishedAt = event.timestamp;
    summary.lastRootStopReason = event.stopReason;
  }
  if (root && currentRootTurn && event.type === "message_chunk" && event.role === "assistant")
    summary.lastRootMessage = limitUtf8Text(
      event.contentMode === "snapshot" ? event.text : (summary.lastRootMessage ?? "") + event.text,
      512,
    );
  if (root && event.type === "error")
    summary.lastError = {
      message: limitUtf8Text(event.message, 512),
      timestamp: event.timestamp,
      fatal: event.fatal,
    };
  if (
    root &&
    !summary.terminalStatus &&
    ((event.type === "session_status" && isTerminalSessionStatus(event.status)) ||
      (event.type === "error" && event.fatal))
  ) {
    summary.terminalStatus =
      event.type === "error" ? "failed" : (event.status as RuntimeSessionSummary["terminalStatus"]);
    summary.terminalAt = event.timestamp;
    summary.activeTools = {};
    summary.activeChildren = {};
    summary.activeAgentCount = 0;
    summary.activeBackgroundCommandCount = 0;
  }
  const closes = summary.terminalStatus && !previous?.terminalStatus;
  if (starting || closes)
    db.prepare("DELETE FROM runtime_active_work WHERE session_id = ?").run(event.sessionId);
  const activity = (
    kind: string,
    key: string,
    active: boolean,
    timestamp = event.timestamp,
    retainStart = false,
  ) => {
    if (active)
      db.prepare(
        retainStart
          ? "INSERT INTO runtime_active_work VALUES (?, ?, ?, ?) ON CONFLICT(session_id, kind, work_key) DO NOTHING"
          : "INSERT INTO runtime_active_work VALUES (?, ?, ?, ?) ON CONFLICT(session_id, kind, work_key) DO UPDATE SET timestamp = excluded.timestamp WHERE julianday(timestamp) <= julianday(excluded.timestamp)",
      ).run(event.sessionId, kind, stableId(key), timestamp);
    else
      db.prepare(
        "DELETE FROM runtime_active_work WHERE session_id = ? AND kind = ? AND work_key = ? AND julianday(timestamp) <= julianday(?)",
      ).run(event.sessionId, kind, stableId(key), timestamp);
  };
  if (!summary.terminalStatus && event.type === "tool_call" && root) {
    // A native tool's completion may arrive from the transcript after a new turn started.
    // Its ID belongs to the thread, not whichever turn the hook cursor last observed.
    const key = JSON.stringify([event.threadId, event.toolCallId]);
    if (event.status !== "pending" && event.status !== "in_progress")
      activity("tool", JSON.stringify([event.threadId, event.turnId, event.toolCallId]), false);
    activity("tool", key, event.status === "pending" || event.status === "in_progress");
  }
  if (!summary.terminalStatus && event.type === "child_work_status") {
    const childWorkFenceAt = childWork?.fenceAt ?? event.timestamp;
    const key = childWork?.indexKey ?? JSON.stringify([event.threadId, event.workId]);
    const repeatStart =
      event.status === "in_progress" &&
      childWork?.rows.some((row) => row.kind === "agent" || row.kind === "background");
    if (event.status !== "in_progress" && event.status !== "paused")
      activity("child:closed", key, true, childWorkFenceAt);
    activity(
      "child",
      key,
      event.status === "in_progress" || event.status === "paused",
      childWorkFenceAt,
      repeatStart,
    );
    // Native kind is indexed once at task boundaries. Sending an inventory on
    // every token delta would make row metadata substantially more expensive.
    if (event.status === "in_progress")
      activity(
        event.workKind === "background" ? "background" : "agent",
        key,
        true,
        childWorkFenceAt,
        repeatStart,
      );
    else {
      activity("agent", key, false, childWorkFenceAt);
      activity("background", key, false, childWorkFenceAt);
    }
  }
  // A transport loss invalidates liveness, not the provider-owned task ledger.
  // Rebuild the retained scalars here too to repair checkpoints written by
  // versions that dropped pre-reconnect tasks when a sibling finished.
  if (
    !summary.terminalStatus &&
    (event.type === "child_work_status" ||
      (event.type === "runtime_observation" &&
        !event.parentThreadId &&
        event.activity === "unavailable"))
  ) {
    const counts = db
      .prepare(
        `SELECT
      COALESCE(SUM(kind = 'agent'), 0) AS agents,
      COALESCE(SUM(kind = 'background'), 0) AS commands
      FROM runtime_active_work WHERE session_id = ? AND kind IN ('agent', 'background')`,
      )
      .get(event.sessionId) as { agents: number; commands: number };
    summary.activeAgentCount = counts.agents;
    summary.activeBackgroundCommandCount = counts.commands;
  }
  if (
    starting ||
    closes ||
    event.type === "tool_call" ||
    event.type === "child_work_status" ||
    (event.type === "runtime_observation" && event.activity === "unavailable")
  ) {
    for (const [kind, field] of [
      ["tool", "activeTools"],
      ["child", "activeChildren"],
    ] as const) {
      const rows = db
        .prepare(
          "SELECT work_key, timestamp FROM runtime_active_work WHERE session_id = ? AND kind = ? ORDER BY timestamp DESC LIMIT 32",
        )
        .all(event.sessionId, kind) as { work_key: string; timestamp: string }[];
      summary[field] = Object.fromEntries(rows.map((row) => [row.work_key, row.timestamp]));
    }
  }
  return summary;
}

function attentionFor(
  event: RuntimeEvent,
  session: SessionRecord,
): AttentionItemRecord | undefined {
  if (event.parentThreadId) return;
  const type =
    event.type === "approval_request" && !event.approvalId
      ? "approval_needed"
      : event.type === "user_input_request"
        ? "question"
        : (event.type === "session_status" && event.status === "failed") ||
            (event.type === "error" && event.fatal)
          ? "failed"
          : (event.type === "turn_finished" &&
                !/error|fail|interrupt|cancel/.test(event.stopReason)) ||
              (event.type === "session_status" && event.status === "finished")
            ? "review_ready"
            : undefined;
  if (!type) return;
  return {
    id: stableId(
      `attention:${event.sessionId}:${type}${event.type === "user_input_request" ? ":" + conversationQuestionIdentity(event) : ""}`,
    ),
    sessionId: event.sessionId,
    hostId: session.hostId,
    type,
    severity: type === "failed" ? "high" : "normal",
    title:
      event.type === "user_input_request"
        ? event.prompt
        : type === "review_ready"
          ? "Turn ready for review."
          : type === "failed"
            ? "Session failed."
            : "Permission requested.",
    body: type === "failed" ? session.runtimeSummary?.lastError?.message : undefined,
    createdAt: event.timestamp,
    state: "open",
    suggestedActions: type === "review_ready" ? ["Review changes", "Start follow-up"] : ["Reply"],
  };
}

/** Caller owns one IMMEDIATE transaction. Nothing here publishes or dispatches work. */
export function commitRuntimeEvent(
  db: Database,
  incoming: RuntimeEvent,
  _cap = RUNTIME_EVENT_BUFFER_CAP,
): RuntimeEventCommit {
  const current = getSession(db, incoming.sessionId);
  const prior = current?.runtimeSummary;
  incoming = {
    ...incoming,
    eventId: incoming.eventId ?? randomUUID(),
    runtimeGenerationId:
      incoming.runtimeGenerationId ??
      prior?.runtimeGenerationId ??
      `unmanaged:${incoming.providerInstanceId}:${incoming.sessionId}`,
  };
  const starts =
    incoming.type === "session_status" &&
    incoming.status === "starting" &&
    !incoming.parentThreadId;
  const activates = starts && incoming.runtimeGenerationId !== prior?.runtimeGenerationId;
  const superseded =
    incoming.runtimeGenerationId !== prior?.runtimeGenerationId &&
    db
      .prepare(
        "SELECT 1 FROM runtime_event_receipts WHERE session_id = ? AND runtime_generation_id = ? LIMIT 1",
      )
      .get(incoming.sessionId, incoming.runtimeGenerationId!);
  const stale =
    prior?.runtimeGenerationId &&
    incoming.runtimeGenerationId !== prior.runtimeGenerationId &&
    (!activates || superseded);
  const repeatedOutcome =
    prior?.terminalStatus &&
    !incoming.parentThreadId &&
    incoming.type === "session_status" &&
    isTerminalSessionStatus(incoming.status);
  const childWork =
    !stale && incoming.type === "child_work_status"
      ? childWorkProjection(db, incoming, current)
      : undefined;
  const staleWork = childWork ? staleChildWork(childWork) : false;
  if (childWork) incoming = childWork.event;
  let event =
    stale ||
    staleWork ||
    repeatedOutcome ||
    (prior?.historyOnly && !activates) ||
    (starts && prior?.terminalStatus && !activates)
      ? undefined
      : unseenEvent(db, incoming);
  if (
    !event &&
    !stale &&
    !staleWork &&
    !prior?.terminalStatus &&
    !prior?.historyOnly &&
    childWork?.rows.some((row) => row.work_key !== childWork.key)
  ) {
    // An admitted native completion may gain its canonical work identity after
    // an upgrade. Give only that projection repair a separate stable receipt.
    event = unseenEvent(db, {
      ...incoming,
      eventId: stableId(`claude-work-scope-v2:${incoming.eventId}:${childWork.key}`),
    });
  }
  if (!event)
    return {
      inserted: false,
      actionable: false,
      sequence: prior?.sequence ?? 0,
      event: incoming,
      attention: [],
    };
  const actionable = !prior?.terminalStatus || activates;
  if (childWork) reconcileChildWorkAliases(db, incoming.sessionId, childWork);
  if (activates)
    db.prepare("UPDATE sessions SET runtime_state_json = NULL WHERE id = ?").run(event.sessionId);
  const sequence = allocateRuntimeEventSequence(db, event);
  if (event.type === "approval_updated" || event.type === "approval_resolved")
    event = { ...event, approval: { ...event.approval, sequence } };
  event = projectConversationEvent(db, event, sequence, !prior?.terminalStatus || activates);
  projectApprovalRequest(db, event, sequence);
  for (const id of event.textBatch?.map((part) => part.eventId) ??
    (event.eventId ? [event.eventId] : []))
    db.prepare("INSERT OR IGNORE INTO runtime_event_receipts VALUES (?, ?, ?, ?, ?)").run(
      event.sessionId,
      event.providerInstanceId,
      event.runtimeGenerationId!,
      id,
      sequence,
    );
  const attention: AttentionItemRecord[] = [];
  if (current && event.type === "user_input_resolved") {
    const id = stableId(
      `attention:${event.sessionId}:question:${conversationQuestionIdentity(event)}`,
    );
    const resolved = db
      .prepare(
        "UPDATE attention_items SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'open' RETURNING *",
      )
      .all(event.timestamp, id);
    attention.push(...resolved.map((row) => attentionFromRow(row as Record<string, unknown>)));
  }
  if (
    current &&
    (event.type === "approval_updated" ||
      event.type === "approval_resolved" ||
      (event.type === "approval_request" && event.approvalId))
  ) {
    const approval = getApproval(
      db,
      event.type === "approval_request" ? event.approvalId! : event.approval.approvalId,
    );
    if (approval) attention.push(approvalAttentionItem(approval, current.hostId));
  }
  let stateChanged = false;
  if (current) {
    const pendingInteractions = (id: string, _excluding?: string, asyncOnly?: boolean) =>
      pendingConversationQuestions(db, id).some(
        (question) =>
          question.type === "user_input_request" &&
          question.runtimeGenerationId === event.runtimeGenerationId &&
          (!asyncOnly || question.responseMode === "message"),
      ) ||
      (!asyncOnly &&
        listApprovals(db, id).some(
          (approval) =>
            approval.state !== "resolved" &&
            approval.runtimeGenerationId === event.runtimeGenerationId,
        ));
    const state = runtimeEventSessionState(event, {
      sessionStatus: () => current.status,
      pendingInteractions,
    });
    // A late observation from a closed generation remains history, never a reopen.
    if (state && (!prior?.terminalStatus || activates)) {
      if (state.status) {
        updateSessionStatus(
          db,
          event.sessionId,
          state.status,
          event.timestamp,
          isTerminalSessionStatus(state.status) ? event.timestamp : null,
        );
        updateProviderSessionBindingStatus(db, event.sessionId, state.status);
        stateChanged = current.status !== state.status;
      }
      if (state.resolveAttention)
        attention.push(...resolveSessionAttentionItems(db, event.sessionId, event.timestamp, true));
    }
    if (
      event.type === "runtime_observation" &&
      !event.parentThreadId &&
      event.activity === "unavailable" &&
      (!current.runtimeState?.unavailableAt ||
        Date.parse(current.runtimeState.unavailableAt) < Date.parse(event.timestamp))
    )
      recoverClaudeWorkLedger(db, current);
    const summary = summarize(db, prior, event, sequence, childWork);
    if (
      [
        "approval_request",
        "approval_updated",
        "approval_resolved",
        "user_input_request",
        "user_input_resolved",
      ].includes(event.type)
    ) {
      const questions = pendingConversationQuestions(db, event.sessionId).filter(
        (question) => question.runtimeGenerationId === event.runtimeGenerationId,
      );
      const approvals = listApprovals(db, event.sessionId).filter(
        (approval) =>
          approval.state !== "resolved" &&
          approval.runtimeGenerationId === event.runtimeGenerationId,
      );
      summary.pendingInteractionCount = questions.length + approvals.length;
      summary.pendingAttentionIds = [
        ...questions.map((question) =>
          stableId(
            `attention:${event.sessionId}:question:${conversationQuestionIdentity(question)}`,
          ),
        ),
        ...approvals.map((approval) => `approval:${approval.approvalId}`),
      ].slice(0, 128);
    }
    db.prepare("UPDATE sessions SET runtime_summary_json = ? WHERE id = ?").run(
      JSON.stringify(summary),
      event.sessionId,
    );
    const item = attentionFor(event, { ...current, runtimeSummary: summary });
    const automation =
      item?.type === "review_ready" && summary.lastRootTurnId
        ? (db
            .prepare(
              `SELECT run_json FROM automation_runs WHERE session_id = ?
          AND json_extract(run_json, '$.providerTurnId') = ? ORDER BY due_at DESC LIMIT 1`,
            )
            .get(event.sessionId, summary.lastRootTurnId) as { run_json: string } | undefined)
        : undefined;
    const automationRun = automation
      ? (JSON.parse(automation.run_json) as import("@agent-canvas/shared").AutomationRun)
      : undefined;
    const quiet =
      automationRun?.result?.outcome === "no_change" ||
      automationRun?.result?.outcome === "needs_attention" ||
      automationRun?.definition.notifications === "failures";
    if (item && !quiet && (!prior?.terminalStatus || activates)) {
      persistAttention(db, item);
      attention.push(item);
    }
  }
  let usage: SessionUsageRecord | undefined;
  if (
    event.type === "usage" &&
    (event.replaceExisting ||
      !db.prepare("SELECT 1 FROM session_usage WHERE id = ?").get(event.usage.id))
  ) {
    usage = {
      ...event.usage,
      sessionId: event.sessionId,
      hostId: event.usage.hostId ?? current?.hostId,
      runtimeAdapter: event.usage.runtimeAdapter ?? event.providerKind,
      sessionTitle: event.usage.sessionTitle ?? current?.title,
      sessionStatus: event.usage.sessionStatus ?? current?.status,
    };
    rebuildUsageRollupBuckets(db, insertUsageRow(db, usage));
  }
  return {
    inserted: true,
    actionable,
    sequence,
    event,
    attention,
    usage,
    stateChanged,
    session: current ? getSession(db, event.sessionId) : undefined,
  };
}
