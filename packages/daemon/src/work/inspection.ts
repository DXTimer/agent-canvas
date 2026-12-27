import { workInspectQuerySchema, workQuerySchema } from "@agent-canvas/shared/schemas/work";
import type {
  WorkInspectQuery,
  WorkItem,
  WorkPage,
  WorkQuery,
  WorkSummary,
  WorkDecisions,
  PendingProviderRequest,
  SessionRecord,
} from "@agent-canvas/shared";
import { listContexts } from "../contexts/store";
import { httpError } from "../http";
import { getSession, type SessionStoreDatabase } from "../sessions/store";
import { sessionLaunchRequestJsonSql } from "../sessions/launch-store";
import { readWorkEvidence, readWorkReportPage } from "./evidence";
import { attentionFromRow } from "../attention/records";
import {
  readHostHumanActions,
  type WorkflowDecisionSource,
  type HumanActionSession,
} from "./human-actions";

type WorkKey = {
  id: string;
  kind: WorkItem["kind"];
  resource_id: string;
  session_id: string;
  context_id: string;
  title: string;
};

function clip(value: string | null, maximum: number) {
  const text = value ?? "";
  return { value: text.slice(0, maximum), truncated: text.length > maximum };
}

// Scope is applied before pagination and before fetching reports or other detail records.
const WORK_KEYS = `
  WITH local_sessions AS (
    SELECT * FROM sessions WHERE COALESCE(placement_owner_host_id, host_id) = $host
  ), work AS (
    SELECT 'session:' || id AS id, 'session' AS kind, id AS resource_id,
      id AS session_id, context_id, substr(title, 1, 301) AS title FROM local_sessions
      WHERE COALESCE(role, '') != 'maestro'
    UNION ALL
    SELECT 'launch:' || l.id, 'launch', l.id, COALESCE(l.session_id, l.reserved_session_id),
      COALESCE(json_extract(${sessionLaunchRequestJsonSql("l.request_json")}, '$.contextId'),
        (SELECT d.context_id FROM project_deployments d
         WHERE d.host_id = $host AND d.project_id = json_extract(${sessionLaunchRequestJsonSql("l.request_json")}, '$.projectId')
         ORDER BY d.id LIMIT 1)),
      substr(COALESCE(json_extract(${sessionLaunchRequestJsonSql("l.request_json")}, '$.title'), json_extract(${sessionLaunchRequestJsonSql("l.request_json")}, '$.prompt'), 'Session launch'), 1, 301)
      FROM session_launch_operations l WHERE l.host_id = $host
  ) SELECT * FROM work WHERE context_id IN (SELECT value FROM json_each($contexts))
`;

function decisionFromRow(row: unknown): WorkItem["attention"]["items"][number] {
  const item = attentionFromRow(row as Record<string, unknown>);
  const links: WorkItem["links"] = [];
  if (item.sessionId)
    links.push({
      label: "Worker controls",
      href: `?view=sessions&sessionId=${encodeURIComponent(item.sessionId)}`,
    });
  return { ...item, sessionId: item.sessionId ?? null, nodeId: item.nodeId ?? null, links };
}

/** Read-only application operations. Browser access does not establish human identity. */
export function createWorkInspectionActions({
  db,
  localHostId,
  isPathApproved,
  contextIds,
  listProviderRequests,
  listWorkflowDecisions,
  now = () => new Date().toISOString(),
}: {
  db: SessionStoreDatabase;
  localHostId: string;
  isPathApproved: (path: string) => boolean;
  contextIds?: readonly string[];
  listProviderRequests?: (session: HumanActionSession) => PendingProviderRequest[];
  listWorkflowDecisions?: () => WorkflowDecisionSource[];
  now?: () => string;
}) {
  function approvedContexts() {
    const contexts = listContexts(db).filter(
      (context) => context.hostId === localHostId && isPathApproved(context.path),
    );
    return contextIds ? contexts.filter((context) => contextIds.includes(context.id)) : contexts;
  }
  function scope(query: WorkQuery) {
    if (query.hostId !== undefined && query.hostId !== localHostId)
      throw httpError(403, "Host is outside the work scope.");
    const contexts = approvedContexts();
    if (query.contextId && !contexts.some((context) => context.id === query.contextId))
      throw httpError(403, "Context is outside the work scope.");
    return {
      $host: localHostId,
      $contexts: JSON.stringify(
        contexts
          .filter((context) => !query.contextId || context.id === query.contextId)
          .map((context) => context.id),
      ),
    };
  }

  function inspectKey(key: WorkKey, observedAt: string): WorkItem {
    const session = getSession(db, key.session_id, localHostId);
    // Linked sessions must independently belong to an approved context.
    const sessionContext =
      session &&
      approvedContexts().find(
        (context) => context.id === session.contextId && context.hostId === localHostId,
      );
    const permittedSession =
      session && sessionContext && isPathApproved(sessionContext.path) ? session : undefined;
    const selectedLaunch =
      key.kind === "launch"
        ? (db
            .prepare(
              "SELECT id, phase, updated_at AS updatedAt FROM session_launch_operations WHERE id = ? AND host_id = ?",
            )
            .get(key.resource_id, localHostId) as WorkItem["launch"])
        : null;
    const launches = db
      .prepare(
        `SELECT id, phase, updated_at AS updatedAt FROM session_launch_operations
      WHERE host_id = $host AND (id = $launch OR (session_id = $session OR reserved_session_id = $session))
      AND id IN (SELECT resource_id FROM (${WORK_KEYS}) WHERE kind = 'launch')
      ORDER BY created_at DESC, id DESC LIMIT 11`,
      )
      .all({
        ...scope({}),
        $launch: key.kind === "launch" ? key.resource_id : "",
        $session: permittedSession?.id ?? "",
      }) as WorkItem["launches"]["items"];
    const evidence = readWorkEvidence(db, permittedSession?.id, observedAt, {
      hostId: localHostId,
      contextId: permittedSession?.contextId ?? "",
    });
    const report = evidence.reports.items[0];
    const attention = db
      .prepare(
        `SELECT *
      FROM attention_items WHERE host_id = ? AND state = 'open' AND session_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 11`,
      )
      .all(localHostId, permittedSession?.id ?? "")
      .map(decisionFromRow);
    const workRuns = db
      .prepare(
        `SELECT id, status FROM context_work_runs
      WHERE runtime_host_id = ? AND filesystem_context_id = ?
      AND EXISTS (SELECT 1 FROM json_each(session_ids_json) WHERE value = ?)
      ORDER BY created_at DESC, id DESC LIMIT 11`,
      )
      .all(
        localHostId,
        permittedSession?.contextId ?? "",
        permittedSession?.id ?? "",
      ) as WorkItem["workRuns"]["items"];
    const agentRole =
      permittedSession && (selectedLaunch || launches.length) ? "worker" : "unknown";
    const relationshipIssues: string[] = [];
    const links: WorkItem["links"] = [];
    links.push({
      label: "Context record",
      href: `?view=root&rootContextId=${encodeURIComponent(key.context_id)}`,
    });
    if (permittedSession)
      links.push({
        label: agentRole === "worker" ? "Worker session" : "Session diagnostics",
        href: `?view=sessions&sessionId=${encodeURIComponent(permittedSession.id)}`,
      });
    for (const launch of [
      ...(selectedLaunch ? [selectedLaunch] : []),
      ...launches.slice(0, 10).filter((launch) => launch.id !== selectedLaunch?.id),
    ])
      links.push({
        label: `Launch ${launch.id}`,
        href: `/api/session-launches/${encodeURIComponent(launch.id)}`,
      });
    for (const run of workRuns.slice(0, 10))
      links.push({
        label: `Work run ${run.id}`,
        href: `/api/work/runs/${encodeURIComponent(run.id)}`,
      });
    return {
      id: key.id,
      agentRole,
      relationshipIssues,
      kind: key.kind,
      title: key.title.slice(0, 300),
      titleTruncated: key.title.length > 300,
      relationship: db
        .prepare(
          "SELECT 1 FROM maestro_objectives WHERE EXISTS (SELECT 1 FROM json_each(record_json, '$.workSessionIds') WHERE value = ?) LIMIT 1",
        )
        .get(permittedSession?.id ?? "")
        ? "delegated"
        : "discovered",
      hostId: localHostId,
      contextId: key.context_id,
      observedAt,
      evidence,
      session: permittedSession
        ? {
            id: permittedSession.id,
            title: permittedSession.title.slice(0, 300),
            status: permittedSession.status,
            updatedAt: permittedSession.updatedAt,
          }
        : null,
      launch: selectedLaunch,
      launches: { items: launches.slice(0, 10), truncated: launches.length > 10 },
      runtime: {
        state: "unknown",
        observedAt,
        reason:
          "Live runtime inspection is unavailable. Saved status alone does not show whether the agent is responding.",
      },
      latestReport: report
        ? {
            id: report.id,
            createdAt: report.createdAt,
            excerpt: report.excerpt,
            truncated: report.truncated,
          }
        : null,
      attention: { items: attention.slice(0, 10), truncated: attention.length > 10 },
      workRuns: { items: workRuns.slice(0, 10), truncated: workRuns.length > 10 },
      contradictions:
        permittedSession?.status === "running" &&
        (launches[0]?.phase === "failed" || launches[0]?.phase === "canceled")
          ? [`Session is saved as running, but its latest launch is ${launches[0].phase}.`]
          : [],
      missing: [
        "runtime",
        ...(!permittedSession ? ["session"] : []),
        ...(!report ? ["report"] : []),
      ],
      links,
    };
  }

  function summarizeKeys(
    keys: WorkKey[],
    bindings: { $host: string; $contexts: string },
    observedAt: string,
  ): WorkSummary[] {
    if (!keys.length) return [];
    type Row = WorkKey & {
      sessionId: string | null;
      sessionTitle: string | null;
      sessionStatus: SessionRecord["status"] | null;
      sessionUpdatedAt: string | null;
      launchId: string | null;
      launchPhase: import("@agent-canvas/shared").SessionLaunchPhase | null;
      launchUpdatedAt: string | null;
      launchMessage: string | null;
      launchError: string | null;
      reportId: string | null;
      reportAt: string | null;
      delegated: number;
    };
    const rows = db
      .prepare(
        `WITH selected AS (
      SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.kind') AS kind,
        json_extract(value, '$.resource_id') AS resource_id, json_extract(value, '$.session_id') AS session_id,
        json_extract(value, '$.context_id') AS context_id, json_extract(value, '$.title') AS title FROM json_each($keys)
    ) SELECT k.*, s.id AS sessionId, substr(s.title, 1, 301) AS sessionTitle, s.status AS sessionStatus, s.updated_at AS sessionUpdatedAt,
      l.id AS launchId, l.phase AS launchPhase, l.updated_at AS launchUpdatedAt, substr(l.message, 1, 501) AS launchMessage, substr(l.error, 1, 501) AS launchError,
      COALESCE(json_extract(r.event_json, '$.eventId'), 'turn:' || json_extract(r.event_json, '$.turnId')) AS reportId,
      json_extract(r.event_json, '$.timestamp') AS reportAt,
      EXISTS (SELECT 1 FROM maestro_objectives o JOIN maestro_conversations c ON c.session_id = o.session_id WHERE c.host_id = $host AND EXISTS (SELECT 1 FROM json_each(o.record_json, '$.workSessionIds') WHERE value = s.id)) AS delegated
    FROM selected k LEFT JOIN sessions s ON s.id = k.session_id AND COALESCE(s.placement_owner_host_id, s.host_id) = $host AND s.context_id IN (SELECT value FROM json_each($contexts))
    LEFT JOIN session_launch_operations l ON l.id = (
      SELECT candidate.id FROM session_launch_operations candidate WHERE candidate.host_id = $host
      AND ((k.kind = 'launch' AND candidate.id = k.resource_id) OR candidate.session_id = s.id OR candidate.reserved_session_id = s.id) ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1
    ) LEFT JOIN conversation_items r ON r.session_id = s.id AND r.item_key = (
      SELECT item_key FROM conversation_items WHERE session_id = s.id AND json_extract(event_json, '$.type') = 'turn_finished'
        AND COALESCE(json_extract(event_json, '$.parentThreadId'), '') = '' ORDER BY last_sequence DESC LIMIT 1
    ) ORDER BY k.id`,
      )
      .all({ ...bindings, $keys: JSON.stringify(keys) }) as Row[];
    const attention = db
      .prepare(
        `SELECT session_id AS sessionId, id, type, substr(title, 1, 201) AS title FROM attention_items
      WHERE host_id = ? AND state = 'open' AND session_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC`,
      )
      .all(
        localHostId,
        JSON.stringify(rows.flatMap((row) => (row.sessionId ? [row.sessionId] : []))),
      ) as {
      sessionId: string;
      id: string;
      type: import("@agent-canvas/shared").AttentionItemRecord["type"];
      title: string;
    }[];
    return rows.map((row) => {
      const items = attention.filter((item) => item.sessionId === row.sessionId);
      const message = clip(row.launchMessage, 500),
        error = clip(row.launchError, 500);
      return {
        id: row.id,
        kind: row.kind,
        title: row.title.slice(0, 300),
        titleTruncated: row.title.length > 300,
        relationship: row.delegated ? "delegated" : "discovered",
        agentRole: row.delegated || row.launchId ? "worker" : "unknown",
        relationshipIssues: [],
        hostId: localHostId,
        contextId: row.context_id,
        observedAt,
        session: row.sessionId
          ? {
              id: row.sessionId,
              title: row.sessionTitle!.slice(0, 300),
              titleTruncated: row.sessionTitle!.length > 300,
              status: row.sessionStatus!,
              updatedAt: row.sessionUpdatedAt!,
            }
          : null,
        latestReport: row.reportId
          ? { id: row.reportId, createdAt: row.reportAt!, stopReason: "turn_finished" }
          : null,
        latestLaunch: row.launchId
          ? {
              id: row.launchId,
              phase: row.launchPhase!,
              updatedAt: row.launchUpdatedAt!,
              message: message.value,
              messageTruncated: message.truncated,
              error: error.value || null,
              errorTruncated: error.truncated,
            }
          : null,
        runtime: {
          state: "unknown",
          observedAt,
          reason: "Saved status alone does not establish a live provider connection.",
        },
        needsAttention: !!items.length || row.sessionStatus === "needs_attention",
        attention: {
          items: items.slice(0, 3).map((item) => ({
            id: item.id,
            type: item.type,
            title: item.title.slice(0, 200),
            titleTruncated: item.title.length > 200,
          })),
          truncated: items.length > 3,
        },
        contradictions:
          row.sessionStatus === "running" && ["failed", "canceled"].includes(row.launchPhase ?? "")
            ? [`Session is saved as running, but its latest launch is ${row.launchPhase}.`]
            : [],
        missing: ["runtime", ...(!row.sessionId ? ["session"] : [])],
        links: row.sessionId
          ? [
              {
                label: "Session",
                href: `?view=sessions&sessionId=${encodeURIComponent(row.sessionId)}`,
              },
            ]
          : [],
      };
    });
  }
  return {
    humanActions() {
      return readHostHumanActions({
        db,
        hostId: localHostId,
        contextIds: approvedContexts().map((context) => context.id),
        now,
        listProviderRequests,
        listWorkflowDecisions,
      });
    },
    context(contextId: string) {
      const context = approvedContexts().find((entry) => entry.id === contextId);
      if (!context) throw httpError(404, "Context is unavailable in the work scope.");
      return context;
    },
    async list(query: WorkQuery = {}): Promise<WorkPage> {
      const parsed = workQuerySchema.safeParse(query);
      if (!parsed.success) throw httpError(400, "Invalid work query.");
      query = parsed.data;
      const bindings = scope(query);
      const limit = query.limit ?? 25;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw httpError(400, "Limit must be an integer between 1 and 100.");
      const keys = db
        .prepare(
          `${WORK_KEYS} AND ($kind IS NULL OR kind = $kind) AND id > $cursor
          AND ($needsAttention = 0 OR EXISTS (
            SELECT 1 FROM sessions s WHERE s.id = work.session_id
              AND COALESCE(s.placement_owner_host_id, s.host_id) = $host
              AND s.context_id IN (SELECT value FROM json_each($contexts))
              AND (s.status = 'needs_attention' OR EXISTS (
                SELECT 1 FROM attention_items a WHERE a.host_id = $host AND a.state = 'open'
                AND a.session_id = s.id
              ))
          )) ORDER BY id LIMIT $limit`,
        )
        .all({
          ...bindings,
          $kind: query.kind ?? null,
          $needsAttention: query.needsAttention ? 1 : 0,
          $cursor: query.cursor ?? "",
          $limit: limit + 1,
        }) as WorkKey[];
      const observedAt = now();
      return {
        hostId: localHostId,
        items: summarizeKeys(keys.slice(0, limit), bindings, observedAt),
        nextCursor: keys.length > limit ? keys[limit - 1]!.id : null,
        observedAt,
        detailHint:
          "Saved status is not a live connection. Inspect one item for reports, decisions, usage, artifacts and full attention details.",
      };
    },
    decisions(query: WorkInspectQuery): WorkDecisions {
      const parsed = workInspectQuerySchema.safeParse(query);
      if (!parsed.success) throw httpError(400, "Invalid work decisions query.");
      const bindings = scope(parsed.data);
      const key = db
        .prepare(`${WORK_KEYS} AND id = $id LIMIT 1`)
        .get({ ...bindings, $id: parsed.data.id }) as WorkKey | undefined;
      if (!key) throw httpError(404, "Work is unavailable in the work scope.");
      const summary = summarizeKeys([key], bindings, now())[0]!;
      const providerSessions = summary.session ? [{ id: summary.session.id }] : [];
      const attention = db
        .prepare(
          `SELECT * FROM attention_items WHERE host_id = $host AND state = 'open'
        AND type IN ('approval_needed', 'question')
        AND session_id IN (SELECT value FROM json_each($sessions))
        ORDER BY created_at, id`,
        )
        .all({
          $host: localHostId,
          $sessions: JSON.stringify(providerSessions.map((session) => session.id)),
        })
        .map(decisionFromRow);
      return {
        id: summary.id,
        title: summary.title,
        hostId: localHostId,
        session: summary.session,
        providerSessions,
        attention: { items: attention, truncated: false },
      };
    },
    async inspect(query: WorkInspectQuery): Promise<WorkItem> {
      return inspectStored(query);
    },
    inspectStored,
    inspectSummaryStored(query: WorkInspectQuery): WorkSummary {
      const parsed = workInspectQuerySchema.safeParse(query);
      if (!parsed.success) throw httpError(400, "Invalid work inspection query.");
      const bindings = scope(parsed.data);
      const key = db
        .prepare(`${WORK_KEYS} AND id = $id LIMIT 1`)
        .get({ ...bindings, $id: parsed.data.id }) as WorkKey | undefined;
      if (!key) throw httpError(404, "Work item is unavailable in the work scope.");
      return summarizeKeys([key], bindings, now())[0]!;
    },
  };
  function inspectStored(query: WorkInspectQuery): WorkItem {
    const parsed = workInspectQuerySchema.safeParse(query);
    if (!parsed.success) throw httpError(400, "Invalid work inspection query.");
    query = parsed.data;
    const key = db
      .prepare(`${WORK_KEYS} AND id = $id LIMIT 1`)
      .get({ ...scope(query), $id: query.id }) as WorkKey | undefined;
    if (!key) throw httpError(404, "Work item is unavailable in the work scope.");
    const item = inspectKey(key, now());
    if (query.reportId) {
      if (!item.session) throw httpError(404, "Report is unavailable for this worker.");
      item.report = readWorkReportPage(db, item.session.id, { ...query, reportId: query.reportId });
    }
    return item;
  }
}
