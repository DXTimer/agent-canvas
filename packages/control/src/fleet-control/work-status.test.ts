import { expect, test } from "bun:test";
import type { WorkSummary } from "@agent-canvas/shared";
import { toWorkVM } from "../data/view-models.work";
import { workGroup, workLine } from "./work-status";

const summary: WorkSummary = {
  id: "launch:accepted",
  kind: "launch",
  title: "Accepted worker",
  titleTruncated: false,
  relationship: "delegated",
  agentRole: "worker",
  relationshipIssues: [],
  hostId: "host",
  contextId: "ctx",
  observedAt: "now",
  session: null,
  latestLaunch: null,
  runtime: { state: "unknown", observedAt: "now", reason: "No live observation" },
  needsAttention: false,
  attention: { items: [], truncated: false },
  contradictions: [],
  missing: [],
  links: [],
};
test("accepted launches remain displayable before a worker session exists", () => {
  expect(toWorkVM(summary).workerStatus).toBe("Not recorded");
  expect(workGroup(summary)).toBe("running");
});
test("a finished worker remains a claim, while a native question still needs human attention", () => {
  const finished = {
    ...summary,
    session: {
      id: "worker",
      title: "Worker",
      titleTruncated: false,
      status: "finished" as const,
      updatedAt: "now",
    },
  };
  expect(workLine(finished)).toBe("Worker reported completion · verification pending");
  expect(workGroup(finished)).toBe("done");
  expect(
    workGroup({ ...finished, session: { ...finished.session, status: "needs_attention" } }),
  ).toBe("needs");
});
