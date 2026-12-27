import type { SchemaDatabase } from "./migrations";

export function migrateRootResults(db: SchemaDatabase) {
  if (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'root_results'").get()
  )
    return;
  db.exec(`
    CREATE TABLE root_results (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      host_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      report_id TEXT NOT NULL,
      worker_session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      source_text TEXT NOT NULL,
      source_created_at TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      anchor_sequence INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      read_at TEXT,
      UNIQUE(task_id, report_id)
    );
    CREATE INDEX root_results_host_sequence ON root_results(host_id, sequence);
    CREATE INDEX root_results_host_revision ON root_results(host_id, revision);
    CREATE INDEX root_results_unread ON root_results(host_id) WHERE read_at IS NULL;
    CREATE TRIGGER root_result_insert AFTER INSERT ON root_results BEGIN
      UPDATE root_progress_clock SET revision = revision + 1;
      UPDATE root_results SET revision = (SELECT revision FROM root_progress_clock) WHERE id = NEW.id;
    END;
    CREATE TRIGGER root_result_read AFTER UPDATE OF read_at ON root_results WHEN NEW.read_at IS NOT OLD.read_at BEGIN
      UPDATE root_progress_clock SET revision = revision + 1;
      UPDATE root_results SET revision = (SELECT revision FROM root_progress_clock) WHERE id = NEW.id;
    END;
  `);
  const deliver = (
    predicate: string,
    observedAt: string,
    anchor = "(SELECT MAX(sequence) FROM root_requests WHERE host_id = d.host_id)",
  ) => `
      INSERT OR IGNORE INTO root_results
        (id, host_id, task_id, request_id, report_id, worker_session_id, title, source_text,
         source_created_at, observed_at, anchor_sequence)
      SELECT 'result:' || d.initiative_id || ':' || r.id, d.host_id, d.initiative_id,
        d.request_id, r.id, r.session_id, substr(i.objective, 1, 200), r.final_message,
        r.created_at, ${observedAt},
        ${anchor}
      FROM root_delegations d JOIN supervision_initiatives i ON i.id = d.initiative_id
      JOIN supervision_turn_reports r ON r.id = (
        SELECT id FROM supervision_turn_reports WHERE initiative_id = d.initiative_id
          AND session_id = d.session_id ORDER BY created_at DESC, rowid DESC LIMIT 1
      )
      WHERE ${predicate}
        AND length(trim(r.final_message)) > 0;
  `;
  db.exec(`
    CREATE TRIGGER root_result_completion AFTER INSERT ON attention_items
    WHEN NEW.type IN ('supervision_confirm', 'supervision_question') AND NEW.state = 'open' BEGIN
      ${deliver("d.initiative_id = NEW.node_id AND d.host_id = NEW.host_id", "NEW.created_at")}
    END;
    CREATE TRIGGER root_result_outcome AFTER UPDATE OF state ON supervision_initiatives
    WHEN NEW.state IN ('waiting_human', 'blocked', 'done') AND OLD.state != NEW.state BEGIN
      ${deliver("d.initiative_id = NEW.id", "NEW.updated_at")}
    END;
  `);
  // Upgrade only saved milestones. Ordinary historical turns are not chat results.
  const milestones = db
    .prepare(
      `SELECT DISTINCT d.initiative_id AS taskId, a.created_at AS observedAt
    FROM root_delegations d JOIN attention_items a ON a.node_id = d.initiative_id AND a.host_id = d.host_id
    WHERE a.type IN ('supervision_confirm', 'supervision_question')
    UNION ALL SELECT d.initiative_id, i.updated_at FROM root_delegations d
    JOIN supervision_initiatives i ON i.id = d.initiative_id WHERE i.state IN ('waiting_human', 'blocked', 'done')
    ORDER BY observedAt`,
    )
    .all() as { taskId: string; observedAt: string }[];
  for (const milestone of milestones) {
    db.prepare(
      deliver(
        "d.initiative_id = $task",
        "$observed",
        "COALESCE((SELECT MAX(sequence) FROM root_requests WHERE host_id = d.host_id AND created_at <= $observed), 0)",
      ).replace(
        "AND session_id = d.session_id ORDER BY",
        "AND session_id = d.session_id AND created_at <= $observed ORDER BY",
      ),
    ).run({ $task: milestone.taskId, $observed: milestone.observedAt });
  }
}
