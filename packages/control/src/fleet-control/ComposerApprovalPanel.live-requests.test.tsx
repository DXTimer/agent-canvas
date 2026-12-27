import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";

test("the worker view must not turn historical runtime events into actionable approvals", () => {
  const markup = renderToStaticMarkup(
    <ComposerApprovalPanel
      sel={{
        id: "worker",
        capabilities: { structuredApprovals: true },
        timeline: {
          pendingApprovals: [{ requestId: "old-rpc", tool: "old command" }],
          pendingUserInputs: [],
        },
      }}
    />,
  );
  // The durable approval panel may show historical requests, but only as read-only.
  const decisionButtons = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].filter(
    (match) => />(Approve|Deny)</.test(match[2]!),
  );
  expect(decisionButtons).toHaveLength(2);
  for (const button of decisionButtons) expect(button[1]).toContain('disabled=""');
  expect(markup).toContain("Approval decisions are read-only");
});
