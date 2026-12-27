import { WORKFLOW_PRIMITIVE_BACKUP_TABLES } from "../backup/workflow-primitives-tables";
import { WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES } from "../backup/workflow-handler-authoring-tables";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PR_READINESS_PROCEDURE,
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  defineProcedure,
  workflowCanonicalDigest,
  type ProcedureDefinition,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowExecutableDocument,
  type WorkflowSignal,
  type WorkflowSubject,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateWorkflowEvaluationOrchestration,
  migrateWorkflowEvaluationReceiptHardening,
} from "../db/schema-migrations";
import { createBackupActions } from "../backup/actions";
import {
  BACKUP_EXCLUDED_DATABASE_TABLES,
  BACKUP_INCLUDED_DATABASE_TABLES,
  AGENT_CANVAS_BACKUP_POLICY,
} from "../backup/policy";
import { backupIncludedTableNames } from "../backup/actions";
import {
  createWorkflowStore,
  workflowEffectId,
  WorkflowStoreError,
  type WorkflowDatabase,
} from "./store";

const SUBJECT: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-1" };
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const T0 = "2026-08-16T12:00:00.000Z";

const AUTHOR = { kind: "human", id: "user-1" } as const;

function authoringExecutable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Triage an intake",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "triage",
        kind: "agent",
        title: "Triage",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "classification", schema: { type: "string" } }],
        objective: "Classify the intake",
        execution: {
          profileId: "founder",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: {},
          resultContract: { acceptance: "capture_only" },
        },
      },
      {
        id: "approve",
        kind: "decision",
        title: "Approve",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "classification", schema: { type: "string" } }],
        outputPorts: [],
        question: "Proceed?",
        inputSchema: { type: "object" },
        outcomes: [
          { id: "yes", label: "Yes", response: "approve", runOutcome: "continue" },
          { id: "no", label: "No", response: "deny", runOutcome: "fail" },
          { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
        ],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function authoredV4Executable(): WorkflowAuthoredExecutableDocument {
  return {
    documentSchemaVersion: 4,
    title: "Authored branch/join contract",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "prepare",
        kind: "action",
        title: "Prepare",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        capability: { capabilityId: "workflow.prepare", version: 1 },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function authoringV3Executable(): WorkflowExecutableDocument {
  return { ...authoringExecutable(), documentSchemaVersion: 3 };
}

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function at(offsetMs: number): string {
  return new Date(Date.parse(T0) + offsetMs).toISOString();
}

/** A real on-disk database file that survives close and reopen. */
function databaseFile(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `agent-canvas-workflow-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

type OpenOptions = {
  now?: () => string;
  /** Wrap the real database to inject a persistence failure. */
  wrap?: (raw: Database) => WorkflowDatabase;
};

function initializeTestDatabase(raw: Database) {
  initializeDaemonDatabase(raw);
  migrateWorkflowEvaluationOrchestration(raw);
  migrateWorkflowEvaluationReceiptHardening(raw);
}

/** Open the file through the daemon's normal schema initialization path. */
function openStore(file: string, options?: OpenOptions) {
  const raw = new Database(file);
  initializeTestDatabase(raw);
  const store = createWorkflowStore({
    db: options?.wrap ? options.wrap(raw) : raw,
    now: options?.now,
  });
  store.registerProcedureDefinition(PR_READINESS_PROCEDURE, T0);
  return { raw, store };
}

type SubjectlessSignal<T> = T extends WorkflowSignal
  ? Omit<T, "subject"> & { subject?: WorkflowSubject }
  : never;
type SignalInput = SubjectlessSignal<WorkflowSignal>;

function signal(input: SignalInput): WorkflowSignal {
  return { subject: SUBJECT, ...input } as WorkflowSignal;
}

const SYNC_DONE: SignalInput = {
  type: "step.succeeded",
  source: "executor",
  sourceEventId: "sync-attempt-1",
  stepId: "sync_pull_request",
  attempt: 1,
  headSha: HEAD_A,
  observedAt: at(1_000),
};

const CHECKS_PASSED_A: SignalInput = {
  type: "pull_request.checks_completed",
  source: "github",
  sourceEventId: "check-suite-501",
  deliveredBy: "webhook",
  headSha: HEAD_A,
  outcome: "success",
  observedAt: at(2_000),
};

const REVIEW_APPROVED_A: SignalInput = {
  type: "pull_request.review_submitted",
  source: "github",
  sourceEventId: "review-77",
  headSha: HEAD_A,
  outcome: "approved",
  observedAt: at(3_000),
};

const PREVIEW_DONE_A: SignalInput = {
  type: "step.succeeded",
  source: "executor",
  sourceEventId: "preview-attempt-1",
  stepId: "preview_smoke",
  attempt: 1,
  headSha: HEAD_A,
  observedAt: at(4_000),
};

type Store = ReturnType<typeof openStore>["store"];

function startRun(store: Store, runId = "run-1") {
  return store.startProcedure(PR_READINESS_PROCEDURE, {
    runId,
    workstreamId: "ws-1",
    workstreamTitle: "PR 1 readiness",
    subject: SUBJECT,
    headSha: HEAD_A,
    startedAt: T0,
  });
}

/** Drive a fresh run to an open merge gate through the durable boundary. */
function driveToGate(store: Store, runId = "run-1") {
  startRun(store, runId);
  for (const input of [SYNC_DONE, CHECKS_PASSED_A, REVIEW_APPROVED_A, PREVIEW_DONE_A]) {
    store.deliverSignal(runId, signal(input), input.observedAt);
  }
  const run = store.getRun(runId);
  if (!run) throw new Error("run vanished");
  return run;
}

function openDecisionId(store: Store, runId: string): string {
  const run = store.getRun(runId);
  const decision = run?.decisions.find((item) => item.status === "open");
  if (!decision) throw new Error("no open decision");
  return decision.id;
}

describe("durable survival across process replacement", () => {
  test("run, journal, evidence, decisions, and pending effect identity survive close and reopen", () => {
    const file = databaseFile("survives");
    const first = openStore(file);
    driveToGate(first.store, "run-1");
    const beforeRun = first.store.getRun("run-1");
    const beforeEffects = first.store.listEffects({ runId: "run-1" });
    const beforeJournal = first.store.listSignals("run-1");
    expect(beforeRun?.status).toBe("gated");
    first.raw.close();

    // Reopen through the ordinary schema-initialization path, exactly as a
    // replaced daemon process would.
    const second = openStore(file);
    const afterRun = second.store.getRun("run-1");
    const afterEffects = second.store.listEffects({ runId: "run-1" });
    const afterJournal = second.store.listSignals("run-1");

    expect(afterRun).toEqual(beforeRun);
    expect(afterJournal).toEqual(beforeJournal);
    expect(afterJournal).toHaveLength(4);
    expect(afterRun?.evidence.map((item) => item.kind)).toEqual([
      "tests_passed",
      "review_approved",
      "preview_verified",
    ]);
    expect(afterRun?.decisions).toHaveLength(1);
    expect(afterEffects.map((record) => record.id)).toEqual(
      beforeEffects.map((record) => record.id),
    );
    expect(afterEffects.every((record) => record.status === "pending")).toBe(true);
    // The gate's decision request is durable work still owed to a human.
    expect(afterEffects.map((record) => record.effect.kind)).toContain("open_decision_request");
    second.raw.close();
  });

  test("a definition is published once and reopening does not duplicate or mutate it", () => {
    const file = databaseFile("definition");
    const first = openStore(file);
    first.raw.close();
    const second = openStore(file);
    const rows = second.raw
      .prepare(`SELECT procedure_id, version, digest FROM workflow_procedure_definitions`)
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.digest).toBe(PR_READINESS_PROCEDURE.digest);
    second.raw.close();
  });
});

describe("transaction boundary", () => {
  test("an injected persistence failure leaves journal, projection, and outbox consistent", () => {
    const file = databaseFile("rollback");
    // Fail the first outbox insert of the delivery: the signal row and the
    // rewritten projection are already staged by then, so a partial commit would
    // be visible if the boundary were not atomic.
    let armed = false;
    const prepared: string[] = [];
    const wrap = (raw: Database): WorkflowDatabase => ({
      exec: (sql: string) => raw.exec(sql),
      prepare: (sql: string) => {
        if (armed) prepared.push(sql);
        if (armed && sql.includes("INSERT INTO workflow_effect_outbox")) {
          armed = false;
          throw new Error("injected persistence failure");
        }
        return raw.prepare(sql);
      },
    });
    const { raw, store } = openStore(file, { wrap });
    startRun(store);
    const before = store.getRun("run-1");
    const effectsBefore = store.listEffects({ runId: "run-1" });
    expect(before?.revision).toBe(0);

    armed = true;
    expect(() => store.deliverSignal("run-1", signal(SYNC_DONE), at(1_000))).toThrow(
      /injected persistence failure/u,
    );
    // The failure lands AFTER the journal append and the projection rewrite, so a
    // non-atomic boundary would leave a signal and an advanced run behind.
    expect(prepared.some((sql) => sql.includes("INSERT INTO workflow_signals"))).toBe(true);
    expect(prepared.some((sql) => sql.includes("INSERT INTO workflow_step_runs"))).toBe(true);

    // Read back through a store with no injected failure and no cached state.
    const clean = createWorkflowStore({ db: raw });
    expect(clean.getRun("run-1")).toEqual(before);
    expect(clean.listSignals("run-1")).toEqual([]);
    expect(clean.listEffects({ runId: "run-1" }).map((item) => item.id)).toEqual(
      effectsBefore.map((item) => item.id),
    );
    expect(clean.replayRun("run-1").matches).toBe(true);

    // The boundary is still usable: the same delivery now commits in full.
    const retried = store.deliverSignal("run-1", signal(SYNC_DONE), at(1_000));
    expect(retried.applied).toBe(true);
    expect(clean.listSignals("run-1")).toHaveLength(1);
    raw.close();
  });

  test("a rolled-back start leaves neither run nor workstream behind", () => {
    const file = databaseFile("start-rollback");
    let armed = false;
    const wrap = (raw: Database): WorkflowDatabase => ({
      exec: (sql: string) => raw.exec(sql),
      prepare: (sql: string) => {
        if (armed && sql.includes("INSERT INTO workflow_step_runs")) {
          armed = false;
          throw new Error("injected persistence failure");
        }
        return raw.prepare(sql);
      },
    });
    const { raw, store } = openStore(file, { wrap });
    armed = true;
    expect(() => startRun(store)).toThrow(/injected persistence failure/u);

    const clean = createWorkflowStore({ db: raw });
    expect(clean.getRun("run-1")).toBeUndefined();
    expect(clean.listWorkstreams()).toEqual([]);
    expect(clean.listEffects()).toEqual([]);
    raw.close();
  });
});

describe("duplicate signal delivery", () => {
  test("a redelivered fact adds neither a second journal row nor a second effect", () => {
    const file = databaseFile("duplicate");
    const { raw, store } = openStore(file);
    startRun(store);
    const first = store.deliverSignal("run-1", signal(SYNC_DONE), at(1_000));
    expect(first.applied).toBe(true);
    expect(first.sequence).toBe(1);
    const journalAfterFirst = store.listSignals("run-1");
    const effectsAfterFirst = store.listEffects({ runId: "run-1" });

    // Same underlying fact, reobserved by the reconciliation poller.
    const second = store.deliverSignal(
      "run-1",
      signal({ ...SYNC_DONE, deliveredBy: "poll", observedAt: at(9_000) }),
      at(9_000),
    );
    expect(second.applied).toBe(false);
    expect(second.ignoredReason).toBe("duplicate_delivery");
    expect(second.sequence).toBeUndefined();
    expect(second.effects).toEqual([]);
    expect(store.listSignals("run-1")).toEqual(journalAfterFirst);
    expect(store.listEffects({ runId: "run-1" })).toEqual(effectsAfterFirst);
    expect(store.getRun("run-1")?.revision).toBe(1);
    raw.close();
  });

  test("the journal refuses a second row for the same fact even by direct write", () => {
    const file = databaseFile("duplicate-index");
    const { raw, store } = openStore(file);
    startRun(store);
    store.deliverSignal("run-1", signal(SYNC_DONE), at(1_000));
    const row = raw
      .prepare(`SELECT * FROM workflow_signals WHERE run_id = 'run-1'`)
      .get() as Record<string, unknown>;
    expect(() =>
      raw
        .prepare(
          `INSERT INTO workflow_signals
           (run_id, sequence, signal_key, type, source, source_event_id, delivered_by,
            observed_at, recorded_at, signal_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "run-1",
          99,
          String(row.signal_key),
          String(row.type),
          String(row.source),
          String(row.source_event_id),
          null,
          String(row.observed_at),
          String(row.recorded_at),
          String(row.signal_json),
        ),
    ).toThrow(/UNIQUE/u);
    raw.close();
  });

  test("re-enqueueing the same logical effect collapses onto one outbox row", () => {
    const file = databaseFile("effect-identity");
    const { raw, store } = openStore(file);
    const started = startRun(store);
    expect(started.effects).toHaveLength(1);
    const effect = started.effects[0];
    expect(effect.id).toBe(workflowEffectId(effect.effect));
    const count = () =>
      Number(
        (raw.prepare(`SELECT COUNT(*) AS n FROM workflow_effect_outbox`).get() as { n: number }).n,
      );
    expect(count()).toBe(1);
    // Replay owes the identical opening effect; identity is content-derived, so
    // the outbox already holds it and nothing is duplicated.
    expect(store.replayRun("run-1").replayedEffectIds).toEqual([effect.id]);
    expect(count()).toBe(1);
    raw.close();
  });
});

describe("immutable definitions", () => {
  test("republishing the same id and version with different bytes is a conflict", () => {
    const file = databaseFile("immutable");
    const { raw, store } = openStore(file);
    // Registering the identical definition again is a no-op.
    expect(store.registerProcedureDefinition(PR_READINESS_PROCEDURE, at(1)).digest).toBe(
      PR_READINESS_PROCEDURE.digest,
    );

    const edited: ProcedureDefinition = defineProcedure({
      id: PR_READINESS_PROCEDURE.id,
      version: PR_READINESS_PROCEDURE.version,
      title: "Pull request readiness (edited)",
      steps: PR_READINESS_PROCEDURE.steps,
    });
    expect(edited.digest).not.toBe(PR_READINESS_PROCEDURE.digest);
    let caught: unknown;
    try {
      store.registerProcedureDefinition(edited, at(2));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkflowStoreError);
    expect((caught as WorkflowStoreError).code).toBe("definition_conflict");
    expect(
      raw.prepare(`SELECT COUNT(*) AS n FROM workflow_procedure_definitions`).get(),
    ).toMatchObject({ n: 1 });
    raw.close();
  });

  test("the database itself refuses to edit or delete a published definition", () => {
    const file = databaseFile("immutable-db");
    const { raw, store } = openStore(file);
    startRun(store);
    expect(() =>
      raw.prepare(`UPDATE workflow_procedure_definitions SET title = 'x'`).run(),
    ).toThrow(/immutable/u);
    expect(() => raw.prepare(`DELETE FROM workflow_procedure_definitions`).run()).toThrow(
      /immutable outside a portable restore/u,
    );
    raw.close();
  });

  test("an unreferenced definition is still undeletable outside a restore", () => {
    const file = databaseFile("immutable-unreferenced");
    const { raw } = openStore(file);
    // No run, no workstream — nothing points at the definition at all, and it is
    // still permanent. Immutability is not reference counting.
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM workflow_procedure_runs`).get()).toMatchObject({
      n: 0,
    });
    expect(() => raw.prepare(`DELETE FROM workflow_procedure_definitions`).run()).toThrow(
      /immutable outside a portable restore/u,
    );
    expect(
      raw.prepare(`SELECT COUNT(*) AS n FROM workflow_procedure_definitions`).get(),
    ).toMatchObject({ n: 1 });
    raw.close();
  });

  test("the restore escape hatch is scoped to the marker and never widens UPDATE", () => {
    const file = databaseFile("immutable-marker");
    const { raw } = openStore(file);
    raw
      .prepare(`INSERT INTO workflow_restore_markers (id, created_at) VALUES (?, ?)`)
      .run("portable-clean-restore", T0);
    // Even inside the sanctioned window, editing a definition stays forbidden.
    expect(() =>
      raw.prepare(`UPDATE workflow_procedure_definitions SET title = 'x'`).run(),
    ).toThrow(/immutable/u);
    expect(() => raw.prepare(`DELETE FROM workflow_procedure_definitions`).run()).not.toThrow();

    // With the marker withdrawn, the table is permanent again.
    raw.prepare(`DELETE FROM workflow_restore_markers`).run();
    const store = createWorkflowStore({ db: raw });
    store.registerProcedureDefinition(PR_READINESS_PROCEDURE, T0);
    expect(() => raw.prepare(`DELETE FROM workflow_procedure_definitions`).run()).toThrow(
      /immutable outside a portable restore/u,
    );
    raw.close();
  });

  test("a run cannot start against a definition that was never published", () => {
    const file = databaseFile("unregistered");
    const raw = new Database(file);
    initializeTestDatabase(raw);
    const store = createWorkflowStore({ db: raw });
    let caught: unknown;
    try {
      startRun(store);
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("definition_unknown");
    expect(store.listWorkstreams()).toEqual([]);
    raw.close();
  });
});

describe("standalone workflow drafts and versions", () => {
  test("persists, replays, restarts, and undoes an audited schema-v4 upgrade", () => {
    const file = databaseFile("authoring-schema-v4-upgrade");
    const first = openStore(file);
    const source = authoringV3Executable();
    first.store.createWorkflowDraft(
      { workflowId: "upgrade-v4", executable: source, actor: AUTHOR },
      T0,
    );
    const request = {
      workflowId: "upgrade-v4",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "upgrade-v4-once",
      actor: AUTHOR,
      mutations: [{ type: "upgrade_document_schema", targetVersion: 4 }],
    } as const;
    const upgraded = first.store.mutateWorkflowDraft(request, at(1));
    const replay = first.store.mutateWorkflowDraft(request, at(2));
    expect(upgraded.draft).toMatchObject({ revision: 1, layoutRevision: 0 });
    expect(upgraded.draft.executable.documentSchemaVersion).toBe(4);
    expect(replay).toMatchObject({ replayed: true, draft: { revision: 1 } });
    const firstLedger = first.store.listWorkflowDraftMutations("upgrade-v4");
    expect(firstLedger).toHaveLength(1);
    expect(firstLedger[0]?.changes).toEqual([
      { type: "upgrade_document_schema", targetVersion: 4 },
      {
        type: "document_schema_upgrade_audit",
        audit: {
          kind: "workflow_document_schema_upgrade",
          fromVersion: 3,
          toVersion: 4,
          sourceDigest: workflowCanonicalDigest(source),
          targetDigest: workflowCanonicalDigest(upgraded.draft.executable),
          upgradedBy: AUTHOR,
          upgradedAt: at(1),
        },
      },
    ]);
    first.raw.close();

    const second = openStore(file);
    const restored = second.store.getWorkflowDraft("upgrade-v4");
    if (!restored || restored.executable.documentSchemaVersion !== 4) {
      throw new Error("schema-v4 draft did not survive restart");
    }
    expect(restored.executable.steps[0]?.dependencyJoin).toEqual({ kind: "all" });

    expect(() =>
      second.store.mutateWorkflowDraft({
        workflowId: "upgrade-v4",
        expectedRevision: 1,
        expectedLayoutRevision: 0,
        idempotencyKey: "invalid-empty-v4",
        actor: AUTHOR,
        mutations: [
          { type: "remove_step", stepId: "triage" },
          { type: "remove_step", stepId: "approve" },
        ],
      }),
    ).toThrow("authored validation");
    expect(second.store.getWorkflowDraft("upgrade-v4")?.revision).toBe(1);
    expect(second.store.listWorkflowDraftMutations("upgrade-v4")).toHaveLength(1);

    const undone = second.store.undoLatestWorkflowDraftMutation({
      workflowId: "upgrade-v4",
      expectedRevision: 1,
      expectedLayoutRevision: 0,
      idempotencyKey: "undo-upgrade-v4",
      actor: AUTHOR,
    });
    expect(undone.draft).toMatchObject({ revision: 2, executable: { documentSchemaVersion: 3 } });
    expect(second.store.listWorkflowDraftMutations("upgrade-v4")).toHaveLength(2);
    second.raw.close();
  });

  test("rolls back a forbidden mixed schema-v4 upgrade without ledger or revision changes", () => {
    const file = databaseFile("authoring-schema-v4-mixed-upgrade");
    const { raw, store } = openStore(file);
    store.createWorkflowDraft(
      { workflowId: "mixed-upgrade", executable: authoringV3Executable(), actor: AUTHOR },
      T0,
    );
    expect(() =>
      store.mutateWorkflowDraft({
        workflowId: "mixed-upgrade",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "mixed-upgrade",
        actor: AUTHOR,
        mutations: [
          { type: "upgrade_document_schema", targetVersion: 4 },
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
      }),
    ).toThrow("only executable mutation");
    expect(store.getWorkflowDraft("mixed-upgrade")).toMatchObject({
      revision: 0,
      layoutRevision: 0,
      executable: { documentSchemaVersion: 3 },
    });
    expect(store.listWorkflowDraftMutations("mixed-upgrade")).toEqual([]);
    raw.close();
  });

  test("stores authored schema-v4 drafts but refuses executable mutation and public activation", () => {
    const file = databaseFile("authoring-schema-v4-gate");
    const { raw, store } = openStore(file);
    const created = store.createWorkflowDraft(
      { workflowId: "v4-contract", executable: authoredV4Executable(), actor: AUTHOR },
      T0,
    );
    expect(created.draft.executable.documentSchemaVersion).toBe(4);
    const persisted = store.getWorkflowDraft("v4-contract");
    if (!persisted || persisted.executable.documentSchemaVersion !== 4) {
      throw new Error("expected an authored schema-v4 draft");
    }
    expect(persisted.executable.steps[0]?.dependencyJoin).toEqual({ kind: "all" });

    const executableBytes = canonicalWorkflowJson(persisted.executable);
    const moved = store.mutateWorkflowDraft({
      workflowId: "v4-contract",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "v4-layout-only",
      actor: AUTHOR,
      mutations: [{ type: "move_step", stepId: "prepare", x: 10, y: 20 }],
    });
    expect(moved.draft).toMatchObject({ revision: 0, layoutRevision: 1 });
    expect(canonicalWorkflowJson(moved.draft.executable)).toBe(executableBytes);

    const edited = store.mutateWorkflowDraft({
      workflowId: "v4-contract",
      expectedRevision: 0,
      expectedLayoutRevision: 1,
      idempotencyKey: "typed-v4-edit",
      actor: AUTHOR,
      mutations: [
        {
          type: "add_step_v4",
          step: {
            id: "archive",
            kind: "action",
            title: "Archive",
            dependsOn: [],
            dependencyJoin: { kind: "all" },
            inputPorts: [],
            outputPorts: [],
            capability: { capabilityId: "workflow.archive", version: 1 },
          },
        },
        {
          type: "connect_dependency_v4",
          stepId: "archive",
          dependency: { stepId: "prepare", availability: { kind: "always" } },
        },
        {
          type: "set_dependency_join_v4",
          stepId: "archive",
          join: { kind: "any", onExhausted: "fail" },
        },
      ],
    });
    expect(edited.draft).toMatchObject({ revision: 1, layoutRevision: 1 });
    if (edited.draft.executable.documentSchemaVersion !== 4) {
      throw new Error("expected edited schema-v4 draft");
    }
    expect(edited.draft.executable.steps.find((step) => step.id === "archive")).toMatchObject({
      dependencyJoin: { kind: "any" },
    });

    expect(() =>
      store.mutateWorkflowDraft({
        workflowId: "v4-contract",
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        idempotencyKey: "invalid-v4-route",
        actor: AUTHOR,
        mutations: [
          {
            type: "set_dependency_join_v4",
            stepId: "archive",
            join: {
              kind: "selected",
              selector: { kind: "branch_outcome", stepId: "missing-branch" },
              routes: [{ outcomeId: "missing", predecessorStepIds: ["prepare"] }],
              onSelectedNonSuccess: "fail",
            },
          },
        ],
      }),
    ).toThrow("invalid authored document");
    expect(store.getWorkflowDraft("v4-contract")).toMatchObject({
      revision: 1,
      layoutRevision: 1,
    });
    expect(store.listWorkflowDraftMutations("v4-contract")).toHaveLength(2);

    expect(() =>
      store.mutateWorkflowDraft({
        workflowId: "v4-contract",
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        idempotencyKey: "unsupported-v4-edit",
        actor: AUTHOR,
        mutations: [
          {
            type: "add_step",
            step: {
              id: "legacy-step",
              kind: "action",
              title: "Legacy step",
              dependsOn: [],
              dependencyJoin: "all",
              inputPorts: [],
              outputPorts: [],
              capability: { capabilityId: "legacy.step", version: 1 },
            },
          },
        ],
      }),
    ).toThrow("cannot edit a schema-v4 draft");

    let caught: unknown;
    try {
      store.activateWorkflowDraft({
        workflowId: "v4-contract",
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        actor: AUTHOR,
        preflightIssues: [],
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("draft_validation");
    expect((caught as WorkflowStoreError).details?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_schema_v4_runtime_unavailable" }),
      ]),
    );
    expect(store.listWorkflowVersions("v4-contract")).toEqual([]);
    raw.close();
  });

  test("persists atomic idempotent mutations with actionable revision conflicts", () => {
    const file = databaseFile("authoring-mutations");
    const first = openStore(file);
    const created = first.store.createWorkflowDraft(
      { workflowId: "intake", executable: authoringExecutable(), actor: AUTHOR },
      T0,
    );
    expect(created.workflow.createdBy).toEqual(AUTHOR);
    expect(created.draft).toMatchObject({ revision: 0, layoutRevision: 0 });
    expect(() =>
      first.raw
        .prepare("UPDATE workflow_records SET created_by_json = '{}' WHERE id = 'intake'")
        .run(),
    ).toThrow(/creation provenance is immutable/u);

    const request = {
      workflowId: "intake",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "connect-and-move",
      actor: AUTHOR,
      mutations: [
        { type: "connect_dependency", stepId: "approve", dependsOnStepId: "triage" },
        { type: "move_step", stepId: "triage", x: 120, y: 40 },
      ],
    } as const;
    const changed = first.store.mutateWorkflowDraft(request, at(1));
    const replay = first.store.mutateWorkflowDraft(request, at(2));
    expect(changed.draft).toMatchObject({ revision: 1, layoutRevision: 1 });
    expect(replay).toMatchObject({
      replayed: true,
      previousRevision: 0,
      previousLayoutRevision: 0,
    });
    expect(first.store.listWorkflowDraftMutations("intake")).toHaveLength(1);

    let caught: unknown;
    try {
      first.store.mutateWorkflowDraft(
        {
          workflowId: "intake",
          expectedRevision: 0,
          expectedLayoutRevision: 1,
          idempotencyKey: "stale",
          actor: AUTHOR,
          mutations: [{ type: "replace_policies", policies: { failureMode: "fail_fast" } }],
        },
        at(3),
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("draft_conflict");
    expect((caught as WorkflowStoreError).details).toEqual({
      currentRevision: 1,
      currentLayoutRevision: 1,
    });

    first.raw.close();
    const second = openStore(file);
    expect(second.store.getWorkflowDraft("intake")).toMatchObject({
      revision: 1,
      layoutRevision: 1,
      layout: { steps: [{ stepId: "triage", x: 120, y: 40 }] },
    });
    expect(second.store.getWorkflow("intake")?.createdBy).toEqual(AUTHOR);
    second.raw.close();
  });

  test("undo restores the last durable draft snapshot as a new revision", () => {
    const file = databaseFile("authoring-undo");
    const { raw, store } = openStore(file);
    store.createWorkflowDraft(
      { workflowId: "intake", executable: authoringExecutable(), actor: AUTHOR },
      T0,
    );
    store.mutateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "remove-triage",
        actor: AUTHOR,
        mutations: [{ type: "remove_step", stepId: "triage" }],
      },
      at(1),
    );

    const undone = store.undoLatestWorkflowDraftMutation(
      {
        workflowId: "intake",
        expectedRevision: 1,
        expectedLayoutRevision: 0,
        idempotencyKey: "undo-remove-triage",
        actor: AUTHOR,
      },
      at(2),
    );
    expect(undone.draft).toMatchObject({ revision: 2, layoutRevision: 0 });
    expect(undone.draft.executable.steps.map((step) => step.id)).toEqual(["triage", "approve"]);
    expect(store.listWorkflowDraftMutations("intake")[1]?.changes).toEqual([
      { type: "undo", mutationSequence: 1 },
    ]);
    raw.close();
  });

  test("activation freezes executable bytes while layout keeps an independent revision", () => {
    const file = databaseFile("authoring-activation");
    const { raw, store } = openStore(file);
    store.createWorkflowDraft(
      { workflowId: "intake", executable: authoringExecutable(), actor: AUTHOR },
      T0,
    );
    const activated = store.activateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      },
      at(1),
    );
    expect(activated.workflow.activeVersion).toBe(1);

    store.mutateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "future-layout",
        actor: AUTHOR,
        mutations: [{ type: "move_step", stepId: "triage", x: 50, y: 75 }],
      },
      at(2),
    );
    expect(store.getWorkflowVersion("intake", 1)).toEqual(activated.version);
    expect(store.getWorkflowVersion("intake", 1)?.sourceDraftRevision).toBe(0);
    expect(store.getWorkflowVersion("intake", 1)?.executableSnapshot).toContain(
      `"documentSchemaVersion":${WORKFLOW_DOCUMENT_SCHEMA_VERSION}`,
    );
    expect(() => raw.prepare("UPDATE workflow_versions SET digest = 'changed'").run()).toThrow(
      /immutable/u,
    );

    const second = store.activateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 1,
        actor: AUTHOR,
        preflightIssues: [],
      },
      at(3),
    );
    expect(second.version.version).toBe(1);
    expect(second.version.digest).toBe(activated.version.digest);
    expect(store.listWorkflowVersions("intake")).toHaveLength(1);
    expect(store.getWorkflowDraft("intake")).toMatchObject({
      revision: 0,
      layoutRevision: 1,
      layout: { steps: [{ stepId: "triage", x: 50, y: 75 }] },
    });
    expect(
      store.rollbackWorkflow({ workflowId: "intake", version: 1, actor: AUTHOR }, at(4)),
    ).toMatchObject({ workflow: { activeVersion: 1 }, version: { version: 1 } });
    expect(store.listWorkflowVersionSelections("intake")).toEqual([
      expect.objectContaining({ sequence: 1, version: 1, reason: "activation", actor: AUTHOR }),
      expect.objectContaining({ sequence: 2, version: 1, reason: "activation", actor: AUTHOR }),
      expect.objectContaining({ sequence: 3, version: 1, reason: "rollback", actor: AUTHOR }),
    ]);
    expect(() =>
      raw.prepare("UPDATE workflow_draft_mutations SET actor_json = '{}'").run(),
    ).toThrow(/immutable/u);
    expect(() => raw.prepare("DELETE FROM workflow_version_selections").run()).toThrow(
      /immutable outside a portable restore/u,
    );
    raw.close();
  });

  test("activation rejects graph errors and preserves the previously active version", () => {
    const file = databaseFile("authoring-invalid-activation");
    const { raw, store } = openStore(file);
    store.createWorkflowDraft(
      { workflowId: "intake", executable: authoringExecutable(), actor: AUTHOR },
      T0,
    );
    store.mutateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "cycle",
        actor: AUTHOR,
        mutations: [
          { type: "connect_dependency", stepId: "triage", dependsOnStepId: "approve" },
          { type: "connect_dependency", stepId: "approve", dependsOnStepId: "triage" },
        ],
      },
      at(1),
    );

    let caught: unknown;
    try {
      store.activateWorkflowDraft(
        {
          workflowId: "intake",
          expectedRevision: 1,
          expectedLayoutRevision: 0,
          actor: AUTHOR,
          preflightIssues: [],
        },
        at(2),
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("draft_validation");
    expect((caught as WorkflowStoreError).details?.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "dependency_cycle" })]),
    );
    expect(store.getWorkflow("intake")?.activeVersion).toBeUndefined();
    expect(store.listWorkflowVersions("intake")).toEqual([]);
    raw.close();
  });

  test.each([
    [
      "a self-referencing output condition",
      (candidate: WorkflowExecutableDocument) => ({
        ...candidate,
        steps: candidate.steps.map((step) =>
          step.id === "triage"
            ? {
                ...step,
                inputPorts: [{ id: "classification", schema: { type: "string" }, required: true }],
                condition: {
                  kind: "step_output_equals" as const,
                  stepId: "triage",
                  outputId: "classification",
                  value: "ready",
                },
              }
            : step,
        ),
        dataBindings: [
          {
            id: "self-classification",
            source: { kind: "step_output" as const, stepId: "triage", outputId: "classification" },
            target: { kind: "step_input" as const, stepId: "triage", inputId: "classification" },
          },
        ],
      }),
    ],
    [
      "a downstream data back-edge",
      (candidate: WorkflowExecutableDocument) => ({
        ...candidate,
        steps: candidate.steps.map((step) =>
          step.id === "triage" ? { ...step, dependsOn: ["approve"] } : step,
        ),
        dataBindings: [
          {
            id: "classification",
            source: { kind: "step_output" as const, stepId: "triage", outputId: "classification" },
            target: { kind: "step_input" as const, stepId: "approve", inputId: "classification" },
          },
        ],
      }),
    ],
    [
      "mutual data references",
      (candidate: WorkflowExecutableDocument) => ({
        ...candidate,
        steps: candidate.steps.map((step) =>
          step.id === "triage"
            ? {
                ...step,
                inputPorts: [{ id: "decision", schema: { type: "string" } }],
              }
            : {
                ...step,
                outputPorts: [{ id: "decision", schema: { type: "string" } }],
              },
        ),
        dataBindings: [
          {
            id: "classification",
            source: { kind: "step_output" as const, stepId: "triage", outputId: "classification" },
            target: { kind: "step_input" as const, stepId: "approve", inputId: "classification" },
          },
          {
            id: "decision",
            source: { kind: "step_output" as const, stepId: "approve", outputId: "decision" },
            target: { kind: "step_input" as const, stepId: "triage", inputId: "decision" },
          },
        ],
      }),
    ],
  ])("activation rejects %s", (_name, makeExecutable) => {
    const file = databaseFile("authoring-effective-cycle");
    const { raw, store } = openStore(file);
    store.createWorkflowDraft(
      { workflowId: "intake", executable: makeExecutable(authoringExecutable()), actor: AUTHOR },
      T0,
    );

    expect(() =>
      store.activateWorkflowDraft({
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      }),
    ).toThrow(WorkflowStoreError);
    try {
      store.activateWorkflowDraft({
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      });
    } catch (error) {
      expect((error as WorkflowStoreError).details?.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "dependency_cycle" })]),
      );
    }
    expect(store.listWorkflowVersions("intake")).toEqual([]);
    raw.close();
  });

  test("activation rejects invalid capability and retry numeric invariants", () => {
    const file = databaseFile("authoring-invalid-runtime-fields");
    const { raw, store } = openStore(file);
    const candidate = authoringExecutable();
    const triage = candidate.steps[0];
    if (!triage || triage.kind !== "agent") throw new Error("missing agent fixture");
    const invalid: WorkflowExecutableDocument = {
      ...candidate,
      steps: [
        {
          ...triage,
          execution: {
            ...triage.execution,
            capabilityReferences: [{ capabilityId: "", version: Number.NaN }],
            skillReferences: [{ id: "unpinned-skill" }],
          },
        },
        ...candidate.steps.slice(1),
        {
          id: "notify",
          kind: "action",
          title: "Notify",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "", version: Number.NaN },
        },
      ],
      policies: {
        failureMode: "fail_fast",
        defaultRetry: { maxAttempts: 0, backoffMs: -1 },
      },
    };
    store.createWorkflowDraft({ workflowId: "intake", executable: invalid, actor: AUTHOR }, T0);

    let caught: unknown;
    try {
      store.activateWorkflowDraft({
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("draft_validation");
    expect((caught as WorkflowStoreError).details?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_capability_reference" }),
        expect.objectContaining({ code: "asset_version_required" }),
        expect.objectContaining({ code: "invalid_retry_attempts" }),
        expect.objectContaining({ code: "invalid_retry_backoff" }),
      ]),
    );
    expect(store.listWorkflowVersions("intake")).toEqual([]);
    raw.close();
  });
});

describe("active subject and procedure uniqueness", () => {
  test("a second active run for the same subject and procedure is refused", () => {
    const file = databaseFile("uniqueness");
    const { raw, store } = openStore(file);
    startRun(store, "run-1");
    let caught: unknown;
    try {
      startRun(store, "run-2");
    } catch (error) {
      caught = error;
    }
    expect((caught as WorkflowStoreError).code).toBe("active_run_conflict");
    expect(store.listRuns().map((run) => run.id)).toEqual(["run-1"]);
    expect(store.listWorkstreams()).toHaveLength(1);
    raw.close();
  });

  test("the index refuses a second active run even by direct write", () => {
    const file = databaseFile("uniqueness-index");
    const { raw, store } = openStore(file);
    startRun(store, "run-1");
    expect(() =>
      raw
        .prepare(
          `INSERT INTO workflow_procedure_runs
           (id, workstream_id, procedure_id, procedure_version, procedure_digest, subject_kind,
            subject_id, opening_head_sha, head_sha, status, active, revision, terminal_reason,
            created_at, updated_at)
           SELECT 'run-2', workstream_id, procedure_id, procedure_version, procedure_digest,
                  subject_kind, subject_id, opening_head_sha, head_sha, status, active, revision,
                  terminal_reason, created_at, updated_at
           FROM workflow_procedure_runs WHERE id = 'run-1'`,
        )
        .run(),
    ).toThrow(/UNIQUE/u);
    raw.close();
  });

  test("the active slot is released once the run reaches a terminal status", () => {
    const file = databaseFile("uniqueness-release");
    const { raw, store } = openStore(file);
    driveToGate(store, "run-1");
    const held = store.deliverSignal(
      "run-1",
      signal({
        type: "human.decision_recorded",
        source: "human_control",
        sourceEventId: "decision-1",
        decisionRequestId: openDecisionId(store, "run-1"),
        optionId: "hold",
        observedAt: at(5_000),
      }),
      at(5_000),
    );
    expect(held.run.status).toBe("failed");

    const second = store.startProcedure(PR_READINESS_PROCEDURE, {
      runId: "run-2",
      workstreamId: "ws-2",
      workstreamTitle: "ignored, the subject already has a workstream",
      subject: SUBJECT,
      headSha: HEAD_B,
      startedAt: at(6_000),
    });
    // The subject's existing workstream is reused rather than duplicated.
    expect(second.workstream.id).toBe("ws-1");
    expect(second.workstream.procedureRunIds).toEqual(["run-1", "run-2"]);
    expect(store.listWorkstreams()).toHaveLength(1);
    raw.close();
  });
});

describe("exact-SHA evidence through the durable boundary", () => {
  test("a head change invalidates only evidence not scoped to the new head, and survives reopen", () => {
    const file = databaseFile("exact-sha");
    const first = openStore(file);
    driveToGate(first.store, "run-1");
    first.store.deliverSignal(
      "run-1",
      signal({
        type: "pull_request.checks_completed",
        source: "github",
        sourceEventId: "check-suite-777",
        headSha: HEAD_B,
        outcome: "success",
        observedAt: at(5_000),
      }),
      at(5_000),
    );
    const moved = first.store.deliverSignal(
      "run-1",
      signal({
        type: "pull_request.head_changed",
        source: "github",
        sourceEventId: HEAD_B,
        headSha: HEAD_B,
        observedAt: at(6_000),
      }),
      at(6_000),
    );
    expect(moved.effects.map((record) => record.effect.kind)).toEqual([
      "withdraw_decision_request",
      "run_deterministic_step",
    ]);
    first.raw.close();

    const second = openStore(file);
    const rows = second.raw
      .prepare(
        `SELECT kind, scope_head_sha, state, invalidation_reason
         FROM workflow_evidence WHERE run_id = 'run-1' ORDER BY ordinal`,
      )
      .all() as Array<Record<string, unknown>>;
    const staleAtHeadA = rows.filter((row) => row.scope_head_sha === HEAD_A);
    expect(staleAtHeadA).toHaveLength(3);
    expect(staleAtHeadA.every((row) => row.state === "invalidated")).toBe(true);
    expect(staleAtHeadA.every((row) => row.invalidation_reason === "head_changed")).toBe(true);
    const survivingAtHeadB = rows.filter((row) => row.scope_head_sha === HEAD_B);
    expect(survivingAtHeadB).toHaveLength(1);
    expect(survivingAtHeadB[0]).toMatchObject({ kind: "tests_passed", state: "valid" });

    const run = second.store.getRun("run-1");
    expect(run?.headSha).toBe(HEAD_B);
    expect(run?.decisions[0]?.status).toBe("withdrawn");
    expect(second.store.replayRun("run-1").matches).toBe(true);
    second.raw.close();
  });
});

describe("effect outbox leases", () => {
  test("an expired lease is reclaimable after a restart", () => {
    const file = databaseFile("lease");
    let clock = T0;
    const first = openStore(file, { now: () => clock });
    startRun(first.store);
    clock = at(1_000);
    const claimed = first.store.claimEffects({ owner: "worker-a", leaseMs: 30_000 });
    expect(claimed).toHaveLength(1);
    const effectId = claimed[0].id;
    expect(claimed[0]).toMatchObject({ status: "leased", leaseOwner: "worker-a", attempts: 1 });
    expect(claimed[0].leaseExpiresAt).toBe(at(31_000));
    // Nothing else is claimable while the lease holds.
    expect(first.store.claimEffects({ owner: "worker-b" })).toEqual([]);
    // Worker A dies with the lease held.
    first.raw.close();

    let laterClock = at(120_000);
    const second = openStore(file, { now: () => laterClock });
    const reclaimed = second.store.claimEffects({ owner: "worker-b", leaseMs: 30_000 });
    expect(reclaimed.map((record) => record.id)).toEqual([effectId]);
    expect(reclaimed[0]).toMatchObject({ status: "leased", leaseOwner: "worker-b", attempts: 2 });
    // The stale owner can no longer complete what it lost.
    expect(second.store.completeEffect(effectId, "worker-a", at(121_000)).outcome).toBe(
      "lease_lost",
    );
    laterClock = at(121_000);
    expect(second.store.completeEffect(effectId, "worker-b", at(121_000)).outcome).toBe(
      "completed",
    );
    second.raw.close();
  });

  test("completion is idempotent and never rewrites the original completion instant", () => {
    const file = databaseFile("idempotent");
    let clock = T0;
    const { raw, store } = openStore(file, { now: () => clock });
    startRun(store);
    clock = at(1_000);
    const [claimed] = store.claimEffects({ owner: "worker-a" });

    const first = store.completeEffect(claimed.id, "worker-a", at(2_000));
    expect(first.outcome).toBe("completed");
    const second = store.completeEffect(claimed.id, "worker-a", at(3_000));
    expect(second.outcome).toBe("already_completed");
    // A different worker replaying the same bookkeeping is also inert.
    const third = store.completeEffect(claimed.id, "worker-b", at(4_000));
    expect(third.outcome).toBe("already_completed");

    const stored = store.getEffect(claimed.id);
    expect(stored).toMatchObject({ status: "completed", completedAt: at(2_000), attempts: 1 });
    expect(stored?.leaseOwner).toBeUndefined();
    // A completed effect is never handed out again.
    clock = at(600_000);
    expect(store.claimEffects({ owner: "worker-c" })).toEqual([]);
    expect(store.completeEffect("no-such-effect", "worker-a").outcome).toBe("unknown");
    raw.close();
  });

  test("an effect that was never leased cannot be reported on", () => {
    const file = databaseFile("unleased");
    const { raw, store } = openStore(file, { now: () => at(1_000) });
    const started = startRun(store);
    const effectId = started.effects[0].id;
    expect(store.getEffect(effectId)).toMatchObject({ status: "pending", attempts: 0 });

    expect(store.completeEffect(effectId, "worker-a", at(2_000)).outcome).toBe("not_leased");
    expect(store.failEffect(effectId, "worker-a", "nope", { at: at(2_000) }).outcome).toBe(
      "not_leased",
    );
    // Nothing about the effect moved, so it is still there for a real claimant.
    expect(store.getEffect(effectId)).toMatchObject({ status: "pending", attempts: 0 });
    expect(store.getEffect(effectId)?.completedAt).toBeUndefined();
    expect(store.getEffect(effectId)?.lastError).toBeUndefined();
    expect(store.claimEffects({ owner: "worker-b" }).map((record) => record.id)).toEqual([
      effectId,
    ]);
    raw.close();
  });

  test("a lapsed lease cannot be reported on by its original owner", () => {
    const file = databaseFile("expired-owner");
    let clock = at(1_000);
    const { raw, store } = openStore(file, { now: () => clock });
    const started = startRun(store);
    const effectId = started.effects[0].id;
    store.claimEffects({ owner: "worker-a", leaseMs: 30_000 });
    expect(store.getEffect(effectId)?.leaseExpiresAt).toBe(at(31_000));

    // Exactly at expiry the effect is already reclaimable, so it is no longer
    // reportable: the two boundaries must not overlap.
    expect(store.completeEffect(effectId, "worker-a", at(31_000)).outcome).toBe("lease_lost");
    expect(store.completeEffect(effectId, "worker-a", at(99_000)).outcome).toBe("lease_lost");
    expect(store.failEffect(effectId, "worker-a", "late", { at: at(99_000) }).outcome).toBe(
      "lease_lost",
    );
    expect(store.getEffect(effectId)).toMatchObject({ status: "leased", attempts: 1 });
    expect(store.getEffect(effectId)?.completedAt).toBeUndefined();

    // Just inside the lease the same owner is still authoritative.
    clock = at(2_000);
    expect(store.completeEffect(effectId, "worker-a", at(30_999)).outcome).toBe("completed");
    raw.close();
  });

  test("a live lease held by someone else refuses a foreign report", () => {
    const file = databaseFile("wrong-owner");
    let clock = at(1_000);
    const { raw, store } = openStore(file, { now: () => clock });
    const started = startRun(store);
    const effectId = started.effects[0].id;
    store.claimEffects({ owner: "worker-a", leaseMs: 60_000 });

    expect(store.completeEffect(effectId, "worker-b", at(2_000)).outcome).toBe("lease_lost");
    expect(store.failEffect(effectId, "worker-b", "not mine", { at: at(2_000) }).outcome).toBe(
      "lease_lost",
    );
    expect(store.getEffect(effectId)).toMatchObject({
      status: "leased",
      leaseOwner: "worker-a",
      attempts: 1,
    });
    expect(store.getEffect(effectId)?.lastError).toBeUndefined();
    clock = at(2_000);
    expect(store.completeEffect(effectId, "worker-a", at(2_000)).outcome).toBe("completed");
    raw.close();
  });

  test("a terminally failed effect can never be completed later", () => {
    const file = databaseFile("failed-terminal");
    const clock = at(1_000);
    const { raw } = openStore(file, { now: () => clock });
    const store = createWorkflowStore({ db: raw, now: () => clock, maxEffectAttempts: 1 });
    const started = startRun(store);
    const effectId = started.effects[0].id;
    store.claimEffects({ owner: "worker-a", leaseMs: 60_000 });
    expect(store.failEffect(effectId, "worker-a", "hard failure", { at: at(2_000) }).outcome).toBe(
      "exhausted",
    );
    expect(store.getEffect(effectId)).toMatchObject({ status: "failed", attempts: 1 });

    expect(store.completeEffect(effectId, "worker-a", at(3_000)).outcome).toBe("not_leased");
    expect(store.completeEffect(effectId, "worker-b", at(3_000)).outcome).toBe("not_leased");
    expect(store.failEffect(effectId, "worker-a", "again", { at: at(3_000) }).outcome).toBe(
      "not_leased",
    );
    const stored = store.getEffect(effectId);
    expect(stored?.status).toBe("failed");
    expect(stored?.completedAt).toBeUndefined();
    expect(stored?.lastError).toBe("hard failure");
    raw.close();
  });

  test("a failed attempt is retryable until its budget is spent", () => {
    const file = databaseFile("retry");
    let clock = T0;
    const { raw, store } = openStore(file, { now: () => clock });
    const storeWithBudget = createWorkflowStore({
      db: raw,
      now: () => clock,
      maxEffectAttempts: 2,
    });
    startRun(store);
    clock = at(1_000);
    const [claimed] = storeWithBudget.claimEffects({ owner: "worker-a" });
    const released = storeWithBudget.failEffect(claimed.id, "worker-a", "transport error", {
      at: at(2_000),
      retryDelayMs: 5_000,
    });
    expect(released.outcome).toBe("retry_scheduled");
    expect(storeWithBudget.getEffect(claimed.id)).toMatchObject({
      status: "pending",
      lastError: "transport error",
      availableAt: at(7_000),
    });
    // Still parked until the retry delay elapses.
    clock = at(3_000);
    expect(storeWithBudget.claimEffects({ owner: "worker-a" })).toEqual([]);
    clock = at(8_000);
    const retried = storeWithBudget.claimEffects({ owner: "worker-a" });
    expect(retried[0]).toMatchObject({ attempts: 2 });
    const exhausted = storeWithBudget.failEffect(claimed.id, "worker-a", "transport error", {
      at: at(9_000),
    });
    expect(exhausted.outcome).toBe("exhausted");
    expect(storeWithBudget.getEffect(claimed.id)?.status).toBe("failed");
    clock = at(600_000);
    expect(storeWithBudget.claimEffects({ owner: "worker-a" })).toEqual([]);
    raw.close();
  });
});

describe("replay audit", () => {
  test("replaying the durable journal reproduces the stored projection and effect identities", () => {
    const file = databaseFile("replay");
    const first = openStore(file);
    driveToGate(first.store, "run-1");
    first.store.deliverSignal(
      "run-1",
      signal({
        type: "pull_request.head_changed",
        source: "github",
        sourceEventId: HEAD_B,
        headSha: HEAD_B,
        observedAt: at(6_000),
      }),
      at(6_000),
    );
    first.raw.close();

    const second = openStore(file);
    const audit = second.store.replayRun("run-1");
    expect(audit.matches).toBe(true);
    expect(audit.differences).toEqual([]);
    expect(audit.signalCount).toBe(5);
    expect(audit.replayed.status).toBe(audit.stored.status);
    expect(audit.replayed.headSha).toBe(HEAD_B);
    expect(audit.storedEffectIds).toEqual(audit.replayedEffectIds);
    expect(audit.storedEffectIds.length).toBeGreaterThan(0);
    second.raw.close();
  });

  test("a corrupted projection is reported as a mismatch and never silently repaired", () => {
    const file = databaseFile("replay-mismatch");
    const { raw, store } = openStore(file);
    driveToGate(store, "run-1");
    raw
      .prepare(`UPDATE workflow_procedure_runs SET status = 'waiting', revision = 99 WHERE id = ?`)
      .run("run-1");

    const audit = store.replayRun("run-1");
    expect(audit.matches).toBe(false);
    expect(audit.differences).toEqual(expect.arrayContaining(["status", "revision"]));
    expect(audit.stored.status).toBe("waiting");
    expect(audit.replayed.status).toBe("gated");
    // The audit is a diagnostic: the stored projection is left exactly as found.
    expect(store.getRun("run-1")?.status).toBe("waiting");
    expect(store.getRun("run-1")?.revision).toBe(99);
    raw.close();
  });

  test("evidence invalidated by a head change replays identically", () => {
    const file = databaseFile("replay-evidence");
    const { raw, store } = openStore(file);
    driveToGate(store, "run-1");
    store.deliverSignal(
      "run-1",
      signal({
        type: "pull_request.head_changed",
        source: "github",
        sourceEventId: HEAD_B,
        headSha: HEAD_B,
        observedAt: at(6_000),
      }),
      at(6_000),
    );
    const audit = store.replayRun("run-1");
    expect(audit.matches).toBe(true);
    expect(audit.replayed.evidence).toEqual(audit.stored.evidence);
    expect(audit.replayed.decisions).toEqual(audit.stored.decisions);
    raw.close();
  });
});

describe("portable backup round trip", () => {
  function backupActions(db: Database, hostId: string, at: string) {
    return createBackupActions({
      db,
      localHostId: hostId,
      daemonVersion: "test-version",
      now: () => at,
      assertLocalWritable: () => undefined,
    });
  }

  test("populated workflow state survives export and clean restore without owing effects", () => {
    const sourceFile = databaseFile("backup-source");
    const source = openStore(sourceFile, { now: () => at(9_000) });
    driveToGate(source.store, "run-1");
    source.store.createWorkflowDraft(
      { workflowId: "intake", executable: authoringExecutable(), actor: AUTHOR },
      at(7_000),
    );
    source.store.mutateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "portable-layout",
        actor: AUTHOR,
        mutations: [{ type: "move_step", stepId: "triage", x: 10, y: 20 }],
      },
      at(8_000),
    );
    source.store.activateWorkflowDraft(
      {
        workflowId: "intake",
        expectedRevision: 0,
        expectedLayoutRevision: 1,
        actor: AUTHOR,
        preflightIssues: [],
      },
      at(9_000),
    );
    // Leave the source outbox in a realistic mid-flight state: one effect leased
    // by a live worker, the rest still pending.
    source.store.claimEffects({ owner: "worker-a", leaseMs: 60_000, limit: 1 });
    const expectedRun = source.store.getRun("run-1");
    const expectedJournal = source.store.listSignals("run-1");
    const expectedDefinitions = source.store.listProcedureDefinitions();
    const expectedWorkstreams = source.store.listWorkstreams();
    const expectedWorkflow = source.store.getWorkflow("intake");
    const expectedDraft = source.store.getWorkflowDraft("intake");
    const expectedVersions = source.store.listWorkflowVersions("intake");
    const expectedVersionSelections = source.store.listWorkflowVersionSelections("intake");
    const expectedMutations = source.store.listWorkflowDraftMutations("intake");
    if (!expectedWorkflow) throw new Error("workflow vanished before backup");
    expect(expectedDefinitions).toHaveLength(1);
    expect(expectedJournal).toHaveLength(4);
    expect(source.store.listEffects({ status: "leased" })).toHaveLength(1);
    expect(source.store.listEffects({ status: "pending" }).length).toBeGreaterThan(0);

    const bundle = backupActions(source.raw, "source-host", at(10_000)).exportBackup();
    expect(bundle.tables.workflow_records).toHaveLength(1);
    expect(JSON.parse(String(bundle.tables.workflow_records[0]?.created_by_json))).toEqual(AUTHOR);
    expect(bundle.tables.workflow_drafts).toHaveLength(1);
    expect(bundle.tables.workflow_versions).toHaveLength(1);
    expect(bundle.tables.workflow_version_selections).toHaveLength(1);
    expect(bundle.tables.workflow_draft_mutations).toHaveLength(1);
    expect(bundle.tables.workflow_procedure_definitions).toHaveLength(1);
    expect(bundle.tables.workflow_workstreams).toHaveLength(1);
    expect(bundle.tables.workflow_procedure_runs).toHaveLength(1);
    expect(bundle.tables.workflow_step_runs).toHaveLength(expectedRun?.steps.length ?? 0);
    expect(bundle.tables.workflow_signals).toHaveLength(4);
    expect(bundle.tables.workflow_evidence).toHaveLength(3);
    expect(bundle.tables.workflow_decisions).toHaveLength(1);
    // The executable outbox is not portable at all.
    expect(Object.keys(bundle.tables)).not.toContain("workflow_effect_outbox");
    source.raw.close();

    // The restore target already holds durable workflow state of its own, so the
    // clean restore has to clear immutable definitions before reinserting.
    const targetFile = databaseFile("backup-target");
    const target = openStore(targetFile);
    target.store.startProcedure(PR_READINESS_PROCEDURE, {
      runId: "pre-existing-run",
      workstreamId: "pre-existing-ws",
      workstreamTitle: "Pre-existing workstream",
      subject: { kind: "pull_request", pullRequestId: "pr-existing" },
      headSha: HEAD_B,
      startedAt: at(500),
    });
    target.store.createWorkflowDraft(
      { workflowId: "pre-existing", executable: authoringExecutable(), actor: AUTHOR },
      at(500),
    );
    target.store.activateWorkflowDraft(
      {
        workflowId: "pre-existing",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      },
      at(600),
    );
    expect(target.store.listEffects()).toHaveLength(1);

    backupActions(target.raw, "target-host", at(20_000)).replacePortableState(bundle);

    const restored = createWorkflowStore({ db: target.raw });
    expect(restored.listProcedureDefinitions()).toEqual(expectedDefinitions);
    expect(restored.listWorkstreams()).toEqual(expectedWorkstreams);
    expect(restored.listWorkflows()).toEqual([expectedWorkflow]);
    expect(restored.getWorkflow("intake")?.createdBy).toEqual(AUTHOR);
    expect(restored.getWorkflowDraft("intake")).toEqual(expectedDraft);
    expect(restored.listWorkflowVersions("intake")).toEqual(expectedVersions);
    expect(restored.listWorkflowVersionSelections("intake")).toEqual(expectedVersionSelections);
    expect(restored.listWorkflowDraftMutations("intake")).toEqual(expectedMutations);
    expect(restored.getWorkflow("pre-existing")).toBeUndefined();
    expect(restored.listRuns().map((run) => run.id)).toEqual(["run-1"]);
    expect(restored.getRun("run-1")).toEqual(expectedRun);
    expect(restored.listSignals("run-1")).toEqual(expectedJournal);
    expect(restored.getRun("run-1")?.decisions[0]?.status).toBe("open");
    expect(restored.getRun("run-1")?.evidence.map((item) => item.kind)).toEqual([
      "tests_passed",
      "review_approved",
      "preview_verified",
    ]);

    // Importing history must never make the importing machine owe work: the
    // outbox is empty, including the target's own pre-restore effect.
    expect(restored.listEffects()).toEqual([]);
    expect(
      target.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_effect_outbox`).get(),
    ).toMatchObject({ n: 0 });
    // The restore marker is gone; the definition table is permanent again.
    expect(
      target.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_restore_markers`).get(),
    ).toMatchObject({ n: 0 });
    expect(() => target.raw.prepare(`DELETE FROM workflow_procedure_definitions`).run()).toThrow(
      /immutable outside a portable restore/u,
    );
    expect(() => target.raw.prepare(`DELETE FROM workflow_versions`).run()).toThrow(
      /immutable outside a portable restore/u,
    );

    // The audit stays strict about the missing outbox rather than excusing it.
    // Every projection field replays exactly, so the ONLY difference is the
    // effects the journal still owes and the restored machine deliberately does
    // not hold. That gap is the honest portable-history boundary for this slice:
    // imported history is inspectable, and nothing about it is runnable until a
    // later increment decides how a restored run resumes.
    const audit = restored.replayRun("run-1");
    expect(audit.matches).toBe(false);
    expect(audit.differences).toEqual(["effects"]);
    expect(audit.storedEffectIds).toEqual([]);
    expect(audit.replayedEffectIds.length).toBeGreaterThan(0);
    expect(audit.replayed.status).toBe(audit.stored.status);
    target.raw.close();
  });

  test("a merge import refuses a definition that collides on identity", () => {
    const edited: ProcedureDefinition = defineProcedure({
      id: PR_READINESS_PROCEDURE.id,
      version: PR_READINESS_PROCEDURE.version,
      title: "Pull request readiness (edited elsewhere)",
      steps: PR_READINESS_PROCEDURE.steps,
    });
    expect(edited.digest).not.toBe(PR_READINESS_PROCEDURE.digest);

    const sourceRaw = new Database(databaseFile("backup-collision-source"));
    initializeTestDatabase(sourceRaw);
    createWorkflowStore({ db: sourceRaw }).registerProcedureDefinition(edited, T0);
    const bundle = backupActions(sourceRaw, "source-host", at(10_000)).exportBackup();
    sourceRaw.close();

    // The target already publishes the same (id, version) with different bytes
    // and has a run replaying against it. A merge import must refuse rather than
    // quietly change the graph under that run.
    const target = openStore(databaseFile("backup-collision-target"));
    startRun(target.store);
    expect(() =>
      backupActions(target.raw, "target-host", at(20_000)).importBackup({
        bundle,
        mode: "merge",
      }),
    ).toThrow(/identity collision/u);
    expect(target.store.listProcedureDefinitions()[0]?.digest).toBe(PR_READINESS_PROCEDURE.digest);
    expect(target.store.replayRun("run-1").matches).toBe(true);
    target.raw.close();
  });
});

describe("backup classification", () => {
  test("durable workflow records are portable and the executable outbox is not", () => {
    for (const table of [
      "workflow_procedure_definitions",
      "workflow_workstreams",
      "workflow_procedure_runs",
      "workflow_step_runs",
      "workflow_signals",
      "workflow_evidence",
      "workflow_decisions",
    ] as const) {
      expect(BACKUP_INCLUDED_DATABASE_TABLES).toContain(table);
      expect(backupIncludedTableNames()).toContain(table);
    }
    expect(BACKUP_EXCLUDED_DATABASE_TABLES).toContain("workflow_effect_outbox");
    expect(BACKUP_EXCLUDED_DATABASE_TABLES).toContain("workflow_agent_executions");
    expect(BACKUP_INCLUDED_DATABASE_TABLES).not.toContain(
      "workflow_effect_outbox" as (typeof BACKUP_INCLUDED_DATABASE_TABLES)[number],
    );
    expect(backupIncludedTableNames()).not.toContain("workflow_effect_outbox");

    const excludedEntry = AGENT_CANVAS_BACKUP_POLICY.excluded.find(
      (entry) => entry.id === "live-runtime",
    );
    expect(excludedEntry?.recordTypes).toContain("workflow_effect_outbox");
    expect(excludedEntry?.recordTypes).toContain("workflow_agent_executions");
    expect(excludedEntry?.recordTypes).toContain("workflow_trigger_receipt_ingress_authority");
    const includedEntry = AGENT_CANVAS_BACKUP_POLICY.included.find(
      (entry) => entry.id === "durable-workflow",
    );
    expect(includedEntry?.dataClass).toBe("durable-user-state");
    expect(includedEntry?.recordTypes).toHaveLength(
      36 +
        WORKFLOW_PRIMITIVE_BACKUP_TABLES.length +
        WORKFLOW_HANDLER_AUTHORING_BACKUP_TABLES.length,
    );
    expect(includedEntry?.recordTypes).toEqual(
      expect.arrayContaining([
        "workflow_records",
        "workflow_drafts",
        "workflow_versions",
        "workflow_execution_profiles",
        "workflow_version_selections",
        "workflow_draft_mutations",
        "workflow_execution_runs",
        "workflow_execution_steps",
        "workflow_execution_attempts",
        "workflow_execution_decisions",
        "workflow_execution_evidence",
        "workflow_execution_artifacts",
        "workflow_evaluation_jobs",
        "workflow_evaluation_comparisons",
        "workflow_extraction_jobs",
        "workflow_extraction_provenance",
        "workflow_execution_recovery_events",
        "workflow_invocation_root_packs",
        "workflow_invocations",
        "workflow_execution_repeats",
        "workflow_execution_repeat_results",
        "workflow_execution_external_waits",
      ]),
    );
  });
});
