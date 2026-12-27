import { describe, expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  SessionRecord,
  WorkflowExtractionJob,
  WorkflowExtractionSourcePlan,
} from "@agent-canvas/shared";
import {
  assignWorkflowExtractionSource,
  buildWorkflowExtractionReservation,
  parseWorkflowExtractionDirectives,
  selectWorkflowExtractionJobId,
  sortWorkflowExtractionJobs,
  upsertWorkflowExtractionJob,
  workflowExtractionSessionSources,
  workflowExtractionSourceRole,
} from "./workflow-extraction-panel-model";

const extraction = (
  id: string,
  state: WorkflowExtractionJob["state"],
  updatedAt: string,
  authoringContextId = "ctx-a",
): WorkflowExtractionJob => ({
  id,
  idempotencyKey: `reserve-${id}`,
  requestDigest: `request-${id}`,
  targetWorkflowId: `workflow-${id}`,
  authoringContextId,
  launchIdempotencyKey: `launch-${id}`,
  state,
  generation: 0,
  sourcePlan: plan(["source"]),
  directives: { retain: [], omit: [] },
  requestedBy: { kind: "human", id: "operator" },
  createdAt: updatedAt,
  updatedAt,
});

const context = (id: string, hostId: string): FilesystemContextRecord => ({
  id,
  hostId,
  path: `/work/${id}`,
  type: "repo_worktree",
  label: `Context ${id}`,
  createdAt: "2026-09-09T00:00:00.000Z",
  lastUsedAt: "2026-09-09T00:00:00.000Z",
});

const session = (
  id: string,
  contextId: string,
  hostId: string,
  updatedAt = "2026-09-09T00:00:00.000Z",
): SessionRecord => ({
  id,
  contextId,
  hostId,
  runtimeAdapter: "codex-cli",
  status: "running",
  title: `Session ${id}`,
  prompt: "Do the work",
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt,
});

const plan = (included: string[], excluded: string[] = []): WorkflowExtractionSourcePlan => ({
  included: included.map((sessionId) => ({ kind: "session", sessionId })),
  excluded: excluded.map((sessionId) => ({ kind: "session", sessionId })),
});

describe("workflow extraction panel model", () => {
  test("offers only sessions whose context exists on the same host", () => {
    const sources = workflowExtractionSessionSources(
      [
        session("older", "ctx-a", "host-a", "2026-09-09T01:00:00.000Z"),
        session("newer", "ctx-a", "host-a", "2026-09-09T02:00:00.000Z"),
        session("wrong-host", "ctx-a", "host-b"),
        session("missing-context", "ctx-missing", "host-a"),
      ],
      [context("ctx-a", "host-a")],
    );

    expect(sources).toEqual([
      {
        selection: { kind: "session", sessionId: "newer" },
        label: "Session newer",
        description: "Context ctx-a · running",
      },
      {
        selection: { kind: "session", sessionId: "older" },
        label: "Session older",
        description: "Context ctx-a · running",
      },
    ]);
  });

  test("moves a source between mutually exclusive roles and enforces the include bound", () => {
    const source = { kind: "session" as const, sessionId: "source" };
    const excluded = assignWorkflowExtractionSource(plan([], ["source"]), source, "included");
    expect(excluded.error).toBeUndefined();
    expect(excluded.plan).toEqual(plan(["source"]));
    expect(workflowExtractionSourceRole(excluded.plan, source)).toBe("included");

    const full = plan(["one", "two", "three", "four", "five"]);
    expect(assignWorkflowExtractionSource(full, source, "included")).toEqual({
      plan: full,
      error: "Include at most 5 source sessions.",
    });
  });

  test("parses one explicit retain or omit directive per non-empty line", () => {
    expect(parseWorkflowExtractionDirectives(" Keep headings \n\nPreserve links\r\n")).toEqual([
      "Keep headings",
      "Preserve links",
    ]);
  });

  test("preserves a valid deep-link and otherwise selects the newest reserved job", () => {
    const jobs = [
      extraction("submitted-newest", "submitted", "2026-09-09T04:00:00.000Z"),
      extraction("reserved-older", "reserved", "2026-09-09T02:00:00.000Z"),
      extraction("reserved-newer", "reserved", "2026-09-09T03:00:00.000Z"),
      extraction("other-context", "reserved", "2026-09-09T05:00:00.000Z", "ctx-b"),
    ];

    expect(
      selectWorkflowExtractionJobId({
        jobs,
        authoringContextId: "ctx-a",
        selectedExtractionId: "submitted-newest",
      }),
    ).toBe("submitted-newest");
    expect(
      selectWorkflowExtractionJobId({
        jobs,
        authoringContextId: "ctx-a",
        selectedExtractionId: "missing",
      }),
    ).toBe("reserved-newer");
    expect(
      selectWorkflowExtractionJobId({
        jobs: jobs.filter((job) => job.state !== "reserved"),
        authoringContextId: "ctx-a",
      }),
    ).toBe("submitted-newest");
  });

  test("orders and upserts recent jobs deterministically", () => {
    const older = extraction("older", "reserved", "2026-09-09T01:00:00.000Z");
    const sameTimeA = extraction("a", "submitted", "2026-09-09T02:00:00.000Z");
    const sameTimeB = extraction("b", "submitted", "2026-09-09T02:00:00.000Z");
    expect(sortWorkflowExtractionJobs([older, sameTimeA, sameTimeB]).map((job) => job.id)).toEqual([
      "b",
      "a",
      "older",
    ]);
    expect(
      upsertWorkflowExtractionJob(
        [older, sameTimeA],
        extraction("older", "submitted", "2026-09-09T03:00:00.000Z"),
      ).map((job) => `${job.id}:${job.state}`),
    ).toEqual(["older:submitted", "a:submitted"]);
  });

  test("builds only the public reservation contract", () => {
    const result = buildWorkflowExtractionReservation({
      idempotencyKey: " reserve-1 ",
      targetWorkflowId: " extracted-release-review ",
      authoringContextId: " authoring-context ",
      sourcePlan: plan(["session-1"], ["session-2"]),
      retainText: "Keep the approval checkpoint\nPreserve evidence links",
      omitText: "Omit organization-specific credentials",
    });

    expect(result).toEqual({
      ok: true,
      request: {
        idempotencyKey: "reserve-1",
        targetWorkflowId: "extracted-release-review",
        authoringContextId: "authoring-context",
        sourcePlan: plan(["session-1"], ["session-2"]),
        directives: {
          retain: ["Keep the approval checkpoint", "Preserve evidence links"],
          omit: ["Omit organization-specific credentials"],
        },
      },
    });
    if (!result.ok) throw new Error("expected valid reservation");
    expect(Object.keys(result.request).sort()).toEqual([
      "authoringContextId",
      "directives",
      "idempotencyKey",
      "sourcePlan",
      "targetWorkflowId",
    ]);
    expect(result.request).not.toHaveProperty("objective");
    expect(result.request).not.toHaveProperty("requestedBy");
    expect(result.request).not.toHaveProperty("authoringSessionId");
    expect(result.request).not.toHaveProperty("sourceSnapshotId");
  });

  test("rejects missing, duplicate, and overlapping source intent", () => {
    const missing = buildWorkflowExtractionReservation({
      idempotencyKey: "reserve-1",
      targetWorkflowId: "workflow-1",
      authoringContextId: undefined,
      sourcePlan: plan([]),
      retainText: "same\nsame",
      omitText: "",
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("expected invalid reservation");
    expect(missing.errors).toContain("Select an available authoring context.");
    expect(missing.errors).toContain("Include at least 1 source session.");
    expect(missing.errors).toContain("Retain guidance contains a duplicate line.");

    const overlap = buildWorkflowExtractionReservation({
      idempotencyKey: "reserve-2",
      targetWorkflowId: "workflow-2",
      authoringContextId: "context-1",
      sourcePlan: plan(["session-1"], ["session-1"]),
      retainText: "",
      omitText: "",
    });
    expect(overlap.ok).toBe(false);
    if (overlap.ok) throw new Error("expected invalid reservation");
    expect(overlap.errors).toContain("A source cannot be both included and excluded.");
  });
});
