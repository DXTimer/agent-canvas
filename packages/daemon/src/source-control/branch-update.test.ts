import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceControlService } from "./service";
import { SourceControlMutationJournal, type SourceControlMutationRecord } from "./mutation-journal";

const head = "a".repeat(40),
  base = "b".repeat(40),
  next = "c".repeat(40);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(kind: "forgejo" | "gitea" = "forgejo") {
  const root = await mkdtemp(join(tmpdir(), "canvas-branch-update-"));
  roots.push(root);
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  const state = {
    head,
    base,
    containsBase: false,
    failRead: false,
    writes: 0,
    compares: [] as string[],
  };
  const reference = { kind, host: "review.example", repository: "owner/repo" };
  const service = new SourceControlService({
    hosts: { "review.example": kind },
    resolveCredentials: () => ({ token: "contract-only" }),
    fetch: (async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === "POST") {
        state.writes++;
        return new Response(null, { status: 200 });
      }
      if (state.failRead && state.writes) throw new Error("read connection lost");
      if (path.includes("/branches/")) return Response.json({ commit: { id: state.base } });
      if (path.includes("/compare/")) {
        state.compares.push(path);
        return Response.json({
          total_commits: state.containsBase ? 0 : 1,
          commits: state.containsBase ? [] : [{ sha: base }],
        });
      }
      return Response.json({
        number: 1,
        state: "open",
        title: "Branch update",
        head: { sha: state.head, ref: "topic" },
        base: { sha: base, ref: "main" },
      });
    }) as typeof fetch,
  });
  const input = {
    repositoryPath: root,
    sessionId: "s",
    route: "pull-requests/1/update-branch",
    method: "POST",
    body: { method: "rebase" as const, expectedHeadSha: head },
    operationId: randomUUID(),
  };
  const journal = new SourceControlMutationJournal();
  return {
    root,
    state,
    reference,
    service,
    input,
    journal,
    run: () => journal.run(input, () => service.updateBranch(reference, 1, input.body)),
    prove: (record: SourceControlMutationRecord) =>
      service.reconcileMutation(reference, 1, "update-branch", {
        ...input.body,
        expectedBaseSha: record.evidence?.branchUpdateBaseSha,
      }),
  };
}

for (const kind of ["forgejo", "gitea"] as const) {
  test(`${kind}: accepted no-op stays fenced across restart; delayed ancestry proof reconciles without another write`, async () => {
    const f = await fixture(kind);
    await expect(f.run()).rejects.toThrow("may still be pending or may have made no change");
    expect((await f.journal.list(f.root, "s"))[0]?.state).toBe("uncertain");
    expect((await f.journal.list(f.root, "s"))[0]?.evidence?.branchUpdateBaseSha).toBe(base);
    const restarted = new SourceControlMutationJournal();
    await expect(
      restarted.run({ ...f.input, operationId: randomUUID() }, () =>
        f.service.updateBranch(f.reference, 1, f.input.body),
      ),
    ).rejects.toThrow("uncertain delivery");
    await expect(restarted.reconcile(f.root, "s", f.input.operationId, f.prove)).rejects.toThrow(
      "has not proved",
    );
    // An unrelated head change is not evidence that the target branch was incorporated.
    f.state.head = next;
    await expect(restarted.reconcile(f.root, "s", f.input.operationId, f.prove)).rejects.toThrow(
      "has not proved",
    );
    f.state.containsBase = true;
    f.state.base = "d".repeat(40); // Later target advances must not redefine this request.
    const receipt = await restarted.reconcile(f.root, "s", f.input.operationId, f.prove);
    expect(receipt.state).toBe("succeeded");
    expect(receipt.result).toMatchObject({ pullRequest: { headSha: next } });
    expect(f.state.compares.at(-1)).toEndWith(`/compare/${next}...${base}`);
    expect(f.state.writes).toBe(1);
    await restarted.run(f.input, () => {
      throw new Error("must not replay a reconciled write");
    });
  });
}

test("accepted branch update followed by failed read preserves uncertainty", async () => {
  const f = await fixture();
  f.state.failRead = true;
  await expect(f.run()).rejects.toThrow("may have reached");
  expect((await f.journal.list(f.root, "s"))[0]?.state).toBe("uncertain");
  await expect(f.run()).rejects.toThrow("uncertain delivery");
  expect(f.state.writes).toBe(1);
});

test("a proved already-up-to-date branch is a safe no-op rather than an unconfirmed update", async () => {
  const f = await fixture();
  f.state.containsBase = true;
  expect(await f.run()).toMatchObject({ pullRequest: { headSha: head } });
  expect((await f.journal.list(f.root, "s"))[0]?.state).toBe("succeeded");
  expect(f.state.writes).toBe(0);
});
