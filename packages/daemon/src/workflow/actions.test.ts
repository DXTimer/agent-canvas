import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PR_READINESS_PROCEDURE, type WorkflowSubject } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowActions } from "./actions";
import { createWorkflowStore } from "./store";

const SUBJECT: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-1" };
const OTHER_SUBJECT: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-2" };
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const T0 = "2026-08-16T12:00:00.000Z";

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `agent-canvas-wf-actions-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

function statusOf(error: unknown): number | undefined {
  return typeof error === "object" && error && "status" in error
    ? Number((error as { status: unknown }).status)
    : undefined;
}

function expectHttpError(work: () => unknown, status: number, messagePattern?: RegExp) {
  let caught: unknown;
  try {
    work();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(statusOf(caught)).toBe(status);
  if (messagePattern) expect((caught as Error).message).toMatch(messagePattern);
  return caught as Error;
}

type BootOptions = { denyWrites?: string; ids?: string[] };

/** Boot a daemon-equivalent workflow surface over a real file-backed database. */
function boot(file: string, options: BootOptions = {}) {
  const raw = new Database(file);
  initializeDaemonDatabase(raw);
  const store = createWorkflowStore({ db: raw, now: () => T0 });
  const queue = [...(options.ids ?? [])];
  let counter = 0;
  const actions = createWorkflowActions({
    store,
    assertLocalWritable: (action) => {
      if (options.denyWrites) {
        throw Object.assign(new Error(`${action} is not permitted: ${options.denyWrites}`), {
          status: 403,
        });
      }
    },
    now: () => T0,
    newId: () => queue.shift() ?? `generated-${(counter += 1)}`,
  });
  actions.registerProcedures();
  return { raw, store, actions };
}

function driveToGate(actions: ReturnType<typeof boot>["actions"], runId: string) {
  const deliver = (signal: Record<string, unknown>) => actions.deliverSignal(runId, signal);
  deliver({
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "sync-attempt-1",
    subject: SUBJECT,
    stepId: "sync_pull_request",
    attempt: 1,
    headSha: HEAD_A,
    observedAt: T0,
  });
  deliver({
    type: "pull_request.checks_completed",
    source: "github",
    sourceEventId: "check-suite-501",
    subject: SUBJECT,
    headSha: HEAD_A,
    outcome: "success",
    observedAt: T0,
  });
  deliver({
    type: "pull_request.review_submitted",
    source: "github",
    sourceEventId: "review-77",
    subject: SUBJECT,
    headSha: HEAD_A,
    outcome: "approved",
    observedAt: T0,
  });
  deliver({
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "preview-attempt-1",
    subject: SUBJECT,
    stepId: "preview_smoke",
    attempt: 1,
    headSha: HEAD_A,
    observedAt: T0,
  });
}

describe("startup definition registration", () => {
  test("is idempotent across process replacement", () => {
    const file = databaseFile("register");
    const first = boot(file);
    // A second registration inside the same process changes nothing.
    first.actions.registerProcedures();
    expect(first.actions.listDefinitions().definitions).toHaveLength(1);
    first.raw.close();

    // A restart republishes the same bytes and still holds exactly one row.
    const second = boot(file);
    second.actions.registerProcedures();
    const definitions = second.actions.listDefinitions().definitions;
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({
      procedureId: PR_READINESS_PROCEDURE.id,
      version: PR_READINESS_PROCEDURE.version,
      digest: PR_READINESS_PROCEDURE.digest,
    });
    expect(
      second.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_procedure_definitions`).get(),
    ).toMatchObject({ n: 1 });
    second.raw.close();
  });

  test("a build whose definition drifted fails loudly as a 409 rather than rebinding", () => {
    const file = databaseFile("register-drift");
    const { raw } = boot(file);
    raw.close();

    const reopened = new Database(file);
    initializeDaemonDatabase(reopened);
    const drifted = { ...PR_READINESS_PROCEDURE, digest: "fnv1a64:0000000000000000" };
    const actions = createWorkflowActions({
      store: createWorkflowStore({ db: reopened, now: () => T0 }),
      assertLocalWritable: () => undefined,
      now: () => T0,
      procedures: [drifted],
    });
    expectHttpError(() => actions.registerProcedures(), 409, /already exists with digest/u);
    reopened.close();
  });
});

describe("mutation authorization", () => {
  test("a denied start is refused before anything is written", () => {
    const file = databaseFile("deny-start");
    const { raw, actions, store } = boot(file, { denyWrites: "host is read-only" });
    expectHttpError(
      () => actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A }),
      403,
      /read-only/u,
    );
    expect(store.listRuns()).toEqual([]);
    expect(store.listWorkstreams()).toEqual([]);
    expect(store.listEffects()).toEqual([]);
    raw.close();
  });

  test("a denied signal leaves the journal and projection untouched", () => {
    const file = databaseFile("deny-signal");
    const allowed = boot(file, { ids: ["run-1", "ws-1"] });
    allowed.actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    const before = allowed.store.getRun("run-1");
    allowed.raw.close();

    const denied = boot(file, { denyWrites: "host is read-only" });
    expectHttpError(
      () =>
        denied.actions.deliverSignal("run-1", {
          type: "step.succeeded",
          source: "executor",
          sourceEventId: "sync-attempt-1",
          subject: SUBJECT,
          stepId: "sync_pull_request",
          attempt: 1,
          headSha: HEAD_A,
          observedAt: T0,
        }),
      403,
    );
    expect(denied.store.listSignals("run-1")).toEqual([]);
    expect(denied.store.getRun("run-1")).toEqual(before);
    // Reads stay available on a host that may not write.
    expect(denied.actions.getRun("run-1").run.id).toBe("run-1");
    expect(denied.actions.replayRun("run-1").audit.matches).toBe(true);
    denied.raw.close();
  });

  test("authorization is checked before input validation, so a denied host leaks nothing", () => {
    const file = databaseFile("deny-first");
    const { raw, actions } = boot(file, { denyWrites: "host is read-only" });
    // Malformed body AND denied host: the denial wins.
    expectHttpError(() => actions.startPrReadinessRun({} as never), 403);
    expectHttpError(() => actions.deliverSignal("no-such-run", { nonsense: true }), 403);
    raw.close();
  });
});

describe("stable duplicate results", () => {
  test("a duplicate active run returns the same 409 every time", () => {
    const file = databaseFile("duplicate-run");
    const { raw, actions, store } = boot(file, { ids: ["run-1", "ws-1"] });
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });

    const first = expectHttpError(
      () => actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A, runId: "run-2" }),
      409,
      /already active/u,
    );
    const second = expectHttpError(
      () => actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A, runId: "run-3" }),
      409,
    );
    expect(second.message).toBe(first.message);
    expect(store.listRuns().map((run) => run.id)).toEqual(["run-1"]);
    raw.close();
  });

  test("a duplicate signal is a stable non-applied result, not an error", () => {
    const file = databaseFile("duplicate-signal");
    const { raw, actions, store } = boot(file, { ids: ["run-1", "ws-1"] });
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    const signal = {
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "sync-attempt-1",
      subject: SUBJECT,
      stepId: "sync_pull_request",
      attempt: 1,
      headSha: HEAD_A,
      observedAt: T0,
    };
    const first = actions.deliverSignal("run-1", signal);
    expect(first.applied).toBe(true);
    expect(first.sequence).toBe(1);

    const second = actions.deliverSignal("run-1", { ...signal, deliveredBy: "poll" });
    const third = actions.deliverSignal("run-1", { ...signal, deliveredBy: "poll" });
    expect(second.applied).toBe(false);
    expect(second.ignoredReason).toBe("duplicate_delivery");
    expect(second.effects).toEqual([]);
    expect(third).toEqual(second);
    expect(store.listSignals("run-1")).toHaveLength(1);
    raw.close();
  });
});

describe("not found and validation", () => {
  test("unknown run, workstream, and definition are each an exact 404", () => {
    const file = databaseFile("not-found");
    const { raw, actions } = boot(file);
    expectHttpError(() => actions.getRun("missing"), 404, /Procedure run missing does not exist/u);
    expectHttpError(() => actions.listSignals("missing"), 404, /does not exist/u);
    expectHttpError(() => actions.listEffects("missing"), 404, /does not exist/u);
    expectHttpError(() => actions.replayRun("missing"), 404, /does not exist/u);
    expectHttpError(
      () => actions.getWorkstream("missing"),
      404,
      /Workstream missing does not exist/u,
    );
    expectHttpError(
      () => actions.getDefinition(PR_READINESS_PROCEDURE.id, 99),
      404,
      /is not registered/u,
    );
    expectHttpError(() => actions.getDefinition("no-such-procedure", 1), 404);
    raw.close();
  });

  test("malformed and unsupported input is 400, never 500", () => {
    const file = databaseFile("validation");
    const { raw, actions } = boot(file, { ids: ["run-1", "ws-1"] });
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });

    expectHttpError(() => actions.startPrReadinessRun({} as never), 400, /subject must be/u);
    expectHttpError(
      () => actions.startPrReadinessRun({ subject: { kind: "issue" } } as never),
      400,
      /pull_request/u,
    );
    expectHttpError(
      () => actions.startPrReadinessRun({ subject: SUBJECT } as never),
      400,
      /headSha/u,
    );
    expectHttpError(
      () => actions.deliverSignal("run-1", "not-an-object"),
      400,
      /must be an object/u,
    );
    expectHttpError(
      () => actions.deliverSignal("run-1", { type: "nope", source: "github" }),
      400,
      /signal\.type must be one of/u,
    );
    // Correlation identity is mandatory on the wire, exactly as the reducer
    // requires it: a step outcome without an attempt is not evidence.
    expectHttpError(
      () =>
        actions.deliverSignal("run-1", {
          type: "step.succeeded",
          source: "executor",
          sourceEventId: "x",
          subject: SUBJECT,
          stepId: "sync_pull_request",
          headSha: HEAD_A,
          observedAt: T0,
        }),
      400,
      /signal\.attempt/u,
    );
    expectHttpError(
      () =>
        actions.deliverSignal("run-1", {
          type: "pull_request.checks_completed",
          source: "github",
          sourceEventId: "x",
          subject: SUBJECT,
          headSha: HEAD_A,
          outcome: "kinda",
          observedAt: T0,
        }),
      400,
      /signal\.outcome/u,
    );
    expectHttpError(
      () =>
        actions.deliverSignal("run-1", {
          type: "pull_request.head_changed",
          source: "github",
          sourceEventId: "x",
          subject: SUBJECT,
          headSha: HEAD_A,
          observedAt: "not-a-date",
        }),
      400,
      /ISO-8601/u,
    );
    expectHttpError(() => actions.getDefinition(PR_READINESS_PROCEDURE.id, 0), 400, /positive/u);
    raw.close();
  });

  test("a signal for a run that does not exist is 404 before any validation of intent", () => {
    const file = databaseFile("signal-404");
    const { raw, actions } = boot(file);
    expectHttpError(
      () =>
        actions.deliverSignal("missing", {
          type: "pull_request.head_changed",
          source: "github",
          sourceEventId: "x",
          subject: SUBJECT,
          headSha: HEAD_A,
          observedAt: T0,
        }),
      404,
    );
    raw.close();
  });
});

describe("list filtering", () => {
  test("runs filter by workstream, subject, and active state", () => {
    const file = databaseFile("filters");
    const { raw, actions } = boot(file, { ids: ["run-1", "ws-1", "run-2", "ws-2"] });
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    actions.startPrReadinessRun({ subject: OTHER_SUBJECT, headSha: HEAD_A });

    expect(
      actions
        .listRuns()
        .runs.map((run) => run.id)
        .sort(),
    ).toEqual(["run-1", "run-2"]);
    expect(actions.listRuns({ workstreamId: "ws-1" }).runs.map((run) => run.id)).toEqual(["run-1"]);
    expect(actions.listRuns({ subject: OTHER_SUBJECT }).runs.map((run) => run.id)).toEqual([
      "run-2",
    ]);
    expect(actions.listRuns({ active: true }).runs).toHaveLength(2);
    expect(actions.listRuns({ active: false }).runs).toEqual([]);

    // Drive run-1 to a terminal status and watch the active filter follow.
    driveToGate(actions, "run-1");
    const decisionId = actions.getRun("run-1").run.decisions[0]?.id;
    actions.deliverSignal("run-1", {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      subject: SUBJECT,
      decisionRequestId: decisionId,
      optionId: "hold",
      observedAt: T0,
    });
    expect(actions.getRun("run-1").run.status).toBe("failed");
    expect(actions.listRuns({ active: true }).runs.map((run) => run.id)).toEqual(["run-2"]);
    expect(actions.listRuns({ active: false }).runs.map((run) => run.id)).toEqual(["run-1"]);

    // A workstream carries its own runs.
    const workstream = actions.getWorkstream("ws-1");
    expect(workstream.runs.map((run) => run.id)).toEqual(["run-1"]);
    expect(actions.listWorkstreams().workstreams).toHaveLength(2);
    raw.close();
  });

  test("effects filter by status and never expose a claim surface", () => {
    const file = databaseFile("effect-filters");
    const { raw, actions, store } = boot(file, { ids: ["run-1", "ws-1"] });
    actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    expect(actions.listEffects("run-1").effects).toHaveLength(1);
    expect(actions.listEffects("run-1", "pending").effects).toHaveLength(1);
    expect(actions.listEffects("run-1", "leased").effects).toEqual([]);

    // Leasing is a kernel capability; the action surface has no way to reach it.
    expect(Object.keys(actions)).not.toContain("claimEffects");
    expect(Object.keys(actions)).not.toContain("completeEffect");
    expect(Object.keys(actions)).not.toContain("failEffect");
    store.claimEffects({ owner: "worker-a" });
    expect(actions.listEffects("run-1", "leased").effects).toHaveLength(1);
    raw.close();
  });
});

describe("replay diagnostics across process replacement", () => {
  test("replay matches after reopen and reports a corrupted projection", () => {
    const file = databaseFile("replay");
    const first = boot(file, { ids: ["run-1", "ws-1"] });
    first.actions.startPrReadinessRun({ subject: SUBJECT, headSha: HEAD_A });
    driveToGate(first.actions, "run-1");
    expect(first.actions.getRun("run-1").run.status).toBe("gated");
    first.raw.close();

    const second = boot(file);
    const audit = second.actions.replayRun("run-1").audit;
    expect(audit.matches).toBe(true);
    expect(audit.differences).toEqual([]);
    expect(audit.signalCount).toBe(4);
    expect(second.actions.listSignals("run-1").signals).toHaveLength(4);

    second.raw
      .prepare(`UPDATE workflow_procedure_runs SET status = 'waiting' WHERE id = 'run-1'`)
      .run();
    const corrupted = second.actions.replayRun("run-1").audit;
    expect(corrupted.matches).toBe(false);
    expect(corrupted.differences).toContain("status");
    // The audit is a diagnostic; reading it never repairs what it reports.
    expect(second.actions.getRun("run-1").run.status).toBe("waiting");
    second.raw.close();
  });
});
