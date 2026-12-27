import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SourceControlMutationJournal } from "./mutation-journal";
import { SourceControlService } from "./service";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "canvas-mutation-journal-"));
  roots.push(root);
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  return root;
}
const sha = "a".repeat(40),
  reference = { kind: "github" as const, host: "github.com", repository: "owner/repo" };
const pull = {
  number: 1,
  title: "Test",
  state: "open",
  head: { sha, ref: "topic" },
  base: { ref: "main" },
};

test("ambiguous POST delivery stays fenced after restart and reordered-body/manual retry", async () => {
  const root = await fixture();
  let writes = 0;
  const service = new SourceControlService({
    resolveCredentials: () => ({ token: "contract-only" }),
    fetch: (async (_url, init) => {
      if (init?.method === "POST") {
        writes++;
        throw new Error("Connection reset after write");
      }
      return Response.json(pull);
    }) as typeof fetch,
  });
  const input = {
    repositoryPath: root,
    sessionId: "s",
    route: "pull-requests/1/review",
    method: "POST",
    body: { body: "comment", expectedHeadSha: sha },
    operationId: randomUUID(),
  };
  const journal = new SourceControlMutationJournal();
  await expect(
    journal.run(input, () => service.submitReview(reference, 1, input.body)),
  ).rejects.toThrow("may have reached");
  const restarted = new SourceControlMutationJournal();
  await expect(
    restarted.run(
      { ...input, operationId: randomUUID(), body: { expectedHeadSha: sha, body: "comment" } },
      () => service.submitReview(reference, 1, input.body),
    ),
  ).rejects.toThrow("uncertain delivery");
  expect(writes).toBe(1);
  expect((await restarted.list(root, "s"))[0]?.state).toBe("uncertain");
  await expect(
    restarted.reconcile(root, "s", input.operationId, async () => undefined),
  ).rejects.toThrow("has not proved");
});

test("known success replays its receipt after a lost client response and definite rejection can be retried", async () => {
  const root = await fixture();
  let writes = 0,
    reject = true;
  const service = new SourceControlService({
    resolveCredentials: () => ({ token: "contract-only" }),
    fetch: (async (_url, init) => {
      if (init?.method === "POST") {
        writes++;
        return new Response("{}", { status: reject ? 403 : 201 });
      }
      return Response.json(pull);
    }) as typeof fetch,
  });
  const input = {
    repositoryPath: root,
    sessionId: "s",
    route: "pull-requests/1/review",
    method: "POST",
    body: { body: "comment", expectedHeadSha: sha },
    operationId: randomUUID(),
  };
  const journal = new SourceControlMutationJournal();
  await expect(
    journal.run(input, () => service.submitReview(reference, 1, input.body)),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect((await journal.list(root, "s"))[0]?.state).toBe("rejected");
  reject = false;
  expect(await journal.run(input, () => service.submitReview(reference, 1, input.body))).toEqual({
    submitted: true,
  });
  expect(
    await new SourceControlMutationJournal().run(input, () =>
      service.submitReview(reference, 1, input.body),
    ),
  ).toEqual({ submitted: true });
  expect(writes).toBe(2);
});
