import { expect, test } from "bun:test";
import {
  activeComposerSuggestion,
  composerContextSuggestion,
  composerSuggestionOptionId,
  searchComposerSuggestions,
  type ComposerSuggestion,
} from "./composer-suggestions";

test("folder suggestions show a name and parent path while retaining their complete context", () => {
  for (const path of ["src/auth/", "src\\auth\\"]) {
    const context = { id: "folder", kind: "file" as const, label: path, path };
    expect(composerContextSuggestion(context)).toEqual({
      id: "folder",
      label: "auth/",
      description: "src",
      context,
    });
  }
  expect(
    composerContextSuggestion({ id: "src", kind: "file", label: "src/", path: "src/" }),
  ).toMatchObject({
    label: "src/",
    description: "Workspace",
  });
});

test("command search ranks names before intent and fuzzy matches", () => {
  const items: ComposerSuggestion[] = [
    { id: "fuzzy", label: "/revert", description: "Undo changes" },
    { id: "intent", label: "/inspect", description: "Review the current changes" },
    { id: "prefix", label: "/review-pr" },
    { id: "boundary", label: "/code-review" },
    { id: "exact", label: "/review" },
    { id: "unrelated", label: "/compact" },
  ];
  expect(searchComposerSuggestions(items, "review").map((item) => item.id)).toEqual([
    "exact",
    "prefix",
    "boundary",
    "intent",
  ]);
  expect(searchComposerSuggestions(items, "rv").map((item) => item.id)).toContain("fuzzy");
  expect(searchComposerSuggestions(items, "Undo").map((item) => item.id)).toEqual(["fuzzy"]);
});

test("skills normalize accents and namespaces and search argument hints", () => {
  const items: ComposerSuggestion[] = [
    { id: "skill", label: "/skill:Résumé", description: "Polish a CV" },
    { id: "command", label: "/inspect", keywords: ["file path"] },
  ];
  expect(searchComposerSuggestions(items, "$resume")).toEqual([items[0]!]);
  expect(searchComposerSuggestions(items, "file")).toEqual([items[1]!]);
  expect(searchComposerSuggestions(items, "missing")).toEqual([]);
});

test("every matching result remains reachable and ties retain catalog order", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    id: String(index),
    label: `/test-${index}`,
    description: "Run checks",
  }));
  expect(searchComposerSuggestions(items, "test")).toEqual(items);
  expect(searchComposerSuggestions(items, "/")).toBe(items);
});

test("selection cannot leak from an earlier query or point at a removed result", () => {
  const items = [
    { id: "one", label: "/one" },
    { id: "two", label: "/two" },
  ];
  expect(activeComposerSuggestion(items, { key: "old", id: "two" }, "new")).toBe("one");
  expect(activeComposerSuggestion(items, { key: "new", id: "two" }, "new")).toBe("two");
  expect(activeComposerSuggestion(items.slice(0, 1), { key: "new", id: "two" }, "new")).toBe("one");
  expect(activeComposerSuggestion([], { key: "new", id: "two" }, "new")).toBeUndefined();
  expect(composerSuggestionOptionId("drawer", "src/a b.ts")).not.toMatch(/\s/);
});
