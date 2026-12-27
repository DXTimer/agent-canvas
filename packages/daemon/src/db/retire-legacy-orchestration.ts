import type { SchemaDatabase } from "./migrations";

const LEGACY_TABLES = [
  "root_result_formats",
  "root_follow_ups",
  "root_results",
  "root_generations",
  "root_clarifications",
  "root_delegations",
  "root_requests",
  "root_conversations",
  "root_progress_clock",
  "supervision_directives",
  "supervision_conductor_turns",
  "supervision_turn_reports",
  "supervision_conductor_generations",
  "supervision_initiatives",
  "maestro_legacy_imports",
] as const;

/** Retire explicitly discarded legacy work. Never infer ownership from session titles. */
export function retireLegacyOrchestration(db: SchemaDatabase) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    db.exec("CREATE TEMP TABLE retired_orchestration_sessions(id TEXT PRIMARY KEY)");
    const sources = [
      ["root_generations", "session_id"],
      ["root_delegations", "session_id"],
      ["supervision_conductor_generations", "conductor_session_id"],
      ["supervision_initiatives", "session_id"],
    ];
    for (const [table, column] of sources)
      if (tables.has(table!))
        db.exec(
          `INSERT OR IGNORE INTO retired_orchestration_sessions SELECT ${column} FROM ${table} WHERE ${column} IS NOT NULL`,
        );
    // A worker now owned by Maestro is no longer obsolete legacy work.
    db.exec(`DELETE FROM retired_orchestration_sessions WHERE id IN (
      SELECT session_id FROM maestro_conversations
      UNION SELECT value FROM maestro_objectives, json_each(record_json, '$.workSessionIds')
    )`);
    const live = db
      .prepare(
        `SELECT s.id FROM sessions s JOIN retired_orchestration_sessions r ON r.id = s.id
      WHERE s.status IN ('created', 'starting', 'queued', 'running', 'needs_attention', 'stopping') LIMIT 1`,
      )
      .get();
    if (live) throw new Error("Stop the audited legacy sessions before retiring their state.");
    db.exec(`CREATE TEMP TABLE retired_orchestration_contexts AS SELECT DISTINCT context_id AS id FROM sessions
      WHERE id IN (SELECT id FROM retired_orchestration_sessions)`);
    // Old progress triggers also live on ordinary session and attention tables.
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'root_*'")
      .all() as { name: string }[];
    for (const { name } of triggers) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
    db.exec(
      "DELETE FROM attention_items WHERE type IN ('supervision_question', 'supervision_confirm') OR session_id IN (SELECT id FROM retired_orchestration_sessions)",
    );
    // Delete only session-owned journals and receipts. Shared workflows, automations,
    // deployments, output records, contexts and worktrees keep their own lifecycle.
    for (const table of [
      "events",
      "runtime_events",
      "runtime_event_receipts",
      "runtime_active_work",
      "provider_session_bindings",
      "session_usage",
      "session_usage_daily_rollups",
      "attention_items",
      "agent_session_orchestration_capabilities",
      "context_capability_grants",
      "runtime_file_cursors",
      "session_approvals",
      "session_pull_requests",
      "session_source_control_links",
      "conversation_items",
      "conversation_state",
      "conversation_submissions",
      "conversation_attachments",
      "conversation_event_receipts",
      "conversation_hidden_turns",
      "conversation_operations",
      "conversation_answers",
      "conversation_relocation_imports",
      "speech_renditions",
    ])
      if (tables.has(table))
        db.exec(
          `DELETE FROM ${table} WHERE session_id IN (SELECT id FROM retired_orchestration_sessions)`,
        );
    db.exec(
      "DELETE FROM session_launch_operations WHERE session_id IN (SELECT id FROM retired_orchestration_sessions) OR reserved_session_id IN (SELECT id FROM retired_orchestration_sessions)",
    );
    for (const table of LEGACY_TABLES) if (tables.has(table)) db.exec(`DROP TABLE ${table}`);
    db.exec("DELETE FROM sessions WHERE id IN (SELECT id FROM retired_orchestration_sessions)");
    db.exec(`DELETE FROM filesystem_contexts WHERE type = 'controlled_workspace'
      AND id IN (SELECT id FROM retired_orchestration_contexts)
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.context_id = filesystem_contexts.id)
      AND NOT EXISTS (SELECT 1 FROM project_deployments d WHERE d.context_id = filesystem_contexts.id)
      AND NOT EXISTS (SELECT 1 FROM context_work_runs r WHERE r.filesystem_context_id = filesystem_contexts.id)`);
    db.exec("DROP TABLE retired_orchestration_contexts");
    db.exec("DROP TABLE retired_orchestration_sessions");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
