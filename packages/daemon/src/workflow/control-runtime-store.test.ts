import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  workflowCanonicalDigest,
  type WorkflowExternalEventIngressAuthority,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import { migrateWorkflowControlRuntime } from "../db/workflow-control-runtime-migration";
import {
  createWorkflowControlRuntimeStore,
  type FoldWorkflowRepeatResult,
  type OpenWorkflowExternalWaitInput,
  type OpenWorkflowRepeatInput,
  type WorkflowInvocationReservationPort,
} from "./control-runtime-store";

const T0 = "2026-09-09T00:00:00.000Z";
const T1 = "2026-09-09T00:00:01.000Z";
const AUTHORITY: WorkflowExternalEventIngressAuthority = {
  definitionId: "github",
  definitionVersion: 3,
  bindingDigest: "sha256:binding-1",
};
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function harness() {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-runtime-"));
  temporaryDirectories.push(directory);
  const db = new Database(join(directory, "daemon.sqlite"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE workflow_restore_markers (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_execution_runs (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_invocations (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_trigger_receipts (
      id TEXT PRIMARY KEY,
      event_capability_id TEXT NOT NULL,
      event_contract_version INTEGER NOT NULL,
      integration_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      fact_digest TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    );
    INSERT INTO workflow_execution_runs (id) VALUES ('root-run'), ('parent-run');
  `);
  migrateWorkflowControlRuntime(db);
  const store = createWorkflowControlRuntimeStore({ db });
  const transaction = <T>(operation: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return { db, store, transaction };
}

function repeatInput(overrides: Partial<OpenWorkflowRepeatInput> = {}): OpenWorkflowRepeatInput {
  return {
    rootRunId: "root-run",
    runId: "parent-run",
    stepId: "repeat",
    rootClosureDigest: "sha256:closure",
    rootResolutionDigest: "sha256:resolution",
    target: { workflowId: "child", version: 2, digest: "sha256:child" },
    stepInputs: { draft: "first" },
    inputBindings: [
      {
        workflowInputId: "draft",
        initial: { kind: "step_input", inputId: "draft" },
        subsequent: { kind: "previous_child_output", outputId: "nextDraft" },
      },
    ],
    outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
    until: { outputId: "status", value: "done" },
    maxIterations: 2,
    timeoutMs: 60_000,
    onExhausted: "fail",
    onTimeout: "fail",
    rootCreatedAt: T0,
    rootMaxDurationMs: 120_000,
    openedAt: T1,
    ...overrides,
  };
}

function invocationPort(db: Database) {
  const reservations: Array<{ iteration: number; inputs: Readonly<Record<string, unknown>> }> = [];
  const results = new Map<
    string,
    Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }>
  >();
  const port: WorkflowInvocationReservationPort = {
    reserve(input) {
      const id = `invocation-${input.invocationIndex}`;
      db.prepare("INSERT INTO workflow_invocations (id) VALUES (?)").run(id);
      reservations.push({ iteration: input.invocationIndex, inputs: input.inputs });
      return { id };
    },
    readKnownResult(invocationId) {
      return results.get(invocationId);
    },
  };
  return { port, reservations, results };
}

function receipt(
  id: string,
  overrides: Partial<WorkflowTriggerReceipt> = {},
): WorkflowTriggerReceipt {
  return {
    id,
    contract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    factId: `fact-${id}`,
    factDigest: `sha256:${id.padEnd(64, "0").slice(0, 64)}`,
    fields: {
      action: "merged",
      subject: { id: 7 },
      repositoryId: "repo-1",
      headSha: "abc123",
    },
    actor: { kind: "system", id: "github-adapter" },
    observedAt: "2026-09-09T00:00:10.000Z",
    acceptedAt: "2026-09-09T00:00:11.000Z",
    ...overrides,
  };
}

function insertReceipt(db: Database, receipt: WorkflowTriggerReceipt) {
  db.prepare(
    `INSERT INTO workflow_trigger_receipts
     (id, event_capability_id, event_contract_version, integration_id, fact_id,
      fact_digest, fields_json, actor_json, observed_at, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    receipt.id,
    receipt.contract.capabilityId,
    receipt.contract.version,
    receipt.integrationId,
    receipt.factId,
    receipt.factDigest,
    JSON.stringify(receipt.fields),
    JSON.stringify(receipt.actor),
    receipt.observedAt,
    receipt.acceptedAt,
  );
}

function waitInput(
  overrides: Partial<OpenWorkflowExternalWaitInput> = {},
): OpenWorkflowExternalWaitInput {
  return {
    rootRunId: "root-run",
    runId: "parent-run",
    stepId: "wait",
    eventContract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    ingressAuthority: AUTHORITY,
    predicates: [{ fieldId: "action", operator: "equals", value: "merged" }],
    correlation: { kind: "subject", value: { id: 7 }, subjectFieldId: "subject" },
    applicability: {
      kind: "context_revision",
      contextId: "local-context",
      eventContextId: "repo-1",
      eventContextFieldId: "repositoryId",
      revisionId: "abc123",
      eventRevisionFieldId: "headSha",
      revisionNamespace: "git_commit_sha",
    },
    outputBindings: [{ fieldId: "headSha", stepOutputId: "mergedHead" }],
    timeoutMs: 60_000,
    onTimeout: "fail",
    notBeforeAt: T0,
    rootCreatedAt: T0,
    rootMaxDurationMs: 120_000,
    openedAt: T1,
    ...overrides,
  };
}

describe("transaction-neutral workflow control runtime store", () => {
  test("requires an outer transaction and repeats through exact one-based reservations", () => {
    const { db, store, transaction } = harness();
    const invocations = invocationPort(db);
    expect(() => store.openRepeat(repeatInput())).toThrow(/outer transaction/u);

    const opened = transaction(() => store.openRepeat(repeatInput())).repeat;
    const first = transaction(() =>
      store.reserveNextIteration({ id: opened.id, reservedAt: T1, invocations: invocations.port }),
    );
    expect(first).toMatchObject({ created: true, invocationId: "invocation-1" });
    expect(invocations.reservations).toEqual([{ iteration: 1, inputs: { draft: "first" } }]);

    const firstResult = {
      status: "succeeded" as const,
      childRunId: "child-1",
      resultDigest: "sha256:result-1",
      outputs: { status: "again", nextDraft: "second" },
      completedAt: "2026-09-09T00:00:20.000Z",
    };
    invocations.results.set("invocation-1", firstResult);
    expect(() =>
      transaction(() =>
        store.foldIterationResult({
          id: opened.id,
          invocationId: "invocation-1",
          result: { ...firstResult, resultDigest: "sha256:forged" },
          invocations: invocations.port,
        }),
      ),
    ).toThrow(/does not match its durable invocation record/u);
    expect(
      transaction(() =>
        store.foldIterationResult({
          id: opened.id,
          invocationId: "invocation-1",
          result: firstResult,
          invocations: invocations.port,
        }),
      ),
    ).toMatchObject({ disposition: "continue", applied: true });

    transaction(() =>
      store.reserveNextIteration({
        id: opened.id,
        reservedAt: "2026-09-09T00:00:21.000Z",
        invocations: invocations.port,
      }),
    );
    expect(invocations.reservations[1]).toEqual({ iteration: 2, inputs: { draft: "second" } });
    const secondResult = {
      status: "succeeded" as const,
      childRunId: "child-2",
      resultDigest: "sha256:result-2",
      outputs: { status: "done", nextDraft: "unused" },
      completedAt: "2026-09-09T00:00:30.000Z",
    };
    invocations.results.set("invocation-2", secondResult);
    const completed = transaction(() =>
      store.foldIterationResult({
        id: opened.id,
        invocationId: "invocation-2",
        result: secondResult,
        invocations: invocations.port,
      }),
    );
    expect(completed).toMatchObject({
      disposition: "succeed",
      applied: true,
      repeat: { status: "succeeded", startedIterations: 2, completedIterations: 2 },
    });
    expect(store.listRepeatResults(opened.id)).toEqual([
      expect.objectContaining({
        iteration: 1,
        invocationId: "invocation-1",
        childRunId: "child-1",
        predicateValueJson: '"again"',
        predicateValueDigest: workflowCanonicalDigest("again"),
        predicateMatched: false,
        outcome: "continue",
      }),
      expect.objectContaining({
        iteration: 2,
        invocationId: "invocation-2",
        childRunId: "child-2",
        predicateMatched: true,
        outcome: "matched",
      }),
    ]);
    expect(
      transaction(() =>
        store.foldIterationResult({
          id: opened.id,
          invocationId: "invocation-2",
          result: secondResult,
          invocations: invocations.port,
        }),
      ).applied,
    ).toBe(false);
  });

  test("does not advance an unknown child and treats independent child cancellation as failure", () => {
    const { db, store, transaction } = harness();
    const invocations = invocationPort(db);
    const first = transaction(() => store.openRepeat(repeatInput())).repeat;
    transaction(() =>
      store.reserveNextIteration({ id: first.id, reservedAt: T1, invocations: invocations.port }),
    );
    const unknown = transaction(() =>
      store.foldIterationResult({
        id: first.id,
        invocationId: "invocation-1",
        invocations: invocations.port,
        result: {
          status: "needs_attention",
          reason: "Provider outcome is unknown.",
          observedAt: "2026-09-09T00:00:10.000Z",
        },
      }),
    );
    expect(unknown).toMatchObject({
      disposition: "needs_attention",
      repeat: { status: "needs_attention", startedIterations: 1, completedIterations: 0 },
    });
    expect(
      transaction(() =>
        store.reserveNextIteration({
          id: first.id,
          reservedAt: "2026-09-09T00:00:11.000Z",
          invocations: invocations.port,
        }),
      ),
    ).toMatchObject({ created: false, invocationId: "invocation-1" });

    const known = {
      status: "cancelled" as const,
      childRunId: "child-1",
      resultDigest: "sha256:cancelled",
      outputs: {},
      completedAt: "2026-09-09T00:00:12.000Z",
    };
    invocations.results.set("invocation-1", known);
    const folded = transaction(() =>
      store.foldIterationResult({
        id: first.id,
        invocationId: "invocation-1",
        result: known,
        invocations: invocations.port,
      }),
    );
    expect(folded).toMatchObject({
      disposition: "fail",
      repeat: { status: "failed", terminalReason: "child_cancelled", completedIterations: 1 },
    });
    expect(store.listRepeatResults(first.id)[0]).toMatchObject({
      outcome: "child_cancelled",
      childRunId: "child-1",
    });
  });

  test("stores one effective deadline and returns exact active-child cancellation targets", () => {
    const { db, store, transaction } = harness();
    const invocations = invocationPort(db);
    const repeat = transaction(() =>
      store.openRepeat(
        repeatInput({ timeoutMs: 10_000, rootMaxDurationMs: 3_000, onTimeout: "fail" }),
      ),
    ).repeat;
    expect(repeat.deadlineAt).toBe("2026-09-09T00:00:03.000Z");
    transaction(() =>
      store.reserveNextIteration({ id: repeat.id, reservedAt: T1, invocations: invocations.port }),
    );
    expect(() =>
      transaction(() => store.expireRepeat({ id: repeat.id, at: "09 Sep 2026 00:00:03 GMT" })),
    ).toThrow(/canonical ISO timestamp/u);
    expect(store.getRepeat(repeat.id)).toMatchObject({ status: "running" });
    const expired = transaction(() =>
      store.expireRepeat({ id: repeat.id, at: "2026-09-09T00:00:03.000Z" }),
    );
    expect(expired).toMatchObject({
      applied: true,
      disposition: "fail",
      childCancellationId: "invocation-1",
      repeat: { status: "timed_out", terminalReason: "control_timeout" },
    });
  });

  test("rejects a non-JSON repeat predicate before persistence", () => {
    const { store, transaction } = harness();
    expect(() =>
      transaction(() =>
        store.openRepeat(repeatInput({ until: { outputId: "status", value: Number.NaN } })),
      ),
    ).toThrow(/finite, acyclic JSON/u);
    expect(() =>
      transaction(() => store.openRepeat(repeatInput({ stepInputs: { draft: Number.NaN } }))),
    ).toThrow(/finite, acyclic JSON/u);
  });

  test("rejects JSON aliases across complete invocation-result corroboration", () => {
    const aliases: Array<{
      durable: Readonly<Record<string, unknown>>;
      supplied: Readonly<Record<string, unknown>>;
    }> = [
      { durable: { status: null }, supplied: { status: Number.NaN } },
      { durable: { status: "done" }, supplied: { status: "done", omitted: undefined } },
      { durable: { status: "done", items: [null] }, supplied: { status: "done", items: Array(1) } },
    ];
    for (const [index, alias] of aliases.entries()) {
      const { db, store, transaction } = harness();
      const invocations = invocationPort(db);
      const repeat = transaction(() =>
        store.openRepeat(repeatInput({ stepId: `strict-result-${index}` })),
      ).repeat;
      transaction(() =>
        store.reserveNextIteration({
          id: repeat.id,
          reservedAt: T1,
          invocations: invocations.port,
        }),
      );
      const durable = {
        status: "succeeded" as const,
        childRunId: `child-${index}`,
        resultDigest: `sha256:result-${index}`,
        outputs: alias.durable,
        completedAt: "2026-09-09T00:00:20.000Z",
      };
      invocations.results.set("invocation-1", durable);
      expect(() =>
        transaction(() =>
          store.foldIterationResult({
            id: repeat.id,
            invocationId: "invocation-1",
            result: { ...durable, outputs: alias.supplied },
            invocations: invocations.port,
          }),
        ),
      ).toThrow(/finite, acyclic JSON/u);
      expect(store.getRepeat(repeat.id)).toMatchObject({
        status: "running",
        completedIterations: 0,
      });
    }

    const { db, store, transaction } = harness();
    const invocations = invocationPort(db);
    const repeat = transaction(() =>
      store.openRepeat(repeatInput({ stepId: "invalid-durable-result" })),
    ).repeat;
    transaction(() =>
      store.reserveNextIteration({ id: repeat.id, reservedAt: T1, invocations: invocations.port }),
    );
    const invalidDurable = {
      status: "succeeded" as const,
      childRunId: "child-invalid",
      resultDigest: "sha256:invalid",
      outputs: { status: Number.NaN },
      completedAt: "2026-09-09T00:00:20.000Z",
    };
    invocations.results.set("invocation-1", invalidDurable);
    expect(() =>
      transaction(() =>
        store.foldIterationResult({
          id: repeat.id,
          invocationId: "invocation-1",
          result: { ...invalidDurable, outputs: { status: null } },
          invocations: invocations.port,
        }),
      ),
    ).toThrow(/durable invocation.*finite, acyclic JSON/u);
  });

  test("enforces and revalidates immutable repeat decision proof", () => {
    const { db, store, transaction } = harness();
    const invocations = invocationPort(db);
    const repeat = transaction(() => store.openRepeat(repeatInput())).repeat;
    transaction(() =>
      store.reserveNextIteration({ id: repeat.id, reservedAt: T1, invocations: invocations.port }),
    );
    const predicateJson = '"done"';
    const predicateDigest = workflowCanonicalDigest("done");
    const insertDecision = (
      outcome: "continue" | "matched",
      matched: number,
      mapped: string | null,
    ) =>
      db
        .prepare(
          `INSERT INTO workflow_execution_repeat_results
         (repeat_id, iteration, invocation_id, child_run_id, child_result_digest,
          predicate_value_json, predicate_value_digest, predicate_matched,
          mapped_output_digest, outcome, completed_at)
         VALUES (?, 1, 'invocation-1', 'child-malformed', 'sha256:result', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          repeat.id,
          predicateJson,
          predicateDigest,
          matched,
          mapped,
          outcome,
          "2026-09-09T00:00:20.000Z",
        );
    for (const malformed of [
      { outcome: "matched" as const, matched: 0, mapped: "sha256:mapped" },
      { outcome: "continue" as const, matched: 1, mapped: "sha256:mapped" },
      { outcome: "continue" as const, matched: 0, mapped: null },
    ]) {
      expect(() =>
        transaction(() => insertDecision(malformed.outcome, malformed.matched, malformed.mapped)),
      ).toThrow(/CHECK constraint failed/u);
    }

    db.exec("PRAGMA ignore_check_constraints = ON");
    transaction(() => insertDecision("matched", 0, "sha256:mapped"));
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(() => store.listRepeatResults(repeat.id)).toThrow(/decision fields are inconsistent/u);
  });

  test("matches the earliest eligible receipt accepted before open with typed correlation", () => {
    const { db, store, transaction } = harness();
    const legacy = receipt("legacy", {
      observedAt: "2026-09-09T00:00:02.000Z",
      acceptedAt: "2026-09-09T00:00:03.000Z",
    });
    const laterObserved = receipt("later", {
      observedAt: "2026-09-09T00:00:08.000Z",
      acceptedAt: "2026-09-09T00:00:09.000Z",
    });
    const futureAccepted = receipt("future", {
      observedAt: "2026-09-09T00:00:04.000Z",
      acceptedAt: "2026-09-09T00:00:21.000Z",
    });
    const earliestObserved = receipt("earliest", {
      observedAt: "2026-09-09T00:00:05.000Z",
      acceptedAt: "2026-09-09T00:00:10.000Z",
    });
    for (const item of [legacy, laterObserved, futureAccepted, earliestObserved]) {
      insertReceipt(db, item);
    }
    transaction(() => {
      expect(() =>
        store.recordReceiptIngressAuthority({
          receipt: legacy,
        }),
      ).toThrow(/legacy receipt/u);
      store.recordReceiptIngressAuthority({
        receipt: { ...laterObserved, ingressAuthority: AUTHORITY },
      });
      store.recordReceiptIngressAuthority({
        receipt: { ...earliestObserved, ingressAuthority: AUTHORITY },
      });
      store.recordReceiptIngressAuthority({
        receipt: { ...futureAccepted, ingressAuthority: AUTHORITY },
      });
      expect(
        store.recordReceiptIngressAuthority({
          receipt: { ...earliestObserved, ingressAuthority: AUTHORITY },
        }),
      ).toMatchObject({ created: false, authority: AUTHORITY });
      expect(() =>
        store.recordReceiptIngressAuthority({
          receipt: {
            ...earliestObserved,
            acceptedAt: "2026-09-09T00:00:10.001Z",
            ingressAuthority: AUTHORITY,
          },
        }),
      ).toThrow(/durable receipt bytes/u);
    });
    const matched = transaction(() =>
      store.openExternalWaitAndScan({
        wait: waitInput({ openedAt: "2026-09-09T00:00:20.000Z" }),
        receipts: [legacy, laterObserved, futureAccepted, earliestObserved],
      }),
    );
    expect(matched).toMatchObject({
      created: true,
      matched: true,
      wait: {
        status: "matched",
        matchedReceiptId: "earliest",
        matchedObservedAt: earliestObserved.observedAt,
        matchedAcceptedAt: earliestObserved.acceptedAt,
        output: { mergedHead: "abc123" },
      },
    });
  });

  test("refuses legacy, wrong-authority, boundary, typed-alias, and late receipts", () => {
    const { db, store, transaction } = harness();
    const candidates = [
      receipt("legacy"),
      receipt("wrong-authority"),
      receipt("at-boundary", { observedAt: T0 }),
      receipt("typed-alias", {
        fields: {
          action: "merged",
          subject: { id: "7" },
          repositoryId: "repo-1",
          headSha: "abc123",
        },
      }),
      receipt("accepted-late", { acceptedAt: "2026-09-09T00:01:02.000Z" }),
    ];
    for (const item of candidates) insertReceipt(db, item);
    transaction(() => {
      for (const item of candidates.filter((candidate) => candidate.id !== "legacy")) {
        store.recordReceiptIngressAuthority({
          receipt: {
            ...item,
            ingressAuthority:
              item.id === "wrong-authority"
                ? { ...AUTHORITY, bindingDigest: "sha256:wrong" }
                : AUTHORITY,
          },
        });
      }
    });
    const opened = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput(), receipts: candidates }),
    );
    expect(opened).toMatchObject({ matched: false, wait: { status: "open" } });
  });

  test("matches only complete durable receipt bytes, never caller-forged time or fields", () => {
    const { db, store, transaction } = harness();
    const durable = receipt("durable");
    insertReceipt(db, durable);
    transaction(() =>
      store.recordReceiptIngressAuthority({
        receipt: { ...durable, ingressAuthority: AUTHORITY },
      }),
    );
    const wait = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput(), receipts: [] }),
    ).wait;
    expect(() =>
      transaction(() =>
        store.matchReceiptAgainstOpenWaits({
          ...durable,
          acceptedAt: "2026-09-09T00:00:02.000Z",
        }),
      ),
    ).toThrow(/complete durable receipt bytes/u);
    expect(() =>
      transaction(() =>
        store.matchReceiptAgainstOpenWaits({
          ...durable,
          fields: { ...durable.fields, headSha: "forged" },
        }),
      ),
    ).toThrow(/complete durable receipt bytes/u);
    expect(store.getWait(wait.id)).toMatchObject({ status: "open" });
  });

  test("refuses sidecar authority whose recorded time differs from the durable receipt", () => {
    const { db, store, transaction } = harness();
    const durable = receipt("bad-authority-time");
    insertReceipt(db, durable);
    transaction(() =>
      db
        .prepare(
          `INSERT INTO workflow_trigger_receipt_ingress_authority
         (receipt_id, definition_id, definition_version, binding_digest, recorded_at)
         VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          durable.id,
          AUTHORITY.definitionId,
          AUTHORITY.definitionVersion,
          AUTHORITY.bindingDigest,
          "2026-09-09T00:00:10.000Z",
        ),
    );
    const wait = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput(), receipts: [] }),
    ).wait;
    expect(() => transaction(() => store.matchReceiptAgainstOpenWaits(durable))).toThrow(
      /authority time differs/u,
    );
    expect(store.getWait(wait.id)).toMatchObject({ status: "open" });
  });

  test("one durable receipt may satisfy independent waits but never a cancelled wait", () => {
    const { db, store, transaction } = harness();
    const item = receipt("shared");
    insertReceipt(db, item);
    transaction(() =>
      store.recordReceiptIngressAuthority({
        receipt: { ...item, ingressAuthority: AUTHORITY },
      }),
    );
    const first = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput({ stepId: "wait-a" }), receipts: [] }),
    ).wait;
    const second = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput({ stepId: "wait-b" }), receipts: [] }),
    ).wait;
    const cancelled = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput({ stepId: "wait-c" }), receipts: [] }),
    ).wait;
    transaction(() =>
      store.cancelExternalWait({
        id: cancelled.id,
        reason: "Ancestor cancelled.",
        cancelledAt: "2026-09-09T00:00:09.000Z",
      }),
    );
    const matched = transaction(() => store.matchReceiptAgainstOpenWaits(item));
    expect(matched).toHaveLength(2);
    expect(matched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "matched" }),
        expect.objectContaining({ id: second.id, status: "matched" }),
      ]),
    );
    expect(store.getWait(cancelled.id)).toMatchObject({ status: "cancelled" });
    expect(transaction(() => store.matchReceiptAgainstOpenWaits(item))).toEqual([]);
  });

  test("restart scans accepted receipts before timeout and backup import remains inert", () => {
    const { db, store, transaction } = harness();
    const eligible = receipt("pre-deadline", {
      observedAt: "2026-09-09T00:00:50.000Z",
      acceptedAt: "2026-09-09T00:00:59.000Z",
    });
    insertReceipt(db, eligible);
    transaction(() =>
      store.recordReceiptIngressAuthority({
        receipt: { ...eligible, ingressAuthority: AUTHORITY },
      }),
    );
    const wait = transaction(() =>
      store.openExternalWaitAndScan({ wait: waitInput(), receipts: [] }),
    ).wait;

    const restarted = createWorkflowControlRuntimeStore({ db });
    const reconciled = transaction(() =>
      restarted.reconcileExternalWait({
        id: wait.id,
        receipts: [eligible],
        at: "2026-09-09T00:01:30.000Z",
      }),
    );
    expect(reconciled).toMatchObject({
      applied: true,
      disposition: "succeed",
      wait: { status: "matched", matchedReceiptId: "pre-deadline" },
    });

    const inertWait = transaction(() =>
      store.openExternalWaitAndScan({
        wait: waitInput({ stepId: "inert-wait" }),
        receipts: [],
      }),
    ).wait;
    const inertRepeat = transaction(() =>
      store.openRepeat(repeatInput({ stepId: "inert-repeat" })),
    ).repeat;
    const inertInvocations = invocationPort(db);
    transaction(() =>
      store.reserveNextIteration({
        id: inertRepeat.id,
        reservedAt: T1,
        invocations: inertInvocations.port,
      }),
    );
    const firstIteration = {
      status: "succeeded" as const,
      childRunId: "inert-child-1",
      resultDigest: "sha256:inert-result-1",
      outputs: { status: "again", nextDraft: "second" },
      completedAt: "2026-09-09T00:00:20.000Z",
    };
    inertInvocations.results.set("invocation-1", firstIteration);
    transaction(() =>
      store.foldIterationResult({
        id: inertRepeat.id,
        invocationId: "invocation-1",
        result: firstIteration,
        invocations: inertInvocations.port,
      }),
    );
    expect(
      transaction(() =>
        store.interruptImportedControllers({ interruptedAt: "2026-09-09T00:00:30.000Z" }),
      ),
    ).toEqual({ repeats: 1, waits: 1 });
    expect(store.getWait(inertWait.id)).toMatchObject({ resumeState: "imported_interrupted" });
    expect(store.getRepeat(inertRepeat.id)).toMatchObject({ resumeState: "imported_interrupted" });
    expect(store.listRecoverableWaits()).toEqual([]);
    expect(store.listRecoverableRepeats()).toEqual([]);
    expect(
      transaction(() =>
        store.reserveNextIteration({
          id: inertRepeat.id,
          reservedAt: "2026-09-09T00:00:31.000Z",
          invocations: inertInvocations.port,
        }),
      ),
    ).toMatchObject({ created: false, repeat: { resumeState: "imported_interrupted" } });
    expect(inertInvocations.reservations).toHaveLength(1);
    expect(transaction(() => store.matchReceiptAgainstOpenWaits(eligible))).toEqual([]);
    expect(
      transaction(() =>
        store.cancelExternalWait({
          id: inertWait.id,
          reason: "must remain imported history",
          cancelledAt: "2026-09-09T00:00:31.000Z",
        }),
      ),
    ).toMatchObject({
      applied: false,
      wait: { status: "open", resumeState: "imported_interrupted" },
    });
    expect(
      transaction(() =>
        store.cancelRepeat({
          id: inertRepeat.id,
          reason: "must remain imported history",
          cancelledAt: "2026-09-09T00:00:31.000Z",
        }),
      ),
    ).toMatchObject({
      applied: false,
      repeat: { status: "running", resumeState: "imported_interrupted" },
    });
    expect(() =>
      transaction(() =>
        db
          .prepare(
            `UPDATE workflow_execution_repeats
           SET resume_state = 'eligible', interrupted_at = NULL
           WHERE id = ?`,
          )
          .run(inertRepeat.id),
      ),
    ).toThrow(/identity is immutable/u);
    expect(() =>
      transaction(() =>
        db
          .prepare(
            `UPDATE workflow_execution_external_waits
           SET resume_state = 'eligible', interrupted_at = NULL
           WHERE id = ?`,
          )
          .run(inertWait.id),
      ),
    ).toThrow(/identity is immutable/u);
    expect(
      transaction(() =>
        store.reconcileExternalWait({
          id: inertWait.id,
          receipts: [eligible],
          at: "2026-09-09T00:02:00.000Z",
        }),
      ),
    ).toMatchObject({ applied: false, wait: { resumeState: "imported_interrupted" } });
  });

  test("projects controller-shaped recovery without fabricating attempts", () => {
    const { store, transaction } = harness();
    const wait = transaction(() =>
      store.openExternalWaitAndScan({
        wait: waitInput({ onTimeout: "needs_attention" }),
        receipts: [],
      }),
    ).wait;
    expect(() =>
      transaction(() =>
        store.reconcileExternalWait({
          id: wait.id,
          receipts: [],
          at: "09 Sep 2026 00:01:01 GMT",
        }),
      ),
    ).toThrow(/canonical ISO timestamp/u);
    expect(store.getWait(wait.id)).toMatchObject({ status: "open" });
    transaction(() =>
      store.reconcileExternalWait({
        id: wait.id,
        receipts: [],
        at: "2026-09-09T00:01:01.000Z",
      }),
    );
    expect(store.listRecoverableControllers()).toEqual([
      expect.objectContaining({
        kind: "control_timeout",
        target: {
          kind: "controller",
          controllerKind: "external_wait",
          controllerId: wait.id,
        },
        allowedActions: ["cancel", "fail"],
      }),
    ]);
  });
});
