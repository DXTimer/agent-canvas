import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodeReviewHttpHandler } from "./http-routes";
import { LocalReviewService } from "./service";
import { SourceControlService } from "../source-control/service";

test("HTTP GitLab rebase-merge reconciliation uses persisted rebased head across handler restart (simulated provider)", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-merge-http-contract-"));
  const head = "a".repeat(40),
    baseSha = "b".repeat(40),
    rebased = "c".repeat(40),
    other = "d".repeat(40);
  let current = head,
    merged = false,
    writes = 0;
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  const source = new SourceControlService({
    hosts: { "gitlab.example": "gitlab" },
    resolveCredentials: () => ({ token: "contract-only" }),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "PUT") {
        writes++;
        if (path.endsWith("/rebase")) {
          current = rebased;
          return Response.json({});
        }
        merged = true;
        throw new Error("lost accepted merge response");
      }
      if (path.includes("/branches/")) return Response.json({ commit: { id: baseSha } });
      if (path.endsWith("/merge_base")) return Response.json({ id: baseSha });
      return Response.json({
        iid: 1,
        state: merged ? "merged" : "opened",
        sha: current,
        title: "Rebase",
        source_branch: "topic",
        target_branch: "main",
        rebase_in_progress: false,
        detailed_merge_status: "mergeable",
        diff_refs: { head_sha: current, base_sha: baseSha, start_sha: baseSha },
      });
    }) as typeof fetch,
  });
  const makeHandler = () =>
    createCodeReviewHttpHandler({
      review: new LocalReviewService(),
      sourceControl: source,
      resolveContext: () => ({
        repositoryPath: root,
        repository: { kind: "gitlab", host: "gitlab.example", repository: "owner/repo" },
      }),
      assertOwnership: () => {},
      assertExclusive: () => {},
      withLifecycleLock: async (_id, run) => run(),
    });
  let handler = makeHandler();
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost")).catch((error) => {
      response.writeHead((error as { status?: number }).status ?? 500, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify({ error: String(error) }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const base = `http://127.0.0.1:${address.port}/api/sessions/s/source-control`,
      id = randomUUID();
    const post = (route: string, body: unknown, operationId = id) =>
      fetch(base + route, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-canvas-operation-id": operationId },
        body: JSON.stringify(body),
      });
    expect(
      (await post("/pull-requests/1/merge", { method: "rebase", expectedHeadSha: head })).status,
    ).toBe(409);
    handler = makeHandler();
    expect(
      (
        await post(
          "/pull-requests/1/merge",
          { method: "rebase", expectedHeadSha: head },
          randomUUID(),
        )
      ).status,
    ).toBe(409);
    const records = (await (await fetch(base + "/operations")).json()) as {
      operations: Array<{ evidence: unknown; state: string }>;
    };
    expect(records.operations[0]).toMatchObject({
      state: "uncertain",
      evidence: { mergeRebaseBaseSha: baseSha, mergeRebaseHeadSha: rebased },
    });
    current = other;
    expect((await post(`/operations/${id}/reconcile`, { expectedHeadSha: other })).status).toBe(
      409,
    );
    current = rebased;
    expect((await post(`/operations/${id}/reconcile`, { expectedHeadSha: other })).status).toBe(
      200,
    );
    expect(
      (await post("/pull-requests/1/merge", { method: "rebase", expectedHeadSha: head })).status,
    ).toBe(200);
    expect(writes).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
