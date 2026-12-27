import type { JSONContent } from "@tiptap/core";
import {
  COMPOSER_LIMITS,
  type ConversationContext,
  type ConversationAttachment,
  type StructuredTurnInput,
} from "@agent-canvas/shared";

export type ComposerDraft = StructuredTurnInput & { document?: JSONContent; submissionId?: string };
export type ComposerMemory = {
  draft: ComposerDraft;
  history: ComposerDraft[];
  stash: ComposerDraft[];
};
/** Clipboard/local storage are untrusted; only known bounded context fields reach the editor. */
export function parseComposerContext(value: unknown): ConversationContext | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const source = value as Record<string, unknown>;
  if (
    typeof source.id !== "string" ||
    !source.id ||
    source.id.length > 4096 ||
    typeof source.label !== "string" ||
    !source.label ||
    source.label.length > 1024 ||
    typeof source.kind !== "string" ||
    !["file", "skill", "quote", "terminal", "review", "pull_request", "preview", "source"].includes(
      source.kind,
    )
  )
    return;
  const result: ConversationContext = {
    id: source.id,
    label: source.label,
    kind: source.kind as ConversationContext["kind"],
  };
  for (const [field, limit] of [
    ["text", COMPOSER_LIMITS.textCharacters],
    ["path", 4096],
    ["url", 8192],
    ["revision", 1024],
  ] as const) {
    if (source[field] === undefined) continue;
    if (typeof source[field] !== "string" || source[field].length > limit) return;
    if (field === "url") {
      try {
        if (!["http:", "https:"].includes(new URL(source[field]).protocol)) return;
      } catch {
        return;
      }
    }
    result[field] = source[field];
  }
  for (const field of ["startLine", "endLine"] as const) {
    if (source[field] === undefined) continue;
    if (!Number.isSafeInteger(source[field]) || (source[field] as number) < 1) return;
    result[field] = source[field] as number;
  }
  if (result.startLine && result.endLine && result.endLine < result.startLine) return;
  if (source.attachments !== undefined) {
    if (
      !Array.isArray(source.attachments) ||
      source.attachments.length > COMPOSER_LIMITS.attachments
    )
      return;
    const attachments = source.attachments.map(parseComposerAttachment);
    if (attachments.some((attachment) => !attachment)) return;
    result.attachments = attachments as ConversationAttachment[];
  }
  return result;
}
export function parseComposerAttachment(value: unknown): ConversationAttachment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== "string" ||
    !item.id ||
    item.id.length > 256 ||
    typeof item.url !== "string" ||
    item.url.length > 8192 ||
    typeof item.type !== "string" ||
    !["image", "local_image", "resource"].includes(item.type)
  )
    return;
  try {
    const url = new URL(item.url, "http://canvas.local");
    if (!["http:", "https:"].includes(url.protocol)) return;
    const match =
      /^\/api\/(?:conversation\/drafts\/[^/]+\/attachments|sessions\/[^/]+\/conversation\/attachments)\/([^/]+)$/.exec(
        url.pathname,
      );
    if (!match || decodeURIComponent(match[1]!) !== item.id) return;
  } catch {
    return;
  }
  const result: ConversationAttachment = {
    id: item.id,
    url: item.url,
    type: item.type as ConversationAttachment["type"],
  };
  for (const [key, limit] of [
    ["name", 1024],
    ["mimeType", 256],
  ] as const) {
    if (item[key] === undefined) continue;
    if (typeof item[key] !== "string" || item[key].length > limit) return;
    result[key] = item[key];
  }
  if (item.sizeBytes !== undefined) {
    const limit =
      result.type === "resource" ? COMPOSER_LIMITS.fileBytes : COMPOSER_LIMITS.imageBytes;
    if (
      !Number.isSafeInteger(item.sizeBytes) ||
      (item.sizeBytes as number) < 0 ||
      (item.sizeBytes as number) > limit
    )
      return;
    result.sizeBytes = item.sizeBytes as number;
  }
  return result;
}
export const emptyComposerMemory = (): ComposerMemory => ({
  draft: { text: "" },
  history: [],
  stash: [],
});
const storageKey = (key: string) => `agent-canvas:composer:v1:${key}`;
export function readComposerMemory(key: string, legacyKey?: string): ComposerMemory {
  try {
    const value = JSON.parse(
      localStorage.getItem(storageKey(key)) ??
        (legacyKey ? localStorage.getItem(storageKey(legacyKey)) : null) ??
        "null",
    );
    if (
      value &&
      typeof value.draft?.text === "string" &&
      Array.isArray(value.history) &&
      Array.isArray(value.stash)
    )
      return value;
  } catch {
    /* Private browsing/storage failures must not prevent composing. */
  }
  return emptyComposerMemory();
}
export function writeComposerMemory(key: string, memory: ComposerMemory) {
  try {
    localStorage.setItem(storageKey(key), JSON.stringify(memory));
  } catch {
    /* Keep the live draft. */
  }
}
export function composerTrigger(text: string): {
  trigger: "/" | "$" | "@" | "#";
  query: string;
  length: number;
  isPromptStart?: boolean;
} | null {
  const match = /(?:^|\s)([/@$#])([^\s]*)$/.exec(text);
  return match
    ? {
        trigger: match[1] as "/" | "$" | "@" | "#",
        query: match[2],
        length: match[1].length + match[2].length,
      }
    : null;
}
export function documentContexts(document?: JSONContent): ConversationContext[] {
  const contexts = new Map<string, ConversationContext>();
  let visited = 0;
  const visit = (node: JSONContent, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 32 || ++visited > 10_000) return;
    if (node.type === "contextReference") {
      const context = parseComposerContext(node.attrs?.context);
      if (context) contexts.set(context.id, context);
    }
    if (Array.isArray(node.content)) node.content.forEach((child) => visit(child, depth + 1));
  };
  if (document) visit(document);
  return [...contexts.values()];
}
export function draftSubmission(draft: ComposerDraft): StructuredTurnInput {
  const { document: _document, submissionId: _submissionId, ...input } = draft;
  const contexts = draft.document ? documentContexts(draft.document) : (draft.contexts ?? []);
  return {
    ...input,
    contexts,
    skills: contexts
      .filter((context) => context.kind === "skill" && context.path)
      .map((context) => ({ name: context.label.replace(/^\$/, ""), path: context.path! })),
  };
}
export function removeComposerAttachment(draft: ComposerDraft, index: number): ComposerDraft {
  const id = draft.attachments?.[index]?.id;
  const strip = (context: ConversationContext) => ({
    ...context,
    attachments: context.attachments?.filter((attachment) => attachment.id !== id),
  });
  const visit = (node: JSONContent): JSONContent => ({
    ...node,
    ...(node.type === "contextReference" && node.attrs?.context
      ? { attrs: { ...node.attrs, context: strip(node.attrs.context) } }
      : {}),
    ...(node.content ? { content: node.content.map(visit) } : {}),
  });
  return {
    ...draft,
    attachments: draft.attachments?.filter((_, item) => item !== index),
    ...(id
      ? {
          contexts: draft.contexts?.map(strip),
          document: draft.document ? visit(draft.document) : undefined,
        }
      : {}),
  };
}
export function composerValidation(draft: ComposerDraft): string | undefined {
  if (draft.text.length > COMPOSER_LIMITS.textCharacters)
    return `Message exceeds ${COMPOSER_LIMITS.textCharacters.toLocaleString()} characters.`;
  if ((draft.attachments?.length ?? 0) > COMPOSER_LIMITS.attachments)
    return `Use at most ${COMPOSER_LIMITS.attachments} attachments.`;
  if (!draft.text.trim() && !draft.attachments?.length && !documentContexts(draft.document).length)
    return "Write a message or add context.";
}
