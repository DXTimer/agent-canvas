import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RightPanel } from "./RightPanel";

test("the PR panel renders associated pull requests in chronological order", () => {
  const markup = renderToStaticMarkup(
    <RightPanel
      sel={{
        id: "session-1",
        timeline: {
          entries: [],
          pendingApprovals: [],
          pendingUserInputs: [],
          activeTurn: false,
        },
        pullRequests: [
          {
            id: "github-pr:newer",
            repositoryFullName: "owner/repo",
            number: 13,
            url: "https://github.com/owner/repo/pull/13",
            title: "Follow-up PR",
            state: "open",
            createdAt: "2026-08-11T10:00:00.000Z",
          },
          {
            id: "github-pr:older",
            repositoryFullName: "owner/repo",
            number: 12,
            url: "https://github.com/owner/repo/pull/12",
            title: "Ship PR tracking",
            state: "merged",
            createdAt: "2026-08-10T10:00:00.000Z",
          },
        ],
      }}
      activeTab="pull-requests"
      width={380}
      availableTabs={["pull-requests"]}
      onSetActiveTab={() => undefined}
      onSetWidth={() => undefined}
      onClose={() => undefined}
      autoFocusTerminal={false}
      onTerminalFocus={() => undefined}
      onRequestSessionListFocus={() => undefined}
    />,
  );

  expect(markup).toContain("Pull requests");
  expect(markup).toContain("Oldest first");
  expect(markup).toContain("owner/repo#12");
  expect(markup).toContain("Ship PR tracking");
  expect(markup).toContain("merged");
  expect(markup).toContain("Follow-up PR");
  expect(markup.indexOf("Ship PR tracking")).toBeLessThan(markup.indexOf("Follow-up PR"));
});
