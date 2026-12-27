import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  SessionLaunchOperation,
  SessionRecord,
  WorkflowExtractionJob,
  WorkflowExtractionProvenance,
} from "@agent-canvas/shared";
import { renderToStaticMarkup } from "react-dom/server";
import {
  WorkflowExtractionPanel,
  WorkflowExtractionRecentJobs,
  refreshWorkflowExtractionAuthoring,
} from "./WorkflowExtractionPanel";

const reservedJob: WorkflowExtractionJob = {
  id: "extraction-1",
  idempotencyKey: "reserve-1",
  requestDigest: "request-digest",
  targetWorkflowId: "release-review",
  authoringContextId: "context-1",
  launchIdempotencyKey: "launch-1",
  state: "reserved",
  generation: 0,
  sourcePlan: {
    included: [{ kind: "session", sessionId: "session-1" }],
    excluded: [{ kind: "session", sessionId: "session-2" }],
  },
  directives: {
    retain: ["Keep the approval checkpoint"],
    omit: ["Omit credentials"],
  },
  requestedBy: { kind: "human", id: "operator" },
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
};

describe("WorkflowExtractionPanel", () => {
  test("refreshes an active launch through detail GET without starting authoring again", async () => {
    const queuedLaunch = {
      id: "launch-1",
      idempotencyKey: "launch-key-1",
      hostId: "host-1",
      contextId: "context-1",
      repositoryKey: "repo-1",
      reservedSessionId: "session-author",
      phase: "starting_runtime",
      message: "Starting runtime",
      attempt: 1,
      createdAt: "2026-09-09T00:00:00.000Z",
      updatedAt: "2026-09-09T00:00:01.000Z",
    } satisfies SessionLaunchOperation;
    const bound = {
      ...reservedJob,
      generation: 1,
      authoringSessionId: "session-author",
      launchOperationId: "launch-1",
    };
    const submitted = {
      ...bound,
      state: "submitted" as const,
      sourceSnapshotId: "snapshot-1",
      sourceSnapshotDigest: "snapshot-digest",
      initialExecutableDigest: "executable-digest",
      completedAt: "2026-09-09T00:00:03.000Z",
    };
    const provenance = {
      extractionId: submitted.id,
      workflowId: submitted.targetWorkflowId,
      sourceSnapshotId: "snapshot-1",
      sourceSnapshotDigest: "snapshot-digest",
      sourcePlan: submitted.sourcePlan,
      directives: submitted.directives,
      initialExecutable: {
        documentSchemaVersion: 2,
        title: "Release review",
        triggers: [{ id: "manual" as const, kind: "manual" as const }],
        inputs: [],
        outputs: [],
        steps: [],
        dataBindings: [],
        policies: { failureMode: "fail_fast" as const },
      },
      initialExecutableDigest: "executable-digest",
      evaluationCases: [{ id: "case-1", revision: 1 }],
      rationale: "Recovered the durable review sequence.",
      createdBy: { kind: "agent" as const, id: "session-author" },
      createdAt: "2026-09-09T00:00:03.000Z",
      provenanceState: "computed" as const,
    } satisfies WorkflowExtractionProvenance;
    const calls: string[] = [];
    const readExtraction = async () => {
      calls.push("read");
      return { extraction: submitted, provenance };
    };

    const complete = await refreshWorkflowExtractionAuthoring({
      job: reservedJob,
      launch: queuedLaunch,
      readExtraction,
    });
    expect(complete).toEqual({ extraction: submitted, provenance, launch: queuedLaunch });
    expect(calls).toEqual(["read"]);
  });

  test("renders recent jobs as a deterministic selectable list", () => {
    const submitted = {
      ...reservedJob,
      id: "submitted",
      targetWorkflowId: "submitted-draft",
      state: "submitted" as const,
      updatedAt: "2026-09-09T00:02:00.000Z",
    };
    const markup = renderToStaticMarkup(
      <WorkflowExtractionRecentJobs
        jobs={[reservedJob, submitted]}
        selectedExtractionId="submitted"
        onSelect={() => undefined}
        onNew={() => undefined}
      />,
    );

    expect(markup).toContain("Recent extraction jobs");
    expect(markup.indexOf("submitted-draft")).toBeLessThan(markup.indexOf("release-review"));
    expect(markup).toContain('aria-current="true"');
    expect(markup).toContain("New extraction");
  });

  test("renders only session sources backed by a same-host context", () => {
    const contexts: FilesystemContextRecord[] = [
      {
        id: "context-1",
        hostId: "host-1",
        path: "/work/repo",
        type: "repo_worktree",
        label: "Repository worktree",
        createdAt: "2026-09-09T00:00:00.000Z",
        lastUsedAt: "2026-09-09T00:00:00.000Z",
      },
    ];
    const session = (id: string, hostId: string): SessionRecord => ({
      id,
      hostId,
      contextId: "context-1",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: `Source ${id}`,
      prompt: "Work",
      createdAt: "2026-09-09T00:00:00.000Z",
      updatedAt: "2026-09-09T00:00:00.000Z",
    });
    const markup = renderToStaticMarkup(
      <WorkflowExtractionPanel
        sessions={[session("available", "host-1"), session("wrong-host", "host-2")]}
        contexts={contexts}
        authoringTarget={{
          contextId: "context-1",
          contextLabel: "Repository worktree",
          runtimeAdapter: "codex-cli",
          providerInstanceId: "codex",
          providerLabel: "Codex",
        }}
        createIdempotencyKey={() => "reserve-1"}
        reserveExtraction={async () => ({ extraction: reservedJob })}
        startAuthoring={async () => {
          throw new Error("not called during render");
        }}
        readExtraction={async () => ({ extraction: reservedJob })}
      />,
    );

    expect(markup).toContain("Extract workflow from sessions");
    expect(markup).toContain("Source available");
    expect(markup).not.toContain("Source wrong-host");
    expect(markup).toContain("Reserve extraction");
    expect(markup).not.toContain("Activate");
  });

  test("shows an inactive submitted draft with public provenance and case references", () => {
    const submitted = {
      ...reservedJob,
      state: "submitted" as const,
      generation: 1,
      authoringSessionId: "session-author",
      sourceSnapshotId: "snapshot-1",
      sourceSnapshotDigest: "snapshot-digest",
      initialExecutableDigest: "executable-digest",
      completedAt: "2026-09-09T00:10:00.000Z",
    };
    const provenance = {
      extractionId: submitted.id,
      workflowId: submitted.targetWorkflowId,
      sourceSnapshotId: "snapshot-1",
      sourceSnapshotDigest: "snapshot-digest",
      sourcePlan: submitted.sourcePlan,
      directives: submitted.directives,
      initialExecutable: {
        documentSchemaVersion: 2,
        title: "Release review",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [],
        steps: [],
        dataBindings: [],
        policies: { failureMode: "fail_fast" },
      },
      initialExecutableDigest: "executable-digest",
      evaluationCases: [{ id: "case-1", revision: 1 }],
      rationale: "Recovered the durable review sequence.",
      createdBy: { kind: "agent", id: "session-author" },
      createdAt: "2026-09-09T00:10:00.000Z",
      provenanceState: "computed",
    } satisfies WorkflowExtractionProvenance;
    const markup = renderToStaticMarkup(
      <WorkflowExtractionPanel
        sessions={[]}
        contexts={[]}
        authoringTarget={{
          contextId: "context-1",
          contextLabel: "Repository worktree",
          runtimeAdapter: "codex-cli",
          providerInstanceId: "codex",
          providerLabel: "Codex",
        }}
        initialResult={{ extraction: submitted, provenance }}
        selectedExtractionId={submitted.id}
        onSelectExtraction={() => undefined}
        listExtractions={async () => ({ extractions: [submitted] })}
        reserveExtraction={async () => ({ extraction: reservedJob })}
        startAuthoring={async () => {
          throw new Error("not called during render");
        }}
        readExtraction={async () => ({ extraction: submitted, provenance })}
        onOpenSession={() => undefined}
        onOpenWorkflow={() => undefined}
      />,
    );

    expect(markup).toContain("Inactive draft ready for review");
    expect(markup).toContain("Review inactive draft");
    expect(markup).toContain("Recent extraction jobs");
    expect(markup).toContain('aria-current="true"');
    expect(markup).toContain("Submission provenance");
    expect(markup).toContain("case-1");
    expect(markup).toContain("Revision 1");
    expect(markup).not.toContain(">Activate<");
  });
});
