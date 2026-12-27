import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowExecutionRun, WorkflowExecutableDocument } from "@agent-canvas/shared";
import { parseWorkflowStartInputs } from "./WorkflowStartInputs";
import { WorkflowRunInspector } from "./WorkflowRunInspector";

const executable: WorkflowExecutableDocument = {
  documentSchemaVersion: 1,
  title: "Inspect a change",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [
    { id: "summary", title: "Summary", schema: { type: "string" }, required: true },
    { id: "options", title: "Options", schema: { type: "object" } },
  ],
  outputs: [],
  steps: [
    {
      id: "report",
      kind: "agent",
      title: "Write report",
      objective: "Write a report.",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [],
      execution: {
        profileId: "provider-1",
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

const run: WorkflowExecutionRun = {
  id: "run-1",
  workflowId: "workflow-1",
  workflowVersion: 1,
  workflowDigest: "workflow-digest",
  status: "succeeded",
  versionSnapshot: {
    workflowId: "workflow-1",
    version: 1,
    digest: "workflow-digest",
    sourceDraftRevision: 1,
    executableSnapshot: JSON.stringify(executable),
    executable,
  },
  resolvedExecutions: {},
  resolvedActions: {},
  inputs: { summary: "Inspect the change", options: { depth: 2 } },
  outputs: { markdown: "# Run report\n\nEverything passed." },
  steps: [
    {
      runId: "run-1",
      stepId: "report",
      kind: "agent",
      status: "succeeded",
      attempt: 1,
      inputs: { summary: "Inspect the change" },
      outputs: { markdown: "# Run report\n\nEverything passed." },
      updatedAt: "2026-09-09T00:00:00.000Z",
    },
  ],
  attempts: [
    {
      id: "attempt-1",
      runId: "run-1",
      stepId: "report",
      attempt: 1,
      effectId: "effect-1",
      status: "succeeded",
      executorId: "executor-1",
      execution: {
        hostId: "host-1",
        contextId: "context-1",
        runtimeAdapter: "codex-cli",
        providerInstanceId: "provider-1",
        providerTransport: "cli",
        providerConfigDigest: "provider-digest",
        runtimeMode: "approval-required",
        profileId: "provider-1",
        capabilityReferences: [],
        skillReferences: [],
        mcpReferences: [],
        authority: { mode: "read_only" },
        limits: {},
      },
      startedAt: "2026-09-09T00:00:00.000Z",
      updatedAt: "2026-09-09T00:01:00.000Z",
      completedAt: "2026-09-09T00:01:00.000Z",
    },
  ],
  decisions: [
    {
      id: "decision-1",
      runId: "run-1",
      stepId: "report",
      status: "resolved",
      question: "Publish the report?",
      inputSchema: { type: "object" },
      outcomes: [],
      response: { audience: "Engineering" },
      decidedBy: { kind: "human", id: "user-1" },
      requestedAt: "2026-09-09T00:00:00.000Z",
      resolvedAt: "2026-09-09T00:01:00.000Z",
    },
  ],
  evidence: [
    {
      id: "evidence-1",
      runId: "run-1",
      stepId: "report",
      kind: "structured_result",
      state: "valid",
      value: { passed: true },
      applicability: {
        kind: "workflow_version",
        workflowId: "workflow-1",
        version: 1,
        digest: "workflow-digest",
      },
      observedAt: "2026-09-09T00:01:00.000Z",
    },
  ],
  artifacts: [
    {
      id: "artifact-1",
      runId: "run-1",
      stepId: "report",
      kind: "markdown",
      name: "Run report",
      mediaType: "text/markdown",
      content: "# Run report\n\nEverything passed.",
      digest: "artifact-digest",
      applicability: {
        kind: "workflow_version",
        workflowId: "workflow-1",
        version: 1,
        digest: "workflow-digest",
      },
      createdAt: "2026-09-09T00:01:00.000Z",
    },
  ],
  startedBy: { kind: "human", id: "user-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:01:00.000Z",
  completedAt: "2026-09-09T00:01:00.000Z",
};

describe("workflow run inspection components", () => {
  test("uses JSON fallback and suppresses a typed request until inputs validate", () => {
    const invalid = parseWorkflowStartInputs(executable.inputs, {
      summary: "Inspect the change",
      options: "not-json",
    });
    expect(invalid.inputs).toBeUndefined();
    expect(invalid.issues.options).toBe("Enter valid JSON for this input.");

    const valid = parseWorkflowStartInputs(executable.inputs, {
      summary: "Inspect the change",
      options: '{"depth":2}',
    });
    expect(valid.inputs).toEqual({ summary: "Inspect the change", options: { depth: 2 } });
  });

  test("renders provenance and Markdown reports without disabled report inputs", () => {
    const markup = renderToStaticMarkup(
      <WorkflowRunInspector
        run={run}
        executorSessions={[
          { executorId: "executor-1", sessionId: "session-1", label: "Authoring session" },
        ]}
        onOpenSession={() => undefined}
      />,
    );

    expect(markup).toContain("Run report");
    expect(markup).toContain("Open linked session: Authoring session");
    expect(markup).toContain("Artifact provenance");
    expect(markup).not.toContain("textarea");
  });
});
