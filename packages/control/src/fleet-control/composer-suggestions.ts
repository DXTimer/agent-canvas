import type { ConversationContext } from "@agent-canvas/shared";

export type ComposerSuggestion = {
  id: string;
  label: string;
  description?: string;
  kind?: "action" | "command" | ConversationContext["kind"];
  keywords?: string[];
  context?: ConversationContext;
  text?: string;
  action?: () => void;
};

export function composerContextSuggestion(context: ConversationContext): ComposerSuggestion {
  const normalizedPath = context.path?.replaceAll("\\", "/");
  const path = normalizedPath?.replace(/\/$/u, "");
  const slash = path?.lastIndexOf("/") ?? -1;
  return {
    id: context.id,
    label:
      context.kind === "file" && path
        ? `${path.slice(slash + 1)}${normalizedPath?.endsWith("/") ? "/" : ""}`
        : context.label,
    description:
      context.kind === "file" && path
        ? slash >= 0
          ? path.slice(0, slash)
          : "Workspace"
        : (context.text ?? context.url),
    context,
  };
}

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function matchScore(value: string, query: string, fuzzy: boolean): number | null {
  if (value === query) return 0;
  if (value.startsWith(query)) return 10;
  const index = value.indexOf(query);
  if (index >= 0) return /[\s/._:$-]/u.test(value[index - 1]) ? 20 : 30;
  if (!fuzzy || query.length < 2) return null;
  let cursor = 0;
  let first = -1;
  let last = -1;
  for (const character of query) {
    const found = value.indexOf(character, cursor);
    if (found < 0) return null;
    if (first < 0) first = found;
    last = found;
    cursor = found + 1;
  }
  return 100 + (last - first + 1 - query.length) + first;
}

/** Exact names lead, followed by prefixes, intent matches, and fuzzy names. */
export function searchComposerSuggestions(
  items: ComposerSuggestion[],
  query: string,
): ComposerSuggestion[] {
  const needle = normalize(query).replace(/^[/@$#]+/u, "");
  if (!needle) return items;
  return items
    .map((item, index) => {
      const name = normalize(item.label)
        .replace(/^[/@$#]+/u, "")
        .replace(/^skill:/u, "");
      const scores = [
        matchScore(name, needle, true),
        ...[item.description, ...(item.keywords ?? [])].filter(Boolean).map((value) => {
          const score = matchScore(normalize(value!), needle, false);
          return score === null ? null : score + 40;
        }),
      ].filter((score): score is number => score !== null);
      return { item, index, score: scores.length ? Math.min(...scores) : null };
    })
    .filter((entry): entry is typeof entry & { score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(({ item }) => item);
}

export function activeComposerSuggestion(
  items: ComposerSuggestion[],
  highlighted: { key: string; id: string } | null,
  searchKey: string,
): string | undefined {
  return highlighted?.key === searchKey && items.some((item) => item.id === highlighted.id)
    ? highlighted.id
    : items[0]?.id;
}

export function composerSuggestionOptionId(listId: string, itemId: string): string {
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`;
}
