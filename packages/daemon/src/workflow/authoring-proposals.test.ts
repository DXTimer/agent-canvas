import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { WorkflowExecutableDocument } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowStore } from "./store";
import { createWorkflowAuthoringProposalStore } from "./authoring-proposals";

const executable: WorkflowExecutableDocument = {
  documentSchemaVersion: 1,
  title: "Review request",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
  steps: [
    {
      id: "review",
      kind: "decision",
      title: "Review",
      question: "Approve?",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [],
      inputSchema: { type: "object" },
      outcomes: [
        { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
        { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
        { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
      ],
    },
  ],
};
const actor = { kind: "human" as const, id: "control:test" };
const request = {
  goal: "Review requests",
  hostId: "host-a",
  runtimeAdapter: "claude-code" as const,
  providerInstanceId: "claude-sdk",
};

function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const workflows = createWorkflowStore({ db, now: () => "2026-09-22T00:00:00.000Z" });
  const proposals = createWorkflowAuthoringProposalStore(db, workflows);
  return { db, workflows, proposals };
}

describe("staged workflow authoring", () => {
  test("persists a proposal before a session or saved workflow exists, and saves once", () => {
    const { workflows, proposals } = fixture();
    const created = proposals.create(request);
    expect(proposals.list().map((item) => item.id)).toEqual([created.id]);
    expect(workflows.listWorkflows()).toHaveLength(0);
    const candidate = proposals.update(created.id, {
      expectedRevision: 0,
      executable,
      layout: { steps: [], groups: [] },
    });
    expect(candidate.revision).toBe(1);
    expect(() =>
      proposals.update(created.id, {
        expectedRevision: 0,
        mutations: [{ type: "move_step", stepId: "review", x: 2, y: 3 }],
      }),
    ).toThrow();
    const saved = proposals.save(created.id, 1, actor);
    expect(saved.savedWorkflowId).toBe(`authored-${created.id}`);
    expect(proposals.save(created.id, 1, actor).savedWorkflowId).toBe(saved.savedWorkflowId);
    expect(workflows.listWorkflows()).toHaveLength(1);
    expect(proposals.list()).toHaveLength(0);
  });

  test("stages edits and refuses to overwrite a newer saved draft", () => {
    const { workflows, proposals } = fixture();
    workflows.createWorkflowDraft({ workflowId: "existing", executable, actor });
    const created = proposals.create({
      ...request,
      workflowId: "existing",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
    });
    const updated = proposals.update(created.id, {
      expectedRevision: 0,
      mutations: [{ type: "move_step", stepId: "review", x: 12, y: 30 }],
    });
    expect(workflows.getWorkflowDraft("existing")?.layout.steps).toEqual([]);
    workflows.mutateWorkflowDraft({
      workflowId: "existing",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "other",
      mutations: [{ type: "move_step", stepId: "review", x: 10, y: 10 }],
      actor,
    });
    expect(() => proposals.save(created.id, updated.revision, actor)).toThrow();
    const rebased = proposals.rebase(created.id, updated.revision);
    expect(rebased.baseLayoutRevision).toBe(1);
    expect(proposals.save(created.id, rebased.revision, actor).savedWorkflowId).toBe("existing");
    expect(workflows.getWorkflowDraft("existing")?.layout.steps[0]).toMatchObject({ x: 12, y: 30 });
  });

  test("retains an unfinished proposal after a failed launch and supports retry binding", () => {
    const { db, workflows, proposals } = fixture();
    const created = proposals.create(request);
    expect(proposals.list()).toHaveLength(1);
    const resumed = createWorkflowAuthoringProposalStore(db, workflows);
    expect(resumed.get(created.id).goal).toBe(request.goal);
    resumed.bindLaunch(created.id, "failed-operation", "reserved-session");
    expect(resumed.get(created.id).sessionId).toBe("reserved-session");
    expect(() => resumed.bindLaunch(created.id, "other-operation", "other-session")).toThrow();
    resumed.bindLaunch(created.id, "retry-operation", "retry-session", true);
    expect(proposals.get(created.id)).toMatchObject({
      launchOperationId: "retry-operation",
      sessionId: "retry-session",
    });
    expect(workflows.listWorkflows()).toHaveLength(0);
  });

  test("rejects an invalid candidate on Save and preserves it for correction", () => {
    const { workflows, proposals } = fixture();
    const created = proposals.create(request);
    const invalid = proposals.update(created.id, {
      expectedRevision: 0,
      executable: { ...executable, title: "" },
    });
    expect(invalid.issues.some((issue) => issue.code === "title_required")).toBe(true);
    expect(() => proposals.save(created.id, invalid.revision, actor)).toThrow();
    expect(workflows.listWorkflows()).toHaveLength(0);
    expect(proposals.get(created.id).savedWorkflowId).toBeUndefined();
    const fixed = proposals.update(created.id, {
      expectedRevision: invalid.revision,
      executable,
    });
    expect(proposals.save(created.id, fixed.revision, actor).savedWorkflowId).toBeTruthy();
  });

  test("competing graph edits require the latest proposal revision", () => {
    const { proposals } = fixture();
    const created = proposals.create(request);
    const candidate = proposals.update(created.id, { expectedRevision: 0, executable });
    const userEdit = proposals.update(created.id, {
      expectedRevision: candidate.revision,
      mutations: [{ type: "move_step", stepId: "review", x: 24, y: 48 }],
    });
    expect(() =>
      proposals.update(created.id, {
        expectedRevision: candidate.revision,
        mutations: [{ type: "move_step", stepId: "review", x: 80, y: 90 }],
      }),
    ).toThrow("Proposal changed");
    expect(proposals.get(created.id).layout?.steps[0]).toMatchObject({ x: 24, y: 48 });
    const agentEdit = proposals.update(created.id, {
      expectedRevision: userEdit.revision,
      mutations: [{ type: "move_step", stepId: "review", x: 80, y: 90 }],
    });
    expect(agentEdit.layout?.steps[0]).toMatchObject({ x: 80, y: 90 });
  });
});
