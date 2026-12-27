import { expect, test } from "bun:test";
import { richComposerDraft } from "./composer-context-bridge";
import {
  draftSubmission,
  parseComposerContext,
  documentContexts,
  removeComposerAttachment,
} from "./composer-state";

test("removing a screenshot also removes its copied annotation dependency", () => {
  const image = {
    id: "image",
    type: "local_image" as const,
    url: "/api/sessions/source/conversation/attachments/image",
  };
  const draft = richComposerDraft({
    text: "Preview",
    attachments: [image],
    contexts: [
      {
        id: "preview",
        kind: "preview",
        label: "Preview",
        url: "https://example.test",
        attachments: [image],
      },
    ],
  });
  const input = draftSubmission(removeComposerAttachment(draft, 0));
  expect(input.attachments).toEqual([]);
  expect(input.contexts?.[0].attachments).toEqual([]);
});

test("untrusted clipboard context is bounded and strips unknown fields", () => {
  expect(
    parseComposerContext({
      id: "x",
      kind: "preview",
      label: "Preview",
      url: "javascript:alert(1)",
    }),
  ).toBeUndefined();
  expect(parseComposerContext({ id: "x", kind: "file", label: { object: true } })).toBeUndefined();
  expect(
    parseComposerContext({ id: "x", kind: "file", label: "x", text: "a".repeat(120001) }),
  ).toBeUndefined();
  expect(
    parseComposerContext({ id: "x", kind: "file", label: "x", hidden: { secret: true } }),
  ).toEqual({ id: "x", kind: "file", label: "x" });
  expect(
    documentContexts({
      type: "doc",
      content: [
        { type: "contextReference", attrs: { context: { id: "x", kind: "bogus", label: "x" } } },
      ],
    }),
  ).toEqual([]);
});

test("server-restored context becomes editable atoms without losing attachments or options", () => {
  const input = {
    text: "Please use @src/app.ts",
    contexts: [
      { id: "file:one", kind: "file" as const, label: "@src/app.ts", path: "src/app.ts" },
      { id: "terminal:one", kind: "terminal" as const, label: "Build output", text: "failed" },
    ],
    attachments: [{ id: "image", type: "image" as const, url: "/api/attachment" }],
    model: "selected-model",
    mode: "plan" as const,
  };
  const draft = richComposerDraft(input);
  expect(
    draft.document?.content
      ?.flatMap((node) => node.content ?? [])
      .filter((node) => node.type === "contextReference"),
  ).toHaveLength(2);
  expect(draftSubmission(draft)).toMatchObject(input);
  expect(richComposerDraft(draft)).toBe(draft);
  draft.document!.content!.push({ type: "paragraph", content: [{ type: "text", text: "Edited" }] });
  expect(draftSubmission(draft).contexts).toEqual(input.contexts);
});
