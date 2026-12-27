import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type {
  AuthenticatedWorkflowExternalEvent,
  WorkflowActor,
  WorkflowExecutableDocument,
  WorkflowExternalEventContract,
  WorkflowExternalEventTriggerDefinition,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowControlRuntime } from "../db/workflow-control-runtime-migration";
import {
  migrateWorkflowExecutionTriggerProvenance,
  migrateWorkflowExternalTriggers,
} from "../db/schema-migrations";
import { createWorkflowStore } from "./store";
import { createWorkflowControlRuntimeStore } from "./control-runtime-store";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowScheduler } from "./scheduler";
import { createWorkflowTriggerService } from "./trigger-service";
import {
  createWorkflowTriggerStore,
  WorkflowTriggerStoreError,
  workflowTriggerRunProvenance,
} from "./trigger-store";

const T0 = "2026-09-09T10:00:00.000Z";
const AUTHOR = { kind: "human", id: "author" } as const;
const SYSTEM = { kind: "system", id: "trusted-github-adapter" } as const;

const EVENT_CONTRACT: WorkflowExternalEventContract = {
  capabilityId: "pull_request.event",
  version: 1,
  fields: [
    { id: "action", schema: { type: "string" } },
    { id: "repositoryId", schema: { type: "string" } },
    { id: "headSha", schema: { type: "string" } },
  ],
  subjectKeyField: "repositoryId",
  repositorySubject: { repositoryIdField: "repositoryId" },
};
const EVENT_CONTRACT_V2: WorkflowExternalEventContract = {
  ...EVENT_CONTRACT,
  version: 2,
};
const INGRESS_AUTHORITY = {
  definitionId: "github",
  definitionVersion: 3,
  bindingDigest: payloadDigest("github-binding"),
} as const;

function payloadDigest(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function externalTrigger(
  overrides: Partial<WorkflowExternalEventTriggerDefinition> = {},
): WorkflowExternalEventTriggerDefinition {
  return {
    id: "pull-request-opened",
    kind: "external_event",
    eventContract: { capabilityId: EVENT_CONTRACT.capabilityId, version: 1 },
    integrationId: "github-main",
    predicates: [{ fieldId: "action", operator: "equals", value: "opened" }],
    inputBindings: [
      { fieldId: "repositoryId", inputId: "repositoryId" },
      { fieldId: "headSha", inputId: "headSha" },
    ],
    runtimePolicy: {
      profile: { id: "review", version: 1 },
      context: { kind: "subject_repository" },
    },
    correlation: { kind: "subject" },
    lateDelivery: { maxAgeMs: 60_000 },
    ...overrides,
  };
}

function executable(trigger = externalTrigger()): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "Review pull request",
    triggers: [trigger],
    inputs: [
      { id: "repositoryId", schema: { type: "string" }, required: true },
      { id: "headSha", schema: { type: "string" }, required: true },
    ],
    outputs: [],
    steps: [
      {
        id: "review",
        kind: "agent",
        title: "Review",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        objective: "Review the pull request",
        execution: {
          profileId: "default",
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: {},
          resultContract: { acceptance: "capture_only" },
        },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function event(
  factId: string,
  deliveryId: string,
  overrides: Partial<AuthenticatedWorkflowExternalEvent> = {},
): AuthenticatedWorkflowExternalEvent {
  return {
    contract: { capabilityId: EVENT_CONTRACT.capabilityId, version: 1 },
    integrationId: "github-main",
    factId,
    deliveryId,
    transport: "webhook",
    payloadDigest: payloadDigest(deliveryId),
    fields: { action: "opened", repositoryId: "repo-1", headSha: `sha-${factId}` },
    observedAt: T0,
    actor: SYSTEM,
    ...overrides,
  };
}

function fixture(
  options: {
    contract?: WorkflowExternalEventContract;
    contracts?: readonly WorkflowExternalEventContract[];
    controlRuntime?: boolean;
    trigger?: WorkflowExternalEventTriggerDefinition;
  } = {},
) {
  let clock = T0;
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowExternalTriggers(db);
  migrateWorkflowExecutionTriggerProvenance(db);
  if (options.controlRuntime) migrateWorkflowControlRuntime(db);
  const definitions = createWorkflowStore({ db, now: () => clock });
  definitions.createWorkflowDraft(
    { workflowId: "review", executable: executable(options.trigger), actor: AUTHOR },
    clock,
  );
  definitions.activateWorkflowDraft(
    {
      workflowId: "review",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor: AUTHOR,
      preflightIssues: [],
    },
    clock,
  );
  const triggers = createWorkflowTriggerStore({
    db,
    eventContracts: options.contracts ?? [options.contract ?? EVENT_CONTRACT],
    now: () => clock,
  });
  return {
    db,
    definitions,
    triggers,
    setClock(value: string) {
      clock = value;
    },
  };
}

function transaction<T>(db: Database, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function createControlRoot(
  db: Database,
  definitions: ReturnType<typeof createWorkflowStore>,
  runId: string,
) {
  const version = definitions.getWorkflowVersion("review", 1)!;
  const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => "unused" });
  runs.createRun({
    runId,
    versionSnapshot: {
      workflowId: version.workflowId,
      version: version.version,
      digest: version.digest,
      sourceDraftRevision: version.sourceDraftRevision,
      executableSnapshot: version.executableSnapshot,
      executable: version.executable,
    },
    resolvedExecutions: {},
    inputs: { repositoryId: "repo-1", headSha: "sha-shared" },
    startedBy: SYSTEM,
    createdAt: T0,
  });
}

function openStrictWait(db: Database, runId: string, stepId: string) {
  const controls = createWorkflowControlRuntimeStore({ db });
  return transaction(
    db,
    () =>
      controls.openExternalWaitAndScan({
        wait: {
          rootRunId: runId,
          runId,
          stepId,
          eventContract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
          integrationId: "github-main",
          ingressAuthority: INGRESS_AUTHORITY,
          predicates: [{ fieldId: "action", operator: "equals", value: "opened" }],
          correlation: { kind: "subject", value: "repo-1", subjectFieldId: "repositoryId" },
          applicability: {
            kind: "context_revision",
            contextId: "local-context",
            eventContextId: "repo-1",
            eventContextFieldId: "repositoryId",
            revisionId: "sha-shared",
            eventRevisionFieldId: "headSha",
            revisionNamespace: "git_commit_sha",
          },
          outputBindings: [{ fieldId: "headSha", stepOutputId: "observedHeadSha" }],
          timeoutMs: 60_000,
          onTimeout: "fail",
          notBeforeAt: "2026-09-09T09:59:59.000Z",
          rootCreatedAt: T0,
          rootMaxDurationMs: 120_000,
          openedAt: T0,
        },
        receipts: [],
      }).wait,
  );
}

describe("durable external workflow triggers", () => {
  test("reserves the 0049 receipt and delivery journals as immutable", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    migrateWorkflowExternalTriggers(db);
    migrateWorkflowExecutionTriggerProvenance(db);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workflow_trigger_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual([
      "workflow_trigger_activations",
      "workflow_trigger_deliveries",
      "workflow_trigger_dispatches",
      "workflow_trigger_preparations",
      "workflow_trigger_receipt_ingress_authority",
      "workflow_trigger_receipts",
    ]);
    const { triggers } = (() => {
      const store = createWorkflowTriggerStore({
        db,
        eventContracts: [EVENT_CONTRACT],
        now: () => T0,
      });
      return { triggers: store };
    })();
    expect(
      triggers.acceptAuthenticatedEvent(event("orphan", "delivery-orphan")).dispatches,
    ).toEqual([]);
    expect(() =>
      db.prepare("UPDATE workflow_trigger_receipts SET fact_id = 'changed'").run(),
    ).toThrow(/immutable/u);
    expect(() =>
      db.prepare("UPDATE workflow_trigger_deliveries SET transport = 'poll'").run(),
    ).toThrow(/immutable/u);
    db.close();
  });

  test("atomically accepts an ordered dual-version batch and returns stable wait matches", () => {
    const { db, definitions, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    createControlRoot(db, definitions, "control-root");
    const waits = [
      openStrictWait(db, "control-root", "wait-z"),
      openStrictWait(db, "control-root", "wait-a"),
    ];
    const providerPayloadDigest = payloadDigest("one-authenticated-provider-observation");
    const batch = triggers.acceptAuthenticatedEvents([
      event("shared", "provider-delivery", {
        payloadDigest: providerPayloadDigest,
        ingressAuthority: INGRESS_AUTHORITY,
      }),
      event("shared", "provider-delivery:pull_request.event@2", {
        contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
        payloadDigest: providerPayloadDigest,
        ingressAuthority: INGRESS_AUTHORITY,
      }),
    ]);
    expect(batch.results.map((result) => result.receipt.contract.version)).toEqual([1, 2]);
    expect(batch.results.map((result) => result.duplicateFact)).toEqual([false, false]);
    expect(batch.matchedWaitIds).toEqual(waits.map((wait) => wait.id).sort());
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipts").get()).toEqual({
      count: 2,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_deliveries").get()).toEqual({
      count: 2,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipt_ingress_authority").get(),
    ).toEqual({ count: 2 });
    db.close();
  });

  test("notifies the runtime only after an accepted batch commits its wait matches", () => {
    const { db, definitions, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    createControlRoot(db, definitions, "control-root");
    const waits = [
      openStrictWait(db, "control-root", "wait-z"),
      openStrictWait(db, "control-root", "wait-a"),
    ];
    const notifications: string[][] = [];
    const service = createWorkflowTriggerService({
      store: triggers,
      owner: "batch-worker",
      resolveRuntimeSelection: async () => {
        throw new Error("Dispatch is outside this acceptance path.");
      },
      startRun: async () => {
        throw new Error("Dispatch is outside this acceptance path.");
      },
      getRun: async () => undefined,
      onMatchedWaits: (waitIds) => notifications.push([...waitIds]),
    });

    const accepted = service.acceptAuthenticatedEvents([
      event("shared", "provider-delivery", { ingressAuthority: INGRESS_AUTHORITY }),
      event("shared", "provider-delivery:pull_request.event@2", {
        contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
        ingressAuthority: INGRESS_AUTHORITY,
      }),
    ]);

    expect(accepted.matchedWaitIds).toEqual(waits.map((wait) => wait.id).sort());
    expect(notifications).toEqual([waits.map((wait) => wait.id).sort()]);

    const conflicting = event("other", "provider-delivery:pull_request.event@2", {
      contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
      ingressAuthority: INGRESS_AUTHORITY,
    });
    expect(() => service.acceptAuthenticatedEvents([conflicting, conflicting])).toThrow(
      /repeats fact/u,
    );
    expect(notifications).toHaveLength(1);
    db.close();
  });

  test("rolls back the complete batch when a later delivery collides", () => {
    const { db, definitions, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    const seeded = event("seed", "provider-delivery:v1", {
      ingressAuthority: INGRESS_AUTHORITY,
    });
    triggers.acceptAuthenticatedEvent(seeded);
    createControlRoot(db, definitions, "rollback-control-root");
    const wait = openStrictWait(db, "rollback-control-root", "rollback-wait");
    expect(() =>
      triggers.acceptAuthenticatedEvents([
        event("shared", "provider-delivery:v2", {
          contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
          ingressAuthority: INGRESS_AUTHORITY,
        }),
        event("seed", "provider-delivery:v1", {
          payloadDigest: payloadDigest("colliding-content"),
          ingressAuthority: INGRESS_AUTHORITY,
        }),
      ]),
    ).toThrow(/already used with different authenticated content/u);
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipts").get()).toEqual({
      count: 1,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_deliveries").get()).toEqual({
      count: 1,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipt_ingress_authority").get(),
    ).toEqual({ count: 1 });
    expect(createWorkflowControlRuntimeStore({ db }).getWait(wait.id)).toMatchObject({
      status: "open",
    });
    db.close();
  });

  test("prevalidates batch bounds and duplicate fact or delivery identities before writes", () => {
    const { db, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    expect(() => triggers.acceptAuthenticatedEvents([])).toThrow(/must contain 1-8 events/u);
    expect(() =>
      triggers.acceptAuthenticatedEvents(
        Array.from({ length: 9 }, (_, index) => event(`fact-${index}`, `delivery-${index}`)),
      ),
    ).toThrow(/must contain 1-8 events/u);
    expect(() =>
      triggers.acceptAuthenticatedEvents([
        event("duplicate", "delivery-a"),
        event("duplicate", "delivery-b"),
      ]),
    ).toThrow(/repeats fact duplicate/u);
    expect(() =>
      triggers.acceptAuthenticatedEvents([
        event("fact-v1", "duplicate-delivery"),
        event("fact-v2", "duplicate-delivery", {
          contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
        }),
      ]),
    ).toThrow(/repeats delivery duplicate-delivery/u);
    expect(() =>
      triggers.acceptAuthenticatedEvents([
        event("bad-authority", "bad-authority", {
          ingressAuthority: { ...INGRESS_AUTHORITY, bindingDigest: "sha256:not-valid" },
        }),
      ]),
    ).toThrow(/bindingDigest must be a lowercase sha256 digest/u);
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipts").get()).toEqual({
      count: 0,
    });
    db.close();
  });

  test("never upgrades a duplicate legacy receipt with transient ingress authority", () => {
    const { db, definitions, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    const legacy = event("shared", "legacy-delivery:v2", {
      contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
    });
    triggers.acceptAuthenticatedEvent(legacy);
    createControlRoot(db, definitions, "legacy-control-root");
    const wait = openStrictWait(db, "legacy-control-root", "legacy-wait");
    const duplicate = triggers.acceptAuthenticatedEvents([
      event("shared", "strict-redelivery:v2", {
        contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
        transport: "poll",
        ingressAuthority: INGRESS_AUTHORITY,
      }),
    ]);
    expect(duplicate.results[0]).toMatchObject({
      duplicateFact: true,
      duplicateDelivery: false,
    });
    expect(duplicate.matchedWaitIds).toEqual([]);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipt_ingress_authority").get(),
    ).toEqual({ count: 0 });
    expect(createWorkflowControlRuntimeStore({ db }).getWait(wait.id)).toMatchObject({
      status: "open",
    });
    db.close();
  });

  test("a strict duplicate matches only through its already durable sidecar", () => {
    const { db, definitions, triggers } = fixture({
      contracts: [EVENT_CONTRACT, EVENT_CONTRACT_V2],
      controlRuntime: true,
    });
    const strict = event("shared", "strict-delivery:v2", {
      contract: { capabilityId: EVENT_CONTRACT_V2.capabilityId, version: 2 },
      ingressAuthority: INGRESS_AUTHORITY,
    });
    triggers.acceptAuthenticatedEvent(strict);
    createControlRoot(db, definitions, "strict-control-root");
    const wait = openStrictWait(db, "strict-control-root", "strict-wait");
    const duplicate = triggers.acceptAuthenticatedEvents([strict]);
    expect(duplicate.results[0]).toMatchObject({ duplicateFact: true, duplicateDelivery: true });
    expect(duplicate.matchedWaitIds).toEqual([wait.id]);
    expect(createWorkflowControlRuntimeStore({ db }).getWait(wait.id)).toMatchObject({
      status: "matched",
    });
    db.close();
  });

  test("deduplicates one fact across transports while freezing its first active version", () => {
    const { db, definitions, triggers } = fixture();
    const first = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-webhook"));
    expect(first).toMatchObject({ duplicateFact: false, duplicateDelivery: false });
    expect(first.dispatches).toHaveLength(1);
    expect(first.dispatches[0]).toMatchObject({ workflowVersion: 1, status: "pending" });

    definitions.mutateWorkflowDraft(
      {
        workflowId: "review",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        idempotencyKey: "profile-v2",
        actor: AUTHOR,
        mutations: [
          {
            type: "replace_triggers",
            triggers: [
              externalTrigger({
                runtimePolicy: {
                  profile: { id: "review", version: 2 },
                  context: { kind: "subject_repository" },
                },
              }),
            ],
          },
        ],
      },
      T0,
    );
    definitions.activateWorkflowDraft(
      {
        workflowId: "review",
        expectedRevision: 1,
        expectedLayoutRevision: 0,
        actor: AUTHOR,
        preflightIssues: [],
      },
      T0,
    );

    const duplicate = triggers.acceptAuthenticatedEvent(
      event("fact-1", "delivery-poll", {
        transport: "poll",
        payloadDigest: payloadDigest("different-envelope"),
      }),
    );
    expect(duplicate).toMatchObject({ duplicateFact: true, duplicateDelivery: false });
    expect(duplicate.dispatches).toHaveLength(1);
    expect(duplicate.dispatches[0]?.workflowVersion).toBe(1);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipts").get() as {
        count: number;
      },
    ).toEqual({ count: 1 });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_deliveries").get() as {
        count: number;
      },
    ).toEqual({ count: 2 });
    expect(() =>
      triggers.acceptAuthenticatedEvent(
        event("fact-1", "delivery-fact-collision", {
          fields: { action: "opened", repositoryId: "repo-1", headSha: "changed" },
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "fact_collision" }));

    const newFact = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-new", {
        fields: { action: "opened", repositoryId: "repo-2", headSha: "sha-fact-2" },
      }),
    );
    expect(newFact.dispatches[0]).toMatchObject({ workflowVersion: 2, status: "pending" });

    expect(() =>
      triggers.acceptAuthenticatedEvent(
        event("fact-1", "delivery-webhook", { payloadDigest: payloadDigest("tampered") }),
      ),
    ).toThrow(expect.objectContaining({ code: "delivery_collision" }));
    db.close();
  });

  test("persists late and active-subject suppression without reconsidering ignored facts", () => {
    const { db, triggers, setClock } = fixture();
    const first = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-1"));
    const firstDispatch = first.dispatches[0]!;
    const second = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-2", {
        fields: { action: "opened", repositoryId: "repo-1", headSha: "sha-2" },
      }),
    );
    expect(second.dispatches[0]).toMatchObject({
      status: "ignored_active_subject",
      priorDispatchId: firstDispatch.id,
      priorRunId: firstDispatch.runId,
    });
    expect(() =>
      db
        .prepare("UPDATE workflow_trigger_dispatches SET status = 'pending' WHERE id = ?")
        .run(second.dispatches[0]!.id),
    ).toThrow(/UNIQUE constraint failed/u);

    db.prepare("UPDATE workflow_trigger_dispatches SET status = 'completed' WHERE id = ?").run(
      firstDispatch.id,
    );
    const distinctAfterCompletion = triggers.acceptAuthenticatedEvent(
      event("fact-3", "delivery-3", {
        fields: { action: "opened", repositoryId: "repo-1", headSha: "sha-3" },
      }),
    );
    expect(distinctAfterCompletion.dispatches[0]?.status).toBe("pending");
    const ignoredRetry = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-2-retry", {
        transport: "poll",
        payloadDigest: payloadDigest("retry-envelope"),
        fields: { action: "opened", repositoryId: "repo-1", headSha: "sha-2" },
      }),
    );
    expect(ignoredRetry.dispatches[0]?.status).toBe("ignored_active_subject");

    setClock("2026-09-09T10:02:00.001Z");
    const late = triggers.acceptAuthenticatedEvent(
      event("fact-late", "delivery-late", {
        fields: { action: "opened", repositoryId: "repo-late", headSha: "sha-late" },
      }),
    );
    expect(late.dispatches[0]?.status).toBe("ignored_stale");
    db.close();
  });

  test("recovers a run created before dispatch acknowledgement and bounds retries", async () => {
    const { db, triggers, setClock } = fixture();
    const accepted = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-1"));
    const dispatch = accepted.dispatches[0]!;
    const runs = new Map<
      string,
      {
        id: string;
        workflowId: string;
        workflowVersion: number;
        workflowDigest: string;
        inputs: Readonly<Record<string, unknown>>;
        startedBy: WorkflowActor;
        triggerProvenance: Record<string, unknown>;
      }
    >();
    const crashedClaim = triggers.claimDispatches({ owner: "crashed-worker", leaseMs: 1_000 })[0]!;
    const provenance = workflowTriggerRunProvenance(crashedClaim, accepted.receipt);
    runs.set(crashedClaim.runId, {
      id: crashedClaim.runId,
      workflowId: crashedClaim.workflowId,
      workflowVersion: crashedClaim.workflowVersion,
      workflowDigest: crashedClaim.workflowDigest,
      inputs: crashedClaim.inputs,
      startedBy: SYSTEM,
      triggerProvenance: provenance,
    });
    setClock("2026-09-09T10:00:01.001Z");
    let starts = 0;
    const service = createWorkflowTriggerService({
      store: triggers,
      owner: "worker-1",
      baseBackoffMs: 1,
      resolveRuntimeSelection: async () => ({
        contextId: "context-1",
        providerInstanceId: "provider-1",
        runtimeMode: "auto",
      }),
      getRun: async (runId) => runs.get(runId),
      startRun: async (request) => {
        starts += 1;
        runs.set(request.runId, {
          id: request.runId,
          workflowId: request.workflowId,
          workflowVersion: request.version,
          workflowDigest: request.workflowDigest,
          inputs: request.inputs,
          startedBy: request.startedBy,
          triggerProvenance: request.trigger,
        });
      },
    });
    expect(await service.processAvailable()).toBe(1);
    expect(triggers.getDispatch(dispatch.id)).toMatchObject({ status: "started", attempts: 2 });
    expect(starts).toBe(0);

    const other = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-2", {
        fields: { action: "opened", repositoryId: "repo-2", headSha: "sha-2" },
      }),
    ).dispatches[0]!;
    const failing = createWorkflowTriggerService({
      store: triggers,
      owner: "worker-2",
      maxAttempts: 1,
      baseBackoffMs: 0,
      resolveRuntimeSelection: async () => {
        throw new Error("profile unavailable");
      },
      getRun: async () => undefined,
      startRun: async () => undefined,
    });
    expect(await failing.processAvailable()).toBe(1);
    expect(triggers.getDispatch(other.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "profile unavailable",
    });
    db.close();
  });

  test("releases a subject reservation when its exact run terminalized before acknowledgement", () => {
    const { db, definitions, triggers } = fixture();
    const accepted = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-1"));
    const dispatch = triggers.claimDispatches({ owner: "crashed-worker" })[0]!;
    const version = definitions.getWorkflowVersion("review", dispatch.workflowVersion)!;
    const provenance = workflowTriggerRunProvenance(dispatch, accepted.receipt);
    const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => "attempt" });
    runs.createRun({
      runId: dispatch.runId,
      versionSnapshot: {
        workflowId: version.workflowId,
        version: version.version,
        digest: version.digest,
        sourceDraftRevision: version.sourceDraftRevision,
        executableSnapshot: version.executableSnapshot,
        executable: version.executable,
      },
      resolvedExecutions: {},
      inputs: dispatch.inputs,
      startedBy: accepted.receipt.actor,
      createdAt: T0,
      triggerProvenance: provenance,
      transactionPrecondition: triggers.runStartPrecondition({
        dispatchId: dispatch.id,
        owner: "crashed-worker",
        claimAttempt: dispatch.attempts,
      }),
    });
    runs.cancelRun(dispatch.runId, "terminal before acknowledgement", SYSTEM, T0);

    const next = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-2", {
        fields: { action: "opened", repositoryId: "repo-1", headSha: "sha-2" },
      }),
    );
    expect(triggers.getDispatch(dispatch.id)?.status).toBe("completed");
    expect(next.dispatches[0]?.status).toBe("pending");
    db.close();
  });

  test("does not release a reservation for a terminal run with mismatched inputs or provenance", () => {
    const { db, definitions, triggers } = fixture();
    const accepted = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-1"));
    const dispatch = triggers.claimDispatches({ owner: "miswired-worker" })[0]!;
    const version = definitions.getWorkflowVersion("review", dispatch.workflowVersion)!;
    const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => "attempt" });
    runs.createRun({
      runId: dispatch.runId,
      versionSnapshot: {
        workflowId: version.workflowId,
        version: version.version,
        digest: version.digest,
        sourceDraftRevision: version.sourceDraftRevision,
        executableSnapshot: version.executableSnapshot,
        executable: version.executable,
      },
      resolvedExecutions: {},
      inputs: { ...dispatch.inputs, headSha: "different-input" },
      startedBy: accepted.receipt.actor,
      createdAt: T0,
      triggerProvenance: {
        ...workflowTriggerRunProvenance(dispatch, accepted.receipt),
        factId: "different-fact",
      },
    });
    runs.cancelRun(dispatch.runId, "terminal mismatched run", SYSTEM, T0);

    const next = triggers.acceptAuthenticatedEvent(
      event("fact-2", "delivery-2", {
        fields: { action: "opened", repositoryId: "repo-1", headSha: "sha-2" },
      }),
    );
    expect(triggers.getDispatch(dispatch.id)?.status).toBe("leased");
    expect(next.dispatches[0]).toMatchObject({
      status: "ignored_active_subject",
      priorDispatchId: dispatch.id,
    });
    db.close();
  });

  test("rejects async run preconditions before inserting any run", () => {
    const { db, definitions, triggers } = fixture();
    const version = definitions.getWorkflowVersion("review", 1)!;
    const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => "attempt" });
    expect(() =>
      runs.createRun({
        runId: "async-precondition-run",
        versionSnapshot: {
          workflowId: version.workflowId,
          version: version.version,
          digest: version.digest,
          sourceDraftRevision: version.sourceDraftRevision,
          executableSnapshot: version.executableSnapshot,
          executable: version.executable,
        },
        resolvedExecutions: {},
        inputs: { repositoryId: "repo-1", headSha: "sha" },
        startedBy: SYSTEM,
        createdAt: T0,
        transactionPrecondition: async () => undefined,
      }),
    ).toThrow(/must be synchronous/u);
    expect(runs.getRun("async-precondition-run")).toBeUndefined();

    const accepted = triggers.acceptAuthenticatedEvent(event("fact-guard", "delivery-guard"));
    const dispatch = triggers.claimDispatches({ owner: "guarded-worker" })[0]!;
    const provenance = workflowTriggerRunProvenance(dispatch, accepted.receipt);
    expect(() =>
      runs.createRun({
        runId: dispatch.runId,
        versionSnapshot: {
          workflowId: version.workflowId,
          version: version.version,
          digest: version.digest,
          sourceDraftRevision: version.sourceDraftRevision,
          executableSnapshot: version.executableSnapshot,
          executable: version.executable,
        },
        resolvedExecutions: {},
        inputs: { ...dispatch.inputs, headSha: "substituted-after-resolution" },
        startedBy: accepted.receipt.actor,
        createdAt: T0,
        triggerProvenance: provenance,
        transactionPrecondition: triggers.runStartPrecondition({
          dispatchId: dispatch.id,
          owner: "guarded-worker",
          claimAttempt: dispatch.attempts,
        }),
      }),
    ).toThrow(expect.objectContaining({ code: "lease_lost" }));
    expect(runs.getRun(dispatch.runId)).toBeUndefined();
    db.close();
  });

  test("fences a stale worker after another claim generation exhausts the dispatch", async () => {
    const { db, definitions, triggers, setClock } = fixture();
    const dispatch = triggers.acceptAuthenticatedEvent(event("fact-1", "delivery-1"))
      .dispatches[0]!;
    let resumeResolution!: () => void;
    const resolutionGate = new Promise<void>((resolve) => {
      resumeResolution = resolve;
    });
    const runs = new Map<string, never>();
    let starts = 0;
    const firstWorker = createWorkflowTriggerService({
      store: triggers,
      owner: "worker-1",
      resolveRuntimeSelection: async () => {
        await resolutionGate;
        return {
          contextId: "context-1",
          providerInstanceId: "provider-1",
          runtimeMode: "auto" as const,
        };
      },
      getRun: async (runId) => runs.get(runId),
      startRun: async (request, transaction) => {
        const version = definitions.getWorkflowVersion("review", request.version)!;
        transaction.transactionPrecondition({
          runId: request.runId,
          versionSnapshot: {
            workflowId: version.workflowId,
            version: version.version,
            digest: version.digest,
            sourceDraftRevision: version.sourceDraftRevision,
            executableSnapshot: version.executableSnapshot,
            executable: version.executable,
          },
          inputs: request.inputs,
          startedBy: request.startedBy,
          triggerProvenance: request.trigger,
        });
        starts += 1;
      },
    });
    const suspended = firstWorker.processAvailable();
    expect(triggers.getDispatch(dispatch.id)).toMatchObject({
      status: "leased",
      attempts: 1,
      leaseOwner: "worker-1",
    });

    setClock("2026-09-09T10:00:30.001Z");
    const secondWorker = createWorkflowTriggerService({
      store: triggers,
      owner: "worker-2",
      maxAttempts: 2,
      resolveRuntimeSelection: async () => {
        throw new Error("exhausted by current owner");
      },
      getRun: async () => undefined,
      startRun: async () => undefined,
    });
    expect(await secondWorker.processAvailable()).toBe(1);
    expect(triggers.getDispatch(dispatch.id)).toMatchObject({
      status: "failed",
      attempts: 2,
    });
    expect(triggers.getDispatch(dispatch.id)?.leaseOwner).toBeUndefined();

    resumeResolution();
    expect(await suspended).toBe(1);
    expect(starts).toBe(0);
    expect(triggers.getDispatch(dispatch.id)?.status).toBe("failed");
    db.close();
  });

  test("rejects unsupported normalized and runtime-policy shapes", () => {
    const { db, triggers } = fixture();
    expect(() =>
      triggers.acceptAuthenticatedEvent(
        event("fact-unknown", "delivery-unknown", {
          fields: {
            action: "opened",
            repositoryId: "repo-1",
            headSha: "sha",
            rawProviderPayload: { secret: true },
          },
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "event_invalid" }));
    expect(() =>
      triggers.acceptAuthenticatedEvent(
        event("fact-missing-subject", "delivery-missing-subject", {
          fields: { action: "opened", headSha: "sha" },
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "event_invalid" }));
    db.close();

    const contractWithoutRepository: WorkflowExternalEventContract = {
      ...EVENT_CONTRACT,
      repositorySubject: undefined,
    };
    const unsupported = fixture({ contract: contractWithoutRepository });
    expect(() =>
      unsupported.triggers.acceptAuthenticatedEvent(event("fact-policy", "delivery-policy")),
    ).toThrow(WorkflowTriggerStoreError);
    unsupported.db.close();

    const splitContract: WorkflowExternalEventContract = {
      capabilityId: "pull_request.split_subject",
      version: 1,
      fields: [
        { id: "action", schema: { type: "string" } },
        { id: "subjectId", schema: { type: "string" } },
        { id: "trustedRepositoryId", schema: { type: "string" } },
        { id: "headSha", schema: { type: "string" } },
      ],
      subjectKeyField: "subjectId",
      repositorySubject: { repositoryIdField: "trustedRepositoryId" },
    };
    const split = fixture({
      contract: splitContract,
      trigger: externalTrigger({
        eventContract: { capabilityId: splitContract.capabilityId, version: 1 },
        inputBindings: [
          { fieldId: "trustedRepositoryId", inputId: "repositoryId" },
          { fieldId: "headSha", inputId: "headSha" },
        ],
      }),
    });
    expect(() =>
      split.triggers.acceptAuthenticatedEvent(
        event("fact-missing-repository", "delivery-missing-repository", {
          contract: { capabilityId: splitContract.capabilityId, version: 1 },
          fields: { action: "opened", subjectId: "pr-1", headSha: "sha" },
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "event_invalid" }));
    split.db.close();
  });

  test("forwards the trusted trigger guard through the production scheduler transaction", async () => {
    const { db, definitions } = fixture();
    let idSequence = 0;
    const runs = createWorkflowExecutionStore({
      db,
      now: () => T0,
      newId: () => `trusted-start-${++idSequence}`,
    });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: [],
      resolveAgentExecution: async ({ request, step }) => ({
        hostId: "host-1",
        contextId: request.execution.contextId,
        runtimeAdapter: "codex-cli",
        providerInstanceId: request.execution.providerInstanceId,
        providerTransport: "codex-app-server",
        providerConfigDigest: "provider-config-digest",
        runtimeMode: request.execution.runtimeMode,
        profileId: step.execution.profileId,
        capabilityReferences: step.execution.capabilityReferences,
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        authority: step.execution.authority,
        limits: step.execution.limits,
      }),
      dispatchAgent: async (request) => ({
        id: `executor-${request.effect.runId}`,
        effectId: request.effect.id,
        runId: request.effect.runId,
        stepId: request.stepId,
        attempt: request.attempt,
        attemptFence: `executor-fence-${request.effect.runId}`,
        state: "running",
        request,
        execution: request.execution,
        createdAt: T0,
        updatedAt: T0,
      }),
      now: () => T0,
      newId: () => "unused-run-id",
      ownerId: "trusted-start-test",
    });
    const version = definitions.getWorkflowVersion("review", 1)!;
    const request = {
      workflowId: "review",
      version: 1,
      inputs: { repositoryId: "repo-1", headSha: "sha-1" },
      execution: {
        contextId: "context-1",
        providerInstanceId: "provider-1",
        runtimeMode: "approval-required" as const,
      },
    };
    const provenance = {
      dispatchId: "dispatch-1",
      receiptId: "receipt-1",
      triggerId: "pull-request-opened",
      contract: { capabilityId: EVENT_CONTRACT.capabilityId, version: 1 },
      integrationId: "github-main",
      factId: "fact-1",
    };

    await expect(
      scheduler.startSnapshot(request, SYSTEM, version, "rejected-run", {
        transactionPrecondition: () => {
          throw new Error("stale trigger lease");
        },
        triggerProvenance: provenance,
      }),
    ).rejects.toThrow("stale trigger lease");
    expect(runs.getRun("rejected-run")).toBeUndefined();

    let observedCandidate:
      | Parameters<
          NonNullable<
            NonNullable<Parameters<typeof scheduler.startSnapshot>[4]>["transactionPrecondition"]
          >
        >[0]
      | undefined;
    const accepted = await scheduler.startSnapshot(request, SYSTEM, version, "accepted-run", {
      transactionPrecondition: (candidate) => {
        observedCandidate = candidate;
      },
      triggerProvenance: provenance,
    });
    expect(observedCandidate).toEqual(
      expect.objectContaining({
        runId: "accepted-run",
        inputs: request.inputs,
        startedBy: SYSTEM,
        triggerProvenance: provenance,
      }),
    );
    expect(observedCandidate?.versionSnapshot.digest).toBe(version.digest);
    expect(accepted.triggerProvenance).toEqual(provenance);
    expect(runs.getRun("accepted-run")?.triggerProvenance).toEqual(provenance);
    db.close();
  });

  test("keeps an external-only activated version off the public manual start path", async () => {
    const { db, definitions } = fixture();
    const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => "unused" });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: [],
      resolveAgentExecution: async () => {
        throw new Error("manual start must be refused before runtime resolution");
      },
      dispatchAgent: async () => {
        throw new Error("manual start must be refused before dispatch");
      },
      now: () => T0,
      newId: () => "manual-run",
      ownerId: "manual-test",
    });
    await expect(
      scheduler.start(
        {
          workflowId: "review",
          inputs: { repositoryId: "repo-1", headSha: "sha" },
          execution: {
            contextId: "context-1",
            providerInstanceId: "provider-1",
            runtimeMode: "auto",
          },
        },
        AUTHOR,
      ),
    ).rejects.toMatchObject({ code: "preflight_failed" });
    db.close();
  });
});
