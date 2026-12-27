import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { TerminalInputBar } from "./TerminalInputBar";

const movingSession = {
  id: "session-1",
  hasTerminal: true,
  live: false,
  mutationsDisabled: true,
  relocation: {
    routeLabel: "MacBook → Mac Mini",
    phaseLabel: "transferring",
    operation: { message: "Transferring workspace state." },
  },
  capabilities: { structuredApprovals: true },
  timeline: {
    pendingApprovals: [
      {
        requestId: "approval-1",
        tool: "Bash",
        summary: "Run tests",
      },
    ],
    pendingUserInputs: [],
  },
};

test("replaces PTY and follow-up controls with a moving notice", () => {
  const markup = renderToStaticMarkup(<TerminalInputBar sel={movingSession} />);

  expect(markup).toContain("Session is moving");
  expect(markup).toContain("Moving MacBook → Mac Mini · transferring");
  expect(markup).toContain("Input and session-changing actions are temporarily unavailable");
  expect(markup).not.toContain("Session follow-up");
  expect(markup).not.toContain("Submit selection");
});

test("does not render stale provider approval actions while relocation is active", () => {
  const markup = renderToStaticMarkup(<ComposerApprovalPanel sel={movingSession} />);

  expect(markup).toBe("");
});
