import { test, expect } from "bun:test";
import {
  composerTrigger,
  draftSubmission,
  composerValidation,
  readComposerMemory,
  writeComposerMemory,
} from "./composer-state";

test("triggers require a token boundary so email addresses and prose remain text", () => {
  expect(composerTrigger("email@example.com")).toBeNull();
  expect(composerTrigger("See @src/app")).toEqual({ trigger: "@", query: "src/app", length: 8 });
  expect(composerTrigger("$testing")).toEqual({ trigger: "$", query: "testing", length: 8 });
  expect(composerTrigger("Look #123")).toEqual({ trigger: "#", query: "123", length: 4 });
});
test("submission context follows the live document, including deletion and duplicate atoms", () => {
  const context = { id: "file", kind: "file" as const, label: "app.ts", path: "src/app.ts" };
  const atom = { type: "contextReference", attrs: { context } };
  const input = draftSubmission({
    text: "Inspect app.ts",
    submissionId: "retry-id",
    document: { type: "doc", content: [{ type: "paragraph", content: [atom, atom] }] },
  });
  expect(input.contexts).toEqual([context]);
  expect(input).not.toHaveProperty("submissionId");
  expect(draftSubmission({ ...input, document: { type: "doc", content: [] } }).contexts).toEqual(
    [],
  );
});
test("attachment-only turns are valid, oversized text is rejected", () => {
  expect(
    composerValidation({ text: "", attachments: [{ type: "resource", id: "file" }] }),
  ).toBeUndefined();
  expect(composerValidation({ text: "x".repeat(120_001) })).toContain("120,000");
});

test("workspace draft migration retains attachments and never revives a cleared provider draft", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  try {
    const previousDraft = {
      draft: {
        text: "Keep the selected context",
        attachments: [{ id: "screenshot", type: "image" as const }],
      },
      history: [],
      stash: [],
    };
    writeComposerMemory("launch:host:claude:project", previousDraft);
    const migrated = readComposerMemory("launch:host:project", "launch:host:claude:project");
    expect(migrated).toEqual(previousDraft);
    writeComposerMemory("launch:host:project", migrated);
    expect(readComposerMemory("launch:host:project", "launch:host:codex:project")).toEqual(
      previousDraft,
    );
    writeComposerMemory("launch:host:project", { draft: { text: "" }, history: [], stash: [] });
    expect(readComposerMemory("launch:host:project", "launch:host:claude:project").draft.text).toBe(
      "",
    );
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
