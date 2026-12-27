import type { ConversationContext, StructuredTurnInput } from "@agent-canvas/shared";
import {
  readComposerMemory,
  writeComposerMemory,
  documentContexts,
  type ComposerDraft,
} from "./composer-state";
import { plainComposerDocument } from "./RichComposerInput";
export const COMPOSER_CONTEXT_EVENT = "agent-canvas:composer-context";
/** Server submissions retain typed context but not the editor's presentation document. */
export function richComposerDraft(draft: ComposerDraft): ComposerDraft {
  if (draft.document || !draft.contexts?.length) return draft;
  const document = plainComposerDocument(draft.text);
  for (const context of draft.contexts) {
    let inserted = false;
    for (const paragraph of document.content ?? []) {
      if (inserted) break;
      paragraph.content = paragraph.content?.flatMap((node) => {
        const index =
          !inserted && node.type === "text" && context.label
            ? (node.text ?? "").indexOf(context.label)
            : -1;
        if (index < 0) return [node];
        inserted = true;
        const text = node.text ?? "";
        return [
          ...(index ? [{ type: "text", text: text.slice(0, index) }] : []),
          { type: "contextReference", attrs: { context } },
          ...(index + context.label.length < text.length
            ? [{ type: "text", text: text.slice(index + context.label.length) }]
            : []),
        ];
      });
    }
    if (!inserted)
      document.content?.push({
        type: "paragraph",
        content: [{ type: "contextReference", attrs: { context } }],
      });
  }
  return { ...draft, document, submissionId: undefined };
}
export function appendComposerContext(
  draft: ComposerDraft,
  context: ConversationContext,
): ComposerDraft {
  const document = draft.document ?? plainComposerDocument(draft.text);
  if (documentContexts(document).some((existing) => existing.id === context.id)) return draft;
  return {
    ...draft,
    submissionId: undefined,
    text: `${draft.text}${draft.text ? "\n" : ""}${context.label}`,
    document: {
      ...document,
      content: [
        ...(document.content ?? []),
        {
          type: "paragraph",
          content: [
            { type: "contextReference", attrs: { context } },
            { type: "text", text: " " },
          ],
        },
      ],
    },
  };
}
/** Persists even when the terminal is primary and its composer is unmounted. */
export function attachComposerContext(sessionId: string, context: ConversationContext) {
  const draftKey = `session:${sessionId}`;
  const memory = readComposerMemory(draftKey);
  writeComposerMemory(draftKey, { ...memory, draft: appendComposerContext(memory.draft, context) });
  window.dispatchEvent(new CustomEvent(COMPOSER_CONTEXT_EVENT, { detail: { draftKey, context } }));
}

export const COMPOSER_RESTORE_EVENT = "agent-canvas:composer-restore";
export const CONVERSATION_REFRESH_EVENT = "agent-canvas:conversation-refresh";
export function editComposerPrompt(sessionId: string, input: string | StructuredTurnInput) {
  const draftKey = `session:${sessionId}`;
  const memory = readComposerMemory(draftKey);
  const next = {
    ...memory,
    stash: [memory.draft, ...memory.stash].slice(0, 20),
    draft: richComposerDraft(typeof input === "string" ? { text: input } : input),
  };
  writeComposerMemory(draftKey, next);
  window.dispatchEvent(
    new CustomEvent(COMPOSER_RESTORE_EVENT, { detail: { draftKey, memory: next } }),
  );
  window.dispatchEvent(new CustomEvent(CONVERSATION_REFRESH_EVENT, { detail: { sessionId } }));
}
