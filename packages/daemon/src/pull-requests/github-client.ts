import { execFileSync } from "node:child_process";
import type { GitHubPullRequestRecord } from "@agent-canvas/shared";
import { Octokit } from "octokit";
import { commandPath } from "../system/commands";
import { stableId } from "../system/ids";

export type GitHubPullRequestReference = {
  githubHost: string;
  repositoryFullName: string;
  number: number;
};

export type GitHubHeadReference = {
  githubHost: string;
  repositoryFullName: string;
  headRef: string;
};

export type GitHubRepositoryReference = {
  githubHost: string;
  repositoryFullName: string;
};

export type GitHubPullRequestLifecycleEvent = {
  id: string;
  nodeId?: string;
  event: "reopened";
  createdAt: string;
};

export type GitHubPage<T> = {
  items: T[];
  /** Present whenever another bounded provider page may exist. */
  nextPage?: number;
};

function hasNextGitHubPage(link: string | undefined): boolean {
  return typeof link === "string" && /<[^>]+>;\s*rel="next"/u.test(link);
}

export interface GitHubPullRequestClient {
  getPullRequest(reference: GitHubPullRequestReference): Promise<GitHubPullRequestRecord>;
  findPullRequestsByHead(reference: GitHubHeadReference): Promise<GitHubPullRequestRecord[]>;
}

export interface GitHubPullRequestLifecycleClient extends GitHubPullRequestClient {
  /** Bounded provider page, ordered oldest-first by immutable creation time. */
  listPullRequestsPage(
    reference: GitHubRepositoryReference & { page: number },
  ): Promise<GitHubPage<GitHubPullRequestRecord>>;
  /** Provider lifecycle ids make webhook and polling fact identity converge. */
  listPullRequestLifecycleEventsPage(
    reference: GitHubPullRequestReference & { page: number },
  ): Promise<GitHubPage<GitHubPullRequestLifecycleEvent>>;
}

export type GitHubPullRequestPayload = {
  number: number;
  node_id?: string;
  html_url: string;
  title: string;
  state: string;
  draft?: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at?: string | null;
  user?: { login?: string } | null;
  head: { ref: string; sha: string };
  base: {
    ref: string;
    repo: {
      id: number;
      node_id?: string;
      full_name: string;
    };
  };
};

function normalizedState(payload: GitHubPullRequestPayload): GitHubPullRequestRecord["state"] {
  if (payload.merged_at) return "merged";
  if (payload.state === "closed") return "closed";
  if (payload.draft) return "draft";
  return "open";
}

export function normalizeGitHubPullRequest(
  githubHost: string,
  payload: GitHubPullRequestPayload,
  observedAt = new Date().toISOString(),
): GitHubPullRequestRecord {
  const repositoryId = String(payload.base.repo.id);
  return {
    id: payload.node_id
      ? `github-pr:${payload.node_id}`
      : `github-pr:${stableId(`${githubHost}:${repositoryId}:${payload.number}`)}`,
    githubHost,
    repositoryId,
    repositoryNodeId: payload.base.repo.node_id,
    repositoryFullName: payload.base.repo.full_name,
    number: payload.number,
    nodeId: payload.node_id,
    url: payload.html_url,
    title: payload.title,
    authorLogin: payload.user?.login,
    state: normalizedState(payload),
    isDraft: Boolean(payload.draft),
    headRef: payload.head.ref,
    headSha: payload.head.sha,
    baseRef: payload.base.ref,
    createdAt: payload.created_at,
    updatedAt: payload.updated_at,
    closedAt: payload.closed_at ?? undefined,
    mergedAt: payload.merged_at ?? undefined,
    lastSyncedAt: observedAt,
  };
}

export type GitHubTokenResolver = (githubHost: string) => Promise<string> | string;

export function createDevelopmentGitHubTokenResolver(): GitHubTokenResolver {
  const cache = new Map<string, string>();
  return (githubHost) => {
    const cached = cache.get(githubHost);
    if (cached) return cached;
    const environmentToken =
      githubHost === "github.com"
        ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN
        : process.env.GH_ENTERPRISE_TOKEN;
    if (environmentToken?.trim()) {
      cache.set(githubHost, environmentToken.trim());
      return environmentToken.trim();
    }
    const ghPath = commandPath("gh");
    if (!ghPath) {
      throw new Error("GitHub authentication is unavailable: set GITHUB_TOKEN or install gh.");
    }
    const token = execFileSync(ghPath, ["auth", "token", "--hostname", githubHost], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
    if (!token) throw new Error(`No GitHub token is available for ${githubHost}.`);
    cache.set(githubHost, token);
    return token;
  };
}

export function createOctokitPullRequestClient(
  resolveToken: GitHubTokenResolver = createDevelopmentGitHubTokenResolver(),
): GitHubPullRequestLifecycleClient {
  const clients = new Map<string, Promise<Octokit>>();
  const clientFor = (githubHost: string) => {
    let client = clients.get(githubHost);
    if (!client) {
      client = Promise.resolve(resolveToken(githubHost)).then(
        (token) =>
          new Octokit({
            auth: token,
            baseUrl:
              githubHost === "github.com"
                ? "https://api.github.com"
                : `https://${githubHost}/api/v3`,
            userAgent: "agent-canvas/github-pull-request-tracker",
            request: { timeout: 15_000 },
          }),
      );
      clients.set(githubHost, client);
    }
    return client;
  };

  return {
    async getPullRequest(reference) {
      const [owner, repo] = reference.repositoryFullName.split("/", 2);
      if (!owner || !repo) throw new Error("GitHub repository name is malformed.");
      const response = await (
        await clientFor(reference.githubHost)
      ).rest.pulls.get({ owner, repo, pull_number: reference.number });
      return normalizeGitHubPullRequest(
        reference.githubHost,
        response.data as unknown as GitHubPullRequestPayload,
      );
    },

    async findPullRequestsByHead(reference) {
      const [owner, repo] = reference.repositoryFullName.split("/", 2);
      if (!owner || !repo) throw new Error("GitHub repository name is malformed.");
      const response = await (
        await clientFor(reference.githubHost)
      ).rest.pulls.list({
        owner,
        repo,
        state: "all",
        head: `${owner}:${reference.headRef}`,
        per_page: 20,
      });
      return response.data.map((payload) =>
        normalizeGitHubPullRequest(
          reference.githubHost,
          payload as unknown as GitHubPullRequestPayload,
        ),
      );
    },

    async listPullRequestsPage(reference) {
      const [owner, repo] = reference.repositoryFullName.split("/", 2);
      if (!owner || !repo) throw new Error("GitHub repository name is malformed.");
      const response = await (
        await clientFor(reference.githubHost)
      ).rest.pulls.list({
        owner,
        repo,
        state: "all",
        sort: "created",
        direction: "asc",
        per_page: 50,
        page: reference.page,
      });
      return {
        items: response.data.map((payload) =>
          normalizeGitHubPullRequest(
            reference.githubHost,
            payload as unknown as GitHubPullRequestPayload,
          ),
        ),
        ...(hasNextGitHubPage(response.headers.link) ? { nextPage: reference.page + 1 } : {}),
      };
    },

    async listPullRequestLifecycleEventsPage(reference) {
      const [owner, repo] = reference.repositoryFullName.split("/", 2);
      if (!owner || !repo) throw new Error("GitHub repository name is malformed.");
      const response = await (
        await clientFor(reference.githubHost)
      ).rest.issues.listEvents({
        owner,
        repo,
        issue_number: reference.number,
        per_page: 100,
        page: reference.page,
      });
      return {
        items: response.data.flatMap((event) => {
          if (event.event !== "reopened" || !event.created_at) return [];
          return [
            {
              id: String(event.id),
              ...(event.node_id ? { nodeId: event.node_id } : {}),
              event: "reopened" as const,
              createdAt: event.created_at,
            },
          ];
        }),
        ...(hasNextGitHubPage(response.headers.link) ? { nextPage: reference.page + 1 } : {}),
      };
    },
  };
}
