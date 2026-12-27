import type { SchemaDatabase } from "./migrations";

/**
 * Reserved 0059 body for bounded-repeat and external-wait controller state.
 * Registry ordering belongs to integration. This additive body does not enable
 * schema-v3 execution and does not rewrite any published migration.
 */
export function migrateWorkflowControlRuntime(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_trigger_receipt_ingress_authority (
      receipt_id TEXT PRIMARY KEY,
      definition_id TEXT NOT NULL,
      definition_version INTEGER NOT NULL CHECK (definition_version > 0),
      binding_digest TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      FOREIGN KEY (receipt_id) REFERENCES workflow_trigger_receipts(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_repeats (
      id TEXT PRIMARY KEY,
      root_run_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      controller_digest TEXT NOT NULL,
      root_closure_digest TEXT NOT NULL,
      root_resolution_digest TEXT NOT NULL,
      target_json TEXT NOT NULL,
      step_inputs_json TEXT NOT NULL,
      step_inputs_digest TEXT NOT NULL,
      input_bindings_json TEXT NOT NULL,
      output_bindings_json TEXT NOT NULL,
      predicate_output_id TEXT NOT NULL,
      predicate_value_json TEXT NOT NULL,
      max_iterations INTEGER NOT NULL CHECK (max_iterations > 0),
      started_iterations INTEGER NOT NULL DEFAULT 0 CHECK (started_iterations >= 0),
      completed_iterations INTEGER NOT NULL DEFAULT 0 CHECK (completed_iterations >= 0),
      active_invocation_id TEXT,
      status TEXT NOT NULL CHECK (
        status IN (
          'running', 'succeeded', 'failed', 'exhausted', 'timed_out',
          'cancelled', 'needs_attention'
        )
      ),
      terminal_reason TEXT,
      on_exhausted TEXT NOT NULL CHECK (on_exhausted IN ('fail', 'needs_attention')),
      on_timeout TEXT NOT NULL CHECK (on_timeout IN ('fail', 'needs_attention')),
      output_digest TEXT,
      final_invocation_id TEXT,
      resume_state TEXT NOT NULL DEFAULT 'eligible' CHECK (
        resume_state IN ('eligible', 'imported_interrupted')
      ),
      opened_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT,
      interrupted_at TEXT,
      UNIQUE (run_id, step_id),
      FOREIGN KEY (root_run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (active_invocation_id) REFERENCES workflow_invocations(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (final_invocation_id) REFERENCES workflow_invocations(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      CHECK (completed_iterations <= started_iterations),
      CHECK (started_iterations <= max_iterations),
      CHECK (
        (active_invocation_id IS NULL AND started_iterations = completed_iterations)
        OR
        (active_invocation_id IS NOT NULL AND started_iterations = completed_iterations + 1)
      ),
      CHECK (
        (resume_state = 'eligible' AND interrupted_at IS NULL)
        OR (resume_state = 'imported_interrupted' AND interrupted_at IS NOT NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_repeat_results (
      repeat_id TEXT NOT NULL,
      iteration INTEGER NOT NULL CHECK (iteration > 0),
      invocation_id TEXT NOT NULL UNIQUE,
      child_run_id TEXT NOT NULL UNIQUE,
      child_result_digest TEXT NOT NULL,
      predicate_value_json TEXT,
      predicate_value_digest TEXT,
      predicate_matched INTEGER CHECK (predicate_matched IN (0, 1)),
      mapped_output_digest TEXT,
      outcome TEXT NOT NULL CHECK (
        outcome IN ('continue', 'matched', 'failed', 'child_cancelled')
      ),
      completed_at TEXT NOT NULL,
      PRIMARY KEY (repeat_id, iteration),
      FOREIGN KEY (repeat_id) REFERENCES workflow_execution_repeats(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (invocation_id) REFERENCES workflow_invocations(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      CHECK (
        (outcome = 'matched'
          AND predicate_value_json IS NOT NULL
          AND predicate_value_digest IS NOT NULL
          AND predicate_matched = 1
          AND mapped_output_digest IS NOT NULL)
        OR
        (outcome = 'continue'
          AND predicate_value_json IS NOT NULL
          AND predicate_value_digest IS NOT NULL
          AND predicate_matched = 0
          AND mapped_output_digest IS NOT NULL)
        OR
        (outcome IN ('failed', 'child_cancelled')
          AND predicate_value_json IS NULL
          AND predicate_value_digest IS NULL
          AND predicate_matched IS NULL
          AND mapped_output_digest IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS workflow_execution_external_waits (
      id TEXT PRIMARY KEY,
      root_run_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      controller_digest TEXT NOT NULL,
      event_capability_id TEXT NOT NULL,
      event_contract_version INTEGER NOT NULL CHECK (event_contract_version > 0),
      integration_id TEXT NOT NULL,
      ingress_definition_id TEXT NOT NULL,
      ingress_definition_version INTEGER NOT NULL CHECK (ingress_definition_version > 0),
      ingress_binding_digest TEXT NOT NULL,
      predicates_json TEXT NOT NULL,
      correlation_kind TEXT NOT NULL CHECK (correlation_kind IN ('fact', 'subject')),
      correlation_key_json TEXT NOT NULL,
      correlation_key_digest TEXT NOT NULL,
      subject_field_id TEXT,
      applicability_json TEXT NOT NULL,
      output_bindings_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('open', 'matched', 'timed_out', 'cancelled', 'needs_attention')
      ),
      terminal_reason TEXT,
      on_timeout TEXT NOT NULL CHECK (on_timeout IN ('fail', 'needs_attention')),
      not_before_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL,
      matched_receipt_id TEXT,
      matched_fact_id TEXT,
      matched_fact_digest TEXT,
      matched_observed_at TEXT,
      matched_accepted_at TEXT,
      output_json TEXT,
      output_digest TEXT,
      resume_state TEXT NOT NULL DEFAULT 'eligible' CHECK (
        resume_state IN ('eligible', 'imported_interrupted')
      ),
      opened_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT,
      cancelled_at TEXT,
      interrupted_at TEXT,
      UNIQUE (run_id, step_id),
      FOREIGN KEY (root_run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (run_id) REFERENCES workflow_execution_runs(id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      CHECK (
        (correlation_kind = 'fact' AND subject_field_id IS NULL)
        OR (correlation_kind = 'subject' AND subject_field_id IS NOT NULL)
      ),
      CHECK (
        (status = 'matched'
          AND matched_receipt_id IS NOT NULL
          AND matched_fact_id IS NOT NULL
          AND matched_fact_digest IS NOT NULL
          AND matched_observed_at IS NOT NULL
          AND matched_accepted_at IS NOT NULL
          AND output_json IS NOT NULL
          AND output_digest IS NOT NULL
          AND resolved_at IS NOT NULL)
        OR
        (status != 'matched'
          AND matched_receipt_id IS NULL
          AND matched_fact_id IS NULL
          AND matched_fact_digest IS NULL
          AND matched_observed_at IS NULL
          AND matched_accepted_at IS NULL
          AND output_json IS NULL
          AND output_digest IS NULL)
      ),
      CHECK (
        (status = 'open' AND resolved_at IS NULL AND cancelled_at IS NULL)
        OR
        (status = 'matched' AND resolved_at IS NOT NULL AND cancelled_at IS NULL)
        OR
        (status IN ('timed_out', 'needs_attention')
          AND resolved_at IS NOT NULL AND cancelled_at IS NULL)
        OR
        (status = 'cancelled' AND resolved_at IS NOT NULL AND cancelled_at IS NOT NULL)
      ),
      CHECK (
        (resume_state = 'eligible' AND interrupted_at IS NULL)
        OR (resume_state = 'imported_interrupted' AND interrupted_at IS NOT NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_execution_repeats_recoverable
      ON workflow_execution_repeats (resume_state, status, deadline_at, opened_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_external_waits_open
      ON workflow_execution_external_waits (resume_state, status, deadline_at, opened_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_execution_external_waits_contract
      ON workflow_execution_external_waits (
        event_capability_id, event_contract_version, integration_id, status
      );

    CREATE TRIGGER IF NOT EXISTS workflow_trigger_receipt_ingress_authority_immutable
    BEFORE UPDATE ON workflow_trigger_receipt_ingress_authority
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger receipt ingress authority is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_repeat_results_immutable
    BEFORE UPDATE ON workflow_execution_repeat_results
    BEGIN
      SELECT RAISE(ABORT, 'workflow repeat iteration results are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_trigger_receipt_ingress_authority_permanent
    BEFORE DELETE ON workflow_trigger_receipt_ingress_authority
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow trigger receipt ingress authority is permanent outside restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_repeat_results_permanent
    BEFORE DELETE ON workflow_execution_repeat_results
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow repeat iteration results are permanent outside restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_repeat_identity_immutable
    BEFORE UPDATE ON workflow_execution_repeats
    WHEN OLD.id != NEW.id
      OR OLD.root_run_id != NEW.root_run_id
      OR OLD.run_id != NEW.run_id
      OR OLD.step_id != NEW.step_id
      OR OLD.controller_digest != NEW.controller_digest
      OR OLD.root_closure_digest != NEW.root_closure_digest
      OR OLD.root_resolution_digest != NEW.root_resolution_digest
      OR OLD.target_json != NEW.target_json
      OR OLD.step_inputs_json != NEW.step_inputs_json
      OR OLD.step_inputs_digest != NEW.step_inputs_digest
      OR OLD.input_bindings_json != NEW.input_bindings_json
      OR OLD.output_bindings_json != NEW.output_bindings_json
      OR OLD.predicate_output_id != NEW.predicate_output_id
      OR OLD.predicate_value_json != NEW.predicate_value_json
      OR OLD.max_iterations != NEW.max_iterations
      OR OLD.on_exhausted != NEW.on_exhausted
      OR OLD.on_timeout != NEW.on_timeout
      OR OLD.opened_at != NEW.opened_at
      OR OLD.deadline_at != NEW.deadline_at
      OR NOT (
        (OLD.resume_state = NEW.resume_state AND OLD.interrupted_at IS NEW.interrupted_at)
        OR
        (OLD.resume_state = 'eligible'
          AND OLD.interrupted_at IS NULL
          AND NEW.resume_state = 'imported_interrupted'
          AND NEW.interrupted_at IS NOT NULL)
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow repeat controller identity is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_external_wait_identity_immutable
    BEFORE UPDATE ON workflow_execution_external_waits
    WHEN OLD.id != NEW.id
      OR OLD.root_run_id != NEW.root_run_id
      OR OLD.run_id != NEW.run_id
      OR OLD.step_id != NEW.step_id
      OR OLD.controller_digest != NEW.controller_digest
      OR OLD.event_capability_id != NEW.event_capability_id
      OR OLD.event_contract_version != NEW.event_contract_version
      OR OLD.integration_id != NEW.integration_id
      OR OLD.ingress_definition_id != NEW.ingress_definition_id
      OR OLD.ingress_definition_version != NEW.ingress_definition_version
      OR OLD.ingress_binding_digest != NEW.ingress_binding_digest
      OR OLD.predicates_json != NEW.predicates_json
      OR OLD.correlation_kind != NEW.correlation_kind
      OR OLD.correlation_key_json != NEW.correlation_key_json
      OR OLD.correlation_key_digest != NEW.correlation_key_digest
      OR OLD.subject_field_id IS NOT NEW.subject_field_id
      OR OLD.applicability_json != NEW.applicability_json
      OR OLD.output_bindings_json != NEW.output_bindings_json
      OR OLD.on_timeout != NEW.on_timeout
      OR OLD.not_before_at != NEW.not_before_at
      OR OLD.deadline_at != NEW.deadline_at
      OR OLD.opened_at != NEW.opened_at
      OR NOT (
        (OLD.resume_state = NEW.resume_state AND OLD.interrupted_at IS NEW.interrupted_at)
        OR
        (OLD.resume_state = 'eligible'
          AND OLD.interrupted_at IS NULL
          AND NEW.resume_state = 'imported_interrupted'
          AND NEW.interrupted_at IS NOT NULL)
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow external wait identity is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_control_runtime_rows_permanent
    BEFORE DELETE ON workflow_execution_repeats
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow repeat controllers are permanent outside restore');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_control_wait_rows_permanent
    BEFORE DELETE ON workflow_execution_external_waits
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workflow external waits are permanent outside restore');
    END;
  `);
}
