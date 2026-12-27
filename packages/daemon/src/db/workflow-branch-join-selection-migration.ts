export type WorkflowBranchJoinSelectionMigrationDatabase = {
  exec(sql: string): unknown;
};

/**
 * Migration 0060 for durable schema-v4 branch/join selection, registered after
 * the independently owned 0059 control-runtime body.
 */
export function migrateWorkflowBranchJoinSelection0060(
  db: WorkflowBranchJoinSelectionMigrationDatabase,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_step_completion_orders (
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      completion_order INTEGER NOT NULL CHECK (completion_order > 0),
      completed_at TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id),
      UNIQUE (run_id, completion_order),
      FOREIGN KEY (run_id, step_id) REFERENCES workflow_execution_steps(run_id, step_id)
    );

    CREATE TRIGGER IF NOT EXISTS workflow_step_completion_order_on_success
      AFTER UPDATE OF status ON workflow_execution_steps
      WHEN NEW.status = 'succeeded' AND OLD.status <> 'succeeded'
    BEGIN
      INSERT INTO workflow_step_completion_orders
        (run_id, step_id, completion_order, completed_at)
      VALUES (
        NEW.run_id,
        NEW.step_id,
        COALESCE((
          SELECT MAX(completion_order) + 1
          FROM workflow_step_completion_orders
          WHERE run_id = NEW.run_id
        ), 1),
        COALESCE(NEW.completed_at, NEW.updated_at)
      );
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_step_completion_orders_immutable
      BEFORE UPDATE ON workflow_step_completion_orders
    BEGIN
      SELECT RAISE(ABORT, 'workflow step completion order is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_step_completion_orders_permanent
      BEFORE DELETE ON workflow_step_completion_orders
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow step completion order is permanent outside restore');
    END;

    CREATE TABLE IF NOT EXISTS workflow_branch_join_decisions (
      run_id TEXT NOT NULL,
      join_step_id TEXT NOT NULL,
      decision_kind TEXT NOT NULL CHECK (decision_kind IN ('any', 'selected', 'cancelled')),
      selection_fence TEXT,
      cancellation_fence TEXT,
      winner_step_id TEXT,
      durable_order INTEGER CHECK (durable_order IS NULL OR durable_order >= 0),
      selected_outcome_id TEXT,
      selector_step_id TEXT,
      selector_snapshot_json TEXT,
      selected_routes_json TEXT,
      selected_predecessor_ids_json TEXT,
      selected_binding_ids_json TEXT NOT NULL,
      declared_predecessor_ids_json TEXT NOT NULL,
      predecessor_snapshot_json TEXT NOT NULL,
      decision_json TEXT NOT NULL,
      decision_digest TEXT NOT NULL,
      imported_inert INTEGER NOT NULL DEFAULT 0 CHECK (imported_inert IN (0, 1)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, join_step_id),
      FOREIGN KEY (run_id) REFERENCES workflow_execution_runs(id),
      CHECK (
        (decision_kind = 'any'
          AND selection_fence IS NOT NULL
          AND cancellation_fence IS NULL
          AND winner_step_id IS NOT NULL
          AND durable_order IS NOT NULL
          AND selected_outcome_id IS NULL
          AND selector_step_id IS NULL
          AND selector_snapshot_json IS NULL
          AND selected_routes_json IS NULL
          AND selected_predecessor_ids_json IS NULL)
        OR
        (decision_kind = 'selected'
          AND selection_fence IS NOT NULL
          AND cancellation_fence IS NULL
          AND winner_step_id IS NULL
          AND durable_order IS NULL
          AND selected_outcome_id IS NOT NULL
          AND selector_step_id IS NOT NULL
          AND selector_snapshot_json IS NOT NULL
          AND selected_routes_json IS NOT NULL
          AND selected_predecessor_ids_json IS NOT NULL)
        OR
        (decision_kind = 'cancelled'
          AND selection_fence IS NULL
          AND cancellation_fence IS NOT NULL
          AND winner_step_id IS NULL
          AND durable_order IS NULL
          AND selected_outcome_id IS NULL
          AND selector_step_id IS NULL
          AND selector_snapshot_json IS NULL
          AND selected_routes_json IS NULL
          AND selected_predecessor_ids_json IS NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_branch_join_decisions_created
      ON workflow_branch_join_decisions (run_id, created_at, join_step_id);

    CREATE TABLE IF NOT EXISTS workflow_branch_selections (
      run_id TEXT NOT NULL,
      branch_step_id TEXT NOT NULL,
      decision_kind TEXT NOT NULL CHECK (decision_kind IN ('selected', 'cancelled')),
      selection_fence TEXT,
      cancellation_fence TEXT,
      outcome_id TEXT,
      source_value_json TEXT,
      source_value_digest TEXT,
      decision_json TEXT NOT NULL,
      decision_digest TEXT NOT NULL,
      imported_inert INTEGER NOT NULL DEFAULT 0 CHECK (imported_inert IN (0, 1)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, branch_step_id),
      FOREIGN KEY (run_id) REFERENCES workflow_execution_runs(id),
      CHECK (
        (decision_kind = 'selected'
          AND selection_fence IS NOT NULL
          AND cancellation_fence IS NULL
          AND outcome_id IS NOT NULL
          AND source_value_json IS NOT NULL
          AND source_value_digest IS NOT NULL)
        OR
        (decision_kind = 'cancelled'
          AND selection_fence IS NULL
          AND cancellation_fence IS NOT NULL
          AND outcome_id IS NULL
          AND source_value_json IS NULL
          AND source_value_digest IS NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_branch_selections_created
      ON workflow_branch_selections (run_id, created_at, branch_step_id);

    CREATE TRIGGER IF NOT EXISTS workflow_branch_join_decisions_immutable
      BEFORE UPDATE ON workflow_branch_join_decisions
    BEGIN
      SELECT RAISE(ABORT, 'workflow branch/join decisions are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_branch_join_decisions_permanent
      BEFORE DELETE ON workflow_branch_join_decisions
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow branch/join decisions are permanent outside restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_branch_selections_immutable
      BEFORE UPDATE ON workflow_branch_selections
    BEGIN
      SELECT RAISE(ABORT, 'workflow branch selections are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_branch_selections_permanent
      BEFORE DELETE ON workflow_branch_selections
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow branch selections are permanent outside restore');
    END;
  `);
}
