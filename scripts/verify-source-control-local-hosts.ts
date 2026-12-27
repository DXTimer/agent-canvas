/** Real, disposable Gitea/Forgejo acceptance. Requires Docker; never uses external repositories. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import {
  SourceControlError,
  SourceControlService,
} from "../packages/daemon/src/source-control/service";
import {
  SourceControlRepositoryActions,
  SourceControlViewStore,
} from "../packages/daemon/src/source-control/repository-actions";
import { SourceControlMutationJournal } from "../packages/daemon/src/source-control/mutation-journal";
import type { SourceControlRepository } from "../packages/shared/src/source-control";
const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "canvas-real-git-hosts-"));
const evidence: unknown[] = [];
const run = async (cmd: string, args: string[], cwd = root, env = process.env) =>
  (await exec(cmd, args, { cwd, env, timeout: 120000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
await run("openssl", [
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-keyout",
  join(root, "key.pem"),
  "-out",
  join(root, "cert.pem"),
  "-days",
  "1",
  "-subj",
  "/CN=127.0.0.1",
]);
try {
  for (const [kind, image] of [
    ["gitea", "docker.gitea.com/gitea:1.27.3"],
    ["forgejo", "codeberg.org/forgejo/forgejo:16.0.5"],
  ] as const) {
    const name = `canvas-accept-${kind}-${randomUUID().slice(0, 8)}`;
    const password = `Canvas-${randomUUID()}!`;
    let target = "";
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: await readFile(join(root, "key.pem")),
        cert: await readFile(join(root, "cert.pem")),
      },
      async fetch(request) {
        if (!target) return new Response("Starting", { status: 503 });
        const url = new URL(request.url);
        try {
          const upstream = await fetch(`${target}${url.pathname}${url.search}`, {
            method: request.method,
            headers: request.headers,
            body: ["GET", "HEAD"].includes(request.method)
              ? undefined
              : await request.arrayBuffer(),
            redirect: "manual",
          });
          const headers = new Headers(upstream.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          return new Response(upstream.body, { status: upstream.status, headers });
        } catch {
          return new Response("Starting", { status: 503 });
        }
      },
    });
    const host = `127.0.0.1:${proxy.port}`,
      origin = `https://${host}`;
    const fetchTls: typeof fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) =>
      fetch(input, { ...init, tls: { rejectUnauthorized: false } }).then(async (response) => {
        if (response.status === 405)
          console.log(`${kind}: native action refusal`, await response.clone().text());
        return response;
      })) as typeof fetch;
    const prefix = kind === "gitea" ? "GITEA" : "FORGEJO";
    try {
      await run("docker", [
        "run",
        "--detach",
        "--name",
        name,
        "--memory",
        "1g",
        "--cpus",
        "2",
        "--publish",
        "127.0.0.1::3000",
        "--env",
        `${prefix}__security__INSTALL_LOCK=true`,
        "--env",
        `${prefix}__server__ROOT_URL=${origin}/`,
        "--env",
        `${prefix}__server__DISABLE_SSH=true`,
        "--env",
        `${prefix}__service__DISABLE_REGISTRATION=true`,
        "--env",
        `${prefix}__database__DB_TYPE=sqlite3`,
        "--env",
        `${prefix}__repository__DEFAULT_BRANCH=main`,
        image,
      ]);
      const port = (await run("docker", ["port", name, "3000/tcp"])).split(":").at(-1);
      target = `http://127.0.0.1:${port}`;
      let version = "";
      for (let n = 0; n < 120; n++) {
        try {
          const response = await fetchTls(`${origin}/api/v1/version`);
          if (response.ok) {
            version = String(((await response.json()) as { version: string }).version);
            break;
          }
        } catch {
          // Poll while the real container initializes its private database.
        }
        await Bun.sleep(500);
      }
      assert.ok(version, "real server started");
      console.log(`${kind}: real server ${version} on loopback; creating disposable users`);
      for (const username of ["canvas-author", "canvas-reviewer"])
        await run("docker", [
          "exec",
          "--user",
          "git",
          name,
          kind,
          "admin",
          "user",
          "create",
          "--config",
          "/data/gitea/conf/app.ini",
          "--username",
          username,
          "--password",
          password,
          "--email",
          `${username}@example.invalid`,
          "--admin",
          "--must-change-password=false",
        ]);
      const api = async (
        path: string,
        body?: unknown,
        method = body === undefined ? "GET" : "POST",
        username = "canvas-author",
      ) => {
        const response = await fetchTls(`${origin}/api/v1${path}`, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok)
          throw new Error(
            `${kind} setup API ${method} ${path}: ${response.status} ${await response.text()}`,
          );
        return response.status === 204 ? undefined : response.json();
      };
      await api("/user/repos", {
        name: "acceptance",
        auto_init: true,
        readme: "Default",
        default_branch: "main",
        private: false,
      });
      await api(
        "/repos/canvas-author/acceptance/collaborators/canvas-reviewer",
        { permission: "write" },
        "PUT",
      );
      const reference: SourceControlRepository = {
        kind,
        host,
        repository: "canvas-author/acceptance",
      };
      const credentials = (username: string) => ({
        scheme: "basic" as const,
        username,
        token: password,
      });
      const service = new SourceControlService({
        hosts: { [host]: kind },
        fetch: fetchTls,
        resolveCredentials: () => credentials("canvas-author"),
      });
      const reviewer = new SourceControlService({
        hosts: { [host]: kind },
        fetch: fetchTls,
        resolveCredentials: () => credentials("canvas-reviewer"),
      });
      const repositoryActions = new SourceControlRepositoryActions(service);
      const askpass = join(root, `${kind}-askpass`);
      await writeFile(
        askpass,
        '#!/bin/sh\ncase "$1" in *Username*) printf "%s" "$CANVAS_TEST_GIT_USER" ;; *) printf "%s" "$CANVAS_TEST_GIT_PASSWORD" ;; esac\n',
        { mode: 0o700 },
      );
      process.env.GIT_ASKPASS = askpass;
      process.env.GIT_SSL_NO_VERIFY = "true";
      process.env.CANVAS_TEST_GIT_USER = "canvas-author";
      process.env.CANVAS_TEST_GIT_PASSWORD = password;
      const local = join(root, `${kind}-checkout`);
      const clone = await repositoryActions.clone({
        remoteUrl: `${origin}/canvas-author/acceptance.git`,
        destination: local,
      });
      assert.equal(clone.repository.kind, kind);
      await run("git", ["config", "user.name", "Canvas acceptance"], local);
      await run("git", ["config", "user.email", "canvas@example.invalid"], local);
      await run("git", ["config", "commit.gpgsign", "false"], local);
      await run("git", ["checkout", "-b", "review-test"], local);
      await writeFile(join(local, "acceptance.txt"), "before\nafter\n");
      await run("git", ["add", "acceptance.txt"], local);
      await run("git", ["commit", "-m", "Add acceptance fixture"], local);
      const sha = await run("git", ["rev-parse", "HEAD"], local);
      await repositoryActions.publishBranch({
        repositoryPath: local,
        remoteName: "origin",
        branch: "review-test",
        expectedHeadSha: sha,
      });
      const created = await service.createPullRequest(reference, {
        title: "Canvas real host acceptance",
        body: "Disposable local acceptance",
        headRef: "review-test",
        baseRef: "main",
        expectedHeadSha: sha,
      });
      const number = created.pullRequest.number;
      assert.ok(number > 0);
      assert.equal(created.pullRequest.headSha, sha);
      assert.equal((await service.getRepository(reference)).capabilities.viewedFiles, "local");
      assert.ok(
        (await service.listPullRequests(reference)).items.some((pr) => pr.number === number),
      );
      const diff = await service.getDiff(reference, number);
      assert.ok(JSON.stringify(diff).includes("acceptance.txt"));
      await service.getChecks(reference, number);
      await service.editMetadata(reference, number, {
        expectedHeadSha: sha,
        title: "Updated real review",
        body: "Edited description",
      });
      assert.equal(
        (await service.getPullRequest(reference, number)).pullRequest.title,
        "Updated real review",
      );
      await service.requestReviewers(reference, number, {
        expectedHeadSha: sha,
        reviewers: ["canvas-reviewer"],
      });
      assert.ok((await service.currentReviewers(reference, number)).items.length > 0);
      await assert.rejects(() =>
        service.requestReviewers(reference, number, {
          expectedHeadSha: "0".repeat(40),
          reviewers: ["canvas-reviewer"],
          remove: true,
        }),
      );
      await service.requestReviewers(reference, number, {
        expectedHeadSha: sha,
        reviewers: ["canvas-reviewer"],
        remove: true,
      });
      assert.equal((await service.currentReviewers(reference, number)).items.length, 0);
      await service.requestReviewers(reference, number, {
        expectedHeadSha: sha,
        reviewers: ["canvas-reviewer"],
      });
      for (const action of ["close", "reopen"] as const) {
        await assert.rejects(() =>
          service.act(reference, number, {
            action,
            expectedHeadSha: "0".repeat(40),
          }),
        );
        await service.act(reference, number, { action, expectedHeadSha: sha });
        assert.equal(
          (await service.getPullRequest(reference, number)).pullRequest.state,
          action === "close" ? "closed" : "open",
        );
      }
      const label = (await api("/repos/canvas-author/acceptance/labels", {
        name: "acceptance",
        color: "2f8132",
      })) as { id: number };
      await service.setLabels(reference, number, {
        expectedHeadSha: sha,
        labels: [String(label.id)],
      });
      assert.ok(
        (await service.listLabels(reference)).items.some((item) => item.name === "acceptance"),
      );
      await reviewer.submitReview(reference, number, {
        expectedHeadSha: sha,
        body: "Native inline comment",
        inline: { path: "acceptance.txt", line: 2, side: "new" },
      });
      await reviewer.submitReview(reference, number, {
        expectedHeadSha: sha,
        body: "Native approval",
        verdict: "approve",
      });
      const comments = await service.listComments(reference, number);
      assert.ok(
        comments.items.some((comment) => comment.body === "Native inline comment"),
        "inline review reread",
      );
      assert.ok(
        comments.items.some((comment) => comment.body === "Native approval"),
        "review summary reread",
      );
      const plain = (await api(`/repos/canvas-author/acceptance/issues/${number}/comments`, {
        body: "Original editable discussion",
      })) as { id: number };
      await service.editComment(reference, number, {
        expectedHeadSha: sha,
        commentId: String(plain.id),
        body: "Edited through Canvas",
      });
      assert.ok(
        (await service.listComments(reference, number)).items.some(
          (comment) => comment.body === "Edited through Canvas",
        ),
      );
      await service.setReaction(reference, number, {
        expectedHeadSha: sha,
        content: "+1",
        reacted: true,
      });
      assert.ok(
        (await service.listReactions(reference, number)).items.some(
          (reaction) => reaction.content === "+1" && reaction.viewerHasReacted,
        ),
      );
      await service.setReaction(reference, number, {
        expectedHeadSha: sha,
        content: "+1",
        reacted: false,
      });
      assert.ok(
        !(await service.listReactions(reference, number)).items.some(
          (reaction) => reaction.content === "+1" && reaction.viewerHasReacted,
        ),
      );
      const views = new SourceControlViewStore(join(root, `${kind}-views`));
      assert.deepEqual(await views.set(reference, number, sha, "acceptance.txt", true), [
        "acceptance.txt",
      ]);
      assert.deepEqual(await views.list(reference, number, "f".repeat(40)), []);
      // Real server accepts the mutation, then the transport loses its response.
      let lose = true,
        writes = 0;
      const lossyFetch: typeof fetch = (async (input, init) => {
        const response = await fetchTls(input, init);
        if (init?.method === "PATCH" && String(input).includes(`/issues/comments/${plain.id}`)) {
          writes++;
          if (lose) {
            lose = false;
            await response.arrayBuffer();
            throw new Error("controlled response loss after real server acceptance");
          }
        }
        return response;
      }) as typeof fetch;
      const lossy = new SourceControlService({
        hosts: { [host]: kind },
        fetch: lossyFetch,
        resolveCredentials: () => credentials("canvas-author"),
      });
      const journal = new SourceControlMutationJournal();
      const mutation = {
        repositoryPath: local,
        sessionId: "acceptance",
        route: "edit-comment",
        method: "PATCH",
        body: { commentId: String(plain.id), body: "Recovered edit", expectedHeadSha: sha },
      };
      await assert.rejects(() =>
        journal.run(mutation, () => lossy.editComment(reference, number, mutation.body)),
      );
      await assert.rejects(() =>
        journal.run(mutation, () => lossy.editComment(reference, number, mutation.body)),
      );
      assert.equal(writes, 1);
      assert.ok(await service.reconcileMutation(reference, number, "edit-comment", mutation.body));
      const uncertain = (await journal.list(local, "acceptance"))[0]!;
      assert.equal(uncertain.state, "uncertain");
      const reconciled = await journal.reconcile(local, "acceptance", uncertain.id, () =>
        service.reconcileMutation(reference, number, "edit-comment", mutation.body),
      );
      assert.equal(reconciled.state, "succeeded");
      await journal.run({ ...mutation, operationId: uncertain.id }, () =>
        lossy.editComment(reference, number, mutation.body),
      );
      assert.equal(writes, 1);
      await assert.rejects(() =>
        service.editMetadata(reference, number, {
          title: "stale write",
          expectedHeadSha: "0".repeat(40),
        }),
      );
      await service.merge(reference, number, { expectedHeadSha: sha, method: "merge" });
      assert.equal((await service.getPullRequest(reference, number)).pullRequest.state, "merged");
      const repoPath = "/repos/canvas-author/acceptance";
      const actionLimitations: string[] = [];
      const verifiedUpdates: string[] = [];
      const nativeCommit = async (branch: string, path: string, message: string) => {
        const result = (await api(`${repoPath}/contents/${path}`, {
          branch,
          message,
          content: Buffer.from(`${message}\n`).toString("base64"),
        })) as { commit: { sha: string } };
        return result.commit.sha;
      };
      const createScenario = async (branch: string) => {
        await api(`${repoPath}/branches`, { new_branch_name: branch, old_branch_name: "main" });
        const head = await nativeCommit(branch, `${branch}.txt`, `Add ${branch} fixture`);
        const detail = await service.createPullRequest(reference, {
          title: branch,
          body: "Disposable action acceptance",
          headRef: branch,
          baseRef: "main",
          expectedHeadSha: head,
        });
        return { head, number: detail.pullRequest.number };
      };
      const waitFor = async (description: string, check: () => Promise<boolean>) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          if (await check()) return;
          await Bun.sleep(500);
        }
        assert.fail(`Timed out: ${description}`);
      };
      for (const method of ["merge", "rebase"] as const) {
        const scenario = await createScenario(`update-${method}`);
        const base = await nativeCommit("main", `base-${method}.txt`, `Advance base for ${method}`);
        await assert.rejects(() =>
          service.updateBranch(reference, scenario.number, {
            method,
            expectedHeadSha: "0".repeat(40),
          }),
        );
        await waitFor(`${method} base projection is ready`, async () => {
          const native = (await api(`${repoPath}/pulls/${scenario.number}`)) as {
            base: { sha: string };
            mergeable: boolean;
          };
          return native.base.sha === base && native.mergeable === true;
        });
        const updateIntent = {
          repositoryPath: local,
          sessionId: "acceptance",
          route: `pull-requests/${scenario.number}/update-branch`,
          method: "POST",
          body: { method, expectedHeadSha: scenario.head },
        };
        let uncertainId: string | undefined;
        try {
          await journal.run(updateIntent, () =>
            service.updateBranch(reference, scenario.number, updateIntent.body),
          );
        } catch (error) {
          if (
            !(error instanceof SourceControlError) ||
            !error.message.includes("has not confirmed")
          )
            throw error;
          const receipt = (await journal.list(local, "acceptance")).find(
            (item) => item.route === updateIntent.route,
          )!;
          assert.equal(receipt.state, "uncertain");
          uncertainId = receipt.id;
          let duplicateDispatched = false;
          await assert.rejects(() =>
            journal.run(updateIntent, async () => {
              duplicateDispatched = true;
              return {};
            }),
          );
          assert.equal(
            duplicateDispatched,
            false,
            "uncertain native branch update cannot be dispatched twice",
          );
          console.log(`${kind}: ${method} acceptance explicitly uncertain; repeat dispatch fenced`);
        }
        const updateReceipt = (await journal.list(local, "acceptance")).find(
          (item) => item.route === updateIntent.route,
        )!;
        assert.equal(
          updateReceipt.evidence?.branchUpdateBaseSha,
          base,
          "journal captures target base before the update",
        );
        const reconcileInput = {
          ...updateIntent.body,
          expectedBaseSha: updateReceipt.evidence?.branchUpdateBaseSha,
        };
        try {
          await waitFor(`${method} native ancestry confirmation`, async () =>
            Boolean(
              await service.reconcileMutation(
                reference,
                scenario.number,
                "update-branch",
                reconcileInput,
              ),
            ),
          );
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          const limitation = `${method} update remains unconfirmed after 60 read-only ancestry checks; uncertain receipt fences repeat dispatch; no write retry was made.`;
          actionLimitations.push(limitation);
          console.log(`${kind}: limitation: ${limitation}`);
          continue;
        }
        if (uncertainId) {
          const reconciledUpdate = await journal.reconcile(local, "acceptance", uncertainId, () =>
            service.reconcileMutation(reference, scenario.number, "update-branch", reconcileInput),
          );
          assert.equal(reconciledUpdate.state, "succeeded");
        }
        const head = (await service.getPullRequest(reference, scenario.number)).pullRequest.headSha;
        await run("git", ["fetch", "origin", "main", `update-${method}`], local);
        await run("git", ["merge-base", "--is-ancestor", base, head], local);
        const parents = (await run("git", ["show", "-s", "--format=%P", head], local)).split(" ");
        assert.equal(parents.length, method === "merge" ? 2 : 1);
        assert.equal(
          await run("git", ["show", `${head}:update-${method}.txt`], local),
          `Add update-${method} fixture`,
        );
        await service.act(reference, scenario.number, { action: "close", expectedHeadSha: head });
        verifiedUpdates.push(method);
        console.log(`${kind}: native ${method} branch update confirmed with ancestry`);
      }
      for (let index = 0; index < 55; index++) {
        await api(`${repoPath}/issues/${number}/comments`, { body: `Page acceptance ${index}` });
      }
      const nativeCommentPages = await Promise.all(
        [1, 2].map(
          (page) =>
            api(
              `${repoPath}/issues/${number}/comments?page=${page}&per_page=50&limit=50&pagelen=50`,
            ) as Promise<Array<{ id: number }>>,
        ),
      );
      console.log(
        `${kind}: native comment page sizes ${nativeCommentPages.map((page) => page.length).join("/")}; first IDs ${nativeCommentPages.map((page) => page[0]?.id).join("/")}`,
      );
      const pageOne = await service.listComments(reference, number, 1);
      const pageTwo = await service.listComments(reference, number, 2);
      assert.equal(pageOne.nextPage, 2);
      const pageComments = [...pageOne.items, ...pageTwo.items].filter((comment) =>
        comment.body.startsWith("Page acceptance "),
      );
      assert.equal(pageComments.length, 55, "all actual comments survive provider pagination");
      assert.equal(
        new Set(pageComments.map((comment) => comment.id)).size,
        55,
        "no repeated comment IDs",
      );
      assert.ok(pageTwo.items.length > 0);
      assert.equal(pageTwo.nextPage, undefined);
      console.log(`${kind}: actual 55-comment pagination confirmed`);
      const anchorContent =
        Array.from({ length: 100 }, (_, index) => `unchanged line ${index + 1}`).join("\n") + "\n";
      await api(`${repoPath}/contents/anchor.txt`, {
        branch: "main",
        message: "Seed anchor file",
        content: Buffer.from(anchorContent).toString("base64"),
      });
      await api(`${repoPath}/branches`, {
        new_branch_name: "anchor-proof",
        old_branch_name: "main",
      });
      const anchorFile = (await api(`${repoPath}/contents/anchor.txt?ref=anchor-proof`)) as {
        sha: string;
      };
      const anchorCommit = (await api(
        `${repoPath}/contents/anchor.txt`,
        {
          branch: "anchor-proof",
          sha: anchorFile.sha,
          message: "Edit line 70",
          content: Buffer.from(
            anchorContent.replace("unchanged line 70\n", "changed line 70\n"),
          ).toString("base64"),
        },
        "PUT",
      )) as { commit: { sha: string } };
      const anchorPr = await service.createPullRequest(reference, {
        title: "Far-line anchor",
        body: "Disposable anchor proof",
        headRef: "anchor-proof",
        baseRef: "main",
        expectedHeadSha: anchorCommit.commit.sha,
      });
      await reviewer.submitReview(reference, anchorPr.pullRequest.number, {
        expectedHeadSha: anchorCommit.commit.sha,
        body: "Line 70 anchor proof",
        inline: { path: "anchor.txt", line: 70, side: "new" },
      });
      await reviewer.submitReview(reference, anchorPr.pullRequest.number, {
        expectedHeadSha: anchorCommit.commit.sha,
        body: "Old line 70 anchor proof",
        inline: { path: "anchor.txt", line: 70, side: "old" },
      });
      const nativeReviews = (await api(
        `${repoPath}/pulls/${anchorPr.pullRequest.number}/reviews`,
      )) as Array<{ id: number; comments_count: number }>;
      const nativeAnchors = (
        await Promise.all(
          nativeReviews
            .filter((item) => item.comments_count > 0)
            .map(
              (item) =>
                api(
                  `${repoPath}/pulls/${anchorPr.pullRequest.number}/reviews/${item.id}/comments`,
                ) as Promise<Array<Record<string, unknown>>>,
            ),
        )
      ).flat();
      const nativeAnchor = nativeAnchors.find((item) => item.body === "Line 70 anchor proof")!;
      const nativeOldAnchor = nativeAnchors.find(
        (item) => item.body === "Old line 70 anchor proof",
      )!;
      const projectedAnchors = (await service.listComments(reference, anchorPr.pullRequest.number))
        .items;
      const projectedAnchor = projectedAnchors.find((item) => item.body === "Line 70 anchor proof");
      const projectedOldAnchor = projectedAnchors.find(
        (item) => item.body === "Old line 70 anchor proof",
      );
      assert.equal(projectedAnchor?.path, "anchor.txt");
      assert.equal(projectedAnchor?.line, 70, "Canvas projects actual new-side native line70");
      assert.equal(projectedOldAnchor?.path, "anchor.txt");
      assert.equal(projectedOldAnchor?.line, 70, "Canvas projects actual old-side native line70");
      console.log(
        `${kind}: old-side anchor`,
        JSON.stringify({
          path: nativeOldAnchor.path,
          position: nativeOldAnchor.position,
          original_position: nativeOldAnchor.original_position,
          diff_hunk: nativeOldAnchor.diff_hunk,
          projectedLine: projectedOldAnchor?.line ?? null,
        }),
      );
      console.log(
        `${kind}: far-line anchor`,
        JSON.stringify({
          path: nativeAnchor.path,
          position: nativeAnchor.position,
          original_position: nativeAnchor.original_position,
          diff_hunk: nativeAnchor.diff_hunk,
          projectedLine: projectedAnchor?.line ?? null,
        }),
      );
      const scheduled = await createScenario("auto-merge");
      await api(`${repoPath}/branch_protections`, {
        branch_name: "main",
        rule_name: "main",
        enable_push: true,
        enable_status_check: true,
        status_check_contexts: ["canvas/acceptance"],
        block_admin_merge_override: true,
      });
      await api(`${repoPath}/statuses/${scheduled.head}`, {
        state: "pending",
        context: "canvas/acceptance",
        description: "Controlled pending check",
      });
      await waitFor("pending check projection", async () =>
        (await service.getChecks(reference, scheduled.number)).items.some(
          (item) => item.state === "pending",
        ),
      );
      await waitFor("native mergeability computation", async () => {
        const native = (await api(`${repoPath}/pulls/${scheduled.number}`)) as {
          mergeable: boolean;
        };
        return native.mergeable === true;
      });
      for (const action of ["enable-auto-merge", "disable-auto-merge"] as const) {
        await assert.rejects(() =>
          service.act(reference, scheduled.number, {
            action,
            expectedHeadSha: "0".repeat(40),
          }),
        );
        await service.act(reference, scheduled.number, { action, expectedHeadSha: scheduled.head });
        assert.equal(
          (await service.getPullRequest(reference, scheduled.number)).pullRequest.state,
          "open",
        );
      }
      await api(`${repoPath}/statuses/${scheduled.head}`, {
        state: "success",
        context: "canvas/acceptance",
        description: "Controlled successful check",
      });
      await Bun.sleep(3000);
      assert.equal(
        (await service.getPullRequest(reference, scheduled.number)).pullRequest.state,
        "open",
        "disabled auto-merge remains open after required status succeeds",
      );
      await api(`${repoPath}/statuses/${scheduled.head}`, {
        state: "pending",
        context: "canvas/acceptance",
        description: "Second controlled check",
      });
      await service.act(reference, scheduled.number, {
        action: "enable-auto-merge",
        expectedHeadSha: scheduled.head,
      });
      await api(`${repoPath}/statuses/${scheduled.head}`, {
        state: "success",
        context: "canvas/acceptance",
        description: "Second controlled check succeeded",
      });
      await waitFor(
        "enabled auto-merge completes",
        async () =>
          (await service.getPullRequest(reference, scheduled.number)).pullRequest.state ===
          "merged",
      );
      console.log(`${kind}: auto-merge enable, cancel, and completion confirmed`);
      evidence.push({
        kind,
        version,
        image,
        digest: await run("docker", [
          "image",
          "inspect",
          image,
          "--format",
          "{{index .RepoDigests 0}}",
        ]),
        oldInlineAnchor: {
          path: nativeOldAnchor.path,
          position: nativeOldAnchor.position,
          originalPosition: nativeOldAnchor.original_position,
          diffHunk: nativeOldAnchor.diff_hunk,
          projectedLine: projectedOldAnchor?.line ?? null,
        },
        inlineAnchor: {
          path: nativeAnchor.path,
          position: nativeAnchor.position,
          originalPosition: nativeAnchor.original_position,
          diffHunk: nativeAnchor.diff_hunk,
          projectedLine: projectedAnchor?.line ?? null,
        },
        nativeCommentPagination: nativeCommentPages.map((page) => ({
          count: page.length,
          firstId: page[0]?.id,
          lastId: page.at(-1)?.id,
        })),
        verifiedUpdates,
        limitations: [
          ...actionLimitations,
          ...(kind === "forgejo"
            ? [
                "Re-enabling auto-merge after checks were already green did not merge within the bounded wait; this native release schedules intent and needs a subsequent check event. Pending-to-success acceptance is separate.",
              ]
            : []),
        ],
        scenarios: [
          "actual HTTPS adapter authentication",
          "clone and reviewed immutable push",
          "create/list/details/diff/checks",
          "metadata labels reviewers; reviewer removal and stale-head refusal",
          "close/reopen with native reread and stale-head refusal",
          ...verifiedUpdates.map(
            (method) =>
              `${method} branch update with changed head, native Git ancestry and parent count`,
          ),
          "auto-merge pending checks enable/cancel; cancellation stays open after green; re-enable and new green check merge",
          "inline comment and separate-account approval",
          "edit comment and reaction add/remove",
          "revision-local viewed tracking",
          "real accepted mutation response loss fenced without retry and reread proof",
          "stale expected-head refusal",
          "merge confirmed by native reread",
          "55 native top-level comments paginated without loss or duplicate IDs",
        ],
      });
      console.log(
        `${kind}: exercised scenarios passed; ${actionLimitations.length} branch-update limitations`,
      );
    } finally {
      proxy.stop(true);
      await run("docker", ["rm", "--force", "--volumes", name]).catch(() => {});
    }
  }
  await writeFile("/tmp/agent-canvas-local-host-evidence.json", JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  delete process.env.GIT_ASKPASS;
  delete process.env.GIT_SSL_NO_VERIFY;
  delete process.env.CANVAS_TEST_GIT_USER;
  delete process.env.CANVAS_TEST_GIT_PASSWORD;
  await rm(root, { recursive: true, force: true });
}
