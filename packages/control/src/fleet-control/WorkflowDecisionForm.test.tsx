import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { decisionFields, WorkflowDecisionForm } from "./WorkflowDecisionForm";

test("a decision schema becomes form fields, and unsupported shapes fall back to JSON", () => {
  expect(
    decisionFields({
      type: "object",
      required: ["summary"],
      properties: {
        summary: { type: "string" },
        releaseChannel: { type: "string", enum: ["stable", "beta"] },
        retries: { type: "integer", title: "Retry count" },
        notify: { type: "boolean" },
      },
    }),
  ).toEqual([
    {
      name: "summary",
      label: "Summary",
      description: undefined,
      required: true,
      kind: "text",
      long: true,
    },
    {
      name: "releaseChannel",
      label: "Release channel",
      description: undefined,
      required: false,
      kind: "choice",
      options: ["stable", "beta"],
    },
    {
      name: "retries",
      label: "Retry count",
      description: undefined,
      required: false,
      kind: "number",
    },
    { name: "notify", label: "Notify", description: undefined, required: false, kind: "boolean" },
  ]);
  expect(decisionFields({ type: "object", properties: { items: { type: "array" } } })).toBeNull();
  expect(decisionFields({})).toEqual([]);
});

test("the form shows fields and the workflow's own outcome labels, never outcome ids or raw schema", () => {
  const html = renderToStaticMarkup(
    <WorkflowDecisionForm
      question="Ship the release?"
      inputSchema={{ type: "object", properties: { note: { type: "string" } } }}
      outcomes={[
        { id: "ship", label: "Ship it", response: "approve", runOutcome: "continue" },
        { id: "hold", label: "Hold", response: "deny", runOutcome: "fail" },
      ]}
      onRespond={async () => undefined}
    />,
  );
  expect(html).toContain("Ship the release?");
  expect(html).toContain("Note");
  expect(html).toContain("Ship it");
  expect(html).not.toContain("Decision response schema");
  expect(html).not.toContain(">ship<");
});
