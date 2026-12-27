import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  SessionLaunchResponse,
  StartSessionRequest,
  WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { workflowDependencyEdgeId } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSelectedWorkflowAuthoringActions } from "./selected-authoring";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T00:00:00.000Z";

const executable: WorkflowExecutableDocument = {
  documentSchemaVersion: 1,
  title: "Selected authoring fixture",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  steps: [
    {
      id: "review",
      kind: "decision",
      title: "Review",
      question: "Continue?",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [],
      inputSchema: { type: "object" },
      outcomes: [
        { id: "continue", label: "Continue", response: "approve", runOutcome: "continue" },
      ],
    },
    {
      id: "publish",
      kind: "decision",
      title: "Publish",
      question: "Publish?",
      dependsOn: ["review"],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [],
      inputSchema: { type: "object" },
      outcomes: [{ id: "publish", label: "Publish", response: "approve", runOutcome: "continue" }],
    },
  ],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
};

function fixture(document: WorkflowExecutableDocument = executable) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createWorkflowStore({ db, now: () => T0 });
  store.createWorkflowDraft({
    workflowId: "selected-authoring",
    executable: document,
    actor: { kind: "human", id: "operator" },
  });
  const requests: StartSessionRequest[] = [];
  const actions = createSelectedWorkflowAuthoringActions({
    store,
    // This is the injection seam for the normal durable session queue. It is a
    // unit test double, not provider or harness acceptance evidence.
    launchAuthoringSession: async (_idempotencyKey, request) => {
      requests.push(request);
      return {
        operation: {
          id: "launch-1",
          idempotencyKey: "launch-key",
          hostId: "host-1",
          repositoryKey: "context-1",
          reservedSessionId: "session-1",
          phase: "queued",
          message: "Queued",
          attempt: 0,
          createdAt: T0,
          updatedAt: T0,
        },
      } satisfies SessionLaunchResponse;
    },
  });
  return { actions, requests, store };
}

describe("selected workflow authoring", () => {
  test("resolves a canonical selected dependency and launches through the injected queue seam", async () => {
    const { actions, requests } = fixture();

    const response = await actions.start("selected-authoring", {
      idempotencyKey: "selected-edge-launch",
      expectedRevision: 0,
      selection: { kind: "edge", edgeId: workflowDependencyEdgeId("review", "publish") },
      objective: "Clarify the review handoff.",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "provider-1",
      hostId: "host-1",
      contextId: "context-1",
    });

    expect(response.operation.reservedSessionId).toBe("session-1");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      mode: "real",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "provider-1",
      hostId: "host-1",
      contextId: "context-1",
    });
    expect(requests[0]?.prompt).toContain('"sourceStepId":"review"');
    expect(requests[0]?.prompt).toContain("Do not activate or run the workflow.");
  });

  test("resolves a colon-bearing dependency identity without selecting its collision", async () => {
    const collisionExecutable: WorkflowExecutableDocument = {
      ...executable,
      steps: [
        { ...executable.steps[0]!, id: "a:b", title: "Source with colon", dependsOn: [] },
        { ...executable.steps[0]!, id: "a", title: "Plain source", dependsOn: [] },
        { ...executable.steps[1]!, id: "c", title: "Plain target", dependsOn: ["a:b"] },
        { ...executable.steps[1]!, id: "b:c", title: "Target with colon", dependsOn: ["a"] },
      ],
    };
    const { actions, requests } = fixture(collisionExecutable);

    await actions.start("selected-authoring", {
      idempotencyKey: "colon-edge",
      expectedRevision: 0,
      selection: {
        kind: "edge",
        edgeId: workflowDependencyEdgeId("a", "b:c"),
      },
      objective: "Inspect only the selected edge.",
      runtimeAdapter: "codex-cli",
    });

    expect(workflowDependencyEdgeId("a:b", "c")).not.toBe(workflowDependencyEdgeId("a", "b:c"));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.prompt).toContain('"sourceStepId":"a","targetStepId":"b:c"');
    expect(requests[0]?.prompt).not.toContain('"sourceStepId":"a:b","targetStepId":"c"');
  });

  test("refuses stale revisions and selections before anything reaches the launch seam", async () => {
    const { actions, requests } = fixture();

    await expect(
      actions.start("selected-authoring", {
        idempotencyKey: "stale-revision",
        expectedRevision: 1,
        selection: { kind: "node", nodeId: "review" },
        objective: "Rename it.",
        runtimeAdapter: "codex-cli",
      }),
    ).rejects.toThrow(/revision changed/u);
    await expect(
      actions.start("selected-authoring", {
        idempotencyKey: "stale-edge",
        expectedRevision: 0,
        selection: { kind: "edge", edgeId: workflowDependencyEdgeId("missing", "publish") },
        objective: "Reconnect it.",
        runtimeAdapter: "codex-cli",
      }),
    ).rejects.toThrow(/no longer present/u);
    expect(requests).toHaveLength(0);
  });
});
