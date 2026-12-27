import { afterEach, describe, expect, test } from "bun:test";
import type {
  SourceControlHostKind,
  SourceControlRepository,
} from "../../../shared/src/source-control";
import {
  SourceControlService,
  parseSourceControlRemote,
  sourceControlCapabilities,
} from "./service";
import { filePatch } from "./file-patch";

const sha = "a".repeat(40),
  base = "b".repeat(40);
const references: SourceControlRepository[] = [
  { kind: "github", host: "github.com", repository: "owner/repo" },
  { kind: "gitlab", host: "gitlab.com", repository: "group/sub/repo" },
  { kind: "forgejo", host: "codeberg.org", repository: "owner/repo" },
  { kind: "gitea", host: "gitea.com", repository: "owner/repo" },
  { kind: "bitbucket", host: "bitbucket.org", repository: "owner/repo" },
  { kind: "azure-devops", host: "dev.azure.com", repository: "org/project/repo" },
];
function payload(kind: SourceControlHostKind) {
  if (kind === "gitlab")
    return {
      iid: 7,
      title: "Review",
      web_url: "https://gitlab.com/group/sub/repo/-/merge_requests/7",
      state: "opened",
      source_branch: "topic",
      target_branch: "main",
      sha,
      diff_refs: { head_sha: sha, base_sha: base, start_sha: base },
    };
  if (kind === "bitbucket")
    return {
      id: 7,
      title: "Review",
      state: "OPEN",
      source: { branch: { name: "topic" }, commit: { hash: sha } },
      destination: { branch: { name: "main" }, commit: { hash: base } },
      links: { html: { href: "https://bitbucket.org/owner/repo/pull-requests/7" } },
    };
  if (kind === "azure-devops")
    return {
      pullRequestId: 7,
      title: "Review",
      status: "active",
      sourceRefName: "refs/heads/topic",
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: sha },
      lastMergeTargetCommit: { commitId: base },
    };
  return {
    number: 7,
    node_id: "PR_x",
    title: "Review",
    html_url: "https://example.test/pull/7",
    state: "open",
    head: { ref: "topic", sha },
    base: { ref: "main", sha: base },
  };
}
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});
function boundary(
  reference: SourceControlRepository,
  respond?: (request: Request) => Promise<Response> | Response,
) {
  const requests: Array<{
    url: URL;
    method: string;
    body: Record<string, unknown>;
    authorization: string | null;
  }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      requests.push({
        url: new URL(request.url),
        method: request.method,
        body:
          request.method === "GET" || request.method === "DELETE"
            ? {}
            : ((await request
                .clone()
                .json()
                .catch(() => ({}))) as Record<string, unknown>),
        authorization: request.headers.get("Authorization") ?? request.headers.get("PRIVATE-TOKEN"),
      });
      if (
        !respond &&
        reference.kind === "gitlab" &&
        new URL(request.url).pathname.endsWith("/diffs")
      )
        return Response.json([{ old_path: "src/file.ts", new_path: "src/file.ts" }]);
      return respond ? respond(request) : Response.json(payload(reference.kind));
    },
  });
  servers.push(server);
  const service = new SourceControlService({
    resolveCredentials: () => ({ token: "contract-test-token" }),
    fetch: ((input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      return fetch(`${server.url.origin}${url.pathname}${url.search}`, init);
    }) as typeof fetch,
  });
  return { service, requests };
}

describe("source-control real REST adapter boundary contracts (simulated hosts)", () => {
  test("resolves canonical HTTPS/SSH remotes and rejects unconfigured or malformed hosts", () => {
    expect(parseSourceControlRemote("git@github.com:owner/repo.git")).toEqual(references[0]);
    expect(parseSourceControlRemote("ssh://git@gitlab.com/group/sub/repo.git")).toEqual(
      references[1],
    );
    expect(parseSourceControlRemote("git@ssh.dev.azure.com:v3/org/project/repo")).toEqual(
      references[5],
    );
    expect(parseSourceControlRemote("https://dev.azure.com/org/project/_git/repo")).toEqual(
      references[5],
    );
    expect(parseSourceControlRemote("https://unknown.example/owner/repo")).toBeUndefined();
    expect(parseSourceControlRemote("https://gitlab.com/group/%2e%2e/repo")).toBeUndefined();
    expect(
      parseSourceControlRemote("https://forgejo.example/owner/repo", {
        "forgejo.example": "forgejo",
      })?.kind,
    ).toBe("forgejo");
  });

  for (const reference of references)
    test(`${reference.kind} details travel over HTTP and normalize the actual adapter contract`, async () => {
      const { service, requests } = boundary(reference);
      const details = await service.getPullRequest(reference, 7);
      expect(details.pullRequest.headSha).toBe(sha);
      expect(details.pullRequest.headRef).toBe("topic");
      expect(details.pullRequest.number).toBe(7);
      expect(details.capabilities.realHostAcceptance).toBe("pending");
      expect(requests[0]?.authorization).toContain("contract-test-token");
      if (reference.kind === "gitlab")
        expect(requests[0]?.url.pathname).toContain("projects/group%2Fsub%2Frepo/merge_requests/7");
      if (reference.kind === "azure-devops")
        expect(requests[0]?.url.searchParams.get("api-version")).toBe("7.1");
    });

  test("rejects stale review and merge before any write and never retries rate limits", async () => {
    const ref = references[0]!,
      { service, requests } = boundary(ref);
    await expect(
      service.submitReview(ref, 7, { body: "review", expectedHeadSha: base }),
    ).rejects.toThrow("changed since review");
    await expect(service.merge(ref, 7, { method: "merge", expectedHeadSha: base })).rejects.toThrow(
      "changed since review",
    );
    expect(requests.every((request) => request.method === "GET")).toBe(true);
    const limited = boundary(
      ref,
      () => new Response("Rate limited", { status: 429, headers: { "Retry-After": "30" } }),
    );
    await expect(limited.service.getPullRequest(ref, 7)).rejects.toMatchObject({
      code: "rate-limited",
      retryAfter: "30",
    });
    expect(limited.requests.length).toBe(1);
  });

  for (const reference of references.filter((ref) => ref.kind !== "azure-devops"))
    test(`${reference.kind} submits a revision-bound inline comment through its host API`, async () => {
      const { service, requests } = boundary(reference);
      await service.submitReview(reference, 7, {
        body: "Please check",
        expectedHeadSha: sha,
        inline: { path: "src/file.ts", line: 4, side: "new" },
      });
      const write = requests.find((request) => request.method === "POST")!;
      expect(write).toBeDefined();
      if (reference.kind === "gitlab")
        expect(write.body.position).toMatchObject({ head_sha: sha, new_line: 4 });
      else if (reference.kind === "bitbucket")
        expect(write.body.inline).toEqual({ path: "src/file.ts", to: 4 });
      else expect(write.body.commit_id).toBe(sha);
    });

  test("capabilities expose Bitbucket rebase and omit unsupported Azure reviews", async () => {
    expect(sourceControlCapabilities("azure-devops").comment).toBe(false);
    expect(sourceControlCapabilities("bitbucket").mergeMethods).toContain("rebase");
    const { service, requests } = boundary(references[5]!);
    await expect(
      service.submitReview(references[5]!, 7, { body: "No", expectedHeadSha: sha }),
    ).rejects.toThrow("not supported");
    expect(requests.length).toBe(0);
  });

  test("GitHub merge carries an atomic head guard and refuses a non-merge success response", async () => {
    const { service, requests } = boundary(references[0]!, (request) =>
      Response.json(request.method === "PUT" ? { merged: false } : payload("github")),
    );
    await expect(
      service.merge(references[0]!, 7, { expectedHeadSha: sha, method: "squash" }),
    ).rejects.toThrow("did not merge");
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({
      sha,
      merge_method: "squash",
    });
  });

  test("provider diff refuses a changed head instead of showing new lines under an old revision", async () => {
    let reads = 0;
    const { service } = boundary(references[0]!, (request) => {
      if (request.headers.get("accept") === "application/vnd.github.diff")
        return new Response("diff --git a/a b/a\n", { headers: { "Content-Type": "text/plain" } });
      const value = payload("github") as { head: { sha: string; ref: string } };
      reads++;
      return Response.json({ ...value, head: { ...value.head, sha: reads === 1 ? sha : base } });
    });
    await expect(service.getDiff(references[0]!, 7, sha)).rejects.toThrow(
      "changed while its diff loaded",
    );
  });

  test("Azure synthesizes a unified patch from immutable commit contents with actual Git", async () => {
    const { service } = boundary(references[5]!, (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/diffs/commits"))
        return Response.json({
          commonCommit: base,
          allChangesIncluded: true,
          changes: [{ changeType: "edit", item: { path: "/file.txt" } }],
        });
      if (url.pathname.endsWith("/items"))
        return Response.json({
          content:
            url.searchParams.get("versionDescriptor.version") === base ? "before\n" : "after\n",
        });
      return Response.json(payload("azure-devops"));
    });
    const result = await service.getDiff(references[5]!, 7);
    expect(result.patch).toContain("--- a/file.txt\n+++ b/file.txt");
    expect(result.patch).toContain("-before\n+after");
    expect(result.truncated).toBe(false);
  });

  test("real Git patch synthesis handles additions/deletions without shell interpolation", async () => {
    expect(await filePatch("a weird;$(name).txt", null, "new\n")).toContain(
      "+++ b/a weird;$(name).txt",
    );
    expect(await filePatch("gone.txt", "old\n", null)).toContain("+++ /dev/null");
  });

  test("refuses unauthenticated mutations and credential-bearing redirects", async () => {
    const ref = references[0]!;
    let calls = 0;
    const service = new SourceControlService({
      resolveCredentials: () => undefined,
      fetch: (async () => {
        calls++;
        return Response.json(payload("github"));
      }) as unknown as typeof fetch,
    });
    await expect(
      service.submitReview(ref, 7, { body: "comment", expectedHeadSha: sha }),
    ).rejects.toThrow("credentials are required");
    expect(calls).toBe(1);
    const redirects = boundary(ref, () =>
      Response.redirect("https://outside.invalid/credential-leak"),
    );
    await expect(redirects.service.getPullRequest(ref, 7)).rejects.toThrow();
    expect(redirects.requests.length).toBe(1);
  });
});

test.skipIf(process.env.AGENT_CANVAS_LIVE_SOURCE_CONTROL !== "1")(
  "READ-ONLY real GitHub public adapter acceptance",
  async () => {
    const service = new SourceControlService({ resolveCredentials: () => undefined });
    const reference: SourceControlRepository = {
      kind: "github",
      host: "github.com",
      repository: "openai/codex",
    };
    expect((await service.getRepository(reference)).name).toBe("openai/codex");
    const page = await service.listPullRequests(reference);
    expect(page.items.length).toBeGreaterThan(0);
    const pr = page.items[0]!;
    expect((await service.getPullRequest(reference, pr.number)).pullRequest.number).toBe(pr.number);
    const diff = await service.getDiff(reference, pr.number, pr.headSha);
    const checks = await service.getChecks(reference, pr.number);
    console.log(
      JSON.stringify({
        acceptance: "read-only-real-GitHub",
        repository: reference.repository,
        pullRequest: pr.number,
        headSha: pr.headSha,
        diffBytes: Buffer.byteLength(diff.patch),
        diffTruncated: diff.truncated,
        checks: checks.items.length,
        apiVersion: "2022-11-28",
      }),
    );
  },
  60_000,
);

test("native GitHub viewed tracking reads pagination, pins revision and uses one authenticated mutation", async () => {
  const reference = references[0]!;
  const f = boundary(reference, async (request) => {
    if (!new URL(request.url).pathname.endsWith("/graphql"))
      return Response.json(payload("github"));
    const body = (await request.json()) as { query: string; variables: Record<string, unknown> };
    if (body.query.startsWith("mutation"))
      return Response.json({ data: { markFileAsViewed: { clientMutationId: null } } });
    const first = !body.variables.cursor;
    return Response.json({
      data: {
        repository: {
          pullRequest: {
            headRefOid: sha,
            files: {
              nodes: [{ path: first ? "first.ts" : "second.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: first, endCursor: first ? "next" : null },
            },
          },
        },
      },
    });
  });
  expect(await f.service.viewedFiles(reference, 7, sha)).toEqual({
    paths: ["first.ts", "second.ts"],
    storage: "host",
  });
  await f.service.setViewedFile(reference, 7, {
    expectedHeadSha: sha,
    path: "first.ts",
    viewed: true,
  });
  const writes = f.requests.filter((request) => String(request.body.query).startsWith("mutation"));
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body.variables).toEqual({ input: { pullRequestId: "PR_x", path: "first.ts" } });
  await expect(
    f.service.setViewedFile(reference, 7, {
      expectedHeadSha: base,
      path: "first.ts",
      viewed: false,
    }),
  ).rejects.toThrow("changed");
  expect(
    f.requests.filter((request) => String(request.body.query).startsWith("mutation")),
  ).toHaveLength(1);
});

test("GitHub thread resolution and reactions enforce pull request membership before writes", async () => {
  const reference = references[0]!;
  const f = boundary(reference, async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/graphql")) {
      const input = (await request.json()) as { query: string };
      if (input.query.startsWith("mutation")) return Response.json({ data: { result: {} } });
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "thread-one",
                    isResolved: false,
                    comments: {
                      nodes: [
                        {
                          id: "comment-node",
                          databaseId: 12,
                          body: "Review",
                          path: "a.ts",
                          line: 3,
                          author: { login: "reviewer" },
                        },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      });
    }
    if (path.endsWith("/comments")) return Response.json([]);
    return Response.json(payload("github"));
  });
  const comments = await f.service.listComments(reference, 7);
  expect(comments.items[0]).toMatchObject({
    threadId: "thread-one",
    reactionSubjectId: "comment-node",
    replyParentId: "12",
  });
  await f.service.setThreadResolution(reference, 7, {
    threadId: "thread-one",
    resolved: true,
    expectedHeadSha: sha,
  });
  await f.service.setReaction(reference, 7, {
    subjectId: "comment-node",
    content: "heart",
    reacted: true,
    expectedHeadSha: sha,
  });
  await expect(
    f.service.setThreadResolution(reference, 7, {
      threadId: "other-pr-thread",
      resolved: true,
      expectedHeadSha: sha,
    }),
  ).rejects.toThrow("does not belong");
  const writes = f.requests.filter((request) => String(request.body.query).startsWith("mutation"));
  expect(writes).toHaveLength(2);
  expect(writes[1]!.body.variables).toEqual({
    input: { subjectId: "comment-node", content: "HEART" },
  });
});

test("GitLab, Bitbucket and Forgejo discussion action boundaries preserve native identifiers", async () => {
  for (const reference of references.filter((reference) =>
    ["gitlab", "bitbucket", "forgejo", "gitea"].includes(reference.kind),
  )) {
    const f = boundary(reference, (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/discussions"))
        return Response.json([
          {
            id: "discussion",
            notes: [{ id: 42, body: "note", resolvable: true, resolved: false }],
          },
        ]);
      if (path.endsWith("/comments"))
        return Response.json(
          reference.kind === "bitbucket"
            ? { values: [{ id: 42, content: { raw: "note" } }] }
            : [{ id: 42, body: "note" }],
        );
      return Response.json(payload(reference.kind));
    });
    if (reference.kind === "gitlab" || reference.kind === "bitbucket")
      await f.service.setThreadResolution(reference, 7, {
        threadId: reference.kind === "gitlab" ? "discussion" : "42",
        resolved: true,
        expectedHeadSha: sha,
      });
    if (reference.kind !== "bitbucket")
      await f.service.setReaction(reference, 7, {
        subjectId: "42",
        content: "heart",
        reacted: true,
        expectedHeadSha: sha,
      });
    const writes = f.requests.filter((request) => request.method !== "GET");
    expect(writes.length).toBe(reference.kind === "gitlab" ? 2 : 1);
    expect(writes.at(-1)!.url.pathname).toContain(
      reference.kind === "gitlab"
        ? "/notes/42/award_emoji"
        : reference.kind === "bitbucket"
          ? "/comments/42/resolve"
          : "/issues/comments/42/reactions",
    );
  }
});

test("host branch updates carry native method and GitHub atomic head guards", async () => {
  for (const reference of references.filter((reference) =>
    ["github", "gitlab", "forgejo", "gitea"].includes(reference.kind),
  )) {
    let updated = false;
    const f = boundary(reference, (request) => {
      const path = new URL(request.url).pathname;
      if (request.method !== "GET") updated = true;
      if (path.includes("/branches/")) return Response.json({ commit: { id: base, sha: base } });
      if (path.includes("/compare/"))
        return Response.json({
          total_commits: updated ? 0 : 1,
          commits: updated ? [] : [{ sha: base }],
          merge_base_commit: { sha: updated ? base : sha },
        });
      if (path.endsWith("/merge_base")) return Response.json({ id: updated ? base : sha });
      return Response.json(payload(reference.kind));
    });
    await f.service.updateBranch(reference, 7, { method: "rebase", expectedHeadSha: sha });
    const write = f.requests.find((request) => request.method !== "GET")!;
    if (reference.kind === "github")
      expect(write.body.variables).toEqual({
        input: { pullRequestId: "PR_x", expectedHeadOid: sha, updateMethod: "REBASE" },
      });
    else
      expect(`${write.url.pathname}${write.url.search}`).toContain(
        reference.kind === "gitlab" ? "/rebase" : "/update?style=rebase",
      );
  }
});

test("Bitbucket rebase merge uses rebase_fast_forward and reviewer discovery uses workspace members", async () => {
  const f = boundary(references[4]!, (request) =>
    new URL(request.url).pathname.includes("/workspaces/")
      ? Response.json({ values: [{ user: { uuid: "{reviewer}", display_name: "Reviewer" } }] })
      : Response.json(payload("bitbucket")),
  );
  await f.service.merge(references[4]!, 7, { method: "rebase", expectedHeadSha: sha });
  expect(f.requests.find((request) => request.method === "POST")!.body.merge_strategy).toBe(
    "rebase_fast_forward",
  );
  expect((await f.service.listReviewerCandidates(references[4]!)).items).toEqual([
    { id: "{reviewer}", name: "Reviewer" },
  ]);
});

test("comment editing verifies membership and uses host-specific comment routes", async () => {
  for (const reference of references.filter((reference) =>
    ["gitlab", "forgejo", "gitea", "bitbucket"].includes(reference.kind),
  )) {
    const f = boundary(reference, (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/discussions"))
        return Response.json([{ id: "discussion", notes: [{ id: 42, body: "before" }] }]);
      if (path.endsWith("/comments"))
        return Response.json(
          reference.kind === "bitbucket"
            ? { values: [{ id: 42, content: { raw: "before" } }] }
            : [{ id: 42, body: "before" }],
        );
      return Response.json(payload(reference.kind));
    });
    await f.service.editComment(reference, 7, {
      commentId: "42",
      body: "after",
      expectedHeadSha: sha,
    });
    const write = f.requests.find((request) => request.method !== "GET")!;
    expect(write.url.pathname).toEndWith(
      reference.kind === "gitlab" ? "/notes/42" : "/comments/42",
    );
    expect(write.body).toEqual(
      reference.kind === "bitbucket" ? { content: { raw: "after" } } : { body: "after" },
    );
    await expect(
      f.service.editComment(reference, 7, { commentId: "99", body: "bad", expectedHeadSha: sha }),
    ).rejects.toThrow("does not belong");
  }
});

test("GitHub stack rebase rejects changed heads before writes and stops on a later conflict", async () => {
  let earlierHead = sha;
  const stack = [
    { number: 3, title: "Foundation", state: "open", head: { ref: "base", sha } },
    { number: 7, title: "Top", state: "open", head: { ref: "top", sha: base } },
  ];
  const f = boundary(references[0]!, async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/stacks"))
      return Response.json([
        {
          number: 9,
          url: "https://github.com/owner/repo/stacks/9",
          base: { ref: "main" },
          pull_requests: stack,
        },
      ]);
    if (path.endsWith("/graphql")) {
      const body = (await request.json()) as { query: string; variables: { number?: number } };
      if (body.query.includes("viewerPermission"))
        return Response.json({
          data: {
            repository: {
              pr3: { headRepository: { viewerPermission: "WRITE" } },
              pr7: { headRepository: { viewerPermission: "WRITE" } },
            },
          },
        });
      if (body.query.startsWith("mutation")) {
        earlierHead = "c".repeat(40);
        return Response.json({
          data: { updatePullRequestBranch: { pullRequest: { headRefOid: earlierHead } } },
        });
      }
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              id: `PR_${body.variables.number}`,
              headRefOid: body.variables.number === 3 ? sha : "d".repeat(40),
              baseRef: { compare: { behindBy: 1 } },
            },
          },
        },
      });
    }
    const pr = payload("github");
    return Response.json({
      ...pr,
      head: { ref: "topic", sha: path.endsWith("/7") ? base : earlierHead },
    });
  });
  const input = {
    stackNumber: 9,
    action: "rebase" as const,
    expectedHeadSha: base,
    expectedStackHeads: [
      { number: 3, headSha: sha },
      { number: 7, headSha: base },
    ],
  };
  await expect(
    f.service.actOnStack(references[0]!, 7, {
      ...input,
      expectedStackHeads: [
        { number: 3, headSha: base },
        { number: 7, headSha: base },
      ],
    }),
  ).rejects.toThrow("revisions changed");
  expect(f.requests.some((request) => String(request.body.query).startsWith("mutation"))).toBe(
    false,
  );
  await expect(f.service.actOnStack(references[0]!, 7, input)).rejects.toThrow("after 1 layers");
  expect(
    f.requests.filter((request) => String(request.body.query).startsWith("mutation")),
  ).toHaveLength(1);
});

test("GitHub stack merge refuses unreviewed layers and submits one async merge", async () => {
  const f = boundary(references[0]!, (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/stacks"))
      return Response.json([
        {
          number: 9,
          url: "https://github.com/owner/repo/stacks/9",
          base: "main",
          pull_requests: [{ number: 7, title: "Top", state: "open", head: { ref: "top", sha } }],
        },
      ]);
    if (path.endsWith("/merge-async")) return Response.json({ status: "merged", details: {} });
    return Response.json(payload("github"));
  });
  const result = await f.service.actOnStack(references[0]!, 7, {
    stackNumber: 9,
    action: "merge",
    mergeMethod: "squash",
    expectedHeadSha: sha,
    expectedStackHeads: [{ number: 7, headSha: sha }],
  });
  expect(result.status).toBe("merged");
  expect(f.requests.find((request) => request.method === "PUT")!.body).toEqual({
    merge_method: "squash",
    merge_action: "default",
    sha,
  });
});

test.skipIf(process.env.AGENT_CANVAS_LIVE_SOURCE_CONTROL !== "1")(
  "READ-ONLY real authenticated GitHub viewed/discussion adapter acceptance",
  async () => {
    const service = new SourceControlService({
      fetch: ((input: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method && init.method !== "GET") {
          const body = JSON.parse(String(init.body)) as { query?: string };
          if (!body.query?.startsWith("query"))
            throw new Error("Live acceptance forbids all external mutations.");
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    const reference: SourceControlRepository = {
      kind: "github",
      host: "github.com",
      repository: "openai/codex",
    };
    const pr = (await service.listPullRequests(reference)).items[1]!;
    const viewed = await service.viewedFiles(reference, pr.number, pr.headSha);
    const comments = await service.listComments(reference, pr.number);
    const reactions = await service.listReactions(reference, pr.number);
    expect(viewed.storage).toBe("host");
    expect(Array.isArray(comments.items)).toBe(true);
    console.log(
      JSON.stringify({
        acceptance: "read-only-real-authenticated-GitHub",
        repository: reference.repository,
        pullRequest: pr.number,
        headSha: pr.headSha,
        viewedPaths: viewed.paths.length,
        comments: comments.items.length,
        reactionGroups: reactions.items.length,
        apiVersion: "2022-11-28+GraphQL",
      }),
    );
  },
  60_000,
);

test("GitLab rebase merge waits for completion and pins the resulting revision", async () => {
  const rebased = "c".repeat(40);
  let didRebase = false,
    polls = 0;
  const f = boundary(references[1]!, (request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/rebase") && request.method === "PUT") didRebase = true;
    if (url.pathname.includes("/branches/")) return Response.json({ commit: { id: base } });
    if (url.pathname.endsWith("/merge_base")) return Response.json({ id: base });
    if (url.searchParams.has("include_rebase_in_progress")) polls++;
    const revision = didRebase ? rebased : sha;
    return Response.json({
      ...payload("gitlab"),
      sha: revision,
      rebase_in_progress: false,
      detailed_merge_status: polls < 2 ? "checking" : "mergeable",
      diff_refs: { head_sha: revision, base_sha: base },
    });
  });
  await f.service.merge(references[1]!, 7, { method: "rebase", expectedHeadSha: sha });
  const writes = f.requests.filter((request) => request.method !== "GET");
  expect(writes.map((request) => request.url.pathname.split("/").at(-1))).toEqual([
    "rebase",
    "merge",
  ]);
  expect(writes[1]!.body.sha).toBe(rebased);
  expect(polls).toBe(2);
});

test("Azure auto-completion uses the authenticated identity and revision preflight", async () => {
  const f = boundary(references[5]!, (request) =>
    Response.json(
      new URL(request.url).pathname.endsWith("/connectionData")
        ? { authenticatedUser: { id: "viewer-id" } }
        : payload("azure-devops"),
    ),
  );
  await f.service.act(references[5]!, 7, { action: "enable-auto-merge", expectedHeadSha: sha });
  expect(f.requests.find((request) => request.method === "PATCH")!.body).toEqual({
    autoCompleteSetBy: { id: "viewer-id" },
    lastMergeSourceCommit: { commitId: sha },
  });
});

test("GitHub workflow approval rechecks exact fork and run identity; revert requires merged state", async () => {
  let runHead = sha;
  const raw = {
    ...payload("github"),
    head: { sha, ref: "topic", repo: { id: 2, owner: { login: "contributor" } } },
    base: { sha: base, ref: "main", repo: { id: 1 } },
  };
  const f = boundary(references[0]!, (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/pulls")) return Response.json([raw]);
    if (path.endsWith("/actions/runs"))
      return Response.json({ total_count: 1, workflow_runs: [{ id: 12 }] });
    if (path.endsWith("/actions/runs/12"))
      return Response.json({
        head_sha: runHead,
        head_branch: "topic",
        event: "pull_request",
        head_repository: { owner: { login: "contributor" } },
        conclusion: "action_required",
      });
    return Response.json(raw);
  });
  runHead = base;
  await expect(
    f.service.act(references[0]!, 7, { action: "approve-workflows", expectedHeadSha: sha }),
  ).rejects.toThrow("identity changed");
  expect(f.requests.some((request) => request.method !== "GET")).toBe(false);
  runHead = sha;
  await f.service.act(references[0]!, 7, { action: "approve-workflows", expectedHeadSha: sha });
  expect(
    f.requests
      .filter((request) => request.method === "POST")
      .map((request) => request.url.pathname),
  ).toEqual(["/repos/owner/repo/actions/runs/12/approve"]);
  await expect(
    f.service.act(references[0]!, 7, { action: "revert", expectedHeadSha: sha }),
  ).rejects.toThrow("Only a merged");
});

test("Gitea and Forgejo creation checks their native branch commit.id before POST", async () => {
  for (const reference of references.filter((reference) =>
    ["gitea", "forgejo"].includes(reference.kind),
  )) {
    const { service, requests } = boundary(reference, (request) =>
      request.method === "GET"
        ? Response.json({ name: "topic", commit: { id: sha } })
        : Response.json(payload(reference.kind)),
    );
    const input = {
      title: "Review",
      body: "Description",
      headRef: "topic",
      baseRef: "main",
      expectedHeadSha: sha,
    };
    expect((await service.createPullRequest(reference, input)).pullRequest.headSha).toBe(sha);
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
    await expect(
      service.createPullRequest(reference, { ...input, expectedHeadSha: base }),
    ).rejects.toThrow("published branch");
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
  }
});

test("Gitea and Forgejo unpaged issue comments become stable distinct pages", async () => {
  for (const reference of references.filter((value) => ["gitea", "forgejo"].includes(value.kind))) {
    const comments = Array.from({ length: 55 }, (_, index) => ({
      id: index + 1,
      body: `Comment ${index + 1}`,
      user: { login: "reviewer" },
    }));
    const f = boundary(reference, (request) =>
      Response.json(new URL(request.url).pathname.endsWith("/issues/7/comments") ? comments : []),
    );
    const first = await f.service.listComments(reference, 7, 1);
    const second = await f.service.listComments(reference, 7, 2);
    expect(first.items).toHaveLength(50);
    expect(first.nextPage).toBe(2);
    expect(second.items).toHaveLength(5);
    expect(second.nextPage).toBeUndefined();
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(55);
    expect(second.items[0]?.body).toBe("Comment 51");
  }
});
