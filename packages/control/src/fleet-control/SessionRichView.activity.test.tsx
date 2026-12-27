import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionTimelineModel, TimelineEntry } from "../data/session-timeline-model";
import { SessionRichView } from "./SessionRichView";

function render(entries: TimelineEntry[], activeTurn = false) {
  const timeline: SessionTimelineModel = {
    entries,
    pendingApprovals: [],
    pendingUserInputs: [],
    activeTurn,
  };
  return renderToStaticMarkup(
    <SessionRichView sel={{ id: "session-1", providerKind: "claude-code", timeline }} />,
  );
}

function tool(
  toolCallId: string,
  status: Extract<TimelineEntry, { kind: "tool_call" }>["status"] = "completed",
): TimelineEntry {
  return {
    kind: "tool_call",
    toolCallId,
    name: "Bash",
    status,
    input: { description: `Check ${toolCallId}`, command: "echo payload-detail" },
    output: "Detailed result",
  };
}

test("assistant responses render Markdown headings, tables, lists, links and code", () => {
  const markup = render([
    {
      kind: "message",
      role: "assistant",
      text: [
        "## Verification",
        "",
        "The **fix** is ready. See [the patch](https://example.com/patch).",
        "",
        "| Probe | Result |",
        "| --- | --- |",
        "| Login | Passed |",
        "",
        "- Keep `auth` enabled",
        "",
        "```sh",
        "bun test",
        "```",
      ].join("\n"),
    },
  ]);

  expect(markup).toMatch(/<h3\b[^>]*>Verification<\/h3>/);
  expect(markup).toMatch(/<table\b/);
  expect(markup).toMatch(/<strong\b[^>]*>fix<\/strong>/);
  expect(markup).toMatch(/<li\b/);
  expect(markup).toContain('href="https://example.com/patch"');
  expect(markup.replace(/<[^>]*>/g, "")).toContain("bun test");
  expect(markup).toContain('aria-label="Copy code"');
  expect(markup).toContain("Claude");
  expect(markup).toContain("Copy reply");
  expect(markup).not.toContain("## Verification");
});

test("message content cannot inject executable HTML", () => {
  const markup = render([
    { kind: "message", role: "assistant", text: '<script>alert("injected")</script>' },
  ]);
  expect(markup).not.toContain("<script>");
});

test("user prompts retain fenced code and its copy action", () => {
  const markup = render([
    { kind: "message", role: "user", text: "Run this:\n\n```sh\nbun test\n```" },
  ]);
  expect(markup.replace(/<[^>]*>/g, "")).toContain("bun test");
  expect(markup).toContain('aria-label="Copy code"');
  expect(markup).not.toContain("Read this reply aloud");
});

test("adjacent calls collapse together without crossing a message boundary", () => {
  const markup = render([
    tool("routes"),
    tool("endpoints"),
    { kind: "message", role: "assistant", text: "First checks complete." },
    tool("tests"),
  ]);
  expect(markup.match(/astryx-collapsible-trigger/g)).toHaveLength(2);
  expect(markup).toContain("Check routes");
  expect(markup).toContain("Check tests");
  expect(markup).toContain("tool calls");
  expect(markup.indexOf("Check routes")).toBeLessThan(markup.indexOf("First checks complete."));
  expect(markup.indexOf("First checks complete.")).toBeLessThan(markup.indexOf("Check tests"));
  expect(markup).not.toContain("payload-detail");
  expect(markup).not.toContain("Detailed result");
});

test.each([
  ["failed", "Failed"],
  ["in_progress", "Running"],
  ["pending", "Pending"],
] as const)("a %s call stays visible when a later call completes", (status, label) => {
  const markup = render([tool("needs-attention", status), tool("finished")], true);
  expect(markup).toContain("Check needs-attention");
  expect(markup).toContain(label);
  expect(markup).toContain('aria-busy="true"');
});
