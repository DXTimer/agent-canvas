import { richComposerDraft } from "./composer-context-bridge";
import { documentContexts, type ComposerDraft, type ComposerMemory } from "./composer-state";

export function hasComposerDraftContent(draft: ComposerDraft) {
  return Boolean(
    draft.text.length ||
    draft.attachments?.length ||
    draft.contexts?.length ||
    draft.skills?.length ||
    documentContexts(draft.document).length,
  );
}

/** Native history supplies order; locally sent messages retain their rich input. */
export function composerHistoryDrafts(history: ComposerDraft[], prompts?: string[]) {
  if (!prompts) return history;
  const remaining = [...history];
  const native = prompts.filter(Boolean).map((text) => {
    const index = remaining.findIndex((draft) => draft.text === text);
    return index < 0 ? { text } : remaining.splice(index, 1)[0]!;
  });
  return [...native, ...remaining];
}

export function composerDraftSummary(draft: ComposerDraft) {
  const contexts = draft.document ? documentContexts(draft.document) : (draft.contexts ?? []);
  const attachments = draft.attachments ?? [];
  const skills = (draft.skills ?? []).filter(
    (skill) => !contexts.some((context) => context.kind === "skill" && context.path === skill.path),
  );
  const preview =
    draft.text.replace(/\s+/g, " ").trim() ||
    [
      ...attachments.map((attachment) => attachment.name || "Attachment"),
      ...contexts.map((context) => context.label),
      ...skills.map((skill) => `$${skill.name}`),
    ].join(", ") ||
    "Empty draft";
  const search = [
    draft.text,
    ...attachments.map((attachment) => attachment.name),
    ...contexts.flatMap((context) => [context.label, context.path, context.text]),
    ...skills.flatMap((skill) => [skill.name, skill.path]),
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase();
  return {
    preview,
    search,
    attachments: attachments.length,
    contexts: contexts.length + skills.length,
  };
}

export function matchesComposerDraft(draft: ComposerDraft, query: string) {
  const search = composerDraftSummary(draft).search;
  return query
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => search.includes(term));
}

/** Restoring a saved draft consumes it, and saves the current input before replacing it. */
export function restoreComposerDraft(
  memory: ComposerMemory,
  draft: ComposerDraft,
  stashIndex?: number,
): ComposerMemory {
  const remaining =
    stashIndex === undefined
      ? memory.stash
      : memory.stash.filter((_, index) => index !== stashIndex);
  return {
    ...memory,
    draft: { ...richComposerDraft(draft), submissionId: undefined },
    stash: hasComposerDraftContent(memory.draft)
      ? [memory.draft, ...remaining].slice(0, 20)
      : remaining,
  };
}
