import { describe, expect, test } from "bun:test";
import type {
  GitHubPullRequestRecord,
  ProcedureRun,
  ProcedureRunStatus,
  StepRun,
} from "@agent-canvas/shared";
import {
  createSelectionGuard,
  decisionDeliveryId,
  evidenceRows,
  executorLinks,
  groupRunsByOutcome,
  isActiveRun,
  isLaunchablePullRequest,
  openDecisions,
  outcomeLabel,
  pullRequestChoices,
  retryableDelivery,
  runFrontier,
  runOutcome,
  shouldApplyResponse,
  shortSha,
  subjectLabel,
} from "./workstreams-view-model";

const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const T0 = "2026-08-16T12:00:00.000Z";

function step(overrides: Partial<StepRun> & Pick<StepRun, "stepId" | "status">): StepRun {
  return { kind: "agent", attempts: [], updatedAt: T0, ...overrides };
}

function run(overrides: Partial<ProcedureRun> = {}): ProcedureRun {
  return {
    id: "run-1",
    workstreamId: "ws-1",
    procedureId: "pull-request-readiness",
    procedureVersion: 1,
    procedureDigest: "fnv1a64:abc",
    subject: { kind: "pull_request", pullRequestId: "pr-1" },
    headSha: HEAD_A,
    status: "running",
    steps: [],
    evidence: [],
    decisions: [],
    appliedSignalKeys: [],
    revision: 0,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function pullRequest(overrides: Partial<GitHubPullRequestRecord> = {}): GitHubPullRequestRecord {
  return {
    id: "pr-1",
    githubHost: "github.com",
    repositoryId: "repo-1",
    repositoryFullName: "acme/widgets",
    number: 42,
    url: "https://github.com/acme/widgets/pull/42",
    title: "Add durable overseer",
    state: "open",
    isDraft: false,
    headRef: "feature/overseer",
    headSha: HEAD_A,
    baseRef: "main",
    createdAt: T0,
    updatedAt: T0,
    lastSyncedAt: T0,
    ...overrides,
  };
}

describe("durable outcome grouping", () => {
  test("groups by what the run needs and drops empty groups", () => {
    const groups = groupRunsByOutcome([
      run({ id: "a", status: "waiting" }),
      run({ id: "b", status: "gated" }),
      run({ id: "c", status: "gated" }),
      run({ id: "d", status: "succeeded" }),
    ]);
    expect(groups.map((group) => group.outcome)).toEqual(["gated", "waiting", "succeeded"]);
    expect(groups[0].runs.map((item) => item.id)).toEqual(["b", "c"]);
    // Groups are labeled by what they mean, not by the raw enum.
    expect(groups.map((group) => group.label)).toEqual([
      "Needs a decision",
      "Waiting on the world",
      "Ready",
    ]);
    expect(groups.some((group) => group.runs.length === 0)).toBe(false);
  });

  test("a cancelled run is grouped as stopped, not lost", () => {
    expect(runOutcome(run({ status: "cancelled" }))).toBe("failed");
    expect(outcomeLabel("failed")).toBe("Stopped");
    const groups = groupRunsByOutcome([run({ status: "cancelled" })]);
    expect(groups).toHaveLength(1);
    expect(groups[0].runs[0].status).toBe("cancelled");
  });

  test("rows carry a readable subject label rather than an opaque id", () => {
    const record = pullRequest();
    expect(subjectLabel(run(), [record])).toBe("acme/widgets #42");
    // With no PR record the id is still shortened, never dumped raw.
    expect(
      subjectLabel(
        run({ subject: { kind: "pull_request", pullRequestId: "0123456789abcdef" } }),
        [],
      ),
    ).toBe("Pull request 0123456789ab");
  });
});

describe("active-run semantics", () => {
  test("terminal statuses release the subject, non-terminal hold it", () => {
    const terminal: ProcedureRunStatus[] = ["succeeded", "failed", "cancelled"];
    for (const status of terminal) expect(isActiveRun(run({ status }))).toBe(false);
    const active: ProcedureRunStatus[] = ["running", "waiting", "gated"];
    for (const status of active) expect(isActiveRun(run({ status }))).toBe(true);
  });

  test("a cancelled run stops hiding its pull request", () => {
    const record = pullRequest();
    // Active run: the PR is governed and not offered again.
    expect(pullRequestChoices([record], [run({ status: "gated" })])).toEqual([]);
    // Cancelled is terminal — the daemon would accept a new run, so the
    // operator must be able to see the PR.
    const afterCancel = pullRequestChoices([record], [run({ status: "cancelled" })]);
    expect(afterCancel).toHaveLength(1);
    expect(afterCancel[0]).toMatchObject({ id: "pr-1", label: "acme/widgets #42" });
    expect(afterCancel[0].description).toContain("feature/overseer");
    expect(afterCancel[0].headSha).toBe(HEAD_A);
    // Same for the other terminal statuses.
    expect(pullRequestChoices([record], [run({ status: "succeeded" })])).toHaveLength(1);
    expect(pullRequestChoices([record], [run({ status: "failed" })])).toHaveLength(1);
  });

  test("merged and closed pull requests are never offered for a new run", () => {
    const merged = pullRequest({ id: "pr-merged", number: 1, state: "merged" });
    const closed = pullRequest({ id: "pr-closed", number: 2, state: "closed" });
    const open = pullRequest({ id: "pr-open", number: 3, state: "open" });
    const draft = pullRequest({ id: "pr-draft", number: 4, state: "draft" });

    const choices = pullRequestChoices([merged, closed, open, draft], []);
    expect(choices.map((choice) => choice.id)).toEqual(["pr-open", "pr-draft"]);
    expect(isLaunchablePullRequest(merged)).toBe(false);
    expect(isLaunchablePullRequest(closed)).toBe(false);
    expect(isLaunchablePullRequest(open)).toBe(true);
    expect(isLaunchablePullRequest(draft)).toBe(true);
  });

  test("the chooser shows the state so the choice is not blind", () => {
    const choices = pullRequestChoices([pullRequest({ state: "draft" })], []);
    expect(choices[0].description.startsWith("draft · ")).toBe(true);
  });

  test("state and governance filter independently", () => {
    const open = pullRequest({ id: "pr-open", state: "open" });
    const merged = pullRequest({ id: "pr-merged", number: 9, state: "merged" });

    // Governed open PR: hidden by the active run, not by its state.
    expect(
      pullRequestChoices(
        [open],
        [run({ subject: { kind: "pull_request", pullRequestId: "pr-open" }, status: "gated" })],
      ),
    ).toEqual([]);
    // A terminal run must NOT keep hiding an otherwise actionable PR.
    expect(
      pullRequestChoices(
        [open],
        [run({ subject: { kind: "pull_request", pullRequestId: "pr-open" }, status: "cancelled" })],
      ).map((choice) => choice.id),
    ).toEqual(["pr-open"]);
    // A merged PR stays out even when no run governs it at all.
    expect(pullRequestChoices([merged], [])).toEqual([]);
    // ...and even when its own run has gone terminal.
    expect(
      pullRequestChoices(
        [merged],
        [
          run({
            subject: { kind: "pull_request", pullRequestId: "pr-merged" },
            status: "succeeded",
          }),
        ],
      ),
    ).toEqual([]);
  });

  test("history for a merged pull request stays inspectable in the list", () => {
    // Only launch choices are filtered. A run whose PR later merged must still
    // group and label normally, or closing a PR would erase its oversight record.
    const mergedRun = run({
      id: "run-merged",
      status: "succeeded",
      subject: { kind: "pull_request", pullRequestId: "pr-merged" },
    });
    const merged = pullRequest({ id: "pr-merged", number: 9, state: "merged" });
    const groups = groupRunsByOutcome([mergedRun]);
    expect(groups).toHaveLength(1);
    expect(groups[0].runs.map((item) => item.id)).toEqual(["run-merged"]);
    expect(subjectLabel(mergedRun, [merged])).toBe("acme/widgets #9");
  });

  test("the choice is human readable and never asks for a pasted id", () => {
    const choices = pullRequestChoices([pullRequest()], []);
    expect(choices[0].label).toBe("acme/widgets #42");
    expect(choices[0].description).toBe("open · Add durable overseer · feature/overseer @ aaaaaaa");
    // The durable id and SHA travel with the choice, not through the operator.
    expect(choices[0].id).toBe("pr-1");
    expect(choices[0].headSha).toBe(HEAD_A);
  });
});

describe("frontier and evidence", () => {
  test("an open gate is the frontier and its question is the reason", () => {
    const gated = run({
      status: "gated",
      steps: [
        step({ stepId: "checks", status: "succeeded" }),
        step({ stepId: "merge_gate", status: "waiting_decision", decisionRequestId: "d-1" }),
      ],
      decisions: [
        {
          id: "d-1",
          stepId: "merge_gate",
          question: "Mark this pull request ready to merge?",
          options: [{ id: "ready", label: "Ready", outcome: "approve" }],
          status: "open",
          headSha: HEAD_A,
          requestedAt: T0,
        },
      ],
    });
    const frontier = runFrontier(gated);
    expect(frontier.step?.stepId).toBe("merge_gate");
    expect(frontier.label).toBe("merge gate");
    expect(frontier.reason).toBe("Mark this pull request ready to merge?");
    expect(openDecisions(gated)).toHaveLength(1);
  });

  test("in-flight work reports its attempt and head", () => {
    const running = run({
      steps: [
        step({
          stepId: "preview_smoke",
          status: "running",
          attempts: [{ attempt: 2, status: "running", headSha: HEAD_A, startedAt: T0 }],
        }),
      ],
    });
    expect(runFrontier(running).reason).toBe("Attempt 2 is in flight against aaaaaaa.");
  });

  test("evidence scope makes stale-at-this-head explicit", () => {
    const moved = run({
      headSha: HEAD_B,
      evidence: [
        {
          id: "e1",
          kind: "tests_passed",
          scope: { kind: "head_sha", headSha: HEAD_A },
          state: "invalidated",
          observedAt: T0,
        },
        {
          id: "e2",
          kind: "review_approved",
          scope: { kind: "head_sha", headSha: HEAD_B },
          state: "valid",
          observedAt: T0,
        },
        { id: "e3", kind: "merge_ready", scope: { kind: "run" }, state: "valid", observedAt: T0 },
      ],
    });
    const rows = evidenceRows(moved);
    expect(rows[0]).toMatchObject({ scopeLabel: "head aaaaaaa", isValidHere: false });
    expect(rows[1]).toMatchObject({ scopeLabel: "head bbbbbbb", isValidHere: true });
    expect(rows[2]).toMatchObject({ scopeLabel: "whole run", isValidHere: true });
  });

  test("executor links appear only where a session was actually recorded", () => {
    const linked = run({
      steps: [
        step({
          stepId: "preview_smoke",
          status: "succeeded",
          attempts: [
            { attempt: 1, status: "failed", headSha: HEAD_A, startedAt: T0 },
            {
              attempt: 2,
              status: "succeeded",
              headSha: HEAD_A,
              startedAt: T0,
              executor: { kind: "session", sessionId: "session-9" },
            },
          ],
        }),
      ],
    });
    expect(executorLinks(linked)).toEqual([
      { stepId: "preview_smoke", attempt: 2, sessionId: "session-9" },
    ]);
    // No executor recorded means no link is invented.
    expect(executorLinks(run())).toEqual([]);
  });

  test("shortSha keeps identifiers compact", () => {
    expect(shortSha(HEAD_A)).toBe("aaaaaaa");
  });
});

describe("decision delivery identity", () => {
  test("the same intent always produces the same delivery id", () => {
    const first = decisionDeliveryId("decision-1", "ready");
    const second = decisionDeliveryId("decision-1", "ready");
    expect(second).toBe(first);
    // A different option is a different intent.
    expect(decisionDeliveryId("decision-1", "hold")).not.toBe(first);
    // A different decision is a different intent.
    expect(decisionDeliveryId("decision-2", "ready")).not.toBe(first);
  });

  test("a resolved decision offers exactly the delivery it originally sent", () => {
    const retry = retryableDelivery({
      id: "d-1",
      stepId: "merge_gate",
      question: "Ready?",
      options: [
        { id: "ready", label: "Mark ready to merge", outcome: "approve" },
        { id: "hold", label: "Hold — not ready", outcome: "reject" },
      ],
      status: "resolved",
      selectedOptionId: "hold",
      headSha: HEAD_A,
      requestedAt: T0,
    });
    expect(retry).toEqual({
      decisionRequestId: "d-1",
      optionId: "hold",
      optionLabel: "Hold — not ready",
      deliveryId: "control-decision:d-1:hold",
    });
    // The retry reproduces the ORIGINAL intent's delivery id exactly.
    expect(retry?.deliveryId).toBe(decisionDeliveryId("d-1", "hold"));
  });

  test("a decision that cannot be mapped back to a real option offers no retry", () => {
    const base = {
      id: "d-1",
      stepId: "merge_gate",
      question: "Ready?",
      options: [{ id: "ready", label: "Ready", outcome: "approve" as const }],
      headSha: HEAD_A,
      requestedAt: T0,
    };
    // Still open: the normal option buttons own this, not a retry.
    expect(retryableDelivery({ ...base, status: "open" })).toBeUndefined();
    // Withdrawn by a head change: there is no choice to re-issue.
    expect(retryableDelivery({ ...base, status: "withdrawn" })).toBeUndefined();
    // Resolved with no recorded option.
    expect(retryableDelivery({ ...base, status: "resolved" })).toBeUndefined();
    // Resolved with an option the decision does not offer — re-issuing would
    // name an intent nobody expressed.
    expect(
      retryableDelivery({ ...base, status: "resolved", selectedOptionId: "ghost" }),
    ).toBeUndefined();
  });

  test("the id is derived, so it survives reload and restart without storage", () => {
    // Nothing random, nothing time-based: recomputing after a page reload or a
    // daemon restart yields the identical dedup key.
    expect(decisionDeliveryId("d", "o")).toBe("control-decision:d:o");
  });
});

describe("stale response ordering", () => {
  test("a slower response for an older selection never overwrites a newer one", () => {
    const current = { selectionKey: "run-2", appliedRequest: 5 };
    expect(shouldApplyResponse(current, { selectionKey: "run-1", request: 9 })).toBe(false);
    expect(shouldApplyResponse(current, { selectionKey: "run-2", request: 4 })).toBe(false);
    expect(shouldApplyResponse(current, { selectionKey: "run-2", request: 6 })).toBe(true);
  });

  /**
   * The guard the view actually calls, driven with real out-of-order async.
   *
   * This is the exact defect it exists to prevent: a per-request closure that
   * captures the selection it was issued for can only compare that value against
   * itself, which always passes. Selecting A, then B, then letting A's slower
   * response land must NOT repaint the inspector with A.
   */
  test("a deferred response for run A cannot overwrite the newer selection B", async () => {
    const guard = createSelectionGuard("");
    const painted: string[] = [];

    const load = async (runId: string, delayMs: number) => {
      const request = guard.issue();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (!guard.accept(runId, request)) return;
      painted.push(runId);
    };

    // The operator selects A, then switches to B before A's response lands.
    guard.select("run-A");
    const slowA = load("run-A", 40);
    guard.select("run-B");
    const fastB = load("run-B", 5);

    await Promise.all([slowA, fastB]);

    expect(painted).toEqual(["run-B"]);
    expect(painted).not.toContain("run-A");
  });

  test("an out-of-order pair for the same selection keeps only the newest", async () => {
    const guard = createSelectionGuard("run-A");
    const painted: number[] = [];

    const load = async (runId: string, delayMs: number, marker: number) => {
      const request = guard.issue();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (!guard.accept(runId, request)) return;
      painted.push(marker);
    };

    // Two refreshes of the SAME run; the first issued resolves last.
    const first = load("run-A", 40, 1);
    const second = load("run-A", 5, 2);
    await Promise.all([first, second]);

    // The newer request won and the older one was refused after it landed.
    expect(painted).toEqual([2]);
  });

  test("returning to a selection still accepts its next response", async () => {
    const guard = createSelectionGuard("run-A");
    const painted: string[] = [];
    const load = async (runId: string, delayMs: number) => {
      const request = guard.issue();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (guard.accept(runId, request)) painted.push(runId);
    };

    guard.select("run-B");
    await load("run-B", 1);
    guard.select("run-A");
    await load("run-A", 1);
    expect(painted).toEqual(["run-B", "run-A"]);
  });
});
