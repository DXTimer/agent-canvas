import type {
  SourceControlActor,
  SourceControlReaction,
  SourceControlStack,
  SourceControlStackAction,
  SourceControlCapabilities,
  SourceControlCheck,
  SourceControlComment,
  SourceControlHostKind,
  SourceControlLabel,
  SourceControlPage,
  SourceControlPullRequest,
  SourceControlPullRequestAction,
  SourceControlRepository,
  SourceControlReviewInput,
} from "../../../shared/src/source-control";
import {
  createOwningHostCredentialResolver,
  discoverConfiguredSourceControlHosts,
} from "./credentials";
import { filePatch } from "./file-patch";
import { sourceControlMutationObservation } from "./mutation-observation";

type Json = Record<string, unknown>;
const obj = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const at = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((node, key) => obj(node)[key], value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const positiveLine = (...values: unknown[]): number | undefined =>
  values.find((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0) as
    | number
    | undefined;
const encode = encodeURIComponent;
const hosted: Record<string, SourceControlHostKind> = {
  "github.com": "github",
  "gitlab.com": "gitlab",
  "codeberg.org": "forgejo",
  "gitea.com": "gitea",
  "bitbucket.org": "bitbucket",
  "dev.azure.com": "azure-devops",
  "ssh.dev.azure.com": "azure-devops",
};
const kinds: SourceControlHostKind[] = [
  "github",
  "gitlab",
  "forgejo",
  "gitea",
  "bitbucket",
  "azure-devops",
];

export class SourceControlError extends Error {
  constructor(
    public readonly code:
      | "invalid"
      | "unsupported"
      | "unauthenticated"
      | "forbidden"
      | "not-found"
      | "conflict"
      | "rate-limited"
      | "failed",
    message: string,
    public readonly status?: number,
    public readonly retryAfter?: string,
  ) {
    super(message);
  }
}

export interface SourceControlCredentials {
  token: string;
  /** Basic supports Bitbucket API tokens and Azure PATs. */ scheme?: "bearer" | "basic";
  username?: string;
}
export interface SourceControlServiceOptions {
  fetch?: typeof fetch;
  /** Self-hosted hosts must be registered explicitly. Tokens never leave the API origin. */
  hosts?: Record<string, SourceControlHostKind>;
  resolveCredentials?: (
    repository: SourceControlRepository,
  ) => SourceControlCredentials | undefined | Promise<SourceControlCredentials | undefined>;
}

export function parseSourceControlRemote(
  remote: string,
  hosts: Record<string, SourceControlHostKind> = {},
): SourceControlRepository | undefined {
  let host: string, path: string;
  try {
    const url = new URL(remote);
    if (!["https:", "ssh:", "git:"].includes(url.protocol)) return undefined;
    host = url.host.toLowerCase();
    path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    const scp = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(remote);
    if (!scp) return undefined;
    host = scp[1]!.toLowerCase();
    path = scp[2]!;
  }
  const kind = hosts[host] ?? hosted[host];
  if (!kind) return undefined;
  path = path.replace(/\.git\/?$/, "").replace(/\/$/, "");
  if (kind === "azure-devops") {
    if (host === "ssh.dev.azure.com") {
      path = path.replace(/^v3\//, "");
      host = "dev.azure.com";
    } else path = path.replace("/_git/", "/");
  }
  const parts = path.split("/");
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || /[\s?#\\\x00-\x1f]/.test(part),
    ) ||
    parts.length < 2
  )
    return undefined;
  if (kind !== "gitlab" && parts.length !== (kind === "azure-devops" ? 3 : 2)) return undefined;
  return { kind, host, repository: path };
}

export function sourceControlCapabilities(kind: SourceControlHostKind): SourceControlCapabilities {
  return {
    diff: true,
    checks: true,
    comment: kind !== "azure-devops",
    inlineComment: kind !== "azure-devops",
    reviewVerdicts:
      kind === "azure-devops"
        ? []
        : kind === "gitlab"
          ? ["approve"]
          : ["approve", "request-changes"],
    editMetadata: true,
    mergeMethods: kind === "azure-devops" ? ["merge", "squash"] : ["merge", "squash", "rebase"],
    actions:
      kind === "github"
        ? [
            "close",
            "reopen",
            "draft",
            "ready",
            "enable-auto-merge",
            "disable-auto-merge",
            "revert",
            "approve-workflows",
          ]
        : kind === "bitbucket"
          ? ["close"]
          : kind === "forgejo" || kind === "gitea"
            ? ["close", "reopen", "enable-auto-merge", "disable-auto-merge"]
            : kind === "azure-devops"
              ? ["close", "reopen", "draft", "ready", "enable-auto-merge", "disable-auto-merge"]
              : ["close", "reopen", "draft", "ready", "enable-auto-merge", "disable-auto-merge"],
    labels: !["azure-devops", "bitbucket"].includes(kind),
    requestReviewers: true,
    reviewerCandidates: kind !== "azure-devops",
    replies: ["github", "gitlab", "bitbucket"].includes(kind),
    createPullRequest: true,
    viewedFiles: kind === "github" ? "host" : "local",
    reactions: ["github", "gitlab", "forgejo", "gitea"].includes(kind),
    editComments: kind !== "azure-devops",
    stacks: kind === "github",
    search: ["github", "gitlab", "bitbucket"].includes(kind),
    updateMethods:
      kind === "gitlab"
        ? ["rebase"]
        : ["github", "forgejo", "gitea"].includes(kind)
          ? ["merge", "rebase"]
          : [],
    resolveThreads: ["github", "gitlab", "bitbucket"].includes(kind),
    realHostAcceptance: "pending",
  };
}

/** REST adapter boundary. Each response is bounded; mutations are never retried. */
export class SourceControlService {
  private readonly fetcher: typeof fetch;
  private readonly hosts: Record<string, SourceControlHostKind>;
  private readonly credentials: NonNullable<SourceControlServiceOptions["resolveCredentials"]>;
  constructor(options: SourceControlServiceOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.hosts = { ...discoverConfiguredSourceControlHosts(), ...hosted, ...options.hosts };
    this.credentials = options.resolveCredentials ?? createOwningHostCredentialResolver();
  }

  resolveRemote(remote: string) {
    return parseSourceControlRemote(remote, this.hosts);
  }
  capabilities(reference: SourceControlRepository) {
    this.validate(reference);
    return sourceControlCapabilities(reference.kind);
  }

  private validate(reference: SourceControlRepository) {
    if (
      !kinds.includes(reference.kind) ||
      this.hosts[reference.host] !== reference.kind ||
      !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(reference.host)
    )
      throw new SourceControlError(
        "unsupported",
        "Source-control host must be explicitly configured.",
      );
    const parsed = parseSourceControlRemote(
      `https://${reference.host}/${reference.repository}`,
      this.hosts,
    );
    if (!parsed || parsed.kind !== reference.kind || parsed.repository !== reference.repository)
      throw new SourceControlError("invalid", "Invalid source-control repository.");
    if (reference.kind === "bitbucket" && reference.host !== "bitbucket.org")
      throw new SourceControlError(
        "unsupported",
        "Bitbucket Data Center requires a separate adapter; this adapter supports Bitbucket Cloud.",
      );
    if (reference.kind === "azure-devops" && reference.host !== "dev.azure.com")
      throw new SourceControlError(
        "unsupported",
        "This adapter supports Azure DevOps Services at dev.azure.com.",
      );
  }

  private base(reference: SourceControlRepository) {
    this.validate(reference);
    const path = reference.repository.split("/").map(encode).join("/");
    switch (reference.kind) {
      case "github":
        return reference.host === "github.com"
          ? `https://api.github.com/repos/${path}`
          : `https://${reference.host}/api/v3/repos/${path}`;
      case "gitlab":
        return `https://${reference.host}/api/v4/projects/${encode(reference.repository)}`;
      case "forgejo":
      case "gitea":
        return `https://${reference.host}/api/v1/repos/${path}`;
      case "bitbucket":
        return `https://api.bitbucket.org/2.0/repositories/${path}`;
      case "azure-devops": {
        const [organization, project, repository] = path.split("/");
        return `https://dev.azure.com/${organization}/${project}/_apis/git/repositories/${repository}`;
      }
    }
  }

  private pull(reference: SourceControlRepository, number?: number) {
    if (number !== undefined && (!Number.isSafeInteger(number) || number < 1))
      throw new SourceControlError("invalid", "Invalid pull request number.");
    const name =
      reference.kind === "gitlab"
        ? "merge_requests"
        : reference.kind === "bitbucket" || reference.kind === "azure-devops"
          ? "pullrequests"
          : "pulls";
    return `/${name}${number === undefined ? "" : `/${number}`}`;
  }

  private async request(
    reference: SourceControlRepository,
    path: string,
    options: {
      method?: string;
      body?: unknown;
      text?: boolean;
      accept?: string;
      graphql?: boolean;
      readOnly?: boolean;
      apiRoot?: boolean;
    } = {},
  ) {
    const base = this.base(reference);
    const url = new URL(
      options.graphql
        ? reference.host === "github.com"
          ? "https://api.github.com/graphql"
          : `https://${reference.host}/api/graphql`
        : (options.apiRoot
            ? reference.kind === "bitbucket"
              ? "https://api.bitbucket.org/2.0"
              : reference.kind === "azure-devops"
                ? `https://dev.azure.com/${encode(reference.repository.split("/")[0]!)}/_apis`
                : base.replace(/\/(?:projects|repos)\/.*$/, " ").trim()
            : base) + path,
    );
    if (reference.kind === "azure-devops")
      url.searchParams.set(
        "api-version",
        path.startsWith("/connectionData") ? "7.1-preview.1" : "7.1",
      );
    const credential = await this.credentials(reference);
    const headers: Record<string, string> = {
      Accept: options.accept ?? (options.text ? "text/plain" : "application/json"),
      "User-Agent": "agent-canvas/source-control",
    };
    if (reference.kind === "github") headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (credential) {
      if (reference.kind === "gitlab") headers["PRIVATE-TOKEN"] = credential.token;
      else
        headers.Authorization =
          credential.scheme === "basic"
            ? `Basic ${Buffer.from(`${credential.username ?? ""}:${credential.token}`).toString("base64")}`
            : `Bearer ${credential.token}`;
    }
    if (options.method && options.method !== "GET" && !credential)
      throw new SourceControlError(
        "unauthenticated",
        "Source-control credentials are required to write.",
      );
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const observation = sourceControlMutationObservation.getStore();
    const isWrite = Boolean(options.method && options.method !== "GET" && !options.readOnly);
    const previousUncertain = observation?.uncertain ?? false;
    if (isWrite && observation) {
      observation.uncertain = true;
      observation.writes++;
    }
    const request: RequestInit = {
      method: options.method ?? "GET",
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    };
    let target = url;
    let response: Response;
    for (let redirects = 0; ; redirects++) {
      response = await this.fetcher(target, request);
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      // Bitbucket serves PR diffs through an API redirect. Never replay writes,
      // change origins (including scheme/port), or accept URL credentials.
      const location = response.headers.get("location");
      let next: URL | undefined;
      try {
        if (location) next = new URL(location, target);
      } catch {
        // Malformed Location is a failed provider response, not a retry.
      }
      if (
        request.method !== "GET" ||
        redirects >= 3 ||
        !next ||
        next.origin !== url.origin ||
        next.username ||
        next.password
      )
        throw new SourceControlError(
          "failed",
          "Source-control API returned an unsupported redirect.",
          response.status,
        );
      target = next;
    }
    if (!response.ok) {
      // A definite client rejection did not apply this write. Network/5xx failures remain uncertain.
      if (
        isWrite &&
        observation &&
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408
      )
        observation.uncertain = previousUncertain;
      await response.body?.cancel();
      const code =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status === 404
              ? "not-found"
              : response.status === 409 || response.status === 412
                ? "conflict"
                : response.status === 429
                  ? "rate-limited"
                  : "failed";
      throw new SourceControlError(
        code,
        `${reference.kind} request failed (HTTP ${response.status}).`,
        response.status,
        response.headers.get("retry-after") ?? undefined,
      );
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 8 * 1024 * 1024) {
            await reader.cancel();
            throw new SourceControlError(
              "failed",
              "Provider response exceeds the review size limit.",
            );
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const data: unknown = options.text ? text : text ? JSON.parse(text) : null;
    if (options.graphql && rows(at(data, "errors")).length)
      throw new SourceControlError("failed", "GitHub rejected the requested GraphQL action.");
    return { data, headers: response.headers };
  }

  private normalize(reference: SourceControlRepository, value: unknown): SourceControlPullRequest {
    const p = obj(value),
      kind = reference.kind;
    const github = kind === "github" || kind === "gitea" || kind === "forgejo";
    const number = Number(
      github ? p.number : kind === "gitlab" ? p.iid : kind === "bitbucket" ? p.id : p.pullRequestId,
    );
    const state = str(p.state ?? p.status).toLowerCase();
    const merged = Boolean(p.merged_at ?? p.merged) || state === "merged" || state === "completed";
    const result: SourceControlPullRequest = {
      repository: reference,
      number,
      url:
        str(
          github
            ? p.html_url
            : kind === "gitlab"
              ? p.web_url
              : kind === "bitbucket"
                ? at(p, "links", "html", "href")
                : at(p, "_links", "web", "href"),
        ) ||
        `https://${reference.host}/${reference.repository.replace(/\/([^/]+)$/, "/_git/$1")}/pullrequest/${number}`,
      title: str(p.title),
      body: str(p.body ?? p.description),
      state: merged
        ? "merged"
        : ["closed", "declined", "abandoned", "superseded"].includes(state)
          ? "closed"
          : "open",
      draft: Boolean(p.draft ?? p.isDraft ?? p.work_in_progress),
      headRef: str(
        github
          ? at(p, "head", "ref")
          : kind === "gitlab"
            ? p.source_branch
            : kind === "bitbucket"
              ? at(p, "source", "branch", "name")
              : p.sourceRefName,
      ).replace(/^refs\/heads\//, ""),
      baseRef: str(
        github
          ? at(p, "base", "ref")
          : kind === "gitlab"
            ? p.target_branch
            : kind === "bitbucket"
              ? at(p, "destination", "branch", "name")
              : p.targetRefName,
      ).replace(/^refs\/heads\//, ""),
      headSha: str(
        github
          ? at(p, "head", "sha")
          : kind === "gitlab"
            ? (p.sha ?? at(p, "diff_refs", "head_sha"))
            : kind === "bitbucket"
              ? at(p, "source", "commit", "hash")
              : at(p, "lastMergeSourceCommit", "commitId"),
      ),
      baseSha:
        str(
          github
            ? at(p, "base", "sha")
            : kind === "gitlab"
              ? at(p, "diff_refs", "base_sha")
              : kind === "bitbucket"
                ? at(p, "destination", "commit", "hash")
                : at(p, "lastMergeTargetCommit", "commitId"),
        ) || undefined,
      author:
        str(
          github
            ? at(p, "user", "login")
            : kind === "gitlab"
              ? at(p, "author", "username")
              : kind === "bitbucket"
                ? at(p, "author", "display_name")
                : at(p, "createdBy", "displayName"),
        ) || undefined,
      updatedAt: str(p.updated_at ?? p.updated_on ?? p.creationDate),
    };
    if (!Number.isSafeInteger(number) || number < 1 || !result.title || !result.headSha)
      throw new SourceControlError("failed", "Provider returned an invalid pull request.");
    return result;
  }

  async getRepository(reference: SourceControlRepository) {
    const p = obj((await this.request(reference, "")).data);
    return {
      protocolVersion: 1 as const,
      repository: reference,
      name: str(p.full_name ?? p.path_with_namespace ?? p.name),
      url: str(p.html_url ?? p.web_url ?? at(p, "links", "html", "href") ?? p.webUrl),
      defaultBranch: str(
        p.default_branch ?? at(p, "mainbranch", "name") ?? p.defaultBranch,
      ).replace(/^refs\/heads\//, ""),
      capabilities: this.capabilities(reference),
    };
  }

  async getPullRequest(reference: SourceControlRepository, number: number) {
    return {
      pullRequest: this.normalize(
        reference,
        (await this.request(reference, this.pull(reference, number))).data,
      ),
      capabilities: this.capabilities(reference),
    };
  }

  async listPullRequests(
    reference: SourceControlRepository,
    options: { page?: number; headRef?: string; query?: string } = {},
  ): Promise<SourceControlPage<SourceControlPullRequest>> {
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 10_000)
      throw new SourceControlError("invalid", "Invalid page.");
    const query = new URLSearchParams();
    const kind = reference.kind;
    if (options.query && options.query.length > 1000)
      throw new SourceControlError("invalid", "Search query is too long.");
    if (options.query && !this.capabilities(reference).search)
      throw new SourceControlError(
        "unsupported",
        "Native text search is unavailable for this host. Open a pull request by number.",
      );
    if (options.query && kind === "github") {
      const search = new URLSearchParams({
        q: `repo:${reference.repository} is:pr ${JSON.stringify(options.query.trim())}`,
        per_page: "20",
        page: String(page),
      });
      const response = (
        await this.request(reference, `/search/issues?${search}`, { apiRoot: true })
      ).data;
      const matches = rows(at(response, "items"));
      const items = await Promise.all(
        matches.map(
          async (item) =>
            (await this.getPullRequest(reference, Number(at(item, "number")))).pullRequest,
        ),
      );
      return {
        items,
        ...(Number(at(response, "total_count")) > page * 20 && page < 50
          ? { nextPage: page + 1 }
          : {}),
        ...(at(response, "incomplete_results") || Number(at(response, "total_count")) > 1000
          ? { truncated: true }
          : {}),
      };
    }
    if (kind === "azure-devops") {
      query.set("$top", "50");
      query.set("$skip", String((page - 1) * 50));
      query.set("searchCriteria.status", "all");
      if (options.headRef)
        query.set("searchCriteria.sourceRefName", `refs/heads/${options.headRef}`);
    } else {
      query.set("page", String(page));
      query.set(
        kind === "bitbucket"
          ? "pagelen"
          : kind === "forgejo" || kind === "gitea"
            ? "limit"
            : "per_page",
        "50",
      );
      if (kind === "gitlab") {
        query.set("state", "all");
        if (options.query) query.set("search", options.query);
        if (options.headRef) query.set("source_branch", options.headRef);
      } else if (kind === "bitbucket") {
        const clauses: string[] = [];
        for (const state of ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"])
          query.append("state", state);
        if (options.query)
          clauses.push(
            `(title~${JSON.stringify(options.query)} OR description~${JSON.stringify(options.query)})`,
          );
        if (options.headRef) clauses.push(`source.branch.name=${JSON.stringify(options.headRef)}`);
        if (clauses.length) query.set("q", clauses.join(" AND "));
      } else {
        query.set("state", "all");
        if (options.headRef && kind === "github")
          query.set("head", `${reference.repository.split("/")[0]}:${options.headRef}`);
      }
    }
    const result = await this.request(reference, `${this.pull(reference)}?${query}`);
    const data = rows(
      kind === "bitbucket"
        ? at(result.data, "values")
        : kind === "azure-devops"
          ? at(result.data, "value")
          : result.data,
    );
    const items = data
      .map((item) => this.normalize(reference, item))
      .filter((item) => !options.headRef || item.headRef === options.headRef);
    const more =
      kind === "bitbucket"
        ? Boolean(at(result.data, "next"))
        : kind === "gitlab"
          ? Boolean(result.headers.get("x-next-page"))
          : /rel="next"/.test(result.headers.get("link") ?? "") || data.length === 50;
    return { items, ...(more ? { nextPage: page + 1 } : {}) };
  }

  async getDiff(
    reference: SourceControlRepository,
    number: number,
    expectedHeadSha?: string,
  ): Promise<{ patch: string; truncated: boolean; headSha: string }> {
    const observed = (await this.getPullRequest(reference, number)).pullRequest;
    if (expectedHeadSha && expectedHeadSha !== observed.headSha)
      throw new SourceControlError(
        "conflict",
        "The pull request changed before its diff loaded. Refresh the pull request.",
      );
    const finish = async (result: { patch: string; truncated: boolean }) => {
      if ((await this.getPullRequest(reference, number)).pullRequest.headSha !== observed.headSha)
        throw new SourceControlError(
          "conflict",
          "The pull request changed while its diff loaded. Refresh before reviewing.",
        );
      return { ...result, headSha: observed.headSha };
    };
    const kind = reference.kind;
    if (kind === "azure-devops") {
      const pr = observed;
      if (!pr.baseSha)
        throw new SourceControlError("failed", "Azure did not return a target revision.");
      const query = new URLSearchParams({
        baseVersion: pr.baseSha,
        baseVersionType: "commit",
        targetVersion: pr.headSha,
        targetVersionType: "commit",
        diffCommonCommit: "true",
        $top: "100",
      });
      const diff = obj((await this.request(reference, `/diffs/commits?${query}`)).data);
      const baseSha = str(diff.commonCommit) || pr.baseSha;
      const changes = rows(diff.changes);
      let patch = "",
        truncated = diff.allChangesIncluded === false;
      for (const change of changes.slice(0, 100)) {
        const item = obj(at(change, "item"));
        if (item.isFolder === true) continue;
        const path = str(item.path).replace(/^\//, ""),
          oldPath = str(at(change, "originalPath")).replace(/^\//, "") || path;
        if (!path || /[\r\n\x00]/.test(path))
          throw new SourceControlError(
            "unsupported",
            "Azure returned a path that cannot be represented safely in a unified patch.",
          );
        const type = str(at(change, "changeType")).toLowerCase();
        const content = async (file: string, revision: string) => {
          const q = new URLSearchParams({
            path: `/${file}`,
            "versionDescriptor.version": revision,
            "versionDescriptor.versionType": "commit",
            includeContent: "true",
          });
          const result = obj((await this.request(reference, `/items?${q}`)).data);
          if (at(result, "contentMetadata", "isBinary") === true) return null;
          if (typeof result.content !== "string")
            throw new SourceControlError(
              "failed",
              "Azure did not return the requested file content.",
            );
          return result.content;
        };
        const oldContent = type.includes("add") ? null : await content(oldPath, baseSha);
        const newContent = type.includes("delete") ? null : await content(path, pr.headSha);
        const binary =
          (!type.includes("add") && oldContent === null) ||
          (!type.includes("delete") && newContent === null);
        const next = binary
          ? `diff --git a/${oldPath} b/${path}\nBinary files a/${oldPath} and b/${path} differ\n`
          : await filePatch(path, oldContent, newContent);
        if (Buffer.byteLength(patch) + Buffer.byteLength(next) > 8 * 1024 * 1024) {
          truncated = true;
          break;
        }
        patch += next;
      }
      return finish({ patch, truncated: truncated || changes.length > 100 });
    }
    const path = this.pull(reference, number);
    const suffix =
      kind === "gitlab"
        ? "/raw_diffs"
        : kind === "bitbucket"
          ? "/diff"
          : kind === "github"
            ? ""
            : ".diff";
    try {
      const result = await this.request(reference, path + suffix, {
        text: true,
        ...(kind === "github" ? { accept: "application/vnd.github.diff" } : {}),
      });
      return finish({ patch: str(result.data), truncated: false });
    } catch (error) {
      if (kind !== "github" || !(error instanceof SourceControlError) || error.status !== 406)
        throw error;
      // GitHub refuses raw patches beyond 300 files. Its files API still serves bounded slices.
      const result = await this.request(reference, `${path}/files?per_page=100&page=1`);
      let patch = "";
      for (const value of rows(result.data)) {
        const file = obj(value),
          path = str(file.filename),
          oldPath = str(file.previous_filename) || path;
        if (!path || /[\r\n\x00]/.test(path + oldPath)) continue;
        const next = `diff --git a/${oldPath} b/${path}\n${file.status === "renamed" ? `rename from ${oldPath}\nrename to ${path}\n` : ""}--- ${file.status === "added" ? "/dev/null" : `a/${oldPath}`}\n+++ ${file.status === "removed" ? "/dev/null" : `b/${path}`}\n${str(file.patch)}\n`;
        if (Buffer.byteLength(patch) + Buffer.byteLength(next) > 8 * 1024 * 1024) break;
        patch += next;
      }
      return finish({ patch, truncated: true });
    }
  }

  async getChecks(
    reference: SourceControlRepository,
    number: number,
    page = 1,
  ): Promise<SourceControlPage<SourceControlCheck>> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new SourceControlError("invalid", "Invalid page.");
    const { pullRequest: pr } = await this.getPullRequest(reference, number);
    const kind = reference.kind;
    const path =
      kind === "github"
        ? `/commits/${encode(pr.headSha)}/check-runs?per_page=100`
        : kind === "gitlab"
          ? `${this.pull(reference, number)}/pipelines?per_page=100`
          : kind === "bitbucket"
            ? `${this.pull(reference, number)}/statuses?pagelen=50`
            : kind === "azure-devops"
              ? `${this.pull(reference, number)}/statuses`
              : `/commits/${encode(pr.headSha)}/statuses?limit=50`;
    const result = await this.request(
      reference,
      `${path}${path.includes("?") ? "&" : "?"}page=${page}`,
    );
    let data = rows(
      kind === "github"
        ? at(result.data, "check_runs")
        : kind === "bitbucket"
          ? at(result.data, "values")
          : kind === "azure-devops"
            ? at(result.data, "value")
            : result.data,
    );
    if (kind === "github") {
      const statuses = await this.request(
        reference,
        `/commits/${encode(pr.headSha)}/status?per_page=100&page=${page}`,
      );
      data = [...data, ...rows(at(statuses.data, "statuses"))];
    }
    return {
      items: data.map((value) => {
        const item = obj(value);
        const state = str(item.conclusion ?? item.state ?? item.status).toLowerCase();
        return {
          name:
            str(item.name ?? item.context ?? item.ref) ||
            str(at(item, "context", "name")) ||
            `Pipeline ${String(item.id ?? "")}`,
          state: ["success", "successful", "succeeded", "neutral", "skipped"].includes(state)
            ? ("success" as const)
            : [
                  "failure",
                  "failed",
                  "error",
                  "canceled",
                  "cancelled",
                  "timed_out",
                  "action_required",
                ].includes(state)
              ? ("failure" as const)
              : ["pending", "in_progress", "inprogress", "queued", "running", "created"].includes(
                    state,
                  )
                ? ("pending" as const)
                : ("unknown" as const),
          url:
            str(
              item.html_url ??
                item.details_url ??
                item.target_url ??
                item.web_url ??
                item.url ??
                item.targetUrl,
            ) || undefined,
        };
      }),
      ...(Boolean(at(result.data, "next")) ||
      /rel="next"/.test(result.headers.get("link") ?? "") ||
      (kind !== "azure-devops" && data.length >= 50)
        ? { nextPage: page + 1 }
        : {}),
    };
  }

  private async checkRevision(
    reference: SourceControlRepository,
    number: number,
    expectedHeadSha: string,
  ) {
    if (!/^[a-f0-9]{7,64}$/i.test(expectedHeadSha))
      throw new SourceControlError("invalid", "A reviewed head revision is required.");
    const result = await this.getPullRequest(reference, number);
    if (result.pullRequest.headSha !== expectedHeadSha)
      throw new SourceControlError(
        "conflict",
        "The pull request changed since review. Refresh before submitting.",
      );
    return result.pullRequest;
  }

  async submitReview(
    reference: SourceControlRepository,
    number: number,
    input: SourceControlReviewInput,
  ) {
    const caps = this.capabilities(reference);
    if (
      !caps.comment ||
      (input.inline && !caps.inlineComment) ||
      (input.verdict && !caps.reviewVerdicts.includes(input.verdict))
    )
      throw new SourceControlError(
        "unsupported",
        "This review action is not supported by the host adapter.",
      );
    if (input.body.length > 65_000 || (!input.body.trim() && !input.verdict))
      throw new SourceControlError("invalid", "Review body is empty or too large.");
    if (
      input.inline &&
      (!Number.isSafeInteger(input.inline.line) ||
        input.inline.line < 1 ||
        !["old", "new"].includes(input.inline.side) ||
        !input.inline.path ||
        input.inline.path.startsWith("/") ||
        input.inline.path.split("/").includes(".."))
    )
      throw new SourceControlError("invalid", "Invalid inline review location.");
    const pr = await this.checkRevision(reference, number, input.expectedHeadSha);
    const path = this.pull(reference, number),
      kind = reference.kind;
    if (kind === "github" || kind === "forgejo" || kind === "gitea") {
      const event =
        input.verdict === "approve"
          ? kind === "github"
            ? "APPROVE"
            : "APPROVED"
          : input.verdict === "request-changes"
            ? "REQUEST_CHANGES"
            : "COMMENT";
      const comments = input.inline
        ? [
            kind === "github"
              ? {
                  path: input.inline.path,
                  line: input.inline.line,
                  side: input.inline.side === "old" ? "LEFT" : "RIGHT",
                  body: input.body,
                }
              : {
                  path: input.inline.path,
                  old_position: input.inline.side === "old" ? input.inline.line : 0,
                  new_position: input.inline.side === "new" ? input.inline.line : 0,
                  body: input.body,
                },
          ]
        : [];
      await this.request(reference, `${path}/reviews`, {
        method: "POST",
        body: { event, body: input.inline ? "" : input.body, commit_id: pr.headSha, comments },
      });
    } else if (kind === "gitlab") {
      if (input.verdict && (input.inline || input.body.trim()))
        throw new SourceControlError(
          "unsupported",
          "Submit GitLab comments separately from approval so partial writes cannot be mistaken for a completed review.",
        );
      if (input.verdict)
        await this.request(reference, `${path}/approve`, {
          method: "POST",
          body: { sha: pr.headSha },
        });
      else if (input.inline) {
        const raw = (await this.request(reference, path)).data;
        const refs = obj(at(raw, "diff_refs"));
        if (str(refs.head_sha) !== input.expectedHeadSha || !refs.base_sha || !refs.start_sha)
          throw new SourceControlError(
            "conflict",
            "GitLab diff references are unavailable or changed.",
          );
        let file: Record<string, unknown> | undefined;
        let complete = false;
        for (let page = 1; page <= 20; page++) {
          const result = await this.request(reference, `${path}/diffs?per_page=100&page=${page}`);
          const files = rows(result.data);
          const matches = files.map(obj).filter((value) => value.new_path === input.inline!.path);
          if (matches.length > 1 || (file && matches.length))
            throw new SourceControlError(
              "conflict",
              "GitLab returned an ambiguous file position. Refresh before commenting.",
            );
          file ??= matches[0];
          if (!result.headers.get("x-next-page") && files.length < 100) {
            complete = true;
            break;
          }
        }
        if (!complete || !file || !str(file.old_path) || !str(file.new_path))
          throw new SourceControlError(
            "conflict",
            "The reviewed file could not be resolved in GitLab's current diff. Refresh before commenting.",
          );
        await this.checkRevision(reference, number, input.expectedHeadSha);
        await this.request(reference, `${path}/discussions`, {
          method: "POST",
          body: {
            body: input.body,
            position: {
              position_type: "text",
              base_sha: refs.base_sha,
              start_sha: refs.start_sha,
              head_sha: refs.head_sha,
              old_path: str(file.old_path),
              new_path: str(file.new_path),
              [input.inline.side === "old" ? "old_line" : "new_line"]: input.inline.line,
            },
          },
        });
      } else
        await this.request(reference, `${path}/notes`, {
          method: "POST",
          body: { body: input.body },
        });
    } else if (kind === "bitbucket") {
      if (input.verdict && (input.inline || input.body.trim()))
        throw new SourceControlError(
          "unsupported",
          "Submit Bitbucket comments separately from a review verdict.",
        );
      if (input.verdict)
        await this.request(
          reference,
          `${path}/${input.verdict === "approve" ? "approve" : "request-changes"}`,
          { method: "POST" },
        );
      else
        await this.request(reference, `${path}/comments`, {
          method: "POST",
          body: {
            content: { raw: input.body },
            ...(input.inline
              ? {
                  inline: {
                    path: input.inline.path,
                    [input.inline.side === "old" ? "from" : "to"]: input.inline.line,
                  },
                }
              : {}),
          },
        });
    }
    return { submitted: true as const };
  }

  async editMetadata(
    reference: SourceControlRepository,
    number: number,
    input: { title?: string; body?: string; expectedHeadSha: string },
  ) {
    if (
      (input.title === undefined && input.body === undefined) ||
      (input.title !== undefined && (!input.title.trim() || input.title.length > 1_000)) ||
      (input.body?.length ?? 0) > 65_000
    )
      throw new SourceControlError("invalid", "Invalid pull request metadata.");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const github = ["github", "forgejo", "gitea"].includes(reference.kind);
    const body = {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.body === undefined ? {} : { [github ? "body" : "description"]: input.body }),
    };
    await this.request(reference, this.pull(reference, number), {
      method: reference.kind === "gitlab" || reference.kind === "bitbucket" ? "PUT" : "PATCH",
      body,
    });
    return this.getPullRequest(reference, number);
  }

  async merge(
    reference: SourceControlRepository,
    number: number,
    input: { method: "merge" | "squash" | "rebase"; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).mergeMethods.includes(input.method))
      throw new SourceControlError("unsupported", "Merge method is not supported by this adapter.");
    const pr = await this.checkRevision(reference, number, input.expectedHeadSha);
    if (pr.state !== "open" || pr.draft)
      throw new SourceControlError("conflict", "Only an open, ready pull request can be merged.");
    const kind = reference.kind,
      path = this.pull(reference, number);
    let result: unknown;
    if (kind === "github")
      result = (
        await this.request(reference, `${path}/merge`, {
          method: "PUT",
          body: { sha: pr.headSha, merge_method: input.method },
        })
      ).data;
    else if (kind === "gitlab") {
      let mergeHead = pr.headSha;
      if (input.method === "rebase") {
        const branch = (await this.request(reference, `/repository/branches/${encode(pr.baseRef)}`))
          .data;
        const baseSha = str(at(branch, "commit", "id"));
        if (!/^[a-f0-9]{40,64}$/i.test(baseSha))
          throw new SourceControlError(
            "failed",
            "GitLab did not identify the target branch revision.",
          );
        await sourceControlMutationObservation
          .getStore()
          ?.persistEvidence?.({ mergeRebaseBaseSha: baseSha });
        await this.checkRevision(reference, number, input.expectedHeadSha);
        await this.request(reference, `${path}/rebase`, { method: "PUT" });
        let ready = false;
        for (let poll = 0; poll < 10; poll++) {
          const current = (await this.request(reference, `${path}?include_rebase_in_progress=true`))
            .data;
          if (at(current, "merge_error"))
            throw new SourceControlError("conflict", "GitLab could not rebase this merge request.");
          // GitLab clears rebase_in_progress before its mergeability projection
          // is ready. A merge during that window fails with native HTTP 422.
          if (
            at(current, "rebase_in_progress") === false &&
            at(current, "detailed_merge_status") === "mergeable"
          ) {
            const confirmed = await this.confirmBranchUpdate(reference, number, baseSha);
            const observedHead = this.normalize(reference, current).headSha;
            if (confirmed && confirmed.pullRequest.headSha !== observedHead)
              throw new SourceControlError(
                "conflict",
                "GitLab head changed while confirming the rebase. Reconcile this operation before continuing.",
              );
            if (confirmed) {
              const currentBase = (
                await this.request(reference, `/repository/branches/${encode(pr.baseRef)}`)
              ).data;
              if (str(at(currentBase, "commit", "id")) !== baseSha)
                throw new SourceControlError(
                  "conflict",
                  "GitLab target branch changed after the rebase request. Reconcile this operation before continuing.",
                );
              mergeHead = observedHead;
              await this.checkRevision(reference, number, mergeHead);
              await sourceControlMutationObservation
                .getStore()
                ?.persistEvidence?.({ mergeRebaseHeadSha: mergeHead });
              ready = true;
              break;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        if (!ready)
          throw new SourceControlError(
            "conflict",
            "GitLab accepted the rebase, but has not confirmed merge readiness. It may still be pending. Refresh and reconcile this operation; do not send it again.",
          );
      }
      result = (
        await this.request(reference, `${path}/merge`, {
          method: "PUT",
          body: { sha: mergeHead, squash: input.method === "squash" },
        })
      ).data;
    } else if (kind === "forgejo" || kind === "gitea")
      result = (
        await this.request(reference, `${path}/merge`, {
          method: "POST",
          body: { Do: input.method, head_commit_id: pr.headSha },
        })
      ).data;
    else if (kind === "bitbucket")
      result = (
        await this.request(reference, `${path}/merge`, {
          method: "POST",
          body: {
            merge_strategy:
              input.method === "merge"
                ? "merge_commit"
                : input.method === "rebase"
                  ? "rebase_fast_forward"
                  : "squash",
            close_source_branch: false,
          },
        })
      ).data;
    else
      result = (
        await this.request(reference, path, {
          method: "PATCH",
          body: {
            status: "completed",
            lastMergeSourceCommit: { commitId: pr.headSha },
            completionOptions: {
              mergeStrategy: input.method === "squash" ? "squash" : "noFastForward",
              deleteSourceBranch: false,
            },
          },
        })
      ).data;
    if (kind === "github" && at(result, "merged") !== true)
      throw new SourceControlError("conflict", "GitHub did not merge the pull request.");
    // Hosts can accept an asynchronous merge. Report the observed state instead of claiming success.
    return this.getPullRequest(reference, number);
  }

  async act(
    reference: SourceControlRepository,
    number: number,
    input: { action: SourceControlPullRequestAction; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).actions.includes(input.action))
      throw new SourceControlError(
        "unsupported",
        "This pull request action is not supported by the adapter.",
      );
    const pr = await this.checkRevision(reference, number, input.expectedHeadSha),
      path = this.pull(reference, number),
      kind = reference.kind;
    if (kind === "github" && input.action === "approve-workflows") {
      await this.approveWorkflows(reference, number, input.expectedHeadSha);
      return this.getPullRequest(reference, number);
    }
    if (kind === "github" && !["close", "reopen"].includes(input.action)) {
      const raw = obj((await this.request(reference, path)).data),
        id = str(raw.node_id);
      if (str(at(raw, "head", "sha")) !== pr.headSha || !id)
        throw new SourceControlError(
          "conflict",
          "Pull request changed while preparing the action.",
        );
      if (input.action === "revert" && pr.state !== "merged")
        throw new SourceControlError("conflict", "Only a merged pull request can be reverted.");
      const operation =
        input.action === "revert"
          ? "revertPullRequest"
          : input.action === "draft"
            ? "convertPullRequestToDraft"
            : input.action === "ready"
              ? "markPullRequestReadyForReview"
              : input.action === "enable-auto-merge"
                ? "enablePullRequestAutoMerge"
                : "disablePullRequestAutoMerge";
      await this.request(reference, "", {
        graphql: true,
        method: "POST",
        body: {
          query: `mutation($id:ID!){${operation}(input:{pullRequestId:$id${input.action === "enable-auto-merge" ? ",mergeMethod:MERGE" : ""}}){clientMutationId}}`,
          variables: { id },
        },
      });
    } else if (kind === "gitlab") {
      if (input.action === "enable-auto-merge")
        await this.request(reference, `${path}/merge`, {
          method: "PUT",
          body: { sha: pr.headSha, auto_merge: true },
        });
      else if (input.action === "disable-auto-merge")
        await this.request(reference, `${path}/cancel_merge_when_pipeline_succeeds`, {
          method: "POST",
        });
      else
        await this.request(reference, path, {
          method: "PUT",
          body:
            input.action === "draft" || input.action === "ready"
              ? {
                  title: `${input.action === "draft" ? "Draft: " : ""}${pr.title.replace(/^(?:Draft:|WIP:)\s*/i, "")}`,
                }
              : { state_event: input.action === "close" ? "close" : "reopen" },
        });
    } else if (kind === "forgejo" || kind === "gitea") {
      if (input.action === "enable-auto-merge")
        await this.request(reference, `${path}/merge`, {
          method: "POST",
          body: { Do: "merge", head_commit_id: pr.headSha, merge_when_checks_succeed: true },
        });
      else if (input.action === "disable-auto-merge")
        await this.request(reference, `${path}/merge`, { method: "DELETE" });
      else
        await this.request(reference, path, {
          method: "PATCH",
          body: { state: input.action === "close" ? "closed" : "open" },
        });
    } else if (kind === "bitbucket")
      await this.request(reference, `${path}/decline`, { method: "POST" });
    else if (kind === "azure-devops") {
      let autoCompleteSetBy: unknown;
      if (input.action === "enable-auto-merge") {
        const identity = (await this.request(reference, "/connectionData", { apiRoot: true })).data;
        const id = str(at(identity, "authenticatedUser", "id"));
        if (!id)
          throw new SourceControlError(
            "failed",
            "Azure did not return the authenticated identity.",
          );
        autoCompleteSetBy = { id };
      } else if (input.action === "disable-auto-merge") autoCompleteSetBy = null;
      await this.checkRevision(reference, number, input.expectedHeadSha);
      await this.request(reference, path, {
        method: "PATCH",
        body:
          autoCompleteSetBy !== undefined
            ? { autoCompleteSetBy, lastMergeSourceCommit: { commitId: input.expectedHeadSha } }
            : input.action === "draft" || input.action === "ready"
              ? { isDraft: input.action === "draft" }
              : { status: input.action === "close" ? "abandoned" : "active" },
      });
    } else
      await this.request(reference, path, {
        method: "PATCH",
        body: { state: input.action === "close" ? "closed" : "open" },
      });
    return this.getPullRequest(reference, number);
  }

  async listLabels(
    reference: SourceControlRepository,
    page = 1,
  ): Promise<SourceControlPage<SourceControlLabel>> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new SourceControlError("invalid", "Invalid page.");
    if (!this.capabilities(reference).labels)
      throw new SourceControlError("unsupported", "Labels are unsupported by this adapter.");
    const response = await this.request(reference, `/labels?per_page=100&limit=50&page=${page}`);
    const data = rows(response.data);
    return {
      items: data.map((row) => ({ id: String(at(row, "id")), name: str(at(row, "name")) })),
      ...(data.length >= 50 ? { nextPage: page + 1 } : {}),
    };
  }

  async setLabels(
    reference: SourceControlRepository,
    number: number,
    input: { labels: string[]; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).labels)
      throw new SourceControlError("unsupported", "Labels are unsupported by this adapter.");
    if (input.labels.length > 50 || input.labels.some((label) => !label || label.length > 100))
      throw new SourceControlError("invalid", "Invalid labels.");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    if (reference.kind === "gitlab")
      await this.request(reference, this.pull(reference, number), {
        method: "PUT",
        body: { labels: input.labels.join(",") },
      });
    else if (reference.kind === "github")
      await this.request(reference, `/issues/${number}/labels`, {
        method: "PUT",
        body: { labels: input.labels },
      });
    else {
      if (input.labels.some((label) => !/^[1-9]\d*$/.test(label)))
        throw new SourceControlError("invalid", "Forgejo and Gitea require numeric label IDs.");
      await this.request(reference, `/issues/${number}/labels`, {
        method: "PUT",
        body: { labels: input.labels.map(Number) },
      });
    }
    return { updated: true as const };
  }

  async listReviewerCandidates(
    reference: SourceControlRepository,
    page = 1,
  ): Promise<SourceControlPage<SourceControlActor>> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new SourceControlError("invalid", "Invalid page.");
    if (!this.capabilities(reference).reviewerCandidates)
      throw new SourceControlError(
        "unsupported",
        "Reviewer discovery is not supported; provide the host user ID.",
      );
    const response = await this.request(
      reference,
      reference.kind === "bitbucket"
        ? `/workspaces/${encode(reference.repository.split("/")[0]!)}/members?pagelen=100&page=${page}`
        : reference.kind === "gitlab"
          ? `/members/all?per_page=100&page=${page}`
          : reference.kind === "github"
            ? `/collaborators?per_page=100&page=${page}`
            : `/assignees?limit=50&page=${page}`,
      { apiRoot: reference.kind === "bitbucket" },
    );
    const data = rows(reference.kind === "bitbucket" ? at(response.data, "values") : response.data);
    return {
      items: data.map((row) => ({
        id:
          reference.kind === "bitbucket"
            ? str(at(row, "user", "uuid"))
            : reference.kind === "gitlab"
              ? String(at(row, "id"))
              : str(at(row, "login")),
        name: str(
          at(row, "user", "display_name") ??
            at(row, "name") ??
            at(row, "username") ??
            at(row, "login"),
        ),
      })),
      ...(data.length >= 50 ? { nextPage: page + 1 } : {}),
    };
  }

  async currentReviewers(
    reference: SourceControlRepository,
    number: number,
  ): Promise<{ items: SourceControlActor[] }> {
    const kind = reference.kind,
      path = this.pull(reference, number);
    const data = (
      await this.request(
        reference,
        kind === "github"
          ? `${path}/requested_reviewers`
          : kind === "azure-devops"
            ? `${path}/reviewers`
            : path,
      )
    ).data;
    const users = rows(
      kind === "github"
        ? at(data, "users")
        : kind === "forgejo" || kind === "gitea"
          ? at(data, "requested_reviewers")
          : kind === "azure-devops"
            ? (at(data, "value") ?? data)
            : at(data, "reviewers"),
    );
    return {
      items: users.map((user) => ({
        id:
          kind === "gitlab" || kind === "azure-devops"
            ? String(at(user, "id"))
            : kind === "bitbucket"
              ? str(at(user, "uuid"))
              : str(at(user, "login")),
        name: str(
          at(user, "display_name") ??
            at(user, "displayName") ??
            at(user, "name") ??
            at(user, "login") ??
            at(user, "username"),
        ),
      })),
    };
  }

  async requestReviewers(
    reference: SourceControlRepository,
    number: number,
    input: { reviewers: string[]; expectedHeadSha: string; remove?: boolean },
  ) {
    if (
      !input.reviewers.length ||
      input.reviewers.length > 20 ||
      input.reviewers.some((id) => !id || id.length > 200)
    )
      throw new SourceControlError("invalid", "Invalid reviewers.");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const path = this.pull(reference, number),
      kind = reference.kind;
    if (["github", "forgejo", "gitea"].includes(kind))
      await this.request(reference, `${path}/requested_reviewers`, {
        method: input.remove ? "DELETE" : "POST",
        body: { reviewers: input.reviewers },
      });
    else if (kind === "gitlab" || kind === "bitbucket") {
      if (kind === "gitlab" && input.reviewers.some((id) => !/^[1-9]\d*$/.test(id)))
        throw new SourceControlError("invalid", "GitLab reviewers require numeric user IDs.");
      const current = (await this.currentReviewers(reference, number)).items.map(
        (actor) => actor.id,
      );
      const reviewers = input.remove
        ? current.filter((id) => !input.reviewers.includes(id))
        : [...new Set([...current, ...input.reviewers])];
      await this.checkRevision(reference, number, input.expectedHeadSha);
      await this.request(reference, path, {
        method: "PUT",
        body:
          kind === "gitlab"
            ? { reviewer_ids: reviewers.map(Number) }
            : { reviewers: reviewers.map((uuid) => ({ uuid })) },
      });
    } else {
      if (input.reviewers.length !== 1)
        throw new SourceControlError(
          "unsupported",
          "Azure reviewer changes accept one identity per request.",
        );
      await this.request(reference, `${path}/reviewers/${encode(input.reviewers[0]!)}`, {
        method: input.remove ? "DELETE" : "PUT",
        ...(input.remove ? {} : { body: { id: input.reviewers[0] } }),
      });
    }
    return { updated: true as const };
  }

  async listComments(
    reference: SourceControlRepository,
    number: number,
    page = 1,
  ): Promise<SourceControlPage<SourceControlComment>> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new SourceControlError("invalid", "Invalid page.");
    const kind = reference.kind,
      path = this.pull(reference, number);
    const suffix =
      kind === "gitlab"
        ? `${path}/discussions`
        : kind === "azure-devops"
          ? `${path}/threads`
          : kind === "bitbucket"
            ? `${path}/comments`
            : `/issues/${number}/comments`;
    const result = await this.request(
      reference,
      `${suffix}?page=${page}&per_page=50&limit=50&pagelen=50`,
    );
    let data = rows(
      kind === "bitbucket"
        ? at(result.data, "values")
        : kind === "azure-devops"
          ? at(result.data, "value")
          : result.data,
    );
    // Gitea 1.27 / Forgejo 16 issue-comment endpoints ignore page/limit and return all
    // comments (verified against actual 55-comment repositories). Reviews are paged separately.
    const unpagedMore = (kind === "forgejo" || kind === "gitea") && data.length > page * 50;
    if (kind === "forgejo" || kind === "gitea") data = data.slice((page - 1) * 50, page * 50);
    let comments =
      kind === "azure-devops"
        ? data.flatMap((thread) => rows(at(thread, "comments")))
        : kind === "gitlab"
          ? data.flatMap((thread) =>
              rows(at(thread, "notes")).map((note) => ({
                ...obj(note),
                replyParentId: at(thread, "id"),
                threadId: at(note, "resolvable") ? at(thread, "id") : undefined,
                resolved: at(note, "resolved"),
                reactionSubjectId: String(at(note, "id")),
              })),
            )
          : kind === "bitbucket"
            ? data.map((comment) => ({
                ...obj(comment),
                replyParentId: String(at(comment, "id")),
                threadId: String(at(comment, "id")),
                resolved: Boolean(at(comment, "resolution")),
              }))
            : data;
    let inlineHasNext = false,
      commentsTruncated = false;
    if (kind === "forgejo" || kind === "gitea") {
      const reviews = rows(
        (await this.request(reference, `${path}/reviews?page=${page}&limit=50`)).data,
      );
      inlineHasNext = reviews.length === 50;
      for (const review of reviews) {
        if (["PENDING", "REQUEST_REVIEW"].includes(str(at(review, "state")))) continue;
        const id = /#issuecomment-([1-9]\d*)$/.exec(str(at(review, "html_url")))?.[1];
        if (str(at(review, "body")).trim())
          comments.push({
            ...obj(review),
            id: id ?? `review-${String(at(review, "id"))}`,
            uneditable: !id,
          });
        if (Number(at(review, "comments_count")) > 0) {
          const inline = rows(
            (
              await this.request(
                reference,
                `${path}/reviews/${encode(String(at(review, "id")))}/comments`,
              )
            ).data,
          );
          comments.push(...inline.slice(0, 500));
          commentsTruncated ||= inline.length > 500;
        }
        if (comments.length > 500) {
          commentsTruncated = true;
          break;
        }
      }
    }
    if (kind === "github") {
      const reviews = await this.request(reference, `${path}/reviews?per_page=50&page=${page}`);
      comments = [
        ...comments,
        ...rows(reviews.data)
          .filter((review) => str(at(review, "body")).trim())
          .map((review) => ({ ...obj(review), reviewSummary: true })),
      ];
      const threads = await this.githubThreads(reference, number, page);
      inlineHasNext = threads.hasNext || rows(reviews.data).length === 50;
      commentsTruncated ||= threads.nodes.some((thread) =>
        at(thread, "comments", "pageInfo", "hasNextPage"),
      );
      comments = [
        ...comments,
        ...threads.nodes.flatMap((thread) =>
          rows(at(thread, "comments", "nodes")).map((comment) => ({
            ...obj(comment),
            id: String(at(comment, "databaseId")),
            html_url: at(comment, "url"),
            user: at(comment, "author"),
            node_id: at(comment, "id"),
            threadId: at(thread, "id"),
            resolved: at(thread, "isResolved"),
            replyParentId: String(
              at(thread, "comments", "nodes") &&
                at(rows(at(thread, "comments", "nodes"))[0], "databaseId"),
            ),
          })),
        ),
      ];
    }
    comments = [
      ...new Map(
        comments.map((value) => [
          `${kind === "github" ? (at(value, "reviewSummary") ? "summary" : at(value, "threadId") ? "review" : "issue") : "comment"}:${String(at(value, "id"))}`,
          value,
        ]),
      ).values(),
    ];
    return {
      ...(commentsTruncated || comments.length > 500 ? { truncated: true } : {}),
      items: comments.slice(0, 500).map((value) => ({
        id: String(at(value, "id")),
        body: str(at(value, "body") ?? at(value, "content", "raw") ?? at(value, "content")),
        author:
          str(
            at(value, "user", "login") ??
              at(value, "author", "username") ??
              at(value, "user", "display_name") ??
              at(value, "author", "displayName"),
          ) || undefined,
        url: str(at(value, "html_url") ?? at(value, "links", "html", "href")) || undefined,
        replyParentId: str(at(value, "replyParentId")) || undefined,
        threadId: str(at(value, "threadId")) || undefined,
        resolved:
          typeof at(value, "resolved") === "boolean"
            ? (at(value, "resolved") as boolean)
            : undefined,
        editId: at(value, "uneditable")
          ? undefined
          : kind === "github"
            ? `${at(value, "reviewSummary") ? "summary" : at(value, "threadId") ? "review" : "issue"}:${String(at(value, "id"))}`
            : kind !== "azure-devops"
              ? String(at(value, "id"))
              : undefined,
        commentKind: at(value, "reviewSummary")
          ? "review-summary"
          : kind === "github" && at(value, "threadId")
            ? "review"
            : "issue",
        reactionSubjectId: at(value, "uneditable")
          ? undefined
          : kind === "github"
            ? str(at(value, "node_id")) || undefined
            : ["gitlab", "forgejo", "gitea"].includes(kind)
              ? String(at(value, "id"))
              : undefined,
        path:
          str(
            at(value, "path") ?? at(value, "position", "new_path") ?? at(value, "inline", "path"),
          ) || undefined,
        line: positiveLine(
          at(value, "line"),
          ...(kind === "bitbucket" ? [at(value, "inline", "to"), at(value, "inline", "from")] : []),
          ...(kind === "gitlab"
            ? [at(value, "position", "new_line"), at(value, "position", "old_line")]
            : []),
          // These hosts report absolute new/old file lines, not diff offsets.
          ...(kind === "gitea" || kind === "forgejo"
            ? [at(value, "position"), at(value, "original_position")]
            : []),
        ),
      })),
      ...(inlineHasNext ||
      unpagedMore ||
      (kind !== "forgejo" && kind !== "gitea" && data.length === 50) ||
      Boolean(at(result.data, "next"))
        ? { nextPage: page + 1 }
        : {}),
    };
  }

  async reply(
    reference: SourceControlRepository,
    number: number,
    input: { parentId: string; body: string; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).replies)
      throw new SourceControlError("unsupported", "Replies are unsupported by this host adapter.");
    if (
      !input.body.trim() ||
      input.body.length > 65_000 ||
      !/^[a-zA-Z0-9_-]+$/.test(input.parentId)
    )
      throw new SourceControlError("invalid", "Invalid reply.");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const path = this.pull(reference, number);
    if (reference.kind === "github")
      await this.request(reference, `${path}/comments/${encode(input.parentId)}/replies`, {
        method: "POST",
        body: { body: input.body },
      });
    else if (reference.kind === "gitlab")
      await this.request(reference, `${path}/discussions/${encode(input.parentId)}/notes`, {
        method: "POST",
        body: { body: input.body },
      });
    else {
      if (!/^[1-9]\d*$/.test(input.parentId))
        throw new SourceControlError("invalid", "Bitbucket replies require a numeric comment ID.");
      await this.request(reference, `${path}/comments`, {
        method: "POST",
        body: { parent: { id: Number(input.parentId) }, content: { raw: input.body } },
      });
    }
    return { submitted: true as const };
  }

  private async approveWorkflows(
    reference: SourceControlRepository,
    number: number,
    expectedHeadSha: string,
  ) {
    const raw = (await this.request(reference, this.pull(reference, number))).data;
    if (at(raw, "head", "sha") !== expectedHeadSha)
      throw new SourceControlError("conflict", "Pull request changed since review.");
    const branch = str(at(raw, "head", "ref")),
      owner = str(at(raw, "head", "repo", "owner", "login"));
    if (!owner || !branch || at(raw, "head", "repo", "id") === at(raw, "base", "repo", "id"))
      throw new SourceControlError(
        "conflict",
        "Workflow approval requires a pull request from an identified fork.",
      );
    const related = rows(
      (
        await this.request(
          reference,
          `/pulls?state=open&head=${encode(`${owner}:${branch}`)}&per_page=100`,
        )
      ).data,
    ).filter((pr) => at(pr, "head", "sha") === expectedHeadSha);
    if (related.length !== 1 || at(related[0], "number") !== number)
      throw new SourceControlError(
        "conflict",
        "The workflow revision is shared by another pull request; approve it on GitHub.",
      );
    const data = (
      await this.request(
        reference,
        `/actions/runs?head_sha=${expectedHeadSha}&branch=${encode(branch)}&event=pull_request&status=action_required&per_page=100`,
      )
    ).data;
    const runs = rows(at(data, "workflow_runs"));
    if (Number(at(data, "total_count")) > 100)
      throw new SourceControlError("failed", "Workflow approval list is truncated.");
    for (const run of runs) {
      const id = at(run, "id");
      if (!Number.isSafeInteger(id))
        throw new SourceControlError("failed", "Invalid workflow run identity.");
      await this.checkRevision(reference, number, expectedHeadSha);
      const current = (await this.request(reference, `/actions/runs/${id}`)).data;
      if (
        at(current, "head_sha") !== expectedHeadSha ||
        at(current, "head_branch") !== branch ||
        at(current, "event") !== "pull_request" ||
        at(current, "head_repository", "owner", "login") !== owner
      )
        throw new SourceControlError("conflict", "Workflow identity changed before approval.");
      if (
        at(current, "status") !== "action_required" &&
        at(current, "conclusion") !== "action_required"
      )
        continue;
      await this.request(reference, `/actions/runs/${id}/approve`, { method: "POST" });
    }
  }

  async getStack(
    reference: SourceControlRepository,
    number: number,
  ): Promise<{ stack: SourceControlStack | null }> {
    if (reference.kind !== "github")
      throw new SourceControlError("unsupported", "Native stacks are available on GitHub only.");
    const result = await this.request(reference, `/stacks?pull_request=${number}`);
    if (!Array.isArray(result.data))
      throw new SourceControlError("failed", "GitHub returned an unreadable stack response.");
    const raw = result.data[0];
    if (!raw) return { stack: null };
    const stackNumber = Number(at(raw, "number")),
      layers = rows(at(raw, "pull_requests"));
    if (
      !Number.isSafeInteger(stackNumber) ||
      stackNumber < 1 ||
      !layers.length ||
      layers.length > 100
    )
      throw new SourceControlError("failed", "GitHub returned an invalid or oversized stack.");
    return {
      stack: {
        number: stackNumber,
        url: str(at(raw, "html_url") ?? at(raw, "url")),
        base: str(typeof at(raw, "base") === "string" ? at(raw, "base") : at(raw, "base", "ref")),
        layers: layers.map((layer) => ({
          number: Number(at(layer, "number")),
          title: str(at(layer, "title")),
          headRef: str(at(layer, "head", "ref")),
          headSha: str(at(layer, "head", "sha")),
          state: at(layer, "merged_at")
            ? "merged"
            : at(layer, "state") === "open"
              ? "open"
              : "closed",
          draft: Boolean(at(layer, "draft")),
        })),
      },
    };
  }

  async actOnStack(
    reference: SourceControlRepository,
    number: number,
    input: SourceControlStackAction,
  ) {
    if (reference.kind !== "github")
      throw new SourceControlError(
        "unsupported",
        "Native stack actions are available on GitHub only.",
      );
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const { stack } = await this.getStack(reference, number),
      index = stack?.layers.findIndex((layer) => layer.number === number) ?? -1;
    if (
      !stack ||
      stack.number !== input.stackNumber ||
      index < 0 ||
      stack.layers[index]?.headSha !== input.expectedHeadSha ||
      (input.action === "rebase" && index !== stack.layers.length - 1)
    )
      throw new SourceControlError(
        "conflict",
        "Stack membership changed. Refresh the stack before continuing.",
      );
    const layers = (
      input.action === "merge" ? stack.layers.slice(0, index + 1) : stack.layers
    ).filter((layer) => layer.state !== "merged");
    if (
      !layers.length ||
      layers.some((layer) => layer.state !== "open") ||
      input.expectedStackHeads.length !== layers.length ||
      new Set(input.expectedStackHeads.map((layer) => layer.number)).size !== layers.length ||
      layers.some(
        (layer) =>
          !layer.headSha ||
          !input.expectedStackHeads.some(
            (head) => head.number === layer.number && head.headSha === layer.headSha,
          ),
      )
    )
      throw new SourceControlError(
        "conflict",
        "Stack revisions changed. No stack action was sent.",
      );
    if (input.action === "merge") {
      if (layers.some((layer) => layer.draft))
        throw new SourceControlError("conflict", "Draft stack layers cannot be merged.");
      let response = (
        await this.request(reference, `${this.pull(reference, number)}/merge-async`, {
          method: "PUT",
          body: {
            merge_method: input.mergeMethod ?? "merge",
            merge_action: "default",
            sha: input.expectedHeadSha,
          },
        })
      ).data;
      for (let poll = 0; at(response, "status") === "pending" && poll < 5; poll++) {
        const id = str(at(response, "details", "uuid"));
        if (!id)
          throw new SourceControlError(
            "failed",
            "GitHub did not return a stack operation identity.",
          );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        response = (
          await this.request(reference, `${this.pull(reference, number)}/merge-async/${encode(id)}`)
        ).data;
      }
      if (at(response, "status") !== "merged" && at(response, "status") !== "enqueued")
        throw new SourceControlError(
          "conflict",
          "Stack merge is pending or rejected. Inspect GitHub before any further attempt.",
        );
      return {
        status: String(at(response, "status")),
        stack: (await this.getStack(reference, number)).stack,
      };
    }
    const [owner, name] = reference.repository.split("/");
    const access = await this.githubQuery(
      reference,
      `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${layers.map((layer) => `pr${layer.number}:pullRequest(number:${layer.number}){headRepository{viewerPermission} maintainerCanModify}`).join(" ")}}}`,
      { owner, name },
    );
    if (
      layers.some((layer) => {
        const pr = at(access, "data", "repository", `pr${layer.number}`);
        return (
          !at(pr, "headRepository") ||
          (!at(pr, "maintainerCanModify") &&
            !["WRITE", "MAINTAIN", "ADMIN"].includes(
              str(at(pr, "headRepository", "viewerPermission")),
            ))
        );
      })
    )
      throw new SourceControlError(
        "forbidden",
        "Write access is required for every stack branch before rebasing.",
      );
    const processed: Array<{ number: number; headSha: string }> = [];
    for (const layer of layers) {
      try {
        for (const earlier of processed)
          await this.checkRevision(reference, earlier.number, earlier.headSha);
        const read = await this.githubQuery(
          reference,
          `query($owner:String!,$name:String!,$number:Int!,$sha:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){id headRefOid baseRef{compare(headRef:$sha){behindBy}}}}}`,
          { owner, name, number: layer.number, sha: layer.headSha },
        );
        const pr = at(read, "data", "repository", "pullRequest");
        if (at(pr, "headRefOid") !== layer.headSha)
          throw new SourceControlError("conflict", "Stack layer revision changed.");
        const behind = at(pr, "baseRef", "compare", "behindBy");
        if (typeof behind !== "number")
          throw new SourceControlError(
            "failed",
            "GitHub did not return the stack base comparison.",
          );
        let headSha = layer.headSha;
        if (behind > 0) {
          const updated = await this.githubQuery(
            reference,
            `mutation($input:UpdatePullRequestBranchInput!){updatePullRequestBranch(input:$input){pullRequest{headRefOid}}}`,
            {
              input: {
                pullRequestId: at(pr, "id"),
                expectedHeadOid: headSha,
                updateMethod: "REBASE",
              },
            },
            false,
          );
          headSha = str(
            at(updated, "data", "updatePullRequestBranch", "pullRequest", "headRefOid"),
          );
          if (!/^[a-f0-9]{40,64}$/i.test(headSha))
            throw new SourceControlError("failed", "GitHub did not confirm the rebased head.");
        }
        processed.push({ number: layer.number, headSha });
      } catch (error) {
        throw new SourceControlError(
          "conflict",
          `Stack rebase stopped at #${layer.number} after ${processed.length} layers. Earlier updates remain on GitHub. ${error instanceof Error ? error.message : "Inspect the stack before continuing."}`,
        );
      }
    }
    return { status: "updated", stack: (await this.getStack(reference, number)).stack };
  }

  async updateBranch(
    reference: SourceControlRepository,
    number: number,
    input: { method: "merge" | "rebase"; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).updateMethods.includes(input.method))
      throw new SourceControlError(
        "unsupported",
        "Branch update method is unavailable for this host.",
      );
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const before = await this.getPullRequest(reference, number);
    const branch = (
      await this.request(
        reference,
        `${reference.kind === "gitlab" ? "/repository" : ""}/branches/${encode(before.pullRequest.baseRef)}`,
      )
    ).data;
    const baseSha = str(at(branch, "commit", reference.kind === "github" ? "sha" : "id"));
    if (!/^[a-f0-9]{40,64}$/i.test(baseSha))
      throw new SourceControlError(
        "failed",
        "The provider did not identify the target branch revision.",
      );
    const alreadyCurrent = await this.confirmBranchUpdate(reference, number, baseSha);
    if (alreadyCurrent) {
      if (alreadyCurrent.pullRequest.headSha !== input.expectedHeadSha)
        throw new SourceControlError("conflict", "Pull request changed since review.");
      return alreadyCurrent;
    }
    // Persist the immutable target before dispatch, so restart/reconciliation cannot
    // accidentally substitute a base branch that advanced after this request.
    await sourceControlMutationObservation
      .getStore()
      ?.persistEvidence?.({ branchUpdateBaseSha: baseSha });
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const path = this.pull(reference, number);
    if (reference.kind === "github") {
      const raw = (await this.request(reference, path)).data;
      if (at(raw, "head", "sha") !== input.expectedHeadSha)
        throw new SourceControlError("conflict", "Pull request changed since review.");
      await this.githubQuery(
        reference,
        `mutation($input:UpdatePullRequestBranchInput!){updatePullRequestBranch(input:$input){pullRequest{id}}}`,
        {
          input: {
            pullRequestId: at(raw, "node_id"),
            expectedHeadOid: input.expectedHeadSha,
            updateMethod: input.method.toUpperCase(),
          },
        },
        false,
      );
    } else if (reference.kind === "gitlab")
      await this.request(reference, `${path}/rebase`, { method: "PUT" });
    else await this.request(reference, `${path}/update?style=${input.method}`, { method: "POST" });
    const confirmed = await this.confirmBranchUpdate(reference, number, baseSha);
    if (!confirmed)
      throw new SourceControlError(
        "conflict",
        "The provider accepted the branch update request, but has not confirmed that the pull request contains the target branch. It may still be pending or may have made no change. Refresh and reconcile this operation; do not send it again.",
      );
    return confirmed;
  }

  /** HTTP acceptance (including Forgejo's no-op 200) is not proof of a branch update. */
  private async confirmBranchUpdate(
    reference: SourceControlRepository,
    number: number,
    baseSha: string,
  ) {
    if (!["github", "gitlab", "gitea", "forgejo"].includes(reference.kind)) return undefined;
    const current = await this.getPullRequest(reference, number);
    const { headSha } = current.pullRequest;
    if (!/^[a-f0-9]{40,64}$/i.test(headSha) || !/^[a-f0-9]{40,64}$/i.test(baseSha))
      return undefined;
    let confirmed = headSha === baseSha;
    if (!confirmed) {
      const comparison = (
        await this.request(
          reference,
          reference.kind === "gitlab"
            ? `/repository/merge_base?refs[]=${baseSha}&refs[]=${headSha}`
            : reference.kind === "github"
              ? `/compare/${baseSha}...${headSha}`
              : `/compare/${headSha}...${baseSha}`,
        )
      ).data;
      confirmed =
        reference.kind === "gitlab"
          ? at(comparison, "id") === baseSha
          : reference.kind === "github"
            ? at(comparison, "merge_base_commit", "sha") === baseSha
            : // Reverse comparison: no commits reachable from base but absent from head.
              at(comparison, "total_commits") === 0 &&
              Array.isArray(at(comparison, "commits")) &&
              rows(at(comparison, "commits")).length === 0;
    }
    return confirmed ? current : undefined;
  }

  async editComment(
    reference: SourceControlRepository,
    number: number,
    input: { commentId: string; body: string; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).editComments)
      throw new SourceControlError("unsupported", "Comment editing is unavailable for this host.");
    if (!input.body.trim() || input.body.length > 65000)
      throw new SourceControlError("invalid", "Invalid comment text.");
    const comment = await this.commentInPullRequest(reference, number, input.commentId, "editId");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    if (reference.kind === "github" && comment.commentKind === "review-summary") {
      await this.githubQuery(
        reference,
        `mutation($input:UpdatePullRequestReviewInput!){updatePullRequestReview(input:$input){pullRequestReview{id}}}`,
        { input: { pullRequestReviewId: comment.reactionSubjectId, body: input.body } },
        false,
      );
      return { updated: true as const };
    }
    const kind = reference.kind,
      id = encode(comment.id);
    const path =
      kind === "github"
        ? `/${comment.commentKind === "review" ? "pulls" : "issues"}/comments/${id}`
        : kind === "gitlab"
          ? `${this.pull(reference, number)}/notes/${id}`
          : kind === "bitbucket"
            ? `${this.pull(reference, number)}/comments/${id}`
            : `/issues/comments/${id}`;
    await this.request(reference, path, {
      method: ["gitlab", "bitbucket"].includes(kind) ? "PUT" : "PATCH",
      body: kind === "bitbucket" ? { content: { raw: input.body } } : { body: input.body },
    });
    return { updated: true as const };
  }

  private async githubQuery(
    reference: SourceControlRepository,
    query: string,
    variables: Record<string, unknown>,
    readOnly = true,
  ) {
    return (
      await this.request(reference, "", {
        method: "POST",
        graphql: true,
        readOnly,
        body: { query, variables },
      })
    ).data;
  }

  async viewedFiles(reference: SourceControlRepository, number: number, expectedHeadSha: string) {
    if (reference.kind !== "github")
      throw new SourceControlError("unsupported", "This host uses local viewed-file tracking.");
    await this.checkRevision(reference, number, expectedHeadSha);
    const [owner, name] = reference.repository.split("/");
    const paths: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 30; page++) {
      const result = await this.githubQuery(
        reference,
        `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid files(first:100,after:$cursor){nodes{path viewerViewedState} pageInfo{hasNextPage endCursor}}}}}`,
        { owner, name, number, cursor },
      );
      const pr = at(result, "data", "repository", "pullRequest");
      if (at(pr, "headRefOid") !== expectedHeadSha)
        throw new SourceControlError(
          "conflict",
          "Pull request changed while reading viewed files.",
        );
      for (const file of rows(at(pr, "files", "nodes")))
        if (at(file, "viewerViewedState") === "VIEWED") paths.push(str(at(file, "path")));
      if (!at(pr, "files", "pageInfo", "hasNextPage")) return { paths, storage: "host" as const };
      cursor = str(at(pr, "files", "pageInfo", "endCursor"));
      if (!cursor) break;
    }
    throw new SourceControlError("failed", "Viewed files exceed the provider pagination limit.");
  }

  async setViewedFile(
    reference: SourceControlRepository,
    number: number,
    input: { path: string; viewed: boolean; expectedHeadSha: string },
  ) {
    if (reference.kind !== "github")
      throw new SourceControlError("unsupported", "This host uses local viewed-file tracking.");
    if (!input.path || input.path.length > 4096)
      throw new SourceControlError("invalid", "Invalid file path.");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    const raw = (await this.request(reference, this.pull(reference, number))).data;
    if (at(raw, "head", "sha") !== input.expectedHeadSha)
      throw new SourceControlError("conflict", "Pull request changed since review.");
    const nodeId = str(at(raw, "node_id"));
    if (!nodeId)
      throw new SourceControlError("failed", "GitHub did not return a pull request identity.");
    const action = input.viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const type = input.viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
    await this.githubQuery(
      reference,
      `mutation($input:${type}!){${action}(input:$input){clientMutationId}}`,
      { input: { pullRequestId: nodeId, path: input.path } },
      false,
    );
    return this.viewedFiles(reference, number, input.expectedHeadSha);
  }

  private async githubThreads(reference: SourceControlRepository, number: number, page = 1) {
    const [owner, name] = reference.repository.split("/");
    let cursor: string | null = null;
    for (let index = 1; index <= page; index++) {
      const data = await this.githubQuery(
        reference,
        `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:50,after:$cursor){nodes{id isResolved comments(first:100){nodes{id databaseId body path line url author{login}} pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}}}`,
        { owner, name, number, cursor },
      );
      const connection = at(data, "data", "repository", "pullRequest", "reviewThreads");
      if (index === page)
        return {
          nodes: rows(at(connection, "nodes")),
          hasNext: Boolean(at(connection, "pageInfo", "hasNextPage")),
        };
      if (!at(connection, "pageInfo", "hasNextPage")) return { nodes: [], hasNext: false };
      cursor = str(at(connection, "pageInfo", "endCursor"));
    }
    return { nodes: [], hasNext: false };
  }

  private async commentInPullRequest(
    reference: SourceControlRepository,
    number: number,
    id: string,
    field: "threadId" | "reactionSubjectId" | "editId",
  ) {
    for (let page = 1; page <= 20; page++) {
      const result = await this.listComments(reference, number, page);
      const found = result.items.find((comment) => comment[field] === id);
      if (found) return found;
      if (!result.nextPage) break;
    }
    throw new SourceControlError(
      "invalid",
      "The selected discussion item does not belong to this pull request or is outside the loaded review limit.",
    );
  }

  async setThreadResolution(
    reference: SourceControlRepository,
    number: number,
    input: { threadId: string; resolved: boolean; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).resolveThreads)
      throw new SourceControlError(
        "unsupported",
        "Thread resolution is unavailable for this host.",
      );
    await this.commentInPullRequest(reference, number, input.threadId, "threadId");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    if (reference.kind === "github") {
      const action = input.resolved ? "resolveReviewThread" : "unresolveReviewThread";
      const type = input.resolved ? "ResolveReviewThreadInput" : "UnresolveReviewThreadInput";
      await this.githubQuery(
        reference,
        `mutation($input:${type}!){${action}(input:$input){thread{id isResolved}}}`,
        { input: { threadId: input.threadId } },
        false,
      );
    } else if (reference.kind === "gitlab")
      await this.request(
        reference,
        `${this.pull(reference, number)}/discussions/${encode(input.threadId)}`,
        { method: "PUT", body: { resolved: input.resolved } },
      );
    else
      await this.request(
        reference,
        `${this.pull(reference, number)}/comments/${encode(input.threadId)}/resolve`,
        { method: input.resolved ? "POST" : "DELETE" },
      );
    return { updated: true as const };
  }

  async listReactions(
    reference: SourceControlRepository,
    number: number,
    subjectId?: string,
  ): Promise<{ items: SourceControlReaction[] }> {
    if (!this.capabilities(reference).reactions)
      throw new SourceControlError("unsupported", "Reactions are unavailable for this host.");
    if (subjectId)
      await this.commentInPullRequest(reference, number, subjectId, "reactionSubjectId");
    const names: Record<string, string> = {
      THUMBS_UP: "+1",
      THUMBS_DOWN: "-1",
      LAUGH: "laugh",
      HOORAY: "hooray",
      CONFUSED: "confused",
      HEART: "heart",
      ROCKET: "rocket",
      EYES: "eyes",
      thumbsup: "+1",
      thumbsdown: "-1",
      laughing: "laugh",
      tada: "hooray",
    };
    if (reference.kind === "github") {
      const id =
        subjectId ??
        str(at((await this.request(reference, this.pull(reference, number))).data, "node_id"));
      const data = await this.githubQuery(
        reference,
        `query($id:ID!){node(id:$id){... on Reactable{reactionGroups{content viewerHasReacted users{totalCount}}}}}`,
        { id },
      );
      return {
        items: rows(at(data, "data", "node", "reactionGroups"))
          .map((group) => ({
            content: names[str(at(group, "content"))] ?? str(at(group, "content")),
            count: Number(at(group, "users", "totalCount")),
            viewerHasReacted: Boolean(at(group, "viewerHasReacted")),
          }))
          .filter((group) => group.count > 0),
      };
    }
    const path =
      reference.kind === "gitlab"
        ? `${this.pull(reference, number)}${subjectId ? `/notes/${encode(subjectId)}` : ""}/award_emoji`
        : subjectId
          ? `/issues/comments/${encode(subjectId)}/reactions`
          : `/issues/${number}/reactions`;
    const groups = new Map<string, SourceControlReaction>();
    const viewer = (await this.request(reference, "/user", { apiRoot: true })).data;
    for (let page = 1; page <= 20; page++) {
      const values = rows(
        (await this.request(reference, `${path}?per_page=100&limit=100&page=${page}`)).data,
      );
      for (const value of values) {
        const native = str(at(value, "name") ?? at(value, "content")),
          content = names[native] ?? native;
        const group = groups.get(content) ?? { content, count: 0, viewerHasReacted: false };
        group.count++;
        if (at(value, "user", "id") === at(viewer, "id")) group.viewerHasReacted = true;
        groups.set(content, group);
      }
      if (values.length < 100) return { items: [...groups.values()] };
    }
    throw new SourceControlError("failed", "Reaction pagination limit reached.");
  }

  async setReaction(
    reference: SourceControlRepository,
    number: number,
    input: { subjectId?: string; content: string; reacted: boolean; expectedHeadSha: string },
  ) {
    if (!this.capabilities(reference).reactions)
      throw new SourceControlError("unsupported", "Reactions are unavailable for this host.");
    const names: Record<string, [string, string, string]> = {
      "+1": ["THUMBS_UP", "thumbsup", "+1"],
      "-1": ["THUMBS_DOWN", "thumbsdown", "-1"],
      laugh: ["LAUGH", "laughing", "laugh"],
      hooray: ["HOORAY", "tada", "hooray"],
      confused: ["CONFUSED", "confused", "confused"],
      heart: ["HEART", "heart", "heart"],
      rocket: ["ROCKET", "rocket", "rocket"],
      eyes: ["EYES", "eyes", "eyes"],
    };
    const content = names[input.content];
    if (!content) throw new SourceControlError("invalid", "Invalid reaction.");
    if (input.subjectId)
      await this.commentInPullRequest(reference, number, input.subjectId, "reactionSubjectId");
    await this.checkRevision(reference, number, input.expectedHeadSha);
    if (reference.kind === "github") {
      const raw = (await this.request(reference, this.pull(reference, number))).data;
      if (at(raw, "head", "sha") !== input.expectedHeadSha)
        throw new SourceControlError("conflict", "Pull request changed since review.");
      const subjectId = input.subjectId ?? str(at(raw, "node_id"));
      if (!subjectId)
        throw new SourceControlError("failed", "GitHub did not return a subject identity.");
      const action = input.reacted ? "addReaction" : "removeReaction",
        type = input.reacted ? "AddReactionInput" : "RemoveReactionInput";
      await this.githubQuery(
        reference,
        `mutation($input:${type}!){${action}(input:$input){subject{id}}}`,
        { input: { subjectId, content: content[0] } },
        false,
      );
    } else if (reference.kind === "gitlab") {
      const path = `${this.pull(reference, number)}${input.subjectId ? `/notes/${encode(input.subjectId)}` : ""}/award_emoji`;
      if (input.reacted)
        await this.request(reference, path, { method: "POST", body: { name: content[1] } });
      else {
        const viewer = (await this.request(reference, "/user", { apiRoot: true })).data;
        for (let page = 1; page <= 20; page++) {
          const awards = rows(
            (await this.request(reference, `${path}?per_page=100&page=${page}`)).data,
          );
          const own = awards.find(
            (award) =>
              at(award, "name") === content[1] && at(award, "user", "id") === at(viewer, "id"),
          );
          if (own) {
            await this.request(reference, `${path}/${encode(String(at(own, "id")))}`, {
              method: "DELETE",
            });
            break;
          }
          if (awards.length < 100) break;
          if (page === 20)
            throw new SourceControlError("failed", "Reaction pagination limit reached.");
        }
      }
    } else
      await this.request(
        reference,
        input.subjectId
          ? `/issues/comments/${encode(input.subjectId)}/reactions`
          : `/issues/${number}/reactions`,
        { method: input.reacted ? "POST" : "DELETE", body: { content: content[2] } },
      );
    return { updated: true as const };
  }

  async reconcileMutation(
    reference: SourceControlRepository,
    number: number,
    operation: string,
    input: Record<string, unknown>,
  ) {
    if (typeof input.expectedHeadSha !== "string") return undefined;
    // A completed update normally changes the head; the generic old-head fence
    // below must not prevent this read-only proof of the requested resulting state.
    if (operation === "update-branch")
      return typeof input.expectedBaseSha === "string"
        ? this.confirmBranchUpdate(reference, number, input.expectedBaseSha)
        : undefined;
    const current = await this.getPullRequest(reference, number);
    if (current.pullRequest.headSha !== input.expectedHeadSha) return undefined;
    if (operation === "merge") {
      if (current.pullRequest.state !== "merged") return undefined;
      if (reference.kind === "gitlab" && input.method === "rebase") {
        if (typeof input.expectedBaseSha !== "string") return undefined;
        const confirmed = await this.confirmBranchUpdate(reference, number, input.expectedBaseSha);
        return confirmed?.pullRequest.headSha === input.expectedHeadSha &&
          confirmed.pullRequest.state === "merged"
          ? confirmed
          : undefined;
      }
      return current;
    }
    if (operation === "viewed" && reference.kind === "github" && typeof input.path === "string") {
      const result = await this.viewedFiles(reference, number, input.expectedHeadSha);
      return result.paths.includes(input.path) === input.viewed ? result : undefined;
    }
    if (operation === "reaction" && typeof input.content === "string") {
      const result = await this.listReactions(
        reference,
        number,
        typeof input.subjectId === "string" ? input.subjectId : undefined,
      );
      return Boolean(
        result.items.find((group) => group.content === input.content)?.viewerHasReacted,
      ) === input.reacted
        ? { updated: true }
        : undefined;
    }
    if (operation === "resolution" && typeof input.threadId === "string") {
      const comment = await this.commentInPullRequest(
        reference,
        number,
        input.threadId,
        "threadId",
      );
      return comment.resolved === input.resolved ? { updated: true } : undefined;
    }
    if (operation === "edit-comment" && typeof input.commentId === "string") {
      const comment = await this.commentInPullRequest(reference, number, input.commentId, "editId");
      return comment.body === input.body ? { updated: true } : undefined;
    }
    if (operation === "reviewers" && Array.isArray(input.reviewers)) {
      const reviewers = (await this.currentReviewers(reference, number)).items.map(
        (actor) => actor.id,
      );
      return input.reviewers.every(
        (reviewer) => reviewers.includes(String(reviewer)) !== Boolean(input.remove),
      )
        ? { updated: true }
        : undefined;
    }
    if (operation === "labels" && Array.isArray(input.labels)) {
      const data = (
        await this.request(
          reference,
          reference.kind === "gitlab" ? this.pull(reference, number) : `/issues/${number}/labels`,
        )
      ).data;
      const labels =
        reference.kind === "gitlab"
          ? rows(at(data, "labels")).map(String)
          : rows(data).map((label) =>
              String(at(label, reference.kind === "github" ? "name" : "id")),
            );
      return JSON.stringify(labels.sort()) === JSON.stringify(input.labels.map(String).sort())
        ? { updated: true }
        : undefined;
    }
    if (operation === "stack" && input.action === "merge" && current.pullRequest.state === "merged")
      return { status: "merged", stack: (await this.getStack(reference, number)).stack };
    return undefined;
  }

  async createPullRequest(
    reference: SourceControlRepository,
    input: {
      title: string;
      body: string;
      headRef: string;
      baseRef: string;
      expectedHeadSha: string;
      draft?: boolean;
    },
  ) {
    if (
      !input.title.trim() ||
      input.title.length > 1_000 ||
      input.body.length > 65_000 ||
      !input.headRef ||
      !input.baseRef ||
      !/^[a-f0-9]{7,64}$/i.test(input.expectedHeadSha)
    )
      throw new SourceControlError("invalid", "Invalid new pull request.");
    const kind = reference.kind;
    const branchPath =
      kind === "gitlab"
        ? `/repository/branches/${encode(input.headRef)}`
        : kind === "bitbucket"
          ? `/refs/branches/${encode(input.headRef)}`
          : kind === "azure-devops"
            ? `/refs?filter=${encode(`heads/${input.headRef}`)}`
            : `/branches/${encode(input.headRef)}`;
    const branch = (await this.request(reference, branchPath)).data;
    const sha = str(
      kind === "gitlab"
        ? at(branch, "commit", "id")
        : kind === "bitbucket"
          ? at(branch, "target", "hash")
          : kind === "azure-devops"
            ? at(
                rows(at(branch, "value")).find(
                  (row) => at(row, "name") === `refs/heads/${input.headRef}`,
                ),
                "objectId",
              )
            : kind === "forgejo" || kind === "gitea"
              ? at(branch, "commit", "id")
              : at(branch, "commit", "sha"),
    );
    if (sha !== input.expectedHeadSha)
      throw new SourceControlError(
        "conflict",
        "The published branch does not match the reviewed revision.",
      );
    if (input.draft && ["forgejo", "gitea", "bitbucket"].includes(kind))
      throw new SourceControlError(
        "unsupported",
        "Draft creation is not supported by this adapter.",
      );
    const body =
      kind === "gitlab"
        ? {
            title: `${input.draft ? "Draft: " : ""}${input.title}`,
            description: input.body,
            source_branch: input.headRef,
            target_branch: input.baseRef,
          }
        : kind === "bitbucket"
          ? {
              title: input.title,
              description: input.body,
              source: { branch: { name: input.headRef } },
              destination: { branch: { name: input.baseRef } },
            }
          : kind === "azure-devops"
            ? {
                title: input.title,
                description: input.body,
                sourceRefName: `refs/heads/${input.headRef}`,
                targetRefName: `refs/heads/${input.baseRef}`,
                isDraft: input.draft ?? false,
              }
            : {
                title: input.title,
                body: input.body,
                head: input.headRef,
                base: input.baseRef,
                draft: input.draft ?? false,
              };
    const result = await this.request(reference, this.pull(reference), { method: "POST", body });
    return {
      pullRequest: this.normalize(reference, result.data),
      capabilities: this.capabilities(reference),
    };
  }
}
