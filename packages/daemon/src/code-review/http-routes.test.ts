import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceControlService } from "../source-control/service";
import { createCodeReviewHttpHandler } from "./http-routes";
import { LocalReviewService } from "./service";
import { LocalGitActions } from "./git-actions";

const roots: string[] = [],
  servers: Server[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function repo() {
  const root = await mkdtemp(join(tmpdir(), "canvas-review-routes-"));
  roots.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  await writeFile(join(root, "file.txt"), "before\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  return root;
}

test("actual HTTP review routes validate bodies, pin comments, and resolve mutation placement inside the lifecycle lock", async () => {
  const root = await repo();
  await writeFile(join(root, "file.txt"), "after\n");
  let locked = false,
    mutation = false,
    remote = false;
  let idleGitAdmissions = 0;
  const handler = createCodeReviewHttpHandler({
    review: new LocalReviewService(),
    sourceControl: new SourceControlService({ resolveCredentials: () => undefined }),
    assertOwnership: (_id, isMutation) => {
      mutation = isMutation;
    },
    resolveContext: () => {
      if (mutation) expect(locked).toBe(true);
      return { repositoryPath: root };
    },
    withLifecycleLock: async (_id, operation) => {
      locked = true;
      try {
        return await operation();
      } finally {
        locked = false;
      }
    },
    withIdleGitMutation: async (_id, operation) => {
      idleGitAdmissions += 1;
      locked = true;
      try {
        return await operation();
      } finally {
        locked = false;
      }
    },
    assertExclusive: () => {
      expect(locked).toBe(true);
    },
    handleRemote: async (_request, response) => {
      if (!remote) return false;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ forwarded: true }));
      return true;
    },
  });
  const server = createServer((request, response) => {
    handler(request, response, new URL(request.url!, "http://localhost"))
      .then((handled) => {
        if (!handled) {
          response.statusCode = 404;
          response.end();
        }
      })
      .catch((error: { status?: number; message: string }) => {
        response.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: error.message }));
      });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const url = `http://127.0.0.1:${address.port}/api/sessions/s/review`;
  const post = (path: string, body: unknown) =>
    fetch(`${url}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const snapshotResponse = await post("diff", { scope: "working-tree" });
  expect(snapshotResponse.status).toBe(200);
  const { snapshot } = (await snapshotResponse.json()) as {
    snapshot: { id: string; headCommit: string };
  };
  const comment = await post("comments", {
    snapshotId: snapshot.id,
    path: "file.txt",
    side: "new",
    line: 1,
    body: "Review this",
  });
  expect(comment.status).toBe(200);
  expect(
    (
      (await (await fetch(`${url}/comments?snapshotId=${snapshot.id}`)).json()) as {
        comments: unknown[];
      }
    ).comments.length,
  ).toBe(1);
  expect(
    (await post("diff", { scope: "working-tree", repositoryPath: "/arbitrary/path" })).status,
  ).toBe(400);
  expect(
    (
      await post("comments", {
        snapshotId: snapshot.id,
        path: "file.txt",
        side: "new",
        line: 99,
        body: "Bad line",
      })
    ).status,
  ).toBe(400);
  const status = (await (await fetch(`${url}/git/status`)).json()) as { headSha: string };
  expect(
    (await post("git/stage", { expectedHeadSha: status.headSha, paths: ["file.txt"] })).status,
  ).toBe(200);
  expect(git(root, "show", ":file.txt")).toBe("after");
  expect(idleGitAdmissions).toBe(1);
  remote = true;
  expect(await (await post("restore", { invalid: "Forward untouched" })).json()).toEqual({
    forwarded: true,
  });
});

test("real Git actions preserve unrelated files and enforce revision/exclusive checks", async () => {
  const root = await repo(),
    actions = new LocalGitActions(),
    headSha = git(root, "rev-parse", "HEAD");
  const guard = { expectedHeadSha: headSha, assertExclusive: () => {} };
  await writeFile(join(root, "file.txt"), "staged\n");
  await writeFile(join(root, "other.txt"), "untracked\n");
  expect(
    (await actions.stage(root, { ...guard, paths: ["file.txt"] })).files.find(
      (file) => file.path === "file.txt",
    )?.index,
  ).toBe("M");
  await actions.stage(root, { ...guard, paths: ["file.txt"], unstage: true });
  expect(git(root, "show", ":file.txt")).toBe("before");
  await expect(actions.stage(root, { ...guard, paths: ["../escape"] })).rejects.toThrow(
    "repository-relative",
  );
  await actions.branch(root, { ...guard, branch: "topic" });
  await actions.branch(root, { ...guard, branch: "topic", checkout: true });
  expect((await actions.status(root)).branch).toBe("topic");
  await actions.stage(root, { ...guard, paths: ["file.txt"] });
  const staged = await actions.stagedDiff(root);
  expect(staged.patch).toContain("+staged");
  expect(staged.patch).not.toContain("other.txt");
  await expect(
    actions.commit(root, {
      ...guard,
      expectedIndexTree: "0".repeat(40),
      message: "Must not commit stale index",
    }),
  ).rejects.toThrow("Staged changes changed");
  const committed = await actions.commit(root, {
    ...guard,
    expectedIndexTree: staged.indexTree,
    message: "Test staged file",
  });
  expect(committed.headSha).not.toBe(headSha);
  expect(committed.files.find((file) => file.path === "other.txt")?.index).toBe("?");
  await expect(actions.branch(root, { ...guard, branch: "stale" })).rejects.toThrow("HEAD changed");
  const destination = `${root}-worktree`;
  roots.push(destination);
  await actions.addWorktree(root, {
    expectedHeadSha: committed.headSha,
    assertExclusive: () => {},
    branch: "linked",
    destination,
  });
  const canonicalDestination = await realpath(destination);
  expect(
    (await actions.worktrees(root)).worktrees.some(
      (worktree) => worktree.path === canonicalDestination,
    ),
  ).toBe(true);
  expect(
    (await actions.branches(root)).branches.some((branch) => branch.ref === "refs/heads/linked"),
  ).toBe(true);
});

test("actual source HTTP routes persist uncertain writes, reconcile provider proof, replay receipts, and link sessions", async () => {
  const root = await repo(),
    sha = "a".repeat(40);
  let title = "Before",
    writes = 0,
    linked = 0;
  const provider = createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => {
      data += chunk;
    });
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.method === "PATCH") {
        writes++;
        title = JSON.parse(data).title;
        response.statusCode = 503;
        response.end(JSON.stringify({ error: "lost confirmation" }));
      } else
        response.end(
          JSON.stringify({
            number: 7,
            node_id: "PR_test",
            title,
            state: "open",
            html_url: "https://github.com/owner/repo/pull/7",
            head: { sha, ref: "topic" },
            base: { sha: "b".repeat(40), ref: "main" },
          }),
        );
    });
  });
  servers.push(provider);
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const providerAddress = provider.address();
  if (!providerAddress || typeof providerAddress === "string") throw new Error("No provider port");
  const source = new SourceControlService({
    resolveCredentials: () => ({ token: "test-token" }),
    fetch: ((input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      return fetch(`http://127.0.0.1:${providerAddress.port}${url.pathname}${url.search}`, init);
    }) as typeof fetch,
  });
  let locked = false;
  const handler = createCodeReviewHttpHandler({
    review: new LocalReviewService(),
    sourceControl: source,
    resolveContext: () => ({
      repositoryPath: root,
      repository: { kind: "github", host: "github.com", repository: "owner/repo" },
    }),
    assertOwnership: () => {},
    assertExclusive: () => {},
    withLifecycleLock: async (_id, run) => {
      locked = true;
      try {
        return await run();
      } finally {
        locked = false;
      }
    },
    associatePullRequest: async (id, pr) => {
      expect(locked).toBe(true);
      expect(id).toBe("s");
      expect(pr.headSha).toBe(sha);
      linked++;
    },
  });
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost")).catch(
      (error: { status?: number; message: string }) => {
        response.writeHead(error.status ?? 500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error.message }));
      },
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No route port");
  const base = `http://127.0.0.1:${address.port}/api/sessions/s/source-control`,
    id = crypto.randomUUID();
  const mutate = (route: string, method: string, body: unknown, operationId = id) =>
    fetch(base + route, {
      method,
      headers: { "content-type": "application/json", "x-agent-canvas-operation-id": operationId },
      body: JSON.stringify(body),
    });
  const input = { title: "After", expectedHeadSha: sha };
  expect((await mutate("/pull-requests/7", "PATCH", input)).status).toBe(409);
  expect(
    (
      await mutate(
        "/pull-requests/7",
        "PATCH",
        { ...input, title: "Changed retry" },
        crypto.randomUUID(),
      )
    ).status,
  ).toBe(409);
  expect(writes).toBe(1);
  const records = (await (await fetch(base + "/operations")).json()) as {
    operations: Array<{ id: string; state: string }>;
  };
  expect(records.operations[0]?.state).toBe("uncertain");
  expect((await mutate(`/operations/${id}/reconcile`, "POST", {})).status).toBe(200);
  expect((await mutate("/pull-requests/7", "PATCH", input)).status).toBe(200);
  expect(writes).toBe(1);
  expect(
    (await mutate("/pull-requests/7/link", "POST", { expectedHeadSha: sha }, crypto.randomUUID()))
      .status,
  ).toBe(200);
  expect(linked).toBe(1);
});

test("parallel staged reads use private indexes and preserve an externally locked user index", async () => {
  const root = await repo();
  await writeFile(join(root, "file.txt"), "staged change\n");
  git(root, "add", "file.txt");
  const before = await readFile(join(root, ".git", "index"));
  await writeFile(join(root, ".git", "index.lock"), "external writer owns this lock");
  const actions = new LocalGitActions();
  const reads = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const [diff, status] = await Promise.all([actions.stagedDiff(root), actions.status(root)]);
      expect(diff.patch).toContain("+staged change");
      expect(status.files[0]?.index).toBe("M");
      return diff.indexTree;
    }),
  );
  expect(new Set(reads).size).toBe(1);
  expect(await readFile(join(root, ".git", "index"))).toEqual(before);
  expect(await readFile(join(root, ".git", "index.lock"), "utf8")).toBe(
    "external writer owns this lock",
  );
});
