import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasHarnessOutputDetail } from "./CanvasHarnessOutputDetail";
import type { HarnessOutputView } from "./harness-output-model";

test("focused checklist reader exposes progress and native statuses", () => {
  const output: HarnessOutputView = {
    kind: "checklist",
    schema: "codex.turn-plan@1",
    label: "Codex turn plan",
    state: "in_progress",
    revision: 2,
    updatedAt: "2026-07-24T00:00:00.000Z",
    historyCount: 1,
    explanation: "Use Codex's native turn plan.",
    steps: [
      { text: "Inspect", status: "completed" },
      { text: "Verify", status: "inProgress" },
    ],
  };

  const markup = renderToStaticMarkup(<CanvasHarnessOutputDetail output={output} focusMode />);

  expect(markup).toContain('aria-label="Codex turn plan completion"');
  expect(markup).toContain('aria-valuenow="1"');
  expect(markup).toContain("1/2 completed");
  expect(markup).toContain("inProgress");
  expect(markup).toContain("codex.turn-plan@1");
});

test("focused plan document renders semantic headings, lists, and code", () => {
  const output: HarnessOutputView = {
    kind: "document",
    schema: "claude.plan-document@1",
    label: "Claude plan document",
    state: "current",
    revision: 1,
    updatedAt: "",
    historyCount: 0,
    text: "# Plan\n\n## Inspect\n\n- Card\n- Reader\n\n```txt\nnative\n```",
  };

  const markup = renderToStaticMarkup(<CanvasHarnessOutputDetail output={output} focusMode />);

  expect(markup).toContain('aria-label="Claude plan document outline"');
  expect(markup).toContain("<h1");
  expect(markup).toContain("<ul");
  expect(markup).toContain('data-language="txt"');
  expect(markup).toContain("claude.plan-document@1");
});

test("plan document renders safe inline Markdown and GFM instead of literal markers", () => {
  const output: HarnessOutputView = {
    kind: "document",
    schema: "claude.plan-document@1",
    label: "Claude plan document",
    state: "current",
    revision: 1,
    updatedAt: "",
    historyCount: 0,
    text: `# Styled plan

Read **important context**, use *human language*, and keep \`tool names\` precise.

- **Card title** with a wrapped
  continuation line
- ~~Retired wording~~
- [x] Verified

[Provider documentation](https://example.com/docs)

<script>alert("unsafe")</script>`,
  };

  const markup = renderToStaticMarkup(<CanvasHarnessOutputDetail output={output} focusMode />);

  expect(markup).toContain("<strong");
  expect(markup).toContain("important context</strong>");
  expect(markup).toContain("<em");
  expect(markup).toContain("human language</em>");
  expect(markup).toContain("<code");
  expect(markup).toContain("tool names</code>");
  expect(markup).toContain("<del");
  expect(markup).toContain("Retired wording</del>");
  expect(markup).toContain('type="checkbox"');
  expect(markup).toContain('href="https://example.com/docs"');
  expect(markup).toContain("continuation line");
  expect(markup).not.toContain("**important context**");
  expect(markup).not.toContain("<script>");
});
