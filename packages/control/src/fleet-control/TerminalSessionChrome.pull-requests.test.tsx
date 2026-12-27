import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { TerminalSessionChrome } from "./TerminalSessionChrome";

test("the session header exposes its PR badge as panel navigation", () => {
  const markup = renderToStaticMarkup(
    <TerminalSessionChrome
      sel={{
        id: "session-1",
        name: "Session with PRs",
        glyphStyle: "",
        glyph: "S",
        statusShort: "review",
        color: "#7ee29a",
        tint: "#111820",
        pullRequestSummary: { total: 2, draft: 0, open: 1, merged: 1, closed: 0 },
        host: "local",
        project: "owner/repo",
        branch: "codex/feature",
      }}
      rightPanel={{
        open: false,
        onToggle: () => undefined,
        onOpenPullRequests: () => undefined,
      }}
    />,
  );

  expect(markup).toContain('aria-label="Show 2 pull requests for this session"');
  expect(markup).toContain("2 PRs");
  expect(markup).toContain("2 pull requests · 1 merged");
});
