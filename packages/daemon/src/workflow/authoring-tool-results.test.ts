import { expect, test } from "bun:test";
import { readWorkflowProposalForAgent } from "./authoring-tool-results";

test("small proposal responses retain their existing shape", () => {
  const proposal = { id: "proposal", revision: 2, goal: "Build a release plan", issues: [] };
  expect(readWorkflowProposalForAgent(proposal)).toEqual(proposal);
});

test("large proposal definitions and failed check logs stay readable without harness file access", () => {
  const proposal = {
    id: "proposal",
    revision: 7,
    goal: "Build a release plan",
    executable: {
      localHandlers: Array.from({ length: 30 }, (_, i) => ({
        id: `handler-${i}`,
        document: { description: `Handler ${i}. `.repeat(2000) },
      })),
    },
    readiness: {
      checks: [
        {
          status: "failed",
          result: {
            diagnostic: "Fixture failed",
            execution: {
              outputs: {
                cases: Array.from({ length: 30 }, (_, i) => ({
                  name: `case-${i}`,
                  message: `Assertion ${i} failed. `.repeat(3000),
                })),
              },
            },
          },
        },
      ],
    },
  };
  const pending: Record<string, unknown>[] = [{}];
  const visited = new Set<string>();
  let readFailure = false;
  while (pending.length) {
    const request = pending.shift()!;
    expect(visited.has(JSON.stringify(request))).toBe(false);
    visited.add(JSON.stringify(request));
    const result = readWorkflowProposalForAgent(proposal, request) as any;
    expect(JSON.stringify(result).length).toBeLessThan(12_000);
    if (result?.partial) {
      expect(result.revision).toBe(7);
      for (const entry of result.entries ?? []) if (entry.read) pending.push(entry.read.arguments);
      if (result.next) pending.push(result.next.arguments);
    }
    if (JSON.stringify(result).includes("Fixture failed")) readFailure = true;
  }
  expect(readFailure).toBe(true);
  expect(visited.size).toBeGreaterThan(60);
  expect(() => readWorkflowProposalForAgent(proposal, { path: "/__proto__" })).toThrow(
    "unavailable",
  );
});
