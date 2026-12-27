import { expect, test } from "bun:test";
import type { CanvasNode } from "./types";
import { harnessDocumentBlocks, harnessOutputView } from "./harness-output-model";

function node(harnessOutput: Record<string, unknown>): CanvasNode {
  return {
    id: "output-1",
    type: "text",
    kind: "codex_turn_plan",
    glyph: "≣",
    glyphColor: "#7aa7e0",
    title: "Codex turn plan",
    port: "green",
    persistedContent: { harnessOutput },
  };
}

test("reads a Codex turn plan without translating away its explanation or statuses", () => {
  expect(
    harnessOutputView(
      node({
        schema: "codex.turn-plan@1",
        state: "in_progress",
        revision: 3,
        updatedAt: "2026-01-01T00:00:00.000Z",
        history: [{ revision: 1 }, { revision: 2 }],
        payload: {
          explanation: "Use the app-server plan contract.",
          plan: [
            { step: "Inspect", status: "completed" },
            { step: "Implement", status: "inProgress" },
          ],
        },
      }),
    ),
  ).toEqual({
    kind: "checklist",
    schema: "codex.turn-plan@1",
    label: "Codex turn plan",
    state: "in_progress",
    revision: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
    historyCount: 2,
    explanation: "Use the app-server plan contract.",
    steps: [
      { text: "Inspect", status: "completed", detail: undefined },
      { text: "Implement", status: "inProgress", detail: undefined },
    ],
  });
});

test("reads Claude artifact output from the correlated Artifact tool lifecycle", () => {
  expect(
    harnessOutputView(
      node({
        schema: "claude.artifact@1",
        state: "completed",
        revision: 2,
        payload: {
          input: {
            filePath: "/repo/demo.html",
            description: "Interactive demo",
          },
          output: {
            url: "https://claude.ai/artifacts/demo",
            path: "/repo/demo.html",
            version: "v2",
            warnings: ["Preview is public to the owner only."],
          },
        },
      }),
    ),
  ).toMatchObject({
    kind: "artifact",
    schema: "claude.artifact@1",
    state: "completed",
    filePath: "/repo/demo.html",
    url: "https://claude.ai/artifacts/demo",
    version: "v2",
    description: "Interactive demo",
    warnings: ["Preview is public to the owner only."],
  });
});

test("reads the native source path for a Claude plan document", () => {
  expect(
    harnessOutputView(
      node({
        schema: "claude.plan-document@1",
        state: "current",
        revision: 1,
        payload: {
          planPath: "/Users/test/.claude/plans/prancy-swimming-llama.md",
          plan: "# Native Claude plan",
        },
      }),
    ),
  ).toMatchObject({
    kind: "document",
    text: "# Native Claude plan",
    sourcePath: "/Users/test/.claude/plans/prancy-swimming-llama.md",
  });
});

test("reads a Claude native task without presenting it as a generic plan", () => {
  expect(
    harnessOutputView(
      node({
        schema: "claude.task@1",
        state: "in_progress",
        revision: 2,
        updatedAt: "2026-07-24T00:00:00.000Z",
        payload: {
          operation: "update",
          task: {
            taskId: "7",
            subject: "Inspect Claude harness semantics",
            description: "Read the native TaskCreate and TaskUpdate contracts.",
            activeForm: "Inspecting Claude harness semantics",
            status: "in_progress",
            owner: "claude",
            blockedBy: ["3"],
          },
        },
      }),
    ),
  ).toEqual({
    kind: "task",
    schema: "claude.task@1",
    label: "Claude task",
    state: "in_progress",
    revision: 2,
    updatedAt: "2026-07-24T00:00:00.000Z",
    historyCount: 0,
    taskId: "7",
    subject: "Inspect Claude harness semantics",
    description: "Read the native TaskCreate and TaskUpdate contracts.",
    activeForm: "Inspecting Claude harness semantics",
    owner: "claude",
    blockedBy: ["3"],
  });
});

test("preserves plan structure as safe semantic reader blocks", () => {
  expect(
    harnessDocumentBlocks(`# Acceptance plan

Read the native provider event before projecting it.

1. Inspect the harness
2. Verify the reader

> Keep provider-native terminology.

\`\`\`ts
const schema = "codex.plan-item@1";
\`\`\``),
  ).toEqual([
    { kind: "heading", level: 1, text: "Acceptance plan" },
    {
      kind: "paragraph",
      text: "Read the native provider event before projecting it.",
    },
    {
      kind: "list",
      ordered: true,
      items: ["Inspect the harness", "Verify the reader"],
    },
    { kind: "quote", text: "Keep provider-native terminology." },
    {
      kind: "code",
      language: "ts",
      text: 'const schema = "codex.plan-item@1";',
    },
  ]);
});
