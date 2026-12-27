import { describe, expect, test } from "bun:test";
import {
  composerDraftSummary,
  composerHistoryDrafts,
  matchesComposerDraft,
  restoreComposerDraft,
} from "./composer-drafts";
import { documentContexts, type ComposerDraft, type ComposerMemory } from "./composer-state";

const attachment = {
  id: "a",
  type: "resource" as const,
  name: "session trace.txt",
  url: "/api/sessions/s/conversation/attachments/a",
};
const context = {
  id: "f",
  kind: "file" as const,
  label: "@session.ts",
  path: "src/auth/session.ts",
};
describe("composer drafts", () => {
  test("native history retains local rich input, including repeated prompts, without duplicating it", () => {
    const rich = { text: "Review this", attachments: [attachment] };
    const result = composerHistoryDrafts(
      [rich, { text: "Local pending history" }],
      ["Older imported prompt", "Review this", "Review this"],
    );
    expect(result).toEqual([
      { text: "Older imported prompt" },
      rich,
      { text: "Review this" },
      { text: "Local pending history" },
    ]);
  });
  test("search finds file and context metadata with case-insensitive multi-word terms", () => {
    const draft = { text: "Review\n the session", attachments: [attachment], contexts: [context] };
    expect(composerDraftSummary(draft)).toMatchObject({
      preview: "Review the session",
      attachments: 1,
      contexts: 1,
    });
    expect(matchesComposerDraft(draft, "AUTH trace")).toBe(true);
    expect(matchesComposerDraft(draft, "unrelated")).toBe(false);
    expect(matchesComposerDraft(draft, "  ")).toBe(true);
  });
  test("attachment-only drafts have a useful searchable preview", () => {
    expect(composerDraftSummary({ text: "", attachments: [attachment] }).preview).toBe(
      "session trace.txt",
    );
  });
  test("restoring consumes only the chosen stash and preserves the current rich draft", () => {
    const current: ComposerDraft = {
      text: "Current",
      document: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "contextReference", attrs: { context } }] },
        ],
      },
      attachments: [attachment],
      model: "chosen",
      submissionId: "pending",
    };
    const selected = { text: "Saved @session.ts", contexts: [context], submissionId: "old" };
    const other = { text: "Other" };
    const memory: ComposerMemory = { draft: current, stash: [other, selected], history: [] };
    const restored = restoreComposerDraft(memory, selected, 1);
    expect(restored.stash).toEqual([current, other]);
    expect(restored.draft.text).toBe(selected.text);
    expect(restored.draft.submissionId).toBeUndefined();
    expect(documentContexts(restored.draft.document)).toEqual([context]);
    expect(memory.stash).toEqual([other, selected]);
  });
  test("restoring history preserves history and bounds saved drafts", () => {
    const history = [{ text: "Sent", attachments: [attachment] }];
    const memory = {
      draft: { text: "Current" },
      stash: Array.from({ length: 20 }, (_, index) => ({ text: `Saved ${index}` })),
      history,
    };
    const restored = restoreComposerDraft(memory, history[0]!);
    expect(restored.stash.length).toBe(20);
    expect(restored.stash[0]).toEqual(memory.draft);
    expect(restored.history).toBe(history);
    expect(restored.draft.attachments).toEqual([attachment]);
  });
  test("an empty current input does not create an empty saved draft; embedded context does", () => {
    const memory = {
      draft: { text: "", model: "chosen" },
      stash: [{ text: "Saved" }],
      history: [],
    };
    expect(restoreComposerDraft(memory, memory.stash[0]!, 0).stash).toEqual([]);
    const withContext = {
      ...memory,
      draft: {
        ...memory.draft,
        document: { type: "doc", content: [{ type: "contextReference", attrs: { context } }] },
      },
    };
    expect(restoreComposerDraft(withContext, memory.stash[0]!, 0).stash).toEqual([
      withContext.draft,
    ]);
  });
});
