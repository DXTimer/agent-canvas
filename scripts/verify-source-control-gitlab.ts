/** Actual official GitLab CE acceptance; loopback-only Docker and disposable accounts/repository. */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import {
  SourceControlError,
  SourceControlService,
} from "../packages/daemon/src/source-control/service";
import { SourceControlRepositoryActions } from "../packages/daemon/src/source-control/repository-actions";
import { SourceControlMutationJournal } from "../packages/daemon/src/source-control/mutation-journal";
import type { SourceControlRepository } from "../packages/shared/src/source-control";
const execute = promisify(execFile);
const lostResponseOnly = process.env.AGENT_CANVAS_GITLAB_SLICE === "rebase-merge-lost-response";
const root = await mkdtemp(join(tmpdir(), "canvas-real-gitlab-"));
const name = `canvas-accept-gitlab-${randomUUID().slice(0, 8)}`;
const image =
  "gitlab/gitlab-ce@sha256:32d48d34af09070e4fe8479683d6280c5fd6711890e633ac94fada4035e3b756";
const run = async (command: string, args: string[], cwd = root) =>
  (
    await execute(command, args, {
      cwd,
      env: process.env,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout.trim();
let proxy: ReturnType<typeof Bun.serve> | undefined;
let target = "";
const evidence: {
  version?: string;
  image: string;
  container: string;
  scenarios: string[];
  error?: string;
  nativeFailures?: unknown[];
  lostMergeResponse?: Record<string, unknown>;
  limitations: string[];
  inlineAnchors?: unknown[];
  renamedAnchors?: unknown[];
  mergeVariants?: Array<Record<string, unknown>>;
  rebase?: {
    before: string;
    after: string;
    target: string;
    nativeWrites: number;
    initialState: string;
    finalState: string;
  };
} = { image, container: name, scenarios: [], limitations: [] };
try {
  await run("docker", ["image", "inspect", image]);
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
  proxy = Bun.serve({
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
        const response = await fetch(`${target}${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
          redirect: "manual",
        });
        // Bun fetch returns decoded bytes; do not advertise upstream compression
        // or its compressed byte count on the new loopback response.
        const headers = new Headers(response.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch {
        return new Response("Starting", { status: 503 });
      }
    },
  });
  const host = `127.0.0.1:${proxy.port}`,
    origin = `https://${host}`;
  let nativeRebaseWrites = 0,
    nativeMergeWrites = 0,
    dropAcceptedMergeResponse = false,
    droppedMergeResponses = 0;
  const fetchTls: typeof fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    if (init?.method === "PUT" && new URL(String(input)).pathname.endsWith("/rebase"))
      nativeRebaseWrites++;
    if (init?.method === "PUT" && new URL(String(input)).pathname.endsWith("/merge"))
      nativeMergeWrites++;
    const response = await fetch(input, { ...init, tls: { rejectUnauthorized: false } });
    if (
      dropAcceptedMergeResponse &&
      init?.method === "PUT" &&
      new URL(String(input)).pathname.endsWith("/merge") &&
      response.ok
    ) {
      await response.arrayBuffer();
      dropAcceptedMergeResponse = false;
      droppedMergeResponses++;
      throw new Error("Controlled loss of accepted native merge response");
    }
    if (!response.ok && response.status !== 503)
      (evidence.nativeFailures ??= []).push({
        method: init?.method ?? "GET",
        path: new URL(String(input)).pathname,
        status: response.status,
        body: (await response.clone().text()).slice(0, 2000),
      });
    return response;
  }) as typeof fetch;
  const config = `external_url '${origin}'; nginx['listen_port']=80; nginx['listen_https']=false; letsencrypt['enable']=false; prometheus_monitoring['enable']=false; puma['worker_processes']=2; sidekiq['concurrency']=5; gitlab_rails['gitlab_default_projects_features_container_registry']=false;`;
  await run("docker", [
    "run",
    "--detach",
    "--platform",
    "linux/arm64",
    "--name",
    name,
    "--memory",
    "6g",
    "--cpus",
    "4",
    "--shm-size",
    "256m",
    "--publish",
    "127.0.0.1::80",
    "--env",
    `GITLAB_OMNIBUS_CONFIG=${config}`,
    image,
  ]);
  target = `http://127.0.0.1:${(await run("docker", ["port", name, "80/tcp"])).split(":").at(-1)}`;
  console.log(
    `gitlab: starting official arm64 image with 6 GiB / 4 CPUs at loopback; container ${name}`,
  );
  const started = Date.now();
  let ready = false;
  while (Date.now() - started < 480000) {
    try {
      ready = (
        await run("docker", [
          "exec",
          name,
          "curl",
          "--fail",
          "--silent",
          "--max-time",
          "4",
          "http://127.0.0.1/-/readiness",
        ])
      ).includes("ok");
    } catch {
      /* Actual container startup. */
    }
    if (ready) break;
    if (Math.floor((Date.now() - started) / 5000) % 6 === 0)
      console.log(`gitlab: waiting for readiness (${Math.round((Date.now() - started) / 1000)}s)`);
    await Bun.sleep(5000);
  }
  if (!ready) {
    const state = await run("docker", ["inspect", name, "--format", "{{json .State}}"]);
    const logs = await run("docker", ["logs", "--tail", "45", name]).catch(
      () => "logs unavailable",
    );
    await writeFile("/tmp/agent-canvas-gitlab-startup.log", `${state}\n${logs}`);
    throw new Error(
      "Official GitLab did not become ready within 480 seconds; bounded startup metadata saved to /tmp/agent-canvas-gitlab-startup.log",
    );
  }
  console.log(`gitlab: native readiness passed in ${Math.round((Date.now() - started) / 1000)}s`);
  // The token stays in this process; no global CLI or credential configuration is modified.
  const rootToken = (
    await run("docker", [
      "exec",
      name,
      "gitlab-rails",
      "runner",
      `t=User.find_by_username('root').personal_access_tokens.create!(name:'canvas-disposable',scopes:['api'],expires_at:1.day.from_now); puts({canvas_token:t.token}.to_json)`,
    ])
  )
    .split("\n")
    .find((line) => line.startsWith('{"canvas_token"'));
  assert.ok(rootToken, "created disposable root bootstrap token");
  const bootstrapToken = JSON.parse(rootToken).canvas_token as string;
  const api = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    token = bootstrapToken,
  ): Promise<Record<string, unknown>> => {
    const response = await fetchTls(`${origin}/api/v4${path}`, {
      signal: AbortSignal.timeout(30000),
      method,
      headers: { "PRIVATE-TOKEN": token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(
        `GitLab setup ${method} ${path}: ${response.status} ${(await response.text()).slice(0, 800)}`,
      );
    return response.status === 204 ? {} : response.json();
  };
  evidence.version = String((await api("/version")).version);
  const waitFor = async (label: string, check: () => Promise<boolean>, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(500);
    }
    assert.fail(`Timed out: ${label}`);
  };
  const password = randomBytes(48).toString("base64url");
  const users: Record<string, { id: number; token: string }> = {};
  for (const username of ["canvas-author", "canvas-reviewer"]) {
    const user = await api("/users", {
      username,
      name: username,
      email: `${username}@example.invalid`,
      password,
      skip_confirmation: true,
    });
    const access = await api(`/users/${user.id}/personal_access_tokens`, {
      name: "canvas-disposable",
      scopes: ["api", "write_repository"],
      expires_at: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    });
    users[username] = { id: Number(user.id), token: String(access.token) };
  }
  const author = users["canvas-author"]!,
    reviewAccount = users["canvas-reviewer"]!;
  const project = await api(
    "/projects",
    {
      name: "acceptance",
      initialize_with_readme: true,
      default_branch: "main",
      visibility: "private",
    },
    "POST",
    author.token,
  );
  await api(
    `/projects/${project.id}/members`,
    { user_id: reviewAccount.id, access_level: 40 },
    "POST",
    author.token,
  );
  const reference: SourceControlRepository = {
    kind: "gitlab",
    host,
    repository: "canvas-author/acceptance",
  };
  const service = new SourceControlService({
    hosts: { [host]: "gitlab" },
    fetch: fetchTls,
    resolveCredentials: () => ({ token: author.token }),
  });
  const reviewer = new SourceControlService({
    hosts: { [host]: "gitlab" },
    fetch: fetchTls,
    resolveCredentials: () => ({ token: reviewAccount.token }),
  });
  if (lostResponseOnly) {
    await api(`/projects/${project.id}`, { merge_method: "ff" }, "PUT");
    const commitTo = (branch: string, actions: unknown[], startBranch?: string) =>
      api(
        `/projects/${project.id}/repository/commits`,
        {
          branch,
          ...(startBranch ? { start_branch: startBranch } : {}),
          commit_message: "Controlled lost-response fixture",
          actions,
        },
        "POST",
        author.token,
      );
    await commitTo(
      "lost-response-proof",
      [{ action: "create", file_path: "lost-response.txt", content: "first\n" }],
      "main",
    );
    const originalHead = String(
      (
        await commitTo("lost-response-proof", [
          { action: "update", file_path: "lost-response.txt", content: "first\nsecond\n" },
        ])
      ).id,
    );
    const baseSha = String(
      (
        await commitTo("main", [
          { action: "create", file_path: "advanced-base.txt", content: "advanced target\n" },
        ])
      ).id,
    );
    const pr = (
      await service.createPullRequest(reference, {
        title: "Canvas lost merge response",
        body: "Disposable native acceptance",
        headRef: "lost-response-proof",
        baseRef: "main",
        expectedHeadSha: originalHead,
      })
    ).pullRequest;
    await waitFor("native stale-branch diff is ready", async () => {
      const value = await api(`/projects/${project.id}/merge_requests/${pr.number}`);
      return (
        (value.diff_refs as { head_sha?: string } | undefined)?.head_sha === originalHead &&
        !["checking", "unchecked", "preparing"].includes(String(value.detailed_merge_status))
      );
    });
    const journalDirectory = join(root, "lost-response-journal");
    await run("git", ["init", journalDirectory]);
    const journal = new SourceControlMutationJournal();
    const operationId = randomUUID();
    const intent = {
      repositoryPath: journalDirectory,
      sessionId: "gitlab-lost-response",
      route: `pull-requests/${pr.number}/merge`,
      method: "POST",
      operationId,
      body: { method: "rebase" as const, expectedHeadSha: originalHead },
    };
    dropAcceptedMergeResponse = true;
    await assert.rejects(() =>
      journal.run(intent, () => service.merge(reference, pr.number, intent.body)),
    );
    assert.equal(
      droppedMergeResponses,
      1,
      "fault occurs only after an accepted native merge response",
    );
    const receipt = (await journal.list(journalDirectory, intent.sessionId))[0]!;
    assert.equal(receipt.state, "uncertain");
    assert.equal(receipt.evidence?.mergeRebaseBaseSha, baseSha);
    assert.match(receipt.evidence?.mergeRebaseHeadSha ?? "", /^[a-f0-9]{40}$/);
    assert.notEqual(receipt.evidence?.mergeRebaseHeadSha, originalHead);
    const reopened = new SourceControlMutationJournal();
    let duplicate = false;
    await assert.rejects(() =>
      reopened.run({ ...intent, operationId: randomUUID() }, async () => {
        duplicate = true;
        return {};
      }),
    );
    assert.equal(duplicate, false);
    const proof = (record: {
      evidence?: { mergeRebaseHeadSha?: string; mergeRebaseBaseSha?: string };
    }) =>
      service.reconcileMutation(reference, pr.number, "merge", {
        ...intent.body,
        expectedHeadSha: record.evidence?.mergeRebaseHeadSha,
        expectedBaseSha: record.evidence?.mergeRebaseBaseSha,
      });
    await waitFor("read-only native merged head and captured-base ancestry proof", async () =>
      Boolean(await proof(receipt)),
    );
    const reconciled = await reopened.reconcile(
      journalDirectory,
      intent.sessionId,
      operationId,
      proof,
    );
    assert.equal(reconciled.state, "succeeded");
    await reopened.run(intent, () => {
      throw new Error("reconciled operation must not dispatch again");
    });
    assert.equal(nativeRebaseWrites, 1);
    assert.equal(nativeMergeWrites, 1);
    const askpass = join(root, "askpass");
    await writeFile(
      askpass,
      '#!/bin/sh\ncase "$1" in *Username*) printf "%s" "$CANVAS_TEST_GIT_USER" ;; *) printf "%s" "$CANVAS_TEST_GIT_PASSWORD" ;; esac\n',
      { mode: 0o700 },
    );
    await writeFile(join(root, "gitconfig"), "");
    process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_ASKPASS = askpass;
    process.env.GIT_SSL_NO_VERIFY = "true";
    process.env.CANVAS_TEST_GIT_USER = "oauth2";
    process.env.CANVAS_TEST_GIT_PASSWORD = author.token;
    const local = join(root, "lost-response-checkout");
    await new SourceControlRepositoryActions(service).clone({
      remoteUrl: `${origin}/canvas-author/acceptance.git`,
      destination: local,
    });
    const mergedHead = receipt.evidence!.mergeRebaseHeadSha!;
    assert.equal(await run("git", ["rev-parse", "HEAD"], local), mergedHead);
    await run("git", ["merge-base", "--is-ancestor", baseSha, mergedHead], local);
    assert.equal(
      await run("git", ["rev-list", "--count", `${baseSha}..${mergedHead}`], local),
      "2",
    );
    assert.equal(
      await run("git", ["rev-list", "--merges", `${baseSha}..${mergedHead}`], local),
      "",
    );
    assert.equal(
      await run("git", ["show", `${mergedHead}:lost-response.txt`], local),
      "first\nsecond",
    );
    evidence.lostMergeResponse = {
      operationId,
      originalHead,
      baseSha,
      mergedHead,
      initialState: receipt.state,
      finalState: reconciled.state,
      nativeRebaseWrites,
      nativeMergeWrites,
      droppedMergeResponses,
    };
    evidence.scenarios.push(
      "one real rebase and one accepted merge PUT; accepted merge response discarded before Canvas receives it",
      "reopened durable journal refuses duplicate dispatch and reconciles by GET-only exact rebased-head/captured-base ancestry proof",
      "reconciled receipt replays without native writes; independent actual Git clone confirms merged head, target ancestor and two linear feature commits/content",
    );
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    // Seed immutable changes through the actual native API. Git clone/publish
    // through the disposable TLS proxy is a separate acceptance boundary.
    const commit = await api(
      `/projects/${project.id}/repository/commits`,
      {
        branch: "review-test",
        start_branch: "main",
        commit_message: "Add acceptance fixture",
        actions: [{ action: "create", file_path: "acceptance.txt", content: "before\nafter\n" }],
      },
      "POST",
      author.token,
    );
    const sha = String(commit.id);
    assert.match(sha, /^[a-f0-9]{40}$/);
    evidence.scenarios.push(
      "actual TLS adapter authentication; native API seeds disposable immutable branch",
    );
    const created = await service.createPullRequest(reference, {
      title: "Canvas native GitLab acceptance",
      body: "Disposable local review",
      headRef: "review-test",
      baseRef: "main",
      expectedHeadSha: sha,
    });
    const number = created.pullRequest.number;
    assert.ok(number > 0);
    assert.equal(created.pullRequest.headSha, sha);
    assert.ok((await service.listPullRequests(reference)).items.some((pr) => pr.number === number));
    for (let i = 0; i < 30; i++) {
      const pr = await api(`/projects/${project.id}/merge_requests/${number}`);
      if ((pr.diff_refs as { head_sha?: string } | undefined)?.head_sha === sha) break;
      await Bun.sleep(1000);
    }
    assert.ok((await service.getDiff(reference, number)).patch.includes("acceptance.txt"));
    await service.getChecks(reference, number);
    evidence.scenarios.push("create/list/detail/diff/checks");
    await service.editMetadata(reference, number, {
      expectedHeadSha: sha,
      title: "Updated GitLab review",
      body: "Edited by Canvas",
    });
    assert.equal(
      (await service.getPullRequest(reference, number)).pullRequest.title,
      "Updated GitLab review",
    );
    await service.requestReviewers(reference, number, {
      expectedHeadSha: sha,
      reviewers: [String(reviewAccount.id)],
    });
    assert.ok(
      (await service.currentReviewers(reference, number)).items.some(
        (item) => String(item.id) === String(reviewAccount.id),
      ),
    );
    assert.ok(
      (await service.listReviewerCandidates(reference)).items.some(
        (item) => item.id === String(reviewAccount.id),
      ),
      "native reviewer discovery",
    );
    await service.requestReviewers(reference, number, {
      expectedHeadSha: sha,
      reviewers: [String(reviewAccount.id)],
      remove: true,
    });
    assert.ok(
      !(await service.currentReviewers(reference, number)).items.some(
        (item) => item.id === String(reviewAccount.id),
      ),
      "reviewer removal reread",
    );
    await service.requestReviewers(reference, number, {
      expectedHeadSha: sha,
      reviewers: [String(reviewAccount.id)],
    });
    for (const action of ["draft", "ready"] as const) {
      await assert.rejects(() =>
        service.act(reference, number, { expectedHeadSha: "0".repeat(40), action }),
      );
      await service.act(reference, number, { expectedHeadSha: sha, action });
      assert.equal(
        (await service.getPullRequest(reference, number)).pullRequest.draft,
        action === "draft",
      );
    }
    assert.ok(
      (await service.listPullRequests(reference, { query: "Updated GitLab review" })).items.some(
        (item) => item.number === number,
      ),
    );
    assert.equal(
      (await service.listPullRequests(reference, { query: "canvas-no-matching-title-7c08" })).items
        .length,
      0,
    );
    evidence.scenarios.push(
      "draft/ready with stale-head refusal; reviewer candidates/removal; native PR search hit and miss",
    );
    await api(
      `/projects/${project.id}/labels`,
      { name: "acceptance", color: "#2f8132" },
      "POST",
      author.token,
    );
    await service.setLabels(reference, number, { expectedHeadSha: sha, labels: ["acceptance"] });
    assert.ok(
      (await service.listLabels(reference)).items.some((label) => label.name === "acceptance"),
    );
    await service.setLabels(reference, number, { expectedHeadSha: sha, labels: [] });
    assert.deepEqual(
      (await api(`/projects/${project.id}/merge_requests/${number}`)).labels,
      [],
      "native label removal reread",
    );
    evidence.scenarios.push("metadata reviewer and label mutations with native reread");
    await reviewer.submitReview(reference, number, {
      expectedHeadSha: sha,
      body: "Native GitLab inline note",
      inline: { path: "acceptance.txt", line: 2, side: "new" },
    });
    const inline = (await service.listComments(reference, number)).items.find(
      (comment) => comment.body === "Native GitLab inline note",
    );
    assert.ok(inline?.threadId);
    assert.ok(inline.replyParentId);
    await reviewer.reply(reference, number, {
      expectedHeadSha: sha,
      parentId: inline.replyParentId,
      body: "Native GitLab reply",
    });
    await service.setThreadResolution(reference, number, {
      expectedHeadSha: sha,
      threadId: inline.threadId,
      resolved: true,
    });
    assert.ok(
      (await service.listComments(reference, number)).items.some(
        (comment) => comment.threadId === inline.threadId && comment.resolved,
      ),
    );
    await service.submitReview(reference, number, { expectedHeadSha: sha, body: "Editable note" });
    const plain = (await service.listComments(reference, number)).items.find(
      (comment) => comment.body === "Editable note",
    );
    assert.ok(plain);
    await service.editComment(reference, number, {
      expectedHeadSha: sha,
      commentId: plain.id,
      body: "Edited note",
    });
    assert.ok(
      (await service.listComments(reference, number)).items.some(
        (comment) => comment.body === "Edited note",
      ),
    );
    for (const subjectId of [undefined, plain.id]) {
      await service.setReaction(reference, number, {
        expectedHeadSha: sha,
        subjectId,
        content: "+1",
        reacted: true,
      });
      assert.ok(
        (await service.listReactions(reference, number, subjectId)).items.some(
          (item) => item.content === "+1" && item.viewerHasReacted,
        ),
        "native own reaction added",
      );
      await service.setReaction(reference, number, {
        expectedHeadSha: sha,
        subjectId,
        content: "+1",
        reacted: false,
      });
      assert.ok(
        !(await service.listReactions(reference, number, subjectId)).items.some(
          (item) => item.content === "+1" && item.viewerHasReacted,
        ),
        "native own reaction removed",
      );
    }
    for (let index = 0; index < 55; index++)
      await service.submitReview(reference, number, {
        expectedHeadSha: sha,
        body: `GitLab page proof ${index}`,
      });
    const pagedComments: Array<{ id: string; body: string }> = [];
    let nextPage: number | undefined = 1;
    let pagesRead = 0;
    while (nextPage && pagesRead < 6) {
      const page = await service.listComments(reference, number, nextPage);
      pagedComments.push(...page.items);
      nextPage = page.nextPage;
      pagesRead++;
    }
    assert.equal(nextPage, undefined, "discussion pagination reaches end");
    assert.ok(pagesRead >= 2, "native discussion list exceeded one page");
    const seededComments = pagedComments.filter((item) =>
      item.body.startsWith("GitLab page proof "),
    );
    assert.equal(seededComments.length, 55, "all seeded discussions survive paging");
    assert.equal(
      new Set(seededComments.map((item) => item.id)).size,
      55,
      "discussion IDs are unique across pages",
    );
    evidence.scenarios.push(
      "MR and note reactions add/remove;55 actual top-level discussions across native pages without loss or duplicates",
    );
    console.log("gitlab: draft/reviewer/label/search/reaction/pagination scenarios passed");
    evidence.scenarios.push("inline discussion/reply/resolve and editable general note");
    try {
      await reviewer.submitReview(reference, number, {
        expectedHeadSha: sha,
        body: "",
        verdict: "approve",
      });
      evidence.scenarios.push("separate-account native approval");
    } catch (error) {
      evidence.limitations.push(
        `Native approval failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
    await assert.rejects(() =>
      service.editMetadata(reference, number, { expectedHeadSha: "0".repeat(40), title: "stale" }),
    );
    await service.act(reference, number, { expectedHeadSha: sha, action: "close" });
    assert.equal((await service.getPullRequest(reference, number)).pullRequest.state, "closed");
    await service.act(reference, number, { expectedHeadSha: sha, action: "reopen" });
    assert.equal((await service.getPullRequest(reference, number)).pullRequest.state, "open");
    for (let i = 0; i < 30; i++) {
      const pr = await api(`/projects/${project.id}/merge_requests/${number}`);
      if (pr.detailed_merge_status === "mergeable") break;
      await Bun.sleep(1000);
    }
    await service.merge(reference, number, { expectedHeadSha: sha, method: "merge" });
    assert.equal((await service.getPullRequest(reference, number)).pullRequest.state, "merged");
    evidence.scenarios.push("stale-head refusal; close/reopen and native confirmed merge");
    const nativeCommit = async (branch: string, actions: unknown[], startBranch?: string) =>
      api(
        `/projects/${project.id}/repository/commits`,
        {
          branch,
          ...(startBranch ? { start_branch: startBranch } : {}),
          commit_message: `Canvas ${branch} verification`,
          actions,
        },
        "POST",
        author.token,
      );
    evidence.mergeVariants = [];
    for (const method of ["squash", "rebase"] as const) {
      assert.ok(service.capabilities(reference).mergeMethods.includes(method));
      await api(
        `/projects/${project.id}`,
        { merge_method: method === "rebase" ? "ff" : "merge" },
        "PUT",
      );
      const branch = `merge-${method}-proof`;
      await nativeCommit(
        branch,
        [{ action: "create", file_path: `${branch}.txt`, content: "first\n" }],
        "main",
      );
      const feature = await nativeCommit(branch, [
        { action: "update", file_path: `${branch}.txt`, content: "first\nsecond\n" },
      ]);
      const target = await nativeCommit("main", [
        { action: "create", file_path: `${branch}-base.txt`, content: "target advanced\n" },
      ]);
      const featureSha = String(feature.id),
        targetSha = String(target.id);
      const mr = (
        await service.createPullRequest(reference, {
          title: `Canvas ${method} merge proof`,
          body: "Two feature commits and an advanced target",
          headRef: branch,
          baseRef: "main",
          expectedHeadSha: featureSha,
        })
      ).pullRequest;
      const native = () => api(`/projects/${project.id}/merge_requests/${mr.number}`);
      await waitFor(`${method} merge request native diff ready`, async () => {
        const value = await native();
        return (
          (value.diff_refs as { head_sha?: string } | undefined)?.head_sha === featureSha &&
          !["checking", "unchecked", "preparing"].includes(String(value.detailed_merge_status))
        );
      });
      try {
        await service.merge(reference, mr.number, { expectedHeadSha: featureSha, method });
      } catch (error) {
        const observed = await native();
        const head = String((observed.diff_refs as { head_sha?: string } | undefined)?.head_sha);
        (evidence.nativeFailures ??= []).push({
          scenario: `${method} merge`,
          native: observed,
          mergeBase: await api(
            `/projects/${project.id}/repository/merge_base?refs[]=${targetSha}&refs[]=${head}`,
          ),
        });
        evidence.limitations.push(
          `${method} merge failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exitCode = 1;
        console.log(
          `gitlab: ${method} merge failed; native diagnostics recorded, no mutation retry`,
        );
        continue;
      }
      await waitFor(
        `${method} native merged state`,
        async () => (await native()).state === "merged",
      );
      const merged = await native();
      const head = String((merged.diff_refs as { head_sha: string }).head_sha);
      const main = await api(`/projects/${project.id}/repository/branches/main`);
      const mainSha = String((main.commit as { id: string }).id);
      if (method === "squash") assert.match(String(merged.squash_commit_sha), /^[a-f0-9]{40}$/);
      else {
        assert.notEqual(head, featureSha, "rebase merge rewrites the stale feature head");
        assert.equal(mainSha, head, "fast-forward project merges to the rebased head");
      }
      evidence.mergeVariants.push({
        method,
        branch,
        originalHead: featureSha,
        head,
        target: targetSha,
        squashCommit: merged.squash_commit_sha,
        mergeCommit: merged.merge_commit_sha,
        main: mainSha,
      });
      evidence.scenarios.push(
        `actual ${method} merge variant, native merged state and resulting commit identity`,
      );
      console.log(`gitlab: actual ${method} merge variant passed`);
    }
    await api(`/projects/${project.id}`, { merge_method: "merge" }, "PUT");
    const renameContent =
      Array.from({ length: 100 }, (_, i) => `rename unchanged line ${i + 1}`).join("\n") + "\n";
    await nativeCommit("main", [
      { action: "create", file_path: "rename-before.txt", content: renameContent },
    ]);
    const renameCommit = await nativeCommit(
      "rename-anchor-proof",
      [
        {
          action: "move",
          previous_path: "rename-before.txt",
          file_path: "rename-after.txt",
          content: renameContent.replace("rename unchanged line 70\n", "rename changed line 70\n"),
        },
      ],
      "main",
    );
    const renameSha = String(renameCommit.id);
    const renameNumber = (
      await service.createPullRequest(reference, {
        title: "Canvas renamed anchors",
        body: "Renamed file with line70 modification",
        headRef: "rename-anchor-proof",
        baseRef: "main",
        expectedHeadSha: renameSha,
      })
    ).pullRequest.number;
    await waitFor("renamed diff projection ready", async () => {
      const value = await api(`/projects/${project.id}/merge_requests/${renameNumber}`);
      return (value.diff_refs as { head_sha?: string } | undefined)?.head_sha === renameSha;
    });
    const renamedDiffs = (await api(
      `/projects/${project.id}/merge_requests/${renameNumber}/diffs`,
    )) as unknown as Array<Record<string, unknown>>;
    assert.ok(
      renamedDiffs.some(
        (diff) =>
          diff.renamed_file &&
          diff.old_path === "rename-before.txt" &&
          diff.new_path === "rename-after.txt",
      ),
    );
    for (const side of ["new", "old"] as const)
      await reviewer.submitReview(reference, renameNumber, {
        expectedHeadSha: renameSha,
        body: `Canvas renamed ${side}-side line70`,
        inline: { path: "rename-after.txt", side, line: 70 },
      });
    const renamedProjection = (await service.listComments(reference, renameNumber)).items;
    const renamedDiscussions = (await api(
      `/projects/${project.id}/merge_requests/${renameNumber}/discussions?per_page=100`,
    )) as unknown as Array<{ notes: Array<{ body: string; position?: Record<string, unknown> }> }>;
    evidence.renamedAnchors = ["new", "old"].map((side) => {
      const body = `Canvas renamed ${side}-side line70`;
      const projected = renamedProjection.find((item) => item.body === body);
      const position = renamedDiscussions
        .flatMap((item) => item.notes)
        .find((item) => item.body === body)?.position;
      assert.equal(position?.old_path, "rename-before.txt");
      assert.equal(position?.new_path, "rename-after.txt");
      assert.equal(position?.[`${side}_line`], 70);
      assert.equal(projected?.path, "rename-after.txt");
      assert.equal(projected?.line, 70);
      return {
        side,
        nativePosition: position,
        projectedPath: projected?.path,
        projectedLine: projected?.line,
      };
    });
    evidence.scenarios.push(
      "native renamed-file old/new line70 anchors preserve both paths and Canvas absolute line projection",
    );
    console.log("gitlab: renamed old/new anchor proof passed");
    const anchorContent =
      Array.from({ length: 100 }, (_, index) => `unchanged line ${index + 1}`).join("\n") + "\n";
    await nativeCommit("main", [
      { action: "create", file_path: "anchor.txt", content: anchorContent },
    ]);
    const feature = await nativeCommit(
      "anchor-rebase-proof",
      [
        {
          action: "update",
          file_path: "anchor.txt",
          content: anchorContent.replace("unchanged line 70\n", "changed line 70\n"),
        },
      ],
      "main",
    );
    const featureSha = String(feature.id);
    const anchorPr = await service.createPullRequest(reference, {
      title: "Canvas far-line and rebase proof",
      body: "Disposable affected-path acceptance",
      headRef: "anchor-rebase-proof",
      baseRef: "main",
      expectedHeadSha: featureSha,
    });
    const anchorNumber = anchorPr.pullRequest.number;
    let anchorReady = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const native = await api(`/projects/${project.id}/merge_requests/${anchorNumber}`);
      if ((native.diff_refs as { head_sha?: string } | undefined)?.head_sha === featureSha) {
        anchorReady = true;
        break;
      }
      await Bun.sleep(500);
    }
    assert.ok(anchorReady, "native GitLab diff identity ready before inline writes");
    for (const side of ["new", "old"] as const)
      await reviewer.submitReview(reference, anchorNumber, {
        expectedHeadSha: featureSha,
        body: `Canvas ${side}-side line70 proof`,
        inline: { path: "anchor.txt", line: 70, side },
      });
    const projectedAnchors = (await service.listComments(reference, anchorNumber)).items;
    const nativeDiscussions = (await api(
      `/projects/${project.id}/merge_requests/${anchorNumber}/discussions?per_page=100`,
    )) as unknown as Array<{ notes: Array<{ body: string; position?: Record<string, unknown> }> }>;
    evidence.inlineAnchors = ["new", "old"].map((side) => {
      const body = `Canvas ${side}-side line70 proof`;
      const projected = projectedAnchors.find((item) => item.body === body);
      const native = nativeDiscussions
        .flatMap((item) => item.notes)
        .find((item) => item.body === body);
      assert.ok(projected, `${side}-side actual comment reread`);
      assert.equal(projected?.path, "anchor.txt", `${side}-side projected path`);
      assert.equal(projected?.line, 70, `${side}-side projected absolute file line`);
      assert.equal(native?.position?.[`${side}_line`], 70);
      return {
        side,
        nativePosition: native?.position,
        projectedPath: projected.path,
        projectedLine: projected.line,
      };
    });
    evidence.scenarios.push(
      "actual old/new far-line70 discussion positions normalized through Canvas",
    );
    console.log("gitlab: both actual far-line70 anchors passed");
    const targetCommit = await nativeCommit("main", [
      {
        action: "create",
        file_path: "base-proof.txt",
        content: "Advance target before native rebase\n",
      },
    ]);
    const targetSha = String(targetCommit.id);
    const journalDirectory = join(root, "journal-checkout");
    await run("git", ["init", "--quiet", journalDirectory]);
    const journal = new SourceControlMutationJournal();
    const intent = {
      repositoryPath: journalDirectory,
      sessionId: "gitlab-acceptance",
      route: `pull-requests/${anchorNumber}/update-branch`,
      method: "POST",
      body: { method: "rebase" as const, expectedHeadSha: featureSha },
    };
    const priorRebaseWrites = nativeRebaseWrites;
    let unconfirmed = false;
    try {
      await journal.run(intent, () => service.updateBranch(reference, anchorNumber, intent.body));
    } catch (error) {
      if (!(error instanceof SourceControlError) || !error.message.includes("has not confirmed"))
        throw error;
      unconfirmed = true;
    }
    const receipt = (await journal.list(journalDirectory, "gitlab-acceptance")).find(
      (item) => item.route === intent.route,
    )!;
    assert.equal(
      receipt.evidence?.branchUpdateBaseSha,
      targetSha,
      "target revision persisted before native PUT",
    );
    assert.equal(nativeRebaseWrites - priorRebaseWrites, 1, "one native rebase submission");
    if (unconfirmed) {
      assert.equal(receipt.state, "uncertain");
      let duplicateDispatch = false;
      await assert.rejects(() =>
        journal.run(intent, async () => {
          duplicateDispatch = true;
          return {};
        }),
      );
      assert.equal(duplicateDispatch, false, "uncertain native rebase cannot dispatch twice");
    }
    const reconcileInput = {
      ...intent.body,
      expectedBaseSha: receipt.evidence?.branchUpdateBaseSha,
    };
    let confirmed = false;
    const confirmDeadline = Date.now() + 120000;
    while (Date.now() < confirmDeadline) {
      if (
        await service.reconcileMutation(reference, anchorNumber, "update-branch", reconcileInput)
      ) {
        confirmed = true;
        break;
      }
      await Bun.sleep(1000);
    }
    assert.ok(
      confirmed,
      "actual native rebase confirmed by saved target ancestry within120seconds",
    );
    if (unconfirmed)
      await journal.reconcile(journalDirectory, "gitlab-acceptance", receipt.id, () =>
        service.reconcileMutation(reference, anchorNumber, "update-branch", reconcileInput),
      );
    const finalReceipt = (await journal.list(journalDirectory, "gitlab-acceptance")).find(
      (item) => item.id === receipt.id,
    )!;
    assert.equal(finalReceipt.state, "succeeded");
    assert.equal(nativeRebaseWrites - priorRebaseWrites, 1, "confirmation is read-only");
    const rebasedSha = (await service.getPullRequest(reference, anchorNumber)).pullRequest.headSha;
    assert.notEqual(rebasedSha, featureSha, "native rebase changed the feature head");
    const nativeMergeBase = await api(
      `/projects/${project.id}/repository/merge_base?refs[]=${targetSha}&refs[]=${rebasedSha}`,
    );
    assert.equal(nativeMergeBase.id, targetSha, "native merge-base equals journaled target");
    evidence.rebase = {
      before: featureSha,
      after: rebasedSha,
      target: targetSha,
      nativeWrites: nativeRebaseWrites - priorRebaseWrites,
      initialState: receipt.state,
      finalState: finalReceipt.state,
    };
    evidence.scenarios.push(
      "journaled native rebase with saved-target ancestry and no duplicate dispatch; read-only reconciliation",
    );
    console.log(
      `gitlab: native rebase ${receipt.state} -> ${finalReceipt.state}; one PUT and saved-target ancestry confirmed`,
    );
    const autoCommit = await nativeCommit(
      "auto-merge-proof",
      [
        {
          action: "create",
          file_path: "auto-merge.txt",
          content: "Controlled external status proof\n",
        },
      ],
      "main",
    );
    const autoSha = String(autoCommit.id);
    const autoPr = (
      await service.createPullRequest(reference, {
        title: "Canvas native auto-merge proof",
        body: "Controlled external commit statuses",
        headRef: "auto-merge-proof",
        baseRef: "main",
        expectedHeadSha: autoSha,
      })
    ).pullRequest.number;
    await api(
      `/projects/${project.id}`,
      { only_allow_merge_if_pipeline_succeeds: true },
      "PUT",
      author.token,
    );
    const setExternalStatus = async (state: string, context: string) =>
      api(
        `/projects/${project.id}/statuses/${autoSha}`,
        {
          state,
          ref: "auto-merge-proof",
          name: context,
          description: "Disposable Canvas external check",
        },
        "POST",
        author.token,
      );
    await setExternalStatus("pending", "canvas/auto-merge");
    const autoNative = () => api(`/projects/${project.id}/merge_requests/${autoPr}`);
    await waitFor("external pending pipeline linked to merge request", async () => {
      const native = await autoNative();
      return ["pending", "running"].includes(
        String((native.head_pipeline as { status?: string } | undefined)?.status),
      );
    });
    assert.ok(
      (await service.getChecks(reference, autoPr)).items.some((item) => item.state === "pending"),
      "populated external check normalized",
    );
    await service.act(reference, autoPr, { expectedHeadSha: autoSha, action: "enable-auto-merge" });
    await waitFor(
      "native auto-merge scheduled",
      async () => (await autoNative()).merge_when_pipeline_succeeds === true,
    );
    await service.act(reference, autoPr, {
      expectedHeadSha: autoSha,
      action: "disable-auto-merge",
    });
    assert.equal((await autoNative()).merge_when_pipeline_succeeds, false);
    await setExternalStatus("success", "canvas/auto-merge");
    await waitFor("first external pipeline succeeds", async () => {
      const native = await autoNative();
      return (native.head_pipeline as { status?: string } | undefined)?.status === "success";
    });
    await Bun.sleep(2500);
    assert.equal(
      (await service.getPullRequest(reference, autoPr)).pullRequest.state,
      "open",
      "cancelled auto-merge stays open after success",
    );
    await setExternalStatus("pending", "canvas/auto-merge-second");
    await waitFor("second external pending check", async () =>
      (await service.getChecks(reference, autoPr)).items.some((item) => item.state === "pending"),
    );
    await service.act(reference, autoPr, { expectedHeadSha: autoSha, action: "enable-auto-merge" });
    await setExternalStatus("success", "canvas/auto-merge-second");
    await waitFor(
      "native auto-merge completes after external success",
      async () => (await service.getPullRequest(reference, autoPr)).pullRequest.state === "merged",
      120000,
    );
    evidence.scenarios.push(
      "native external pending/success checks; auto-merge schedule/cancel/stays-open/re-enable/native merged reread without runner infrastructure",
    );
    console.log("gitlab: native external-status auto-merge lifecycle passed");
    try {
      const askpass = join(root, "askpass");
      await writeFile(
        askpass,
        '#!/bin/sh\ncase "$1" in *Username*) printf "%s" "$CANVAS_TEST_GIT_USER" ;; *) printf "%s" "$CANVAS_TEST_GIT_PASSWORD" ;; esac\n',
        { mode: 0o700 },
      );
      await writeFile(join(root, "gitconfig"), "");
      process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.GIT_ASKPASS = askpass;
      process.env.GIT_SSL_NO_VERIFY = "true";
      process.env.CANVAS_TEST_GIT_USER = "oauth2";
      process.env.CANVAS_TEST_GIT_PASSWORD = author.token;
      const actions = new SourceControlRepositoryActions(service);
      const local = join(root, "checkout");
      const cloned = await actions.clone({
        remoteUrl: `${origin}/canvas-author/acceptance.git`,
        destination: local,
      });
      assert.equal(cloned.repository.kind, "gitlab");
      for (const variant of evidence.mergeVariants ?? []) {
        const main = String(variant.main),
          target = String(variant.target);
        await run("git", ["merge-base", "--is-ancestor", target, main], local);
        assert.equal(
          await run("git", ["show", `${main}:${variant.branch}.txt`], local),
          "first\nsecond",
        );
        if (variant.method === "squash") {
          const squash = String(variant.squashCommit);
          assert.equal(await run("git", ["rev-parse", `${squash}^`], local), target);
          assert.equal(
            (await run("git", ["show", "--format=%P", "--no-patch", squash], local)).split(" ")
              .length,
            1,
          );
        } else {
          assert.equal(await run("git", ["rev-list", "--count", `${target}..${main}`], local), "2");
          assert.equal(await run("git", ["rev-list", "--merges", `${target}..${main}`], local), "");
        }
      }
      evidence.scenarios.push(
        "actual Git clone confirms squash parent/content and two rebased linear commits above the advanced target",
      );
      await run("git", ["fetch", "origin", "anchor-rebase-proof"], local);
      await run("git", ["merge-base", "--is-ancestor", targetSha, rebasedSha], local);
      assert.equal(
        (await run("git", ["show", "-s", "--format=%P", rebasedSha], local)).split(" ").length,
        1,
      );
      assert.ok(
        (await run("git", ["show", `${rebasedSha}:anchor.txt`], local)).includes("changed line 70"),
      );
      await run("git", ["checkout", "-b", "publish-check"], local);
      await actions.publishBranch({
        repositoryPath: local,
        remoteName: "origin",
        branch: "publish-check",
        expectedHeadSha: cloned.headSha,
      });
      evidence.scenarios.push(
        "actual Git clone and immutable branch publish through corrected TLS proxy",
      );
    } catch (error) {
      evidence.limitations.push(
        `Native Git transport failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
    console.log(JSON.stringify(evidence, null, 2));
  }
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  proxy?.stop(true);
  await run("docker", ["rm", "--force", "--volumes", name]).catch(() => undefined);
  delete process.env.GIT_CONFIG_GLOBAL;
  delete process.env.GIT_CONFIG_NOSYSTEM;
  delete process.env.GIT_ASKPASS;
  delete process.env.GIT_SSL_NO_VERIFY;
  delete process.env.CANVAS_TEST_GIT_USER;
  delete process.env.CANVAS_TEST_GIT_PASSWORD;
  await writeFile(
    lostResponseOnly
      ? "/tmp/agent-canvas-gitlab-merge-lost-response-evidence.json"
      : "/tmp/agent-canvas-gitlab-evidence.json",
    JSON.stringify(evidence, null, 2),
  );
  await rm(root, { recursive: true, force: true });
}
