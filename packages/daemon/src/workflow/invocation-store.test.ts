import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { appliedMigrationIds, latestMigrationId, MIGRATIONS } from "../db/migrations";
import { migrateWorkflowInvocationPersistence } from "../db/schema-migrations";
import {
  createWorkflowInvocationStore,
  workflowInvocationChildProvenance,
  workflowInvocationChildRunId,
  workflowInvocationReservationId,
  type ReserveWorkflowInvocationInput,
  type WorkflowInvocationReservation,
} from "./invocation-store";

const T0 = "2026-09-09T00:00:00.000Z";
const T1 = "2026-09-09T00:01:00.000Z";
const T2 = "2026-09-09T00:02:00.000Z";

const CHILD_EXECUTABLE: WorkflowExecutableDocument = {
  documentSchemaVersion: 1,
  title: "Child",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  steps: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
};
const CHILD_DIGEST = workflowExecutableDigest(CHILD_EXECUTABLE);
const CHILD_VERSION: WorkflowExecutionVersionSnapshot = {
  workflowId: "child",
  version: 1,
  digest: CHILD_DIGEST,
  sourceDraftRevision: 4,
  executableSnapshot: canonicalWorkflowJson(CHILD_EXECUTABLE),
  executable: CHILD_EXECUTABLE,
};

function insertRun(db: Database, id: string) {
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, resolved_action_executions_json, trigger_provenance_json,
      inputs_json, outputs_json, started_by_json, created_at, updated_at)
     VALUES (?, 'workflow', 1, 'workflow-digest', 'running', '{}', '{}', '{}', NULL,
      '{}', '{}', '{"kind":"system","id":"test"}', ?, ?)`,
  ).run(id, T0, T0);
}

function open() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowInvocationPersistence(db);
  let fence = 0;
  let currentTime = T0;
  const store = createWorkflowInvocationStore({
    db,
    newFence: () => `claim-fence-${++fence}`,
    now: () => currentTime,
  });
  return {
    db,
    store,
    setNow(value: string) {
      currentTime = value;
    },
  };
}

function seedRoot(db: Database, store: ReturnType<typeof createWorkflowInvocationStore>) {
  insertRun(db, "root-run");
  return store.sealRootPacks({
    rootRunId: "root-run",
    closure: { versions: [{ workflowId: "child", version: 1 }], version: 1 },
    resolution: { actions: {}, executions: { child: { profileId: "profile@1" } } },
    createdAt: T0,
  });
}

function reservationInput(
  overrides: Partial<ReserveWorkflowInvocationInput> = {},
): ReserveWorkflowInvocationInput {
  return {
    rootRunId: "root-run",
    parentRunId: "root-run",
    parentStepId: "invoke-child",
    invocationIndex: 0,
    target: { workflowId: "child", version: 1, digest: CHILD_DIGEST },
    inputs: { draft: "hello", mode: "strict" },
    versionSnapshot: CHILD_VERSION,
    resolution: { resolvedExecutions: {}, resolvedActions: {} },
    createdAt: T0,
    ...overrides,
  };
}

function insertChild(
  db: Database,
  reservation: WorkflowInvocationReservation,
  overrides: {
    workflowId?: string;
    inputs?: unknown;
    provenance?: unknown;
    status?: string;
    outputs?: unknown;
    completedAt?: string;
  } = {},
) {
  const resolution = JSON.parse(reservation.childResolutionJson) as {
    resolvedExecutions: unknown;
    resolvedActions: unknown;
  };
  const status = overrides.status ?? "running";
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, resolved_action_executions_json, trigger_provenance_json,
      inputs_json, outputs_json, started_by_json, created_at, updated_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"kind":"system","id":"test"}', ?, ?, ?)`,
  ).run(
    workflowInvocationChildRunId(reservation.id),
    overrides.workflowId ?? reservation.target.workflowId,
    reservation.target.version,
    reservation.target.digest,
    status,
    reservation.childVersionJson,
    canonicalWorkflowJson(resolution.resolvedExecutions),
    canonicalWorkflowJson(resolution.resolvedActions),
    canonicalWorkflowJson(overrides.provenance ?? workflowInvocationChildProvenance(reservation)),
    canonicalWorkflowJson(overrides.inputs ?? JSON.parse(reservation.inputJson)),
    canonicalWorkflowJson(overrides.outputs ?? {}),
    T0,
    overrides.completedAt ?? T0,
    overrides.completedAt ?? null,
  );
}

describe("workflow invocation persistence", () => {
  test("registers 0057 before the later workflow migrations and remains idempotent", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const applied = appliedMigrationIds(db);
    expect(applied.has("0057-workflow-invocation-persistence")).toBe(true);
    expect(applied.has("0058-workflow-recovery")).toBe(true);
    expect(applied.has("0059-workflow-control-runtime")).toBe(true);
    expect(applied.has("0060-workflow-branch-join-selection")).toBe(true);
    expect(applied.has("0061-session-approval-lifecycle")).toBe(true);
    expect(latestMigrationId()).toBe(MIGRATIONS.at(-1)!.id);
    migrateWorkflowInvocationPersistence(db);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_invocations'",
        )
        .get(),
    ).toEqual({ name: "workflow_invocations" });
    db.close();
  });

  test("participates in a real SQLite outer transaction and rolls back with the root run", () => {
    const { db, store } = open();
    db.exec("BEGIN IMMEDIATE");
    insertRun(db, "root-run");
    store.sealRootPacks({
      rootRunId: "root-run",
      closure: { version: 1 },
      resolution: { executions: {} },
      createdAt: T0,
    });
    const reserved = store.reserve(reservationInput());
    db.exec("ROLLBACK");

    expect(store.getRootPacks("root-run")).toBeUndefined();
    expect(store.get(reserved.reservation.id)).toBeUndefined();
    expect(db.prepare("SELECT id FROM workflow_execution_runs WHERE id = 'root-run'").get()).toBe(
      null,
    );
    db.close();
  });

  test("seals and validates exact immutable root packs fail closed", () => {
    const { db, store } = open();
    insertRun(db, "root-run");
    const first = store.sealRootPacks({
      rootRunId: "root-run",
      closure: { b: 2, a: 1 },
      resolution: { z: [], a: { profile: "pinned" } },
      createdAt: T0,
    });
    const duplicate = store.sealRootPacks({
      rootRunId: "root-run",
      closure: { a: 1, b: 2 },
      resolution: { a: { profile: "pinned" }, z: [] },
      createdAt: T1,
    });
    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(first.packs.closureJson).toBe('{"a":1,"b":2}');
    expect(() =>
      db
        .prepare(
          "UPDATE workflow_invocation_root_packs SET closure_json = '{}' WHERE root_run_id = 'root-run'",
        )
        .run(),
    ).toThrow(/immutable/u);

    insertRun(db, "corrupt-root");
    db.prepare(
      `INSERT INTO workflow_invocation_root_packs
       (root_run_id, closure_digest, closure_json, resolution_digest, resolution_json, created_at)
       VALUES ('corrupt-root', 'sha256:wrong', '{ "not": "canonical" }', 'sha256:wrong', '{}', ?)`,
    ).run(T0);
    expect(() => store.getRootPacks("corrupt-root")).toThrow(/canonical|digest/u);
    expect(() =>
      store.reserve(reservationInput({ rootRunId: "corrupt-root", parentRunId: "corrupt-root" })),
    ).toThrow(/canonical|digest/u);
    db.close();
  });

  test("uses deterministic reservation ids and seals child version, resolution, and inputs", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const first = store.reserve(reservationInput());
    const duplicate = store.reserve(
      reservationInput({ inputs: { mode: "strict", draft: "hello" }, createdAt: T1 }),
    );

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(first.reservation.id).toBe(
      workflowInvocationReservationId({
        rootRunId: "root-run",
        parentRunId: "root-run",
        parentStepId: "invoke-child",
        invocationIndex: 0,
      }),
    );
    expect(first.reservation.childVersionJson).toBe(canonicalWorkflowJson(CHILD_VERSION));
    expect(first.reservation.childResolutionJson).toBe(
      canonicalWorkflowJson({ resolvedExecutions: {}, resolvedActions: {} }),
    );
    expect(() => store.reserve(reservationInput({ inputs: { draft: "different" } }))).toThrow(
      /different exact bytes/u,
    );
    const wrongExecutable = { ...CHILD_EXECUTABLE, title: "Changed" };
    expect(() =>
      store.reserve(
        reservationInput({
          versionSnapshot: { ...CHILD_VERSION, executable: wrongExecutable },
        }),
      ),
    ).toThrow(/exact canonical executable bytes/u);
    db.close();
  });

  test("enforces the root child-run budget in the reservation insert", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const first = store.reserve(reservationInput({ maxTotalChildRuns: 1 }));
    expect(first.created).toBe(true);
    expect(store.reserve(reservationInput({ maxTotalChildRuns: 1 })).created).toBe(false);
    expect(() =>
      store.reserve(
        reservationInput({
          parentStepId: "second-invoke",
          maxTotalChildRuns: 1,
        }),
      ),
    ).toThrow(/reached its 1 child-run limit/u);
    expect(store.list("root-run")).toHaveLength(1);
    db.close();
  });

  test("uses a trusted clock and a full SQL lease fence when attaching", () => {
    const { db, store, setNow } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    const first = store.claim({
      id: reservation.id,
      leaseOwner: "worker-a",
      claimedAt: T0,
      leaseExpiresAt: T1,
    });
    expect(first.claimed).toBe(true);
    if (!first.claimed) throw new Error("fixture");
    setNow(T1);
    const reclaimed = store.claim({
      id: reservation.id,
      leaseOwner: "worker-b",
      claimedAt: T1,
      leaseExpiresAt: T2,
    });
    expect(reclaimed.claimed).toBe(true);
    if (!reclaimed.claimed) throw new Error("fixture");
    expect(() =>
      store.attachClaimedChild({
        id: reservation.id,
        claimFence: reclaimed.reservation.claimFence!,
        claimGeneration: reclaimed.reservation.claimGeneration,
        leaseOwner: "worker-b",
        attachedAt: T1,
      }),
    ).toThrow(/has not been persisted/u);
    const candidate = {
      runId: workflowInvocationChildRunId(reservation.id),
      versionSnapshot: CHILD_VERSION,
      resolvedExecutions: {},
      resolvedActions: {},
      inputs: { draft: "hello", mode: "strict" },
      startedBy: { kind: "system" as const, id: "workflow-invocation" },
      triggerProvenance: workflowInvocationChildProvenance(reservation),
    };
    expect(
      store.assertClaimedChildStart({
        id: reservation.id,
        claimFence: reclaimed.reservation.claimFence!,
        claimGeneration: reclaimed.reservation.claimGeneration,
        leaseOwner: "worker-b",
        candidate,
      }),
    ).toMatchObject({ id: reservation.id, status: "claimed" });
    expect(() =>
      store.assertClaimedChildStart({
        id: reservation.id,
        claimFence: reclaimed.reservation.claimFence!,
        claimGeneration: reclaimed.reservation.claimGeneration,
        leaseOwner: "worker-b",
        candidate: { ...candidate, inputs: { draft: "drifted" } },
      }),
    ).toThrow(/does not exactly match/u);
    insertChild(db, reservation);
    expect(() =>
      store.attachClaimedChild({
        id: reservation.id,
        claimFence: first.reservation.claimFence!,
        claimGeneration: first.reservation.claimGeneration,
        leaseOwner: "worker-a",
        attachedAt: T0,
      }),
    ).toThrow(/stale/u);
    expect(
      store.attachClaimedChild({
        id: reservation.id,
        claimFence: reclaimed.reservation.claimFence!,
        claimGeneration: reclaimed.reservation.claimGeneration,
        leaseOwner: "worker-b",
        attachedAt: T1,
      }),
    ).toMatchObject({ adopted: true, reservation: { status: "child_attached" } });
    db.close();
  });

  test("rejects a prospective attach after trusted lease expiry even with a backdated event", () => {
    const { db, store, setNow } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    const claimed = store.claim({
      id: reservation.id,
      leaseOwner: "worker",
      claimedAt: T0,
      leaseExpiresAt: T1,
    });
    if (!claimed.claimed) throw new Error("fixture");
    insertChild(db, reservation);
    setNow(T2);
    expect(() =>
      store.attachClaimedChild({
        id: reservation.id,
        claimFence: claimed.reservation.claimFence!,
        claimGeneration: claimed.reservation.claimGeneration,
        leaseOwner: "worker",
        attachedAt: T0,
      }),
    ).toThrow(/stale/u);
    db.close();
  });

  test("restart adoption discovers and verifies the actual deterministic child row", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    store.claim({ id: reservation.id, leaseOwner: "worker", claimedAt: T0, leaseExpiresAt: T1 });
    expect(store.adoptExistingChild({ id: reservation.id, adoptedAt: T0 })).toMatchObject({
      adopted: false,
      reason: "missing",
    });

    insertChild(db, reservation, { workflowId: "unrelated" });
    expect(() => store.adoptExistingChild({ id: reservation.id, adoptedAt: T0 })).toThrow(
      /does not exactly match/u,
    );
    db.prepare("DELETE FROM workflow_execution_runs WHERE id = ?").run(
      workflowInvocationChildRunId(reservation.id),
    );
    insertChild(db, reservation);
    expect(store.adoptExistingChild({ id: reservation.id, adoptedAt: T0 })).toMatchObject({
      adopted: true,
      reservation: { childRunId: workflowInvocationChildRunId(reservation.id) },
    });
    expect(store.adoptExistingChild({ id: reservation.id, adoptedAt: T1 })).toMatchObject({
      adopted: false,
      reason: "duplicate",
    });
    db.close();
  });

  test("reconciles only the actual stored terminal child outcome", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    store.claim({ id: reservation.id, leaseOwner: "worker", claimedAt: T0, leaseExpiresAt: T1 });
    insertChild(db, reservation);
    store.adoptExistingChild({ id: reservation.id, adoptedAt: T0 });
    expect(
      store.reconcileStoredChildOutcome({ id: reservation.id, reconciledAt: T0 }),
    ).toMatchObject({ applied: false, reason: "pending" });
    db.prepare(
      `UPDATE workflow_execution_runs
       SET status = 'succeeded', outputs_json = '{"answer":42}', completed_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(T1, T1, workflowInvocationChildRunId(reservation.id));
    expect(
      store.reconcileStoredChildOutcome({ id: reservation.id, reconciledAt: T2 }),
    ).toMatchObject({
      applied: true,
      reservation: {
        status: "succeeded",
        resultJson: '{"outputs":{"answer":42},"status":"succeeded"}',
      },
    });
    expect(
      store.reconcileStoredChildOutcome({ id: reservation.id, reconciledAt: T2 }),
    ).toMatchObject({
      applied: false,
      reason: "duplicate",
    });
    db.close();
  });

  test("fails closed on corrupt persisted reservations before claiming", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    db.exec("DROP TRIGGER workflow_invocation_identity_immutable");
    db.exec("DROP TRIGGER workflow_invocation_lifecycle_guard");
    db.prepare("UPDATE workflow_invocations SET input_json = '{not-json' WHERE id = ?").run(
      reservation.id,
    );
    expect(() => store.get(reservation.id)).toThrow(/not valid JSON/u);
    expect(() =>
      store.claim({
        id: reservation.id,
        leaseOwner: "worker",
        claimedAt: T0,
        leaseExpiresAt: T1,
      }),
    ).toThrow(/not valid JSON/u);
    db.close();
  });

  test("fails closed on cancelled rows with impossible claim lineage", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    expect(() =>
      db
        .prepare(
          `UPDATE workflow_invocations
           SET status = 'cancelled', claim_fence = 'never-claimed', cancellation_reason = 'corrupt',
               completed_at = ?, cancelled_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(T1, T1, T1, reservation.id),
    ).toThrow();
    db.exec("DROP TRIGGER workflow_invocation_lifecycle_guard");
    db.exec("PRAGMA ignore_check_constraints = ON");

    db.prepare(
      `UPDATE workflow_invocations
       SET status = 'cancelled', claim_fence = 'never-claimed', cancellation_reason = 'corrupt',
           completed_at = ?, cancelled_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(T1, T1, T1, reservation.id);
    expect(() => store.get(reservation.id)).toThrow(/invalid cancelled lifecycle/u);

    db.prepare(
      `UPDATE workflow_invocations
       SET claim_generation = 1, claim_fence = NULL
       WHERE id = ?`,
    ).run(reservation.id);
    expect(() => store.get(reservation.id)).toThrow(/invalid cancelled lifecycle/u);
    db.close();
  });

  test("freezes the attached child identity through terminalization", () => {
    const { db, store } = open();
    seedRoot(db, store);
    const reservation = store.reserve(reservationInput()).reservation;
    store.claim({ id: reservation.id, leaseOwner: "worker", claimedAt: T0, leaseExpiresAt: T1 });
    insertChild(db, reservation);
    store.adoptExistingChild({ id: reservation.id, adoptedAt: T0 });
    insertRun(db, "replacement-child");
    expect(() =>
      db
        .prepare(
          `UPDATE workflow_invocations
           SET status = 'succeeded', child_run_id = 'replacement-child',
               result_digest = 'sha256:x', result_json = '{}', completed_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(T1, T1, reservation.id),
    ).toThrow(/immutable|lifecycle/u);
    expect(store.get(reservation.id)?.childRunId).toBe(
      workflowInvocationChildRunId(reservation.id),
    );
    db.close();
  });
});
