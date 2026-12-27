import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceControlService } from "./service";
import { SourceControlMutationJournal } from "./mutation-journal";

const head = "a".repeat(40),
  base = "b".repeat(40),
  rebased = "c".repeat(40),
  other = "d".repeat(40);
const reference = { kind: "gitlab" as const, host: "gitlab.example", repository: "owner/repo" };
for (const fault of [
  "read-lost",
  "base-moved",
  "head-moved",
  "still-checking",
  "merge-response-lost",
] as const)
  test(`GitLab uncertain rebase/merge retains one dispatch per native action when ${fault}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "canvas-gitlab-merge-contract-"));
    try {
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      const writes: string[] = [];
      let confirmRead = false,
        recovered = false,
        externallyMerged = false;
      const service = new SourceControlService({
        hosts: { "gitlab.example": "gitlab" },
        resolveCredentials: () => ({ token: "contract-only" }),
        fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = new URL(String(input));
          if (init?.method === "PUT") {
            writes.push(url.pathname);
            if (url.pathname.endsWith("/merge") && fault === "merge-response-lost") {
              externallyMerged = true;
              throw new Error("Native merge response lost after acceptance");
            }
            return Response.json({});
          }
          if (writes.length && fault === "read-lost" && !recovered)
            throw new Error("Native read connection lost");
          if (url.pathname.includes("/branches/"))
            return Response.json({
              commit: { id: writes.length && fault === "base-moved" ? other : base },
            });
          if (url.pathname.endsWith("/merge_base")) return Response.json({ id: base });
          if (url.searchParams.has("include_rebase_in_progress")) confirmRead = true;
          const revision = writes.length
            ? fault === "head-moved" &&
              confirmRead &&
              !url.searchParams.has("include_rebase_in_progress")
              ? other
              : rebased
            : head;
          return Response.json({
            iid: 1,
            state: externallyMerged ? "merged" : "opened",
            title: "Rebase",
            sha: revision,
            source_branch: "feature",
            target_branch: "main",
            rebase_in_progress: false,
            detailed_merge_status: fault === "still-checking" ? "checking" : "mergeable",
            diff_refs: { head_sha: revision, base_sha: base, start_sha: base },
          });
        }) as typeof fetch,
      });
      const journal = new SourceControlMutationJournal();
      const input = {
        repositoryPath: root,
        sessionId: "s",
        route: "pull-requests/1/merge",
        method: "POST",
        operationId: randomUUID(),
        body: { method: "rebase" as const, expectedHeadSha: head },
      };
      await expect(
        journal.run(input, () => service.merge(reference, 1, input.body)),
      ).rejects.toThrow();
      expect((await journal.list(root, "s"))[0]).toMatchObject({
        state: "uncertain",
        evidence: { mergeRebaseBaseSha: base },
      });
      const restarted = new SourceControlMutationJournal();
      await expect(
        restarted.run({ ...input, operationId: randomUUID() }, () =>
          service.merge(reference, 1, input.body),
        ),
      ).rejects.toThrow("uncertain delivery");
      const expectedWrites = fault === "merge-response-lost" ? 2 : 1;
      expect(writes).toHaveLength(expectedWrites);
      expect(writes[0]).toEndWith("/rebase");
      expect((await restarted.list(root, "s"))[0]?.evidence?.mergeRebaseBaseSha).toBe(base);
      recovered = true;
      const proof = (record: {
        evidence?: { mergeRebaseHeadSha?: string; mergeRebaseBaseSha?: string };
      }) =>
        service.reconcileMutation(reference, 1, "merge", {
          ...input.body,
          expectedHeadSha: record.evidence?.mergeRebaseHeadSha,
          expectedBaseSha: record.evidence?.mergeRebaseBaseSha,
        });
      if (fault === "merge-response-lost") {
        expect((await restarted.reconcile(root, "s", input.operationId, proof)).state).toBe(
          "succeeded",
        );
        await restarted.run(input, () => {
          throw new Error("must not dispatch after native proof");
        });
      } else {
        await expect(restarted.reconcile(root, "s", input.operationId, proof)).rejects.toThrow(
          "has not proved",
        );
        externallyMerged = true;
        await expect(restarted.reconcile(root, "s", input.operationId, proof)).rejects.toThrow(
          "has not proved",
        );
      }
      expect(writes).toHaveLength(expectedWrites);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);
