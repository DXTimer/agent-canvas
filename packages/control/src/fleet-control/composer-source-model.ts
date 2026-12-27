import type {
  IntegrationCatalogResponse,
  LiveContextCapabilityOption,
  LiveContextCapabilityRequest,
} from "@agent-canvas/shared";

export type ComposerSourceOption = {
  id: string;
  label: string;
  providerLabel: string;
  description: string;
  request: LiveContextCapabilityRequest;
};

const intentTerms = new Set([
  "analyze",
  "compare",
  "find",
  "issue",
  "issues",
  "query",
  "report",
  "search",
  "summarize",
  "summary",
]);

const providerTerms: Record<string, string[]> = {
  linear: ["issue", "issues", "project", "projects", "ticket", "tickets"],
  notion: ["collection", "document", "documents", "page", "pages", "wiki"],
  postgresql: ["database", "postgres", "query", "sql", "table", "tables"],
  posthog: ["analytics", "event", "events", "funnel", "product"],
  "better-stack": ["incident", "incidents", "logs", "monitor", "uptime"],
  "local-files": ["directory", "document", "file", "files", "folder", "report"],
};

export function buildComposerSourceOptions(
  catalog: IntegrationCatalogResponse | undefined,
  eligible: LiveContextCapabilityOption[],
): ComposerSourceOption[] {
  if (!catalog) return [];
  const definitionById = new Map(
    catalog.definitions.map((definition) => [definition.id, definition]),
  );

  return catalog.instances
    .flatMap((instance) => {
      if (instance.status !== "configured") return [];
      const definition = definitionById.get(instance.definitionId);
      if (!definition) return [];
      const option = eligible.find(
        (candidate) => candidate.request.integrationInstanceId === instance.id,
      );
      if (!option) return [];
      return [
        {
          id: instance.id,
          label: instance.label,
          providerLabel: definition.label,
          description: definition.description,
          request: option.request,
        },
      ];
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function sourceHashQuery(prompt: string): string | null {
  const match = prompt.match(/(?:^|\s)#([^\s#]*)$/u);
  return match ? match[1] : null;
}

export function replaceSourceHash(prompt: string, label: string): string {
  return prompt.replace(/(^|\s)#[^\s#]*$/u, (_match, prefix: string) => `${prefix}${label}`);
}

export function filterComposerSourceOptions(
  options: ComposerSourceOption[],
  query: string,
  selectedIds: string[],
): ComposerSourceOption[] {
  const selected = new Set(selectedIds);
  const normalized = query.trim().toLowerCase();
  return options
    .filter((option) => !selected.has(option.id))
    .map((option) => ({ option, score: sourceOptionScore(option, normalized) }))
    .filter(({ score }) => !normalized || score > 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.option.label.localeCompare(right.option.label),
    )
    .map(({ option }) => option);
}

export function suggestedComposerSources(
  options: ComposerSourceOption[],
  prompt: string,
  selectedIds: string[],
  limit = 3,
): ComposerSourceOption[] {
  const selected = new Set(selectedIds);
  const words = new Set(prompt.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []);
  if (!words.size) return [];

  return options
    .filter((option) => !selected.has(option.id))
    .map((option) => {
      const aliases = [option.label, option.providerLabel].map((value) => value.toLowerCase());
      const exactName = aliases.some((alias) => prompt.toLowerCase().includes(alias));
      const providerMatches = (providerTerms[providerKey(option)] ?? []).filter((word) =>
        words.has(word),
      ).length;
      const generalIntent = [...intentTerms].some((word) => words.has(word));
      return { option, score: exactName ? 100 : providerMatches * 10 + (generalIntent ? 1 : 0) };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.option.label.localeCompare(right.option.label),
    )
    .slice(0, limit)
    .map(({ option }) => option);
}

function sourceOptionScore(option: ComposerSourceOption, query: string) {
  if (!query) return 1;
  const label = option.label.toLowerCase();
  const provider = option.providerLabel.toLowerCase();
  if (label === query || provider === query) return 100;
  if (label.startsWith(query) || provider.startsWith(query)) return 50;
  if (label.includes(query) || provider.includes(query)) return 20;
  return `${option.description} ${(providerTerms[providerKey(option)] ?? []).join(" ")}`
    .toLowerCase()
    .includes(query)
    ? 5
    : 0;
}

function providerKey(option: ComposerSourceOption) {
  return option.providerLabel.toLowerCase().replaceAll(" ", "-");
}
