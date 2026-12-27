import { describe, expect, test } from "bun:test";
import { SourceControlService } from "./service";
import { sourceControlMutationObservation } from "./mutation-observation";

const repository = {
  kind: "bitbucket" as const,
  host: "bitbucket.org",
  repository: "owner/repo",
};
const api = "https://api.bitbucket.org";
const head = "a".repeat(40);
const pull = {
  id: 7,
  title: "Review",
  state: "OPEN",
  source: { branch: { name: "topic" }, commit: { hash: head } },
  destination: { branch: { name: "main" }, commit: { hash: "b".repeat(40) } },
};

function boundary(respond: (url: URL, init: RequestInit) => Response) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const service = new SourceControlService({
    resolveCredentials: () => ({ token: "contract-only-token" }),
    fetch: (async (input, init = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return respond(url, init);
    }) as typeof fetch,
  });
  return { service, calls };
}

describe("source-control bounded API read redirects (contract coverage)", () => {
  test("follows relative and absolute same-origin diff redirects within one deadline", async () => {
    const patch = "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
    const { service, calls } = boundary((url) => {
      if (url.pathname.endsWith("/pullrequests/7/diff"))
        return new Response(null, { status: 302, headers: { location: "../../diff/base..head" } });
      if (url.pathname.endsWith("/diff/base..head"))
        return Response.redirect(`${api}/2.0/repositories/owner/repo/diff/resolved`, 307);
      if (url.pathname.endsWith("/diff/resolved")) return new Response(patch);
      return Response.json(pull);
    });
    expect(await service.getDiff(repository, 7, head)).toEqual({
      patch,
      truncated: false,
      headSha: head,
    });
    expect(calls).toHaveLength(5);
    const redirects = calls.slice(1, 4);
    expect(redirects.every(({ init }) => init.redirect === "manual")).toBe(true);
    expect(
      redirects.every(
        ({ init }) =>
          new Headers(init.headers).get("Authorization") === "Bearer contract-only-token",
      ),
    ).toBe(true);
    expect(redirects.every(({ init }) => init.signal === redirects[0]!.init.signal)).toBe(true);
  });

  test.each([
    "https://outside.invalid/leak",
    "http://api.bitbucket.org/leak",
    "https://api.bitbucket.org:444/leak",
    "https://user:password@api.bitbucket.org/leak",
    "https://[invalid",
    "",
  ])("refuses unsafe or missing redirect target %s before another fetch", async (location) => {
    const { service, calls } = boundary(
      () => new Response(null, { status: 302, headers: { location } }),
    );
    await expect(service.getPullRequest(repository, 7)).rejects.toThrow("unsupported redirect");
    expect(calls).toHaveLength(1);
  });

  test("bounds same-origin redirect loops", async () => {
    const { service, calls } = boundary(() => Response.redirect(`${api}/loop`, 308));
    await expect(service.getPullRequest(repository, 7)).rejects.toThrow("unsupported redirect");
    expect(calls).toHaveLength(4);
  });

  test.each([301, 302, 303, 307, 308])(
    "never replays a write after HTTP %d; preserves uncertainty",
    async (status) => {
      const { service, calls } = boundary((_url, init) =>
        init.method === "GET"
          ? Response.json(pull)
          : Response.redirect(`${api}/write-again`, status),
      );
      const observation = { uncertain: false, writes: 0 };
      await expect(
        sourceControlMutationObservation.run(observation, () =>
          service.editMetadata(repository, 7, { title: "Changed", expectedHeadSha: head }),
        ),
      ).rejects.toThrow("unsupported redirect");
      expect(calls.filter(({ init }) => init.method !== "GET")).toHaveLength(1);
      expect(observation).toEqual({ uncertain: true, writes: 1 });
    },
  );
});

test.skipIf(process.env.AGENT_CANVAS_LIVE_BITBUCKET !== "1")(
  "READ-ONLY real Bitbucket public repository, PR, redirected diff, checks and comments",
  async () => {
    const reference = { ...repository, repository: "berkeleylab/upcxx" };
    const service = new SourceControlService({
      resolveCredentials: () => undefined,
      fetch: ((input, init) => {
        if (init?.method !== "GET") throw new Error("Live acceptance only permits GET");
        return fetch(input, init);
      }) as typeof fetch,
    });
    const repo = await service.getRepository(reference);
    const page = await service.listPullRequests(reference);
    const details = await service.getPullRequest(reference, 514);
    const diff = await service.getDiff(reference, 514, details.pullRequest.headSha);
    const checks = await service.getChecks(reference, 514);
    const comments = await service.listComments(reference, 514);
    expect(repo.repository).toEqual(reference);
    expect(page.items.length).toBeGreaterThan(0);
    expect(details.pullRequest.number).toBe(514);
    expect(diff.headSha).toBe(details.pullRequest.headSha);
    expect(diff.patch).toContain("diff --git");
    expect(diff.truncated).toBe(false);
    expect(Array.isArray(checks.items)).toBe(true);
    expect(Array.isArray(comments.items)).toBe(true);
    console.log(
      JSON.stringify({
        provider: "Bitbucket Cloud 2.0",
        repository: reference.repository,
        pullRequest: 514,
        headSha: diff.headSha,
        patchBytes: Buffer.byteLength(diff.patch),
        listedPullRequests: page.items.length,
        checks: checks.items.length,
        comments: comments.items.length,
        authentication: "none",
        writes: 0,
      }),
    );
  },
  120_000,
);
