import type {
  FilesystemContextRecord,
  PullRequestAttribution,
  PullRequestEvidenceSource,
  RuntimeEvent,
} from "@agent-canvas/shared";

export type DetectedPullRequestCandidate = {
  githubHost: string;
  repositoryFullName?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  headRef?: string;
  attribution: PullRequestAttribution;
  evidenceSource: PullRequestEvidenceSource;
};

const MAX_TEXT_BYTES = 128 * 1024;
const PULL_REQUEST_URL = /https:\/\/([a-z0-9.-]+)\/([^\s/]+)\/([^\s/]+)\/pull\/(\d+)/giu;

function collectStrings(value: unknown, output: string[], depth = 0) {
  if (depth > 5 || output.join("").length >= MAX_TEXT_BYTES) return;
  if (typeof value === "string") {
    output.push(value.slice(0, MAX_TEXT_BYTES));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 100)) collectStrings(item, output, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const item of Object.values(value as Record<string, unknown>).slice(0, 100)) {
    collectStrings(item, output, depth + 1);
  }
}

function textFrom(value: unknown) {
  const strings: string[] = [];
  collectStrings(value, strings);
  return strings.join("\n").slice(0, MAX_TEXT_BYTES);
}

export function parseGitHubRepositoryRemote(remote: string | undefined) {
  if (!remote) return undefined;
  const trimmed = remote.trim().replace(/\.git$/u, "");
  const ssh = trimmed.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/]([^/]+)\/(.+)$/u);
  if (ssh) return { githubHost: ssh[1].toLowerCase(), repositoryFullName: `${ssh[2]}/${ssh[3]}` };
  try {
    const parsed = new URL(trimmed);
    const parts = parsed.pathname.replace(/^\/+|\/+$/gu, "").split("/");
    if (parts.length < 2) return undefined;
    return {
      githubHost: parsed.hostname.toLowerCase(),
      repositoryFullName: `${parts[0]}/${parts[1]}`,
    };
  } catch {
    return undefined;
  }
}

function pullRequestUrls(output: unknown) {
  const matches: DetectedPullRequestCandidate[] = [];
  for (const match of textFrom(output).matchAll(PULL_REQUEST_URL)) {
    const number = Number(match[4]);
    if (!Number.isSafeInteger(number) || number < 1) continue;
    matches.push({
      githubHost: match[1].toLowerCase(),
      repositoryFullName: `${match[2]}/${match[3].replace(/[),.;]+$/u, "")}`,
      pullRequestNumber: number,
      pullRequestUrl: match[0].replace(/[),.;]+$/u, ""),
      attribution: "confirmed",
      evidenceSource: "github_url",
    });
  }
  return matches;
}

function isGhPullRequestCreate(event: Extract<RuntimeEvent, { type: "tool_call" }>) {
  return /(?:^|[^a-z0-9_.-])gh\s+pr\s+create(?:\s|$)/iu.test(
    `${event.name}\n${textFrom(event.input)}`,
  );
}

function isGitHubMcpCreate(event: Extract<RuntimeEvent, { type: "tool_call" }>) {
  const name = event.name.toLowerCase();
  return (
    (name.includes("github") || name.includes("pull")) &&
    /(?:create[_ -]?pull[_ -]?request|pull[_ -]?request[_ -]?create)/u.test(name)
  );
}

/**
 * @param resolveContext Called only if the event turns out to need it, which is
 * rarely. This runs on every runtime event the daemon ingests, and the context
 * lookup behind it was a session read plus a listing of every filesystem
 * context, linearly scanned — 0.072ms per event, spent before the first line
 * below discarded the event for not being a completed tool call. Passing the
 * lookup rather than its result lets the discriminators run first, which is the
 * order they were always in; only the cost was in the wrong place.
 */
export function detectPullRequestCandidates(
  event: RuntimeEvent,
  resolveContext: () => FilesystemContextRecord | undefined,
): DetectedPullRequestCandidate[] {
  if (event.type !== "tool_call" || event.status !== "completed") return [];
  const ghCreate = isGhPullRequestCreate(event);
  const mcpCreate = isGitHubMcpCreate(event);
  if (!ghCreate && !mcpCreate) return [];

  const urls = pullRequestUrls(event.output);
  if (urls.length > 0) {
    return urls.map((candidate) => ({
      ...candidate,
      evidenceSource: mcpCreate ? "github_mcp" : "gh_pr_create",
    }));
  }

  const context = resolveContext();
  const repository = parseGitHubRepositoryRemote(context?.repo?.remote);
  if (!repository || !context?.repo?.branch) return [];
  return [
    {
      ...repository,
      headRef: context.repo.branch,
      attribution: "inferred",
      evidenceSource: "branch_reconciliation",
    },
  ];
}
