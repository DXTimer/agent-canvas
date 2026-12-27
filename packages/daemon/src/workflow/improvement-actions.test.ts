import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  type WorkflowActor,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowActions } from "./actions";
import {
  createWorkflowImprovementActions,
  createWorkflowImprovementSourceAccess,
} from "./improvement-actions";
import { createWorkflowImprovementStore } from "./improvement-store";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T06:00:00.000Z";
const AGENT: WorkflowActor = { kind: "agent", id: "author-session" };
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function executable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Improve summaries",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "summarize",
        title: "Summarize",
        kind: "agent",
        objective: "Summarize the change.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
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

function harness() {
  const directory = mkdtempSync(join(tmpdir(), "workflow-improvement-actions-"));
  temporaryDirectories.push(directory);
  const db = new Database(join(directory, "daemon.sqlite"));
  initializeDaemonDatabase(db);
  for (const [id, contextId] of [
    ["author-session", "context-a"],
    ["source-session", "context-a"],
    ["private-session", "context-b"],
  ]) {
    db.prepare(
      `INSERT INTO sessions
       (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
       VALUES (?, 'host-1', ?, 'claude-code', 'running', ?, 'prompt', ?, ?)`,
    ).run(id, contextId, id, T0, T0);
  }
  let sequence = 0;
  const workflowStore = createWorkflowStore({ db, now: () => T0 });
  workflowStore.createWorkflowDraft({
    workflowId: "summary",
    executable: executable(),
    actor: { kind: "human", id: "owner" },
  });
  const improvementStore = createWorkflowImprovementStore({
    db,
    now: () => T0,
    newId: (prefix) => `${prefix}-${++sequence}`,
  });
  const authoring = createWorkflowActions({
    store: workflowStore,
    assertLocalWritable: () => {},
    now: () => T0,
  });
  const actions = createWorkflowImprovementActions({
    store: improvementStore,
    workflowStore,
    authoring,
    assertLocalWritable: () => {},
    assertSourceAccess: createWorkflowImprovementSourceAccess({ db }),
  });
  return { db, workflowStore, improvementStore, actions };
}

describe("workflow improvement actions", () => {
  test("resolves only same-context agent sources with daemon-derived attribution", () => {
    const { actions } = harness();
    const resolved = actions.resolveSources(
      "summary",
      { selections: [{ kind: "session", sessionId: "source-session" }] },
      AGENT,
    );

    expect(resolved.snapshot.createdBy).toEqual(AGENT);
    expect(resolved.snapshot.provenanceState).toBe("resolved");
    expect(() =>
      actions.resolveSources(
        "summary",
        { selections: [{ kind: "session", sessionId: "private-session" }] },
        AGENT,
      ),
    ).toThrow(/outside this authoring session's context/u);
  });

  test("submits a review-only proposal and applies it explicitly through atomic authoring", () => {
    const { workflowStore, actions } = harness();
    const snapshot = actions.resolveSources(
      "summary",
      { selections: [{ kind: "session", sessionId: "source-session" }] },
      AGENT,
    ).snapshot;
    const submitted = actions.submitProposal(
      "summary",
      {
        baseDraftRevision: 0,
        baseLayoutRevision: 0,
        sourceSnapshotIds: [snapshot.id],
        mutations: [
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        rationale: "Keep independent summarization work moving.",
        evaluationCases: [
          {
            id: "summary-quality",
            revision: 1,
            title: "Produces an acceptable summary",
            inputs: {},
            expected: { accepted: true },
            sourceSnapshotIds: [snapshot.id],
          },
        ],
      },
      AGENT,
    );

    expect(submitted.proposal.createdBy).toEqual(AGENT);
    expect(submitted.proposal.proposedExecutableDigest).toMatch(/^fnv1a64:/u);
    expect(actions.listProposals("summary").sourceSnapshots).toEqual([snapshot]);
    expect(actions.getProposal("summary", submitted.proposal.id).sourceSnapshots).toEqual([
      snapshot,
    ]);
    expect(workflowStore.getWorkflowDraft("summary")?.revision).toBe(0);
    expect(workflowStore.getWorkflow("summary")?.activeVersion).toBeUndefined();

    const applied = actions.applyProposal(
      "summary",
      submitted.proposal.id,
      { expectedRevision: 0, expectedLayoutRevision: 0, clientMutationId: "apply-1" },
      { kind: "human", id: "reviewer" },
    );
    expect(applied.mutation.replayed).toBe(false);
    expect(workflowStore.getWorkflowDraft("summary")?.revision).toBe(1);
    expect(workflowStore.getWorkflow("summary")?.activeVersion).toBeUndefined();
    expect(actions.listProposals("summary").evaluationCases).toContainEqual(
      expect.objectContaining({ id: "summary-quality", revision: 1 }),
    );
    expect(actions.getProposal("summary", submitted.proposal.id).evaluationCases).toContainEqual(
      expect.objectContaining({ id: "summary-quality", revision: 1 }),
    );

    const replay = actions.applyProposal(
      "summary",
      submitted.proposal.id,
      { expectedRevision: 0, expectedLayoutRevision: 0, clientMutationId: "apply-1" },
      { kind: "human", id: "reviewer" },
    );
    expect(replay.mutation.replayed).toBe(true);
    expect(() =>
      actions.applyProposal(
        "summary",
        submitted.proposal.id,
        { expectedRevision: 0, expectedLayoutRevision: 0, clientMutationId: "apply-2" },
        { kind: "human", id: "reviewer" },
      ),
    ).toThrow(/stale \(draft_changed\)/u);
  });

  test("rolls proposal submission back when an evaluation case revision is invalid", () => {
    const { improvementStore, actions } = harness();
    const snapshot = actions.resolveSources(
      "summary",
      { selections: [{ kind: "session", sessionId: "source-session" }] },
      AGENT,
    ).snapshot;
    expect(() =>
      actions.submitProposal(
        "summary",
        {
          baseDraftRevision: 0,
          baseLayoutRevision: 0,
          sourceSnapshotIds: [snapshot.id],
          mutations: [
            { type: "replace_policies", policies: { failureMode: "continue_independent" } },
          ],
          rationale: "Evaluate before applying.",
          evaluationCases: [
            {
              id: "new-case",
              revision: 2,
              title: "Invalid first revision",
              inputs: {},
              expected: {},
              sourceSnapshotIds: [snapshot.id],
            },
          ],
        },
        AGENT,
      ),
    ).toThrow(/must append revision 1/u);
    expect(improvementStore.listProposals("summary")).toEqual([]);
  });

  test("resolves exact generic-run and artifact provenance without private payload columns", () => {
    const { db, actions } = harness();
    db.prepare(
      `INSERT INTO workflow_execution_runs
       (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
        resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at,
        completed_at)
       VALUES ('run-1', 'other-workflow', 3, 'fnv1a64:run-digest', 'succeeded', '{}', ?, ?, '{}', '{}', ?, ?, ?)`,
    ).run(
      JSON.stringify({ summarize: { contextId: "context-a", providerInstanceId: "provider-1" } }),
      JSON.stringify({ token: "private-value", topic: "release" }),
      T0,
      T0,
      T0,
    );
    db.prepare(
      `INSERT INTO workflow_execution_artifacts
       (id, run_id, step_id, kind, name, uri, content, digest, applicability_json, created_at)
       VALUES ('artifact-1', 'run-1', 'summarize', 'markdown', 'Report', '/private/path',
               'password=private-value', 'sha256:artifact', '{}', ?)`,
    ).run(T0);

    const resolved = actions.resolveSources(
      "summary",
      { selections: [{ kind: "workflow_run", runId: "run-1" }] },
      AGENT,
    );
    const snapshot = resolved.snapshot;
    expect(snapshot.sources).toContainEqual({
      kind: "artifact",
      artifactId: "artifact-1",
      runId: "run-1",
      digest: "sha256:artifact",
    });
    expect(snapshot.sources).toContainEqual(
      expect.objectContaining({
        kind: "workflow_run",
        runId: "run-1",
        workflowId: "other-workflow",
        version: 3,
        executableDigest: "fnv1a64:run-digest",
      }),
    );
    const persisted = JSON.stringify(snapshot.facts);
    expect(persisted).not.toContain("private-value");
    expect(persisted).not.toContain("/private/path");
    const transient = JSON.stringify(resolved.context);
    expect(transient).not.toContain("private-value");
    expect(transient).toContain("release");
    expect(transient).toContain("Report");
    expect(resolved.context.sources[0]?.redactions).toContain("credential_key_redacted");
    expect(resolved.context.ephemeral).toBe(true);
  });
});
