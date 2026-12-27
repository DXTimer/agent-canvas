import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WORKFLOW_EXTRACTION_AGENT_OPERATIONS,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type AgentSessionOrchestrationOperation,
  type SessionRecord,
  type SubmitWorkflowExtractionDraftRequest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowImprovementSourceSnapshot,
} from "@agent-canvas/shared";
import {
  reserveWorkflowExtractionRequestSchema,
  submitWorkflowExtractionDraftRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-extraction";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowExtraction } from "../db/schema-migrations";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createAgentSessionOrchestrationCapabilities } from "../sessions/agent-session-orchestration-capabilities";
import { insertSessionLaunch } from "../sessions/launch-store";
import { createWorkflowExtractionActions } from "./extraction-actions";
import { createWorkflowExtractionStore } from "./extraction-store";
import { createWorkflowImprovementStore } from "./improvement-store";

const AT = "2026-09-09T00:00:00.000Z";
const HUMAN: WorkflowActor = { kind: "human", id: "human-1" };
const AGENT: WorkflowActor = { kind: "agent", id: "authoring-session" };

function executable(title = "Extracted triage workflow"): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title,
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

function evaluationCase() {
  return {
    id: "case-extracted-1",
    revision: 1 as const,
    title: "Produces a successful triage step",
    inputs: {},
    expected: {
      evaluator: { id: "workflow-output-assertions" as const, version: 1 as const },
      assertions: [
        {
          id: "triage-completes",
          operator: "equals" as const,
          target: { kind: "step_status" as const, stepId: "triage" },
          expected: "completed",
        },
      ],
    },
  };
}

function submission(overrides: Partial<SubmitWorkflowExtractionDraftRequest> = {}) {
  return {
    expectedGeneration: 2,
    idempotencyKey: "submit-1",
    executable: executable(),
    rationale: "Retains the repeatable triage path and omits provider-specific debugging.",
    evaluationCases: [evaluationCase()],
    ...overrides,
  } satisfies SubmitWorkflowExtractionDraftRequest;
}

function open() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowExtraction(db);
  db.prepare(
    `INSERT INTO filesystem_contexts
     (id, host_id, path, type, label, created_at, last_used_at)
     VALUES ('context-1', 'host-1', '/workspace', 'repo_main', 'Workspace', ?, ?)`,
  ).run(AT, AT);
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES ('authoring-session', 'host-1', 'context-1', 'codex-cli', 'running',
             'Extract workflow', 'Use scoped extraction tools', ?, ?)`,
  ).run(AT, AT);
  let id = 0;
  const store = createWorkflowExtractionStore({
    db,
    now: () => AT,
    newId: () => `workflow-extraction-${++id}`,
  });
  return { db, store };
}

function reserve(store: ReturnType<typeof createWorkflowExtractionStore>) {
  return store.reserve({
    idempotencyKey: "reserve-1",
    targetWorkflowId: "extracted-triage",
    authoringContextId: "context-1",
    sourcePlan: {
      included: [{ kind: "session", sessionId: "source-session" }],
      excluded: [{ kind: "session", sessionId: "excluded-session" }],
    },
    directives: {
      retain: ["Repeatable triage path", "Typed inputs and outputs"],
      omit: ["Debug chatter", "Provider-specific identifiers"],
    },
    requestedBy: HUMAN,
  });
}

function sourceSnapshot(
  db: Database,
  options: { id?: string; sessionId?: string } = {},
): WorkflowImprovementSourceSnapshot {
  const sessionId = options.sessionId ?? "source-session";
  const sources: WorkflowImprovementSourceSnapshot["sources"] = [
    {
      kind: "session",
      sessionId,
      revision: "2026-09-08T23:00:00.000Z",
      digest: `sha256:${"b".repeat(64)}`,
    },
    {
      kind: "event",
      eventId: "event-1",
      sessionId,
      digest: `sha256:${"c".repeat(64)}`,
    },
  ];
  const facts = [{ key: "session.status", value: "stopped" }];
  const summary = "One stopped source session and its bounded structural facts.";
  const digest = `sha256:${createHash("sha256")
    .update(canonicalWorkflowJson({ sources, facts, summary, createdBy: AGENT }))
    .digest("hex")}`;
  const snapshot: WorkflowImprovementSourceSnapshot = {
    id: options.id ?? "source-snapshot-1",
    digest,
    sources,
    facts,
    summary,
    createdBy: AGENT,
    createdAt: AT,
    provenanceState: "resolved",
  };
  db.prepare(
    `INSERT INTO workflow_improvement_source_snapshots
     (id, digest, sources_json, facts_json, summary, created_by_json, created_at, provenance_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'resolved')`,
  ).run(
    snapshot.id,
    snapshot.digest,
    canonicalWorkflowJson(snapshot.sources),
    canonicalWorkflowJson(snapshot.facts),
    snapshot.summary,
    canonicalWorkflowJson(snapshot.createdBy),
    snapshot.createdAt,
  );
  return snapshot;
}

function insertAuthoringAuthority(
  db: Database,
  extraction: ReturnType<typeof reserve>,
  options: {
    operationId?: string;
    sessionId?: string;
    launchIdempotencyKey?: string;
    requestContextId?: string;
    purposeExtractionId?: string;
    purposeTargetWorkflowId?: string;
    operations?: AgentSessionOrchestrationOperation[];
  } = {},
) {
  const operationId = options.operationId ?? `launch-${extraction.id}`;
  const sessionId = options.sessionId ?? AGENT.id;
  insertSessionLaunch(db, {
    id: operationId,
    idempotencyKey: options.launchIdempotencyKey ?? extraction.launchIdempotencyKey,
    requestHash: `sha256:${"e".repeat(64)}`,
    request: {
      contextId: options.requestContextId ?? extraction.authoringContextId,
      runtimeAdapter: "codex-cli",
      prompt: "Use only extraction-scoped context and submit tools.",
      workflowExtraction: {
        extractionId: options.purposeExtractionId ?? extraction.id,
        targetWorkflowId: options.purposeTargetWorkflowId ?? extraction.targetWorkflowId,
        reservationGeneration: 0,
      },
    },
    hostId: "host-1",
    repositoryKey: "host-1:/workspace",
    reservedSessionId: sessionId,
    phase: "ready",
    message: "Ready.",
    sessionId,
    attempt: 1,
    cancelRequested: false,
    createdAt: AT,
    updatedAt: AT,
    completedAt: AT,
  });
  const session = {
    id: sessionId,
    hostId: "host-1",
    contextId: extraction.authoringContextId,
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Extract workflow",
    prompt: "Use scoped extraction tools",
    createdAt: AT,
    updatedAt: AT,
  } satisfies SessionRecord;
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => AT,
  });
  const issued = capabilities.issue(session, {
    operations: options.operations ?? [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS],
  });
  return {
    launchOperationId: operationId,
    orchestrationCapabilityId: issued.capability.id,
  };
}

function bind(
  store: ReturnType<typeof createWorkflowExtractionStore>,
  db: Database,
  extraction = store.get("workflow-extraction-1")!,
) {
  const authority = insertAuthoringAuthority(db, extraction);
  return store.bindAuthoringSession({
    extractionId: extraction.id,
    expectedGeneration: 0,
    ...authority,
  });
}

function ready(store: ReturnType<typeof createWorkflowExtractionStore>, db: Database) {
  const extraction = reserve(store);
  bind(store, db, extraction);
  const snapshot = sourceSnapshot(db);
  store.attachSourceSnapshot({
    extractionId: "workflow-extraction-1",
    expectedGeneration: 1,
    snapshotId: snapshot.id,
    snapshotDigest: snapshot.digest,
    actor: AGENT,
  });
}

describe("workflow extraction contracts and durable store", () => {
  test("lists jobs deterministically with context filtering and a bounded limit", () => {
    const { db, store } = open();
    db.prepare(
      `INSERT INTO filesystem_contexts
       (id, host_id, path, type, label, created_at, last_used_at)
       VALUES ('context-2', 'host-1', '/workspace-two', 'repo_main', 'Workspace two', ?, ?)`,
    ).run(AT, AT);

    const reserveIn = (
      idempotencyKey: string,
      targetWorkflowId: string,
      authoringContextId: string,
    ) =>
      store.reserve({
        idempotencyKey,
        targetWorkflowId,
        authoringContextId,
        sourcePlan: {
          included: [{ kind: "session", sessionId: `source-${idempotencyKey}` }],
          excluded: [],
        },
        directives: { retain: [], omit: [] },
        requestedBy: HUMAN,
      });

    const first = reserveIn("list-1", "list-target-1", "context-1");
    const second = reserveIn("list-2", "list-target-2", "context-2");
    const third = reserveIn("list-3", "list-target-3", "context-1");

    expect(store.list({}).map((job) => job.id)).toEqual([third.id, second.id, first.id]);
    expect(store.list({ authoringContextId: "context-1" }).map((job) => job.id)).toEqual([
      third.id,
      first.id,
    ]);
    expect(store.list({ limit: 1 }).map((job) => job.id)).toEqual([third.id]);
    expect(() => store.list({ limit: 101 })).toThrow("integer from 1 to 100");
    db.close();
  });

  test("reserves a canonical plan and atomically submits one inactive draft with provenance and a case", () => {
    const { db, store } = open();
    const first = reserve(store);
    expect(reserve(store)).toEqual(first);
    expect(() =>
      store.reserve({
        idempotencyKey: "reserve-1",
        targetWorkflowId: "different-target",
        authoringContextId: first.authoringContextId,
        sourcePlan: first.sourcePlan,
        directives: first.directives,
        requestedBy: HUMAN,
      }),
    ).toThrow("different request");
    expect(first).toMatchObject({ state: "reserved", generation: 0 });

    bind(store, db, first);
    const snapshot = sourceSnapshot(db);
    store.attachSourceSnapshot({
      extractionId: first.id,
      expectedGeneration: 1,
      snapshotId: snapshot.id,
      snapshotDigest: snapshot.digest,
      actor: AGENT,
    });
    const request = submission();
    const result = store.submit({ extractionId: first.id, ...request, actor: AGENT });

    expect(result).toMatchObject({
      replayed: false,
      extraction: { state: "submitted", generation: 3 },
      workflow: { id: "extracted-triage", createdBy: AGENT },
      draft: { workflowId: "extracted-triage", revision: 0, layoutRevision: 0 },
      provenance: {
        extractionId: first.id,
        workflowId: "extracted-triage",
        sourceSnapshotId: snapshot.id,
        sourcePlan: first.sourcePlan,
        directives: first.directives,
        createdBy: AGENT,
        provenanceState: "computed",
      },
      evaluationCases: [
        {
          id: "case-extracted-1",
          revision: 1,
          workflowId: "extracted-triage",
          sourceSnapshotIds: [snapshot.id],
          createdBy: AGENT,
        },
      ],
    });
    expect(result.workflow.activeVersion).toBeUndefined();
    expect(result.provenance.initialExecutableDigest).toBe(
      workflowExecutableDigest(request.executable),
    );
    expect(result.provenance.initialExecutable).toEqual(request.executable);
    db.prepare("UPDATE workflow_drafts SET executable_json = ? WHERE workflow_id = ?").run(
      canonicalWorkflowJson(executable("Edited after extraction")),
      first.targetWorkflowId,
    );
    expect(store.getProvenance(first.targetWorkflowId)?.initialExecutable).toEqual(
      request.executable,
    );
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(AGENT.id);
    expect(store.submit({ extractionId: first.id, ...request, actor: AGENT })).toMatchObject({
      replayed: true,
      extraction: { id: first.id },
    });
    expect(() =>
      store.submit({
        extractionId: first.id,
        ...submission({ executable: executable("Changed bytes") }),
        actor: AGENT,
      }),
    ).toThrow("different bytes");
    expect(() =>
      store.submit({
        extractionId: first.id,
        ...request,
        actor: { kind: "human", id: AGENT.id },
      }),
    ).toThrow("different bytes");
    expect(() =>
      db.prepare("UPDATE workflow_extraction_jobs SET last_error = 'rewrite'").run(),
    ).toThrow("immutable");
    expect(() => db.prepare("DELETE FROM workflow_extraction_jobs").run()).toThrow(
      "permanent outside a portable restore",
    );
    expect(() =>
      db.prepare("UPDATE workflow_extraction_provenance SET rationale = 'rewrite'").run(),
    ).toThrow("immutable");
    db.exec("DROP TRIGGER workflow_extraction_provenance_immutable");
    db.prepare(
      "UPDATE workflow_extraction_provenance SET initial_executable_json = ? WHERE workflow_id = ?",
    ).run(canonicalWorkflowJson(executable("Tampered historical bytes")), first.targetWorkflowId);
    expect(() => store.getProvenance(first.targetWorkflowId)).toThrow("verified digest");
    db.close();
  });

  test("rolls the draft, cases, provenance, and terminal transition back together", () => {
    const { db, store } = open();
    ready(store, db);
    db.exec(`
      CREATE TRIGGER inject_extraction_case_failure
      BEFORE INSERT ON workflow_evaluation_cases
      BEGIN
        SELECT RAISE(ABORT, 'injected evaluation case failure');
      END;
    `);

    expect(() =>
      store.submit({ extractionId: "workflow-extraction-1", ...submission(), actor: AGENT }),
    ).toThrow("injected evaluation case failure");
    expect(store.get("workflow-extraction-1")).toMatchObject({
      state: "reserved",
      generation: 2,
    });
    expect(db.prepare("SELECT id FROM workflow_records").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM workflow_evaluation_cases").all()).toEqual([]);
    expect(db.prepare("SELECT extraction_id FROM workflow_extraction_provenance").all()).toEqual(
      [],
    );
    db.close();
  });

  test("rejects target collisions, wrong sessions, and stale transition fences", () => {
    const { db, store } = open();
    const extraction = reserve(store);
    expect(() =>
      store.reserve({
        idempotencyKey: "reserve-overlap",
        targetWorkflowId: "overlap-target",
        authoringContextId: extraction.authoringContextId,
        sourcePlan: {
          included: [{ kind: "session", sessionId: "same-session" }],
          excluded: [{ kind: "session", sessionId: "same-session" }],
        },
        directives: extraction.directives,
        requestedBy: HUMAN,
      }),
    ).toThrow("unique and disjoint");
    expect(() =>
      store.reserve({
        idempotencyKey: "reserve-2",
        targetWorkflowId: extraction.targetWorkflowId,
        authoringContextId: extraction.authoringContextId,
        sourcePlan: extraction.sourcePlan,
        directives: extraction.directives,
        requestedBy: HUMAN,
      }),
    ).toThrow("already reserved");
    db.prepare(
      `INSERT INTO workflow_records
       (id, title, active_version, created_by_json, created_at, updated_at)
       VALUES ('existing-workflow', 'Existing', NULL, ?, ?, ?)`,
    ).run(canonicalWorkflowJson(HUMAN), AT, AT);
    expect(() =>
      store.reserve({
        idempotencyKey: "reserve-existing",
        targetWorkflowId: "existing-workflow",
        authoringContextId: extraction.authoringContextId,
        sourcePlan: extraction.sourcePlan,
        directives: extraction.directives,
        requestedBy: HUMAN,
      }),
    ).toThrow("already exists");
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        launchOperationId: "missing-launch",
        orchestrationCapabilityId: "missing-capability",
      }),
    ).toThrow("ready daemon-owned receipt");
    bind(store, db, extraction);
    const snapshot = sourceSnapshot(db);
    expect(() =>
      store.attachSourceSnapshot({
        extractionId: extraction.id,
        expectedGeneration: 1,
        snapshotId: snapshot.id,
        snapshotDigest: snapshot.digest,
        actor: { kind: "agent", id: "other-session" },
      }),
    ).toThrow("bound authoring session");
    expect(() =>
      store.attachSourceSnapshot({
        extractionId: extraction.id,
        expectedGeneration: 0,
        snapshotId: snapshot.id,
        snapshotDigest: snapshot.digest,
        actor: AGENT,
      }),
    ).toThrow("generation conflict");
    store.attachSourceSnapshot({
      extractionId: extraction.id,
      expectedGeneration: 1,
      snapshotId: snapshot.id,
      snapshotDigest: snapshot.digest,
      actor: AGENT,
    });
    expect(() =>
      store.submit({
        extractionId: extraction.id,
        ...submission(),
        actor: { kind: "agent", id: "other-session" },
      }),
    ).toThrow("bound authoring session");
    expect(() =>
      store.submit({
        extractionId: extraction.id,
        ...submission({ expectedGeneration: 1 }),
        actor: AGENT,
      }),
    ).toThrow("generation conflict");
    db.close();
  });

  test("binds only a live session from this extraction's launch receipt and restricted capability", () => {
    const { db, store } = open();
    const extraction = reserve(store);
    const wrongPurpose = insertAuthoringAuthority(db, extraction, {
      purposeExtractionId: "another-extraction",
    });
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...wrongPurpose,
      }),
    ).toThrow("ready daemon-owned receipt");
    db.prepare("DELETE FROM session_launch_operations WHERE id = ?").run(
      wrongPurpose.launchOperationId,
    );
    db.prepare("DELETE FROM agent_session_orchestration_capabilities WHERE id = ?").run(
      wrongPurpose.orchestrationCapabilityId,
    );

    const authority = insertAuthoringAuthority(db, extraction);
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(AGENT.id);
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toThrow("lifecycle state");
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(AGENT.id);
    db.prepare(
      `INSERT INTO filesystem_contexts
       (id, host_id, path, type, label, created_at, last_used_at)
       VALUES ('context-2', 'host-1', '/other', 'repo_main', 'Other', ?, ?)`,
    ).run(AT, AT);
    db.prepare("UPDATE sessions SET context_id = 'context-2' WHERE id = ?").run(AGENT.id);
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toThrow("wrong context");
    db.prepare("UPDATE sessions SET context_id = 'context-1' WHERE id = ?").run(AGENT.id);
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET operations_json = ? WHERE id = ?",
    ).run(canonicalWorkflowJson(["workflow.read"]), authority.orchestrationCapabilityId);
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toThrow("extraction-only capability");
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET operations_json = ? WHERE id = ?",
    ).run(
      canonicalWorkflowJson(WORKFLOW_EXTRACTION_AGENT_OPERATIONS),
      authority.orchestrationCapabilityId,
    );
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET expires_at = 'not-a-timestamp' WHERE id = ?",
    ).run(authority.orchestrationCapabilityId);
    expect(() =>
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toThrow("extraction-only capability");
    db.prepare(
      "UPDATE agent_session_orchestration_capabilities SET expires_at = '2026-09-09T08:00:00.000Z' WHERE id = ?",
    ).run(authority.orchestrationCapabilityId);
    expect(
      store.bindAuthoringSession({
        extractionId: extraction.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toMatchObject({
      authoringSessionId: AGENT.id,
      launchOperationId: authority.launchOperationId,
      orchestrationCapabilityId: authority.orchestrationCapabilityId,
      generation: 1,
    });
    const snapshot = sourceSnapshot(db);
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(AGENT.id);
    expect(() =>
      store.attachSourceSnapshot({
        extractionId: extraction.id,
        expectedGeneration: 1,
        snapshotId: snapshot.id,
        snapshotDigest: snapshot.digest,
        actor: AGENT,
      }),
    ).toThrow("lifecycle state");
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(AGENT.id);

    const second = store.reserve({
      idempotencyKey: "reserve-second",
      targetWorkflowId: "second-target",
      authoringContextId: "context-1",
      sourcePlan: extraction.sourcePlan,
      directives: extraction.directives,
      requestedBy: HUMAN,
    });
    expect(() =>
      store.bindAuthoringSession({
        extractionId: second.id,
        expectedGeneration: 0,
        ...authority,
      }),
    ).toThrow("ready daemon-owned receipt");
    db.close();
  });

  test("does not return fresh context when authority stops during an idempotent snapshot replay", async () => {
    const { db, store } = open();
    const extraction = reserve(store);
    bind(store, db, extraction);
    const snapshot = sourceSnapshot(db);
    store.attachSourceSnapshot({
      extractionId: extraction.id,
      expectedGeneration: 1,
      snapshotId: snapshot.id,
      snapshotDigest: snapshot.digest,
      actor: AGENT,
    });
    const capabilityId = store.get(extraction.id)!.orchestrationCapabilityId!;
    let invalidate: "stop" | "revoke" = "stop";
    const actions = createWorkflowExtractionActions({
      store,
      assertLocalWritable: () => undefined,
      assertSourceAccess: () => undefined,
      resolveSources: () => {
        if (invalidate === "stop") {
          db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(AGENT.id);
        } else {
          db.prepare(
            `UPDATE agent_session_orchestration_capabilities
             SET state = 'revoked', revoked_at = ? WHERE id = ?`,
          ).run(AT, capabilityId);
        }
        return {
          snapshot,
          context: {
            ephemeral: true as const,
            sources: [
              {
                selection: { kind: "session" as const, sessionId: "source-session" },
                contentDigest: `sha256:${"d".repeat(64)}`,
                content: { fresh: "must-not-return" },
                redactions: [],
                truncated: false,
              },
            ],
            limitations: [],
          },
        };
      },
    });

    await expect(
      actions.resolveContext(extraction.id, { expectedGeneration: 2 }, AGENT),
    ).rejects.toThrow("lifecycle state");
    expect(store.get(extraction.id)).toMatchObject({ generation: 2 });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(AGENT.id);
    invalidate = "revoke";
    await expect(
      actions.resolveContext(extraction.id, { expectedGeneration: 2 }, AGENT),
    ).rejects.toThrow("extraction-only capability");
    expect(store.get(extraction.id)).toMatchObject({ generation: 2 });
    db.close();
  });

  test("checks included and excluded access but passes only included roots to source capture", async () => {
    const { db, store } = open();
    const extraction = reserve(store);
    bind(store, db, extraction);
    const snapshot = sourceSnapshot(db);
    const access: string[] = [];
    let resolvedSelections: unknown;
    const actions = createWorkflowExtractionActions({
      store,
      assertLocalWritable: () => undefined,
      assertSourceAccess: ({ selection }) => access.push(JSON.stringify(selection)),
      resolveSources: (selections) => {
        resolvedSelections = selections;
        return {
          snapshot,
          context: {
            ephemeral: true,
            sources: [
              {
                selection: { kind: "session", sessionId: "source-session" },
                contentDigest: `sha256:${"d".repeat(64)}`,
                content: { summary: "sanitized only" },
                redactions: ["credential_patterns"],
                truncated: false,
              },
            ],
            limitations: [],
          },
        };
      },
    });
    const resolved = await actions.resolveContext(extraction.id, { expectedGeneration: 1 }, AGENT);

    expect(access).toEqual([
      JSON.stringify({ kind: "session", sessionId: "source-session" }),
      JSON.stringify({ kind: "session", sessionId: "excluded-session" }),
    ]);
    expect(resolvedSelections).toEqual([{ kind: "session", sessionId: "source-session" }]);
    expect(JSON.stringify(resolved.context)).not.toContain("excluded-session");
    expect(resolved.extraction).toMatchObject({ generation: 2, sourceSnapshotId: snapshot.id });
    db.close();
  });

  test("composes the real source store for a target workflow that does not exist yet", async () => {
    const { db, store } = open();
    db.prepare(
      `INSERT INTO sessions
       (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
       VALUES ('source-session', 'host-1', 'context-1', 'codex-cli', 'stopped',
               'Source session', 'Keep this bounded source context.', ?, ?)`,
    ).run(AT, AT);
    const extraction = reserve(store);
    bind(store, db, extraction);
    const improvements = createWorkflowImprovementStore({
      db,
      now: () => AT,
      newId: (prefix) => `${prefix}-composed`,
    });
    const actions = createWorkflowExtractionActions({
      store,
      assertLocalWritable: () => undefined,
      assertSourceAccess: () => undefined,
      resolveSources: (selections, actor) =>
        improvements.resolveUnboundSourceMaterial(selections, actor),
    });

    expect(
      db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(extraction.targetWorkflowId),
    ).toBeNull();
    const resolved = await actions.resolveContext(extraction.id, { expectedGeneration: 1 }, AGENT);

    expect(resolved.snapshot.sources).toEqual([
      expect.objectContaining({ kind: "session", sessionId: "source-session" }),
    ]);
    expect(resolved.extraction).toMatchObject({
      generation: 2,
      sourceSnapshotId: resolved.snapshot.id,
    });
    expect(
      db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(extraction.targetWorkflowId),
    ).toBeNull();
    db.close();
  });

  test("rejects a resolver object whose persisted snapshot has different or excluded roots", async () => {
    const { db, store } = open();
    const extraction = reserve(store);
    bind(store, db, extraction);
    const persisted = sourceSnapshot(db, { sessionId: "excluded-session" });
    const returned: WorkflowImprovementSourceSnapshot = {
      ...persisted,
      sources: [
        {
          kind: "session",
          sessionId: "source-session",
          revision: "2026-09-08T23:00:00.000Z",
          digest: `sha256:${"f".repeat(64)}`,
        },
      ],
    };
    const actions = createWorkflowExtractionActions({
      store,
      assertLocalWritable: () => undefined,
      assertSourceAccess: () => undefined,
      resolveSources: () => ({
        snapshot: returned,
        context: {
          ephemeral: true,
          sources: [
            {
              selection: { kind: "session", sessionId: "source-session" },
              contentDigest: `sha256:${"d".repeat(64)}`,
              content: {},
              redactions: [],
              truncated: false,
            },
          ],
          limitations: [],
        },
      }),
    });
    await expect(
      actions.resolveContext(extraction.id, { expectedGeneration: 1 }, AGENT),
    ).rejects.toThrow("does not match the extraction's included roots");
    expect(store.get(extraction.id)).toMatchObject({ generation: 1 });
    expect(store.get(extraction.id)?.sourceSnapshotId).toBeUndefined();
    db.close();
  });

  test("strict public schemas reject caller-owned actor and provenance fields", () => {
    const reservation = {
      idempotencyKey: "reserve-1",
      targetWorkflowId: "extracted-triage",
      authoringContextId: "context-1",
      sourcePlan: {
        included: [{ kind: "session", sessionId: "source-session" }],
        excluded: [],
      },
      directives: { retain: [], omit: [] },
    };
    expect(reserveWorkflowExtractionRequestSchema.safeParse(reservation).success).toBe(true);
    expect(
      reserveWorkflowExtractionRequestSchema.safeParse({ ...reservation, actor: HUMAN }).success,
    ).toBe(false);
    expect(
      submitWorkflowExtractionDraftRequestSchema.safeParse({
        ...submission(),
        provenance: { sourceSnapshotId: "forged" },
      }).success,
    ).toBe(false);
  });
});
