import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderSessionRelocationDialog } from "./SessionRelocationDialog";

test("presents an uncertain commit as a retryable error", () => {
  const markup = renderToStaticMarkup(
    renderSessionRelocationDialog({
      relocation: {
        open: true,
        model: {
          operation: {
            phase: "committing",
            attempt: 0,
            message: "Commit receipt timed out.",
          },
          hostOptions: [],
          authoritativeHost: "MacBook (source.local)",
          routeLabel: "MacBook (source.local) → Mac Mini (target.local)",
          continuityLabel: "Exact provider continuity",
          unavailableReason: "A relocation is already in progress for this session.",
          active: true,
          retryable: true,
          progress: 6,
          phaseLabel: "committing",
          rollbackLabel: "No rollback in progress",
          failureDetail: "",
          canStart: false,
        },
        targetHostId: "target",
        targetWorkspacePath: "/tmp/worktree",
        sourceWorkspacePath: "/tmp/source",
        busy: false,
        error: "",
        onTargetHostChange: () => undefined,
        onTargetWorkspacePathChange: () => undefined,
        onClose: () => undefined,
        onSubmit: () => undefined,
        onRetry: () => undefined,
      },
    }),
  );

  expect(markup).toContain("Commit needs retry");
  expect(markup).toContain("Commit receipt timed out.");
  expect(markup).toContain("Retry relocation");
  expect(markup).toContain("MacBook (source.local) → Mac Mini (target.local)");
  expect(markup).toContain('data-status="error"');
});
