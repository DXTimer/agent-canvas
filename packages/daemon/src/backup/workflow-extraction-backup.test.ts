import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_EXTRACTION_AGENT_OPERATIONS,
  canonicalWorkflowJson,
  type AgentCanvasBackupBundle,
  type WorkflowActor,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowExtraction,
} from "../db/schema-migrations";
import { insertSessionLaunch } from "../sessions/launch-store";
import { createWorkflowExtractionStore } from "../workflow/extraction-store";
import { createBackupActions } from "./actions";

const AT = "2026-09-09T06:00:00.000Z";
const HUMAN: WorkflowActor = { kind: "human", id: "human-1" };
const AGENT: WorkflowActor = { kind: "agent", id: "authoring-session" };

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowExtraction(db);
  return db;
}

function backup(db: Database, hostId: string) {
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
}

function executable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Extracted incident triage",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "triage",
        title: "Triage",
        kind: "action",
        capability: { capabilityId: "triage", version: 1 },
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function seedSubmittedExtraction(db: Database) {
  db.prepare(
    `INSERT INTO filesystem_contexts
     (id, host_id, path, type, label, created_at, last_used_at)
     VALUES ('context-1', 'source-host', '/workspace', 'repo_main', 'Workspace', ?, ?)`,
  ).run(AT, AT);
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES ('authoring-session', 'source-host', 'context-1', 'codex-cli', 'running',
             'Extract workflow', 'Use scoped extraction tools', ?, ?)`,
  ).run(AT, AT);
  const snapshotId = "extraction-source-1";
  const sources = [
    {
      kind: "session" as const,
      sessionId: "source-session",
      revision: AT,
      digest: `sha256:${"b".repeat(64)}`,
    },
  ];
  const facts: never[] = [];
  const summary = "Sanitized extraction source";
  const snapshotDigest = `sha256:${createHash("sha256")
    .update(canonicalWorkflowJson({ sources, facts, summary, createdBy: AGENT }))
    .digest("hex")}`;
  db.prepare(
    `INSERT INTO workflow_improvement_source_snapshots
     (id, digest, sources_json, facts_json, summary, created_by_json, created_at, provenance_state)
     VALUES (?, ?, ?, '[]', 'Sanitized extraction source', ?, ?, 'resolved')`,
  ).run(
    snapshotId,
    snapshotDigest,
    canonicalWorkflowJson(sources),
    canonicalWorkflowJson(AGENT),
    AT,
  );
  let sequence = 0;
  const store = createWorkflowExtractionStore({
    db,
    now: () => AT,
    newId: () => `workflow-extraction-${++sequence}`,
  });
  const submitted = store.reserve({
    idempotencyKey: "reserve-submitted",
    targetWorkflowId: "extracted-incident-triage",
    authoringContextId: "context-1",
    sourcePlan: {
      included: [{ kind: "session", sessionId: "source-session" }],
      excluded: [{ kind: "session", sessionId: "excluded-session" }],
    },
    directives: { retain: ["Triage path"], omit: ["Debug chatter"] },
    requestedBy: HUMAN,
  });
  insertSessionLaunch(db, {
    id: "extraction-launch-1",
    idempotencyKey: submitted.launchIdempotencyKey,
    requestHash: `sha256:${"c".repeat(64)}`,
    request: {
      contextId: "context-1",
      runtimeAdapter: "codex-cli",
      prompt: "Use only extraction-scoped tools.",
      workflowExtraction: {
        extractionId: submitted.id,
        targetWorkflowId: submitted.targetWorkflowId,
        reservationGeneration: 0,
      },
    },
    hostId: "source-host",
    repositoryKey: "source-host:/workspace",
    reservedSessionId: AGENT.id,
    phase: "ready",
    message: "Ready.",
    sessionId: AGENT.id,
    attempt: 1,
    cancelRequested: false,
    createdAt: AT,
    updatedAt: AT,
    completedAt: AT,
  });
  db.prepare(
    `INSERT INTO agent_session_orchestration_capabilities
     (id, token_digest, session_id, host_id, operations_json, state, expires_at,
      idle_ttl_seconds, created_at)
     VALUES ('extraction-capability-1', 'token-extraction-capability-1', ?, 'source-host', ?,
             'active', '2026-09-09T14:00:00.000Z', 28800, ?)`,
  ).run(AGENT.id, canonicalWorkflowJson(WORKFLOW_EXTRACTION_AGENT_OPERATIONS), AT);
  store.bindAuthoringSession({
    extractionId: submitted.id,
    expectedGeneration: 0,
    launchOperationId: "extraction-launch-1",
    orchestrationCapabilityId: "extraction-capability-1",
  });
  store.attachSourceSnapshot({
    extractionId: submitted.id,
    expectedGeneration: 1,
    snapshotId,
    snapshotDigest,
    actor: AGENT,
  });
  store.submit({
    extractionId: submitted.id,
    expectedGeneration: 2,
    idempotencyKey: "submit-extracted",
    executable: executable(),
    rationale: "Keeps the repeatable path without source-specific noise.",
    evaluationCases: [
      {
        id: "extracted-case-1",
        revision: 1,
        title: "Triage completes",
        inputs: {},
        expected: {
          evaluator: { id: "workflow-output-assertions", version: 1 },
          assertions: [
            {
              id: "triage-completes",
              operator: "equals",
              target: { kind: "step_status", stepId: "triage" },
              expected: "completed",
            },
          ],
        },
      },
    ],
    actor: AGENT,
  });
  db.prepare("UPDATE sessions SET status = 'stopped', stopped_at = ? WHERE id = ?").run(
    AT,
    AGENT.id,
  );
  const active = store.reserve({
    idempotencyKey: "reserve-active",
    targetWorkflowId: "active-extraction-target",
    authoringContextId: "context-1",
    sourcePlan: { included: [{ kind: "session", sessionId: "source-session" }], excluded: [] },
    directives: { retain: [], omit: [] },
    requestedBy: HUMAN,
  });
  return { submittedId: submitted.id, activeId: active.id };
}

function importingDatabase() {
  const db = database();
  return { db, actions: backup(db, "destination-host") };
}

test("portable backup preserves only coherent submitted extraction aggregates", () => {
  const source = database();
  const ids = seedSubmittedExtraction(source);
  const bundle = backup(source, "source-host").exportBackup();

  expect(bundle.tables.workflow_extraction_jobs.map((row) => row.id)).toEqual([ids.submittedId]);
  expect(bundle.tables.workflow_extraction_provenance).toHaveLength(1);
  expect(JSON.stringify(bundle)).not.toContain(ids.activeId);
  expect(bundle.tables.workflow_extraction_jobs[0]?.state).toBe("submitted");

  for (const mutate of [
    (copy: AgentCanvasBackupBundle) => copy.tables.workflow_extraction_provenance.pop(),
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_extraction_jobs[0]!.state = "reserved";
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_extraction_provenance[0]!.initial_executable_json =
        canonicalWorkflowJson({ ...executable(), title: "Tampered" });
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_improvement_source_snapshots[0]!.sources_json = canonicalWorkflowJson([
        {
          kind: "session",
          sessionId: "excluded-session",
          revision: AT,
          digest: `sha256:${"d".repeat(64)}`,
        },
      ]);
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_extraction_jobs[0]!.launch_operation_id = null;
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_evaluation_cases[0]!.expected_json = "not-json";
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_evaluation_cases[0]!.inputs_json = '{ "value": 1 }';
    },
    (copy: AgentCanvasBackupBundle) => {
      copy.tables.workflow_evaluation_cases[0]!.title = "";
    },
    (copy: AgentCanvasBackupBundle) => copy.tables.workflow_evaluation_cases.pop(),
  ]) {
    const invalid = structuredClone(bundle);
    mutate(invalid);
    const rejected = importingDatabase();
    expect(() => rejected.actions.importBackup({ bundle: invalid })).toThrow(
      /extraction|evaluation case/u,
    );
    expect(rejected.db.prepare("SELECT id FROM workflow_records").all()).toEqual([]);
    rejected.db.close();
  }

  const destination = importingDatabase();
  destination.actions.importBackup({ bundle });
  expect(
    destination.db
      .prepare(
        `SELECT state, target_workflow_id, initial_executable_digest
         FROM workflow_extraction_jobs`,
      )
      .get(),
  ).toMatchObject({ state: "submitted", target_workflow_id: "extracted-incident-triage" });
  expect(
    destination.db
      .prepare(
        `SELECT workflow_id, source_snapshot_id, provenance_state
         FROM workflow_extraction_provenance`,
      )
      .get(),
  ).toEqual({
    workflow_id: "extracted-incident-triage",
    source_snapshot_id: "extraction-source-1",
    provenance_state: "restored",
  });
  expect(destination.db.prepare("SELECT active_version FROM workflow_records").get()).toEqual({
    active_version: null,
  });
  expect(destination.db.prepare("SELECT revision FROM workflow_drafts").get()).toEqual({
    revision: 0,
  });
  expect(destination.db.prepare("SELECT revision FROM workflow_evaluation_cases").get()).toEqual({
    revision: 1,
  });
  expect(
    destination.db.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get(),
  ).toEqual({ count: 0 });

  const restoredStore = createWorkflowExtractionStore({ db: destination.db, now: () => AT });
  restoredStore.reserve({
    idempotencyKey: "destination-active",
    targetWorkflowId: "destination-active-target",
    authoringContextId: "context-1",
    sourcePlan: { included: [{ kind: "session", sessionId: "source-session" }], excluded: [] },
    directives: { retain: [], omit: [] },
    requestedBy: HUMAN,
  });
  destination.db.prepare("UPDATE sessions SET status = 'stopped', stopped_at = ?").run(AT);
  destination.actions.clearPortableState();
  expect(
    destination.db.prepare("SELECT COUNT(*) AS count FROM workflow_extraction_jobs").get(),
  ).toEqual({ count: 0 });
  expect(
    destination.db.prepare("SELECT COUNT(*) AS count FROM workflow_extraction_provenance").get(),
  ).toEqual({ count: 0 });
  destination.db.close();
  source.close();
});
