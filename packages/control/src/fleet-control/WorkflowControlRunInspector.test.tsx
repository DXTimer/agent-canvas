import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Children, isValidElement, type ReactNode, type ReactElement } from "react";
import {
  WorkflowControlRunInspector,
  workflowControlRunSummary,
} from "./WorkflowControlRunInspector";
import { controlRun, childRun } from "./workflow-control-run.test-fixtures";
import { readWorkflowRunInspection } from "./workflow-run-inspection-model";

test("renders reservations, repeat history, wait match and durable attention without conflating root budget", () => {
  const markup = renderToStaticMarkup(<WorkflowControlRunInspector run={controlRun()} />);
  for (const text of [
    "Iterations reserved",
    "Iterations completed",
    "Iterations remaining",
    "Stop condition did not match",
    "false",
    "Open child run: child-2",
    "Child-run limit for the root",
    "github-main",
    "pull_request.lifecycle",
    "receipt-7",
    "fact-7",
    "context-1@abc123",
    "Control attention",
    "This attention record is closed.",
  ])
    expect(markup).toContain(text);
  expect(markup).not.toContain("Available recovery actions:");
  expect(workflowControlRunSummary(controlRun())).toContain("1/3 iterations completed");
});

test("shows open attention and unmatched wait without fabricating match metadata", () => {
  const run = controlRun();
  const matched = run.control!.waits[0]!;
  const {
    matchedReceiptId,
    matchedFactId,
    matchedFactDigest,
    matchedObservedAt,
    matchedAcceptedAt,
    resolvedAt,
    ...wait
  } = matched;
  void [
    matchedReceiptId,
    matchedFactId,
    matchedFactDigest,
    matchedObservedAt,
    matchedAcceptedAt,
    resolvedAt,
  ];
  run.control = {
    ...run.control!,
    waits: [{ ...wait, status: "open" }],
    recoveries: run.control!.recoveries.map((item) =>
      item.kind === "legacy_inert"
        ? item
        : {
            ...item,
            status: "open",
            resolvedAt: undefined,
          },
    ),
  };
  const markup = renderToStaticMarkup(<WorkflowControlRunInspector run={run} />);
  expect(markup).toContain("No match recorded");
  expect(markup).not.toContain("receipt-7");
  expect(markup).toContain("Available recovery actions: cancel, fail");
});

test("renders v4 control projections and leaves old runs without a projection unchanged", () => {
  const run = controlRun();
  run.versionSnapshot.executable.documentSchemaVersion = 4;
  expect(renderToStaticMarkup(<WorkflowControlRunInspector run={run} />)).toContain(
    "Iterations reserved",
  );
  expect(workflowControlRunSummary(run)).toBeDefined();
  const old = childRun();
  expect(renderToStaticMarkup(<WorkflowControlRunInspector run={old} />)).toBe("");
});

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap((item) => {
    if (!isValidElement<Record<string, unknown>>(item)) return [];
    return [
      item,
      ...elements(item.props.children as ReactNode),
      ...elements(item.props.description as ReactNode),
      ...elements(item.props.endContent as ReactNode),
    ];
  });
}

test("rendered history and reservation actions navigate using exact durable child ids", () => {
  const opened: string[] = [];
  const tree = WorkflowControlRunInspector({
    run: controlRun(),
    onOpenRun: (id) => opened.push(id),
  });
  for (const label of ["Open iteration 1: child-1", "Open child run: child-2"]) {
    const button = elements(tree).find((item) => item.props.label === label);
    expect(button).toBeDefined();
    expect(button!.props.isDisabled).toBe(false);
    (button!.props.onClick as () => void)();
  }
  expect(opened).toEqual(["child-1", "child-2"]);
});

test("reads an explicit child outside parent history with its own session mapping", async () => {
  const calls: string[] = [];
  const root = controlRun(),
    child = childRun();
  const result = await readWorkflowRunInspection(root.workflowId, child.id, {
    executionRuns: async (query) => {
      calls.push(`history:${query?.workflowId}`);
      return { runs: [root], executorSessions: [] };
    },
    executionRun: async (id) => {
      calls.push(`detail:${id}`);
      return {
        run: child,
        executorSessions: [{ executorId: "executor-child", sessionId: "session-child" }],
      };
    },
  });
  expect(calls).toEqual(["history:root-workflow", "detail:child-2"]);
  expect(result.selectedRun?.decisions[0]?.id).toBe("decision-child");
  expect(result.executorSessions[0]?.sessionId).toBe("session-child");
});

test("does not silently display the parent when the selected child is missing or mismatched", async () => {
  const root = controlRun();
  const api = {
    executionRuns: async () => ({ runs: [root], executorSessions: [] }),
    executionRun: async () => ({ run: root, executorSessions: [] }),
  };
  await expect(readWorkflowRunInspection(root.workflowId, "child-2", api)).rejects.toThrow(
    "did not match",
  );
  await expect(
    readWorkflowRunInspection(root.workflowId, "child-2", {
      ...api,
      executionRun: async () => {
        throw new Error("Child is not started");
      },
    }),
  ).rejects.toThrow("Child is not started");
});

test("projects active child decisions and sessions while preserving a parent with an unavailable reservation", async () => {
  const root = controlRun();
  const api = {
    executionRuns: async () => ({ runs: [root], executorSessions: [] }),
    executionRun: async (id: string) => ({
      run: id === root.id ? root : childRun(id),
      executorSessions:
        id === root.id ? [] : [{ executorId: "executor-child", sessionId: "session-child" }],
    }),
  };
  const loaded = await readWorkflowRunInspection(root.workflowId, root.id, api);
  expect(loaded.childRuns.map((child) => child.runId)).toEqual(["child-2"]);
  const markup = renderToStaticMarkup(
    <WorkflowControlRunInspector
      run={root}
      childRuns={loaded.childRuns}
      onOpenRun={() => undefined}
      onOpenSession={() => undefined}
    />,
  );
  expect(markup).toContain("Child decision needed");
  expect(markup).toContain("Approve this child report?");
  expect(markup).toContain("Open child session: session-child");
  expect(markup).toContain("waiting human");
  const unavailable = await readWorkflowRunInspection(root.workflowId, root.id, {
    ...api,
    executionRun: async (id) => {
      if (id !== root.id) throw new Error("Reserved child is not started");
      return { run: root, executorSessions: [] };
    },
  });
  expect(unavailable.selectedRun?.id).toBe(root.id);
  expect(unavailable.childRuns[0]?.issue).toBe("Reserved child is not started");
});
