import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionMetadataContent, TerminalSessionChrome } from "./TerminalSessionChrome";

function selectedSession() {
  return {
    id: "session-1",
    name: "Address PR 963 review feedback and merge",
    statusShort: "REVIEW",
    host: "IKBs-MacBook-Pro.local",
    project: "sample-project",
    branch: "agent-canvas/pr963-review",
    attachmentLabel: "attached",
    runtimePolicyLabel: "confirmed: full access",
    runtimePolicyTitle: "Daemon-confirmed full access",
    runtimePolicyTone: "danger",
    pullRequestSummary: { total: 1, open: 1, merged: 0, draft: 0, closed: 0 },
    forked: false,
    parentSessionId: "",
    openWorktreeDisabled: false,
    cleanupWorkspaceDisabled: true,
    cleanupWorkspaceLabel: "cleanup",
    cleanupWorkspaceTitle: "Clean up workspace",
    cleanupWorkspaceStatus: null,
    restartDisabled: true,
    restartTitle: "Only recoverable detached sessions can be resumed",
    forkDisabled: false,
    forkTitle: "Fork session",
    relocation: {
      canStart: true,
      unavailableReason: "",
      operation: {
        phase: "transferring",
        message: "Transferring workspace state.",
      },
      active: true,
      phaseLabel: "transferring",
      continuityLabel: "Exact checkpoint continuity",
      sourceHost: "MacBook (source.local)",
      targetHost: "Mac Mini (target.local)",
      routeLabel: "MacBook (source.local) → Mac Mini (target.local)",
      authoritativeHost: "Target",
      retryable: false,
      onOpen: () => undefined,
      onRetry: () => undefined,
    },
    stopDisabled: false,
    working: false,
    showReview: true,
    review: {
      loading: false,
      error: "",
      reviewAttentionId: "attention-1",
      summary: "Turn finished (end_turn).",
      reviewed: false,
      changedPaths: [],
      artifacts: [],
      warningCount: 142,
      errorCount: 0,
      branch: "agent-canvas/pr963-review",
      worktree: "/worktrees/pr963-review",
      onMarkReviewed: () => undefined,
    },
    onRename: () => undefined,
    onOpenWorktree: () => undefined,
    onCleanupWorkspace: () => undefined,
    onRestart: () => undefined,
    onFork: () => undefined,
    onStop: () => undefined,
  };
}

test("keeps the session header compact while preserving critical controls", () => {
  const markup = renderToStaticMarkup(
    <TerminalSessionChrome
      sel={selectedSession()}
      primarySurface={{ value: "terminal", onChange: () => undefined }}
      rightPanel={{
        open: false,
        onToggle: () => undefined,
        onOpenPullRequests: () => undefined,
      }}
    />,
  );

  expect(markup).toContain("Address PR 963 review feedback and merge");
  expect(markup).toContain("Full access");
  expect(markup).toContain('aria-label="Session metadata"');
  expect(markup).toContain('aria-label="More session actions"');
  expect(markup).toContain("Mark done");
  expect(markup).toContain("Continue on another host…");
  expect(markup).toContain("Exact checkpoint continuity");
  expect(markup).toContain("Moving · transferring");
  expect(markup).toContain("MacBook (source.local) → Mac Mini (target.local)");
  expect(markup.match(/astryx-layout-header/g)).toHaveLength(1);
  expect(markup).not.toContain("142 warnings");
  expect(markup).not.toContain(">Resume<");
});

test("makes session-changing header actions unavailable while the session is moving", () => {
  const sel = { ...selectedSession(), mutationsDisabled: true };
  const markup = renderToStaticMarkup(<TerminalSessionChrome sel={sel} />);

  expect(markup).not.toContain(">Open worktree<");
  expect(markup).not.toContain(">Stop<");
  expect(markup).toContain('aria-label="Rename session"');
  expect(markup).toContain("disabled");
  expect(markup).toContain("Moving · transferring");
});

test("the metadata surface retains workspace, runtime, PR, and review details", () => {
  const markup = renderToStaticMarkup(<SessionMetadataContent sel={selectedSession()} />);

  expect(markup).toContain("confirmed: full access");
  expect(markup).toContain("IKBs-MacBook-Pro.local");
  expect(markup).toContain("sample-project");
  expect(markup).toContain("1 total · 1 open · 0 merged");
  expect(markup).toContain("Turn finished (end_turn).");
  expect(markup).toContain("142");
  expect(markup).toContain("/worktrees/pr963-review");
  expect(markup).toContain('aria-label="Copy branch"');
});

test("the session heading and metadata values clip with CSS and keep a hover title", () => {
  const sel = selectedSession();
  const markup = renderToStaticMarkup(<TerminalSessionChrome sel={sel} />);

  expect(markup).toContain('title="Address PR 963 review feedback and merge"');
  expect(markup).toContain("text-overflow:ellipsis");

  const metadata = renderToStaticMarkup(
    <SessionMetadataContent
      sel={{ ...sel, review: { ...sel.review, changedPaths: ["a", "b"] } }}
    />,
  );

  expect(metadata).toContain('title="/worktrees/pr963-review"');
  // The changed-path list stays a three-line clamp, now via -webkit-line-clamp.
  expect(metadata).toContain("-webkit-line-clamp:3");
  expect(metadata).toContain('title="a · b"');
});
