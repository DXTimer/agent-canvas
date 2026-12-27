import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { projectConversationEvent } from "../packages/daemon/src/sessions/conversation-store";
import { insertRuntimeEvent } from "../packages/daemon/src/sessions/store";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, copyFile, chmod, rm, writeFile, readFile, rename } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";
import { commandPath } from "../packages/daemon/src/system/commands";

// Real two-daemon / real Codex acceptance. All data, history and Git writes are temporary.
const root = await mkdtemp(join(tmpdir(), "canvas-conversation-two-daemon-"));
const interruptAttachment = process.env.AGENT_CANVAS_RELOCATION_INTERRUPT_ATTACHMENT === "1";
const daemonBinary = process.env.AGENT_CANVAS_ACCEPTANCE_DAEMON_BINARY;
const attachmentText =
  "Controlled relocation attachment: POMELO.\n" +
  (interruptAttachment ? "Controlled transport bytes.\n".repeat(128) : "");
if (interruptAttachment && !daemonBinary)
  throw new Error(
    "Interrupted-transfer acceptance requires an explicitly selected compiled daemon binary.",
  );
const binary = commandPath("codex");
if (!binary) throw new Error("Actual Codex executable required.");
const auth = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
const controller = {
  id: `conversation-controller-${randomUUID()}`,
  data: join(root, "controller-data"),
  home: join(root, "controller-home"),
  port: await freePort(),
};
const owner = {
  id: `conversation-owner-${randomUUID()}`,
  data: join(root, "owner-data"),
  home: join(root, "owner-home"),
  port: await freePort(),
};
for (const node of [controller, owner]) {
  node.url = `http://127.0.0.1:${node.port}`;
  node.fallback = join(node.data, "unused-daemon-codex-home");
}
const workspace = join(root, "workspace");
let sessionId;
const extraSessions = [];
let ownerDaemon, controllerDaemon;
let blobProxy;
const evidence = {
  acceptance: "actual-two-daemon-Codex-conversation-relocation",
  root,
  ports: [controller.port, owner.port],
  scenarios: [],
  ...(daemonBinary
    ? {
        daemonBinary,
        daemonSha256: createHash("sha256")
          .update(await readFile(daemonBinary))
          .digest("hex"),
      }
    : {}),
};
try {
  for (const path of [controller.data, controller.home, owner.data, owner.home])
    await mkdir(path, { recursive: true, mode: 0o700 });
  for (const node of [controller, owner]) {
    await mkdir(node.fallback, { recursive: true, mode: 0o700 });
    await writeFile(join(node.fallback, "config.toml"), 'model = "UNUSABLE_DAEMON_FALLBACK"\n', {
      mode: 0o600,
    });
    await copyFile(auth, join(node.home, "auth.json"));
    await chmod(join(node.home, "auth.json"), 0o600);
    node.authDigest = createHash("sha256")
      .update(await readFile(join(node.home, "auth.json")))
      .digest("hex");
    await writeFile(join(node.home, "config.toml"), `# private profile for ${node.id}\n`, {
      mode: 0o600,
    });
    node.configBytes = await readFile(join(node.home, "config.toml"), "utf8");
    const db = new Database(join(node.data, "agent-canvas.sqlite"));
    initializeDaemonDatabase(db);
    const at = new Date().toISOString();
    insertProviderInstance(db, {
      id: "codex-native",
      hostId: node.id,
      kind: "codex-cli",
      transport: "codex-app-server",
      enabled: true,
      label: "Native relocation acceptance",
      config: { binPath: binary, homePath: node.home },
      createdAt: at,
      updatedAt: at,
    });
    db.close();
  }
  git(["clone", "https://github.com/octocat/Hello-World.git", workspace]);
  git(["-C", workspace, "config", "user.name", "Controlled Acceptance"]);
  git(["-C", workspace, "config", "user.email", "acceptance@example.test"]);
  await writeFile(join(workspace, "review.txt"), "one\nbase\n");
  git(["-C", workspace, "add", "review.txt"]);
  git(["-C", workspace, "-c", "commit.gpgsign=false", "commit", "-m", "Controlled review fixture"]);
  await writeFile(join(workspace, "review.txt"), "one\nstaged\n");
  git(["-C", workspace, "add", "review.txt"]);
  await writeFile(join(workspace, "review.txt"), "one\nbefore\n");
  await writeFile(join(workspace, "review-untracked.txt"), "checkpoint untracked\n");
  const sourceIndex = await readFile(join(workspace, ".git/index"));
  const sourceHead = git(["-C", workspace, "rev-parse", "HEAD"]);
  const sourceBranch = git(["-C", workspace, "symbolic-ref", "HEAD"]);
  const db = new Database(join(owner.data, "agent-canvas.sqlite"));
  const at = new Date().toISOString();
  persistContext(db, {
    id: "native-context",
    hostId: owner.id,
    path: workspace,
    type: "repo_main",
    label: "Native relocation",
    repo: {
      root: workspace,
      branch: "master",
      remote: "https://github.com/octocat/Hello-World.git",
    },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  db.close();
  ownerDaemon = start(owner);
  controllerDaemon = start(controller);
  await Promise.all([ready(owner), ready(controller)]);
  const token = await json(`${controller.url}/api/pairing/token`, post());
  await json(
    `${owner.url}/api/hosts`,
    post({
      address: controller.url,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "unused-token-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [root],
        allowedRuntimeAdapters: ["codex-cli"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    }),
  );
  evidence.scenarios.push("actual signed pairing and target conversation-relocation capability");
  evidence.scenarios.push(
    "source and target configured private Codex homes differ from unusable daemon fallback homes",
  );
  const catalog = await json(
    `${owner.url}/api/provider-instances/codex-native/conversation-catalog?contextId=native-context`,
  );
  const model = catalog.currentModel ?? catalog.models[0]?.id;
  evidence.model = model;
  const draft = randomUUID();
  const upload = await json(
    `${owner.url}/api/conversation/drafts/${draft}/attachments?name=notes.txt`,
    {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: attachmentText,
    },
  );
  const text =
    "Remember the word POMELO. Use a tool to replace review.txt with exactly two lines: one and after, with a final newline. Do not change any other file and do not run git. Then reply only: remembered.";
  const created = await json(
    `${owner.url}/api/sessions`,
    post({
      hostId: owner.id,
      contextId: "native-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-native",
      title: "Native durable relocation",
      mode: "real",
      prompt: text,
      launchOptions: { runtimeMode: "full-access", model },
      initialDraftId: draft,
      initialInput: { text, model, attachments: [upload.attachment] },
    }),
  );
  sessionId = created.session.id;
  await waitEvents(
    (events) =>
      completed(events) >= 1 &&
      events.some(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          /remembered/i.test(event.text),
      ),
  );
  evidence.nativeSessionId = (await json(`${owner.url}/api/sessions?scope=local`)).find(
    (s) => s.id === sessionId,
  ).adapterSessionId;
  evidence.scenarios.push("actual Codex initial turn and claimed attachment");
  assert.equal(await readFile(join(workspace, "review.txt"), "utf8"), "one\nafter\n");
  assert.deepEqual(await readFile(join(workspace, ".git/index")), sourceIndex);
  assert.equal(git(["-C", workspace, "rev-parse", "HEAD"]), sourceHead);
  assert.equal(git(["-C", workspace, "symbolic-ref", "HEAD"]), sourceBranch);
  // Seed only extra volume/receipt fixtures. Native continuity is proved by the actual turns before and after relocation.
  const sourceDb = new Database(join(owner.data, "agent-canvas.sqlite"));
  sourceDb.exec("PRAGMA busy_timeout=5000");
  sourceDb.transaction(() => {
    for (let n = 0; n < 2505; n++) {
      const event = {
        sessionId,
        providerInstanceId: "codex-native",
        providerKind: "codex-cli",
        timestamp: new Date().toISOString(),
        type: "message_chunk",
        role: "assistant",
        itemId: `volume-${n}`,
        eventId: `volume-${n}`,
        threadId: "controlled-volume",
        turnId: "historical-volume",
        contentMode: "snapshot",
        text: `Bounded relocation volume ${n}`,
      };
      projectConversationEvent(sourceDb, event, insertRuntimeEvent(sourceDb, event));
    }
    sourceDb
      .prepare("INSERT INTO conversation_answers VALUES(?,?,?,?)")
      .run(sessionId, "controlled-answer", "controlled-intent", JSON.stringify({ ok: true }));
    sourceDb
      .prepare("INSERT INTO conversation_hidden_turns VALUES(?,?,?,?)")
      .run(sessionId, "controlled-hidden", "hidden-turn", at);
  })();
  const originalRows = sourceDb
    .prepare("SELECT COUNT(*) n FROM conversation_items WHERE session_id=?")
    .get(sessionId).n;
  const attachmentRow = JSON.parse(
    sourceDb
      .prepare("SELECT record_json FROM conversation_attachments WHERE session_id=?")
      .get(sessionId).record_json,
  );
  sourceDb.close();
  const sourceCheckpoints = (
    await json(`${owner.url}/api/sessions/${sessionId}/review/checkpoints`)
  ).checkpoints;
  assert.ok(sourceCheckpoints.length > 0);
  const beforeCheckpoint = sourceCheckpoints.find((checkpoint) => checkpoint.phase === "before");
  const afterCheckpoint = sourceCheckpoints.find(
    (checkpoint) => checkpoint.phase === "after" && checkpoint.turnId === beforeCheckpoint?.turnId,
  );
  assert.ok(
    beforeCheckpoint && afterCheckpoint,
    "Actual native turn must have both checkpoint boundaries",
  );
  assert.equal(
    git(["-C", workspace, "show", `${beforeCheckpoint.tree}:review.txt`]),
    "one\nbefore",
  );
  assert.equal(
    git(["-C", workspace, "show", `${beforeCheckpoint.indexTree}:review.txt`]),
    "one\nstaged",
  );
  assert.equal(git(["-C", workspace, "show", `${afterCheckpoint.tree}:review.txt`]), "one\nafter");
  const sourceTurnDiff = (
    await json(
      `${owner.url}/api/sessions/${sessionId}/review/diff`,
      post({
        scope: "turn",
        beforeCheckpointId: beforeCheckpoint.id,
        afterCheckpointId: afterCheckpoint.id,
      }),
    )
  ).snapshot;
  assert.ok(JSON.stringify(sourceTurnDiff.files).includes("after"));
  const sourceComment = (
    await json(
      `${owner.url}/api/sessions/${sessionId}/review/comments`,
      post({
        snapshotId: sourceTurnDiff.id,
        path: "review.txt",
        side: "new",
        line: 2,
        body: "Controlled imported review comment",
      }),
    )
  ).comment;
  const targetPath = join(root, "target-workspace");
  if (interruptAttachment) {
    const attachmentSha = createHash("sha256")
      .update(await readFile(attachmentRow.path))
      .digest("hex");
    blobProxy = await attachmentFaultProxy(owner.url, attachmentSha);
    await json(`${controller.url}/api/hosts/${owner.id}`, {
      ...post({ address: blobProxy.url }),
      method: "PATCH",
    });
  }
  const started = await json(
    `${owner.url}/api/session-relocations`,
    post({
      idempotencyKey: randomUUID(),
      sessionId,
      targetHostId: controller.id,
      targetWorkspacePath: targetPath,
      expectedPlacementEpoch: 0,
    }),
  );
  if (interruptAttachment) {
    let failed;
    await wait(async () => {
      failed = (await json(`${owner.url}/api/session-relocations/${started.operation.id}`))
        .operation;
      if (failed.phase === "completed")
        throw new Error("Fault injection did not prevent activation.");
      return failed.phase === "failed";
    }, 180000);
    assert.ok(
      blobProxy.failures.length >= 3,
      "Bounded blob and idempotent stage retries must exhaust before rollback",
    );
    assert.ok(blobProxy.failures.some((attempt) => attempt.forwardedBytes > 0));
    assert.ok(
      blobProxy.failures.some((attempt) => /^bytes=[1-9]\d*-$/u.test(attempt.range ?? "")),
      "Native transfer must try a signed range resume from partial bytes",
    );
    assert.ok(!failed.rollbackError, `Source rollback must complete: ${failed.rollbackError}`);
    const retained = (await json(`${owner.url}/api/sessions?scope=local`)).find(
      (value) => value.id === sessionId,
    );
    assert.equal(retained.placement.ownerHostId, owner.id);
    assert.equal(retained.placement.epoch, 0);
    assert.equal(retained.adapterSessionId, evidence.nativeSessionId);
    const failedTarget = new Database(join(controller.data, "agent-canvas.sqlite"), {
      readonly: true,
    });
    assert.equal(
      failedTarget
        .prepare("SELECT COUNT(*) n FROM conversation_relocation_imports WHERE session_id=?")
        .get(sessionId).n,
      0,
    );
    assert.equal(
      failedTarget
        .prepare("SELECT COUNT(*) n FROM conversation_attachments WHERE session_id=?")
        .get(sessionId).n,
      0,
    );
    assert.equal(
      failedTarget
        .prepare("SELECT COUNT(*) n FROM content_blobs WHERE sha256=? AND verified_at IS NOT NULL")
        .get(blobProxy.sha256).n,
      0,
    );
    assert.equal(
      failedTarget
        .prepare("SELECT COUNT(*) n FROM content_replicas WHERE blob_sha256=? AND state='ready'")
        .get(blobProxy.sha256).n,
      0,
    );
    failedTarget.close();
    assert.ok(
      !(await json(`${controller.url}/api/sessions?scope=local`)).some(
        (value) => value.id === sessionId && value.placement?.ownerHostId === controller.id,
      ),
    );
    await assert.rejects(readFile(join(targetPath, ".git/HEAD")));
    const unavailable = await fetch(
      `${controller.url}/api/sessions/${sessionId}/conversation/attachments/${upload.attachment.id}`,
    );
    // A controller may still proxy the complete attachment from its authoritative
    // source owner; local DB assertions above distinguish that from target durability.
    if (unavailable.ok)
      assert.equal(
        createHash("sha256")
          .update(Buffer.from(await unavailable.arrayBuffer()))
          .digest("hex"),
        blobProxy.sha256,
        "A successful controller attachment read must contain complete source bytes",
      );
    evidence.interruption = {
      operationId: started.operation.id,
      failurePhase: failed.failurePhase,
      transferAttempts: blobProxy.failures,
      attachmentSha256: blobProxy.sha256,
      sourceEpochAfterFailure: retained.placement.epoch,
    };
    evidence.scenarios.push(
      "actual signed attachment responses truncated mid-body across bounded blob/stage retries, including range resumes; rollback retains source ownership and target advertises no imported session, attachment or verified blob",
    );
    blobProxy.enabled = false;
    await stop(controllerDaemon);
    controllerDaemon = start(controller);
    await ready(controller);
    const retried = await json(
      `${owner.url}/api/session-relocations/${started.operation.id}/retry`,
      post(),
    );
    assert.equal(retried.operation.id, started.operation.id);
    evidence.scenarios.push(
      "target compiled daemon restarts after failed staging; explicit retry reuses the same durable relocation operation",
    );
  }
  await wait(async () => {
    const { operation } = await json(
      `${owner.url}/api/session-relocations/${started.operation.id}`,
    );
    evidence.phase = operation.phase;
    if (operation.phase === "failed") throw new Error(`Relocation failed: ${operation.error}`);
    return operation.phase === "completed";
  }, 180000);
  const targetDb = new Database(join(controller.data, "agent-canvas.sqlite"), { readonly: true });
  assert.ok(
    targetDb.prepare("SELECT COUNT(*) n FROM conversation_items WHERE session_id=?").get(sessionId)
      .n >= originalRows,
  );
  assert.equal(
    targetDb
      .prepare(
        "SELECT COUNT(*) n FROM conversation_event_receipts WHERE session_id=? AND event_id LIKE 'volume-%'",
      )
      .get(sessionId).n,
    2505,
  );
  assert.equal(
    targetDb
      .prepare(
        "SELECT intent_hash FROM conversation_answers WHERE session_id=? AND request_id='controlled-answer'",
      )
      .get(sessionId).intent_hash,
    "controlled-intent",
  );
  assert.equal(
    targetDb
      .prepare("SELECT COUNT(*) n FROM conversation_hidden_turns WHERE session_id=?")
      .get(sessionId).n,
    1,
  );
  const targetAttachment = JSON.parse(
    targetDb
      .prepare("SELECT record_json FROM conversation_attachments WHERE session_id=?")
      .get(sessionId).record_json,
  );
  assert.notEqual(targetAttachment.path, attachmentRow.path);
  assert.ok(targetAttachment.path.startsWith(controller.data));
  assert.equal(await readFile(targetAttachment.path, "utf8"), attachmentText);
  assert.equal(
    targetDb
      .prepare("SELECT COUNT(*) n FROM conversation_relocation_imports WHERE session_id=?")
      .get(sessionId).n,
    1,
  );
  const importedSequence = targetDb
    .prepare("SELECT last_sequence FROM conversation_state WHERE session_id=?")
    .get(sessionId).last_sequence;
  targetDb.close();
  evidence.scenarios.push(
    "signed CAS transfer preserves 2505 seeded identity items, receipt, hidden turn and attachment bytes with private target path",
  );
  const moved = (await json(`${controller.url}/api/sessions?scope=local`)).find(
    (s) => s.id === sessionId,
  );
  assert.equal(moved.adapterSessionId, evidence.nativeSessionId);
  assert.equal(moved.placement.epoch, 1);
  await json(
    `${controller.url}/api/sessions/${sessionId}/conversation/turns`,
    post({
      id: randomUUID(),
      input: {
        text: "What word did I ask you to remember? Reply only that word. Do not use tools.",
        model,
      },
    }),
  );
  await waitEvents(
    (events) =>
      events.some(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.threadId !== "controlled-volume" &&
          /POMELO/i.test(event.text),
      ) && completed(events) >= 1,
  );
  const targetCheckpoints = (
    await json(`${controller.url}/api/sessions/${sessionId}/review/checkpoints`)
  ).checkpoints;
  for (const checkpoint of sourceCheckpoints)
    assert.ok(targetCheckpoints.some((value) => value.id === checkpoint.id));
  evidence.scenarios.push("durable review checkpoint metadata survives relocation");
  const targetTurnDiff = (
    await json(
      `${controller.url}/api/sessions/${sessionId}/review/diff`,
      post({
        scope: "turn",
        beforeCheckpointId: beforeCheckpoint.id,
        afterCheckpointId: afterCheckpoint.id,
      }),
    )
  ).snapshot;
  assert.equal(targetTurnDiff.baseCommit, sourceTurnDiff.baseCommit);
  assert.equal(targetTurnDiff.headCommit, sourceTurnDiff.headCommit);
  assert.deepEqual(targetTurnDiff.files, sourceTurnDiff.files);
  const importedComments = (
    await json(
      `${controller.url}/api/sessions/${sessionId}/review/comments?snapshotId=${sourceTurnDiff.id}`,
    )
  ).comments;
  assert.deepEqual(importedComments, [sourceComment]);
  for (const checkpoint of sourceCheckpoints) {
    assert.deepEqual(
      targetCheckpoints.find((value) => value.id === checkpoint.id),
      checkpoint,
    );
    assert.equal(
      git(["-C", targetPath, "rev-parse", `${checkpoint.commit}^{tree}`]),
      checkpoint.tree,
    );
    assert.equal(
      git(["-C", targetPath, "rev-parse", `refs/agent-canvas/review/checkpoints/${checkpoint.id}`]),
      checkpoint.commit,
    );
  }
  evidence.scenarios.push(
    "imported actual native turn diff, pinned line comment and checkpoint object identities match the source",
  );
  const pageAfter = await json(`${conversation()}/history`);
  assert.ok(pageAfter.lastSequence > importedSequence);
  evidence.scenarios.push(
    "same actual native Codex thread resumes on target and recalls POMELO; sequence advances beyond imported tail",
  );
  const download = await fetch(`${controller.url}${targetAttachment.url}`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), attachmentText);
  await stop(controllerDaemon);
  controllerDaemon = start(controller);
  await ready(controller);
  assert.equal((await json(conversation())).protocolVersion, 1);
  const receipt = await json(`${conversation()}/answers/controlled-answer`);
  assert.ok(receipt);
  const retryDownload = await fetch(`${controller.url}${targetAttachment.url}`);
  assert.equal(await retryDownload.text(), attachmentText);
  evidence.scenarios.push(
    "target daemon restart retains conversation, answer receipt and attachment download",
  );
  if (interruptAttachment) {
    assert.ok(
      blobProxy.successes > 0,
      "Recovery must download the real attachment through the signed proxy boundary",
    );
    evidence.scenarios.push(
      "recovered same native Codex thread recalls POMELO; exact attachment bytes, checkpoint identities, pinned review metadata and one atomic import receipt survive retry and target restart",
    );
  }
  if (!interruptAttachment) {
    await json(`${controller.url}/api/sessions/${sessionId}/stop`, post());
    await wait(
      async () =>
        (await json(`${controller.url}/api/sessions?scope=local`)).find(
          (value) => value.id === sessionId,
        )?.status === "stopped",
    );
    const review = `${controller.url}/api/sessions/${sessionId}/review`;
    const primarySnapshot = (await json(`${review}/diff`, post({ scope: "working-tree" })))
      .snapshot;
    await expectRefusal(
      `${review}/restore`,
      { checkpointId: beforeCheckpoint.id, expectedWorktreeTree: primarySnapshot.worktreeTree },
      /isolated linked Git worktree/,
    );
    evidence.scenarios.push(
      "stopped primary target checkout refuses restore before any filesystem change",
    );

    // Relocation creates a primary checkout. Convert only this stopped disposable
    // fixture into a real linked worktree at the unchanged session workspace path.
    const mainPath = join(root, "target-main-checkout");
    await rename(targetPath, mainPath);
    git(["-C", mainPath, "worktree", "add", "-b", "controlled-review", targetPath, "HEAD"]);
    const mainIndex = await readFile(join(mainPath, ".git/index"));
    const mainHead = git(["-C", mainPath, "rev-parse", "HEAD"]);
    const mainBranch = git(["-C", mainPath, "symbolic-ref", "HEAD"]);
    const linkedHead = git(["-C", targetPath, "rev-parse", "HEAD"]);
    const linkedBranch = git(["-C", targetPath, "symbolic-ref", "HEAD"]);
    assert.notEqual(
      git(["-C", targetPath, "rev-parse", "--git-dir"]),
      git(["-C", targetPath, "rev-parse", "--git-common-dir"]),
    );
    await writeFile(join(targetPath, "review.txt"), "one\nlater-staged\n");
    git(["-C", targetPath, "add", "review.txt"]);
    await writeFile(join(targetPath, "review.txt"), "one\nlater-working\n");
    await writeFile(join(targetPath, "later-only.txt"), "restore backup must retain this\n");
    const laterIndexTree = git(["-C", targetPath, "write-tree"]);
    const linkedSnapshot = (await json(`${review}/diff`, post({ scope: "working-tree" }))).snapshot;
    const restored = await json(
      `${review}/restore`,
      post({
        checkpointId: beforeCheckpoint.id,
        expectedWorktreeTree: linkedSnapshot.worktreeTree,
      }),
    );
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.checkpoint, beforeCheckpoint);
    assert.equal(restored.backup.phase, "restore-backup");
    assert.equal(restored.backup.tree, linkedSnapshot.worktreeTree);
    assert.equal(restored.backup.indexTree, laterIndexTree);
    assert.equal(await readFile(join(targetPath, "review.txt"), "utf8"), "one\nbefore\n");
    assert.equal(
      await readFile(join(targetPath, "review-untracked.txt"), "utf8"),
      "checkpoint untracked\n",
    );
    await assert.rejects(readFile(join(targetPath, "later-only.txt")));
    assert.equal(git(["-C", targetPath, "write-tree"]), beforeCheckpoint.indexTree);
    assert.equal(git(["-C", targetPath, "show", ":review.txt"]), "one\nstaged");
    const restoredSnapshot = (await json(`${review}/diff`, post({ scope: "working-tree" })))
      .snapshot;
    assert.equal(restoredSnapshot.worktreeTree, beforeCheckpoint.tree);
    await json(
      `${review}/restore`,
      post({
        checkpointId: restored.backup.id,
        expectedWorktreeTree: restoredSnapshot.worktreeTree,
      }),
    );
    assert.equal(await readFile(join(targetPath, "review.txt"), "utf8"), "one\nlater-working\n");
    assert.equal(
      await readFile(join(targetPath, "later-only.txt"), "utf8"),
      "restore backup must retain this\n",
    );
    assert.equal(git(["-C", targetPath, "write-tree"]), laterIndexTree);
    assert.deepEqual(await readFile(join(mainPath, ".git/index")), mainIndex);
    assert.equal(git(["-C", mainPath, "rev-parse", "HEAD"]), mainHead);
    assert.equal(git(["-C", mainPath, "symbolic-ref", "HEAD"]), mainBranch);
    assert.equal(git(["-C", targetPath, "rev-parse", "HEAD"]), linkedHead);
    assert.equal(git(["-C", targetPath, "symbolic-ref", "HEAD"]), linkedBranch);
    assert.deepEqual((await json(`${review}/comments?snapshotId=${sourceTurnDiff.id}`)).comments, [
      sourceComment,
    ]);
    evidence.scenarios.push(
      "isolated linked worktree restores imported checkpoint and its saved staging; real backup restores later staged/working/untracked state; both branch heads and main index remain unchanged",
    );

    const reviewedBeforeSharing = (await json(`${review}/diff`, post({ scope: "working-tree" })))
      .snapshot;
    const shared = await json(
      `${controller.url}/api/sessions`,
      post({
        hostId: controller.id,
        contextId: moved.contextId,
        runtimeAdapter: "codex-cli",
        providerInstanceId: "codex-native",
        title: "Controlled shared-worktree restore refusal",
        mode: "real",
        prompt: "",
        launchOptions: { runtimeMode: "approval-required", model },
      }),
    );
    extraSessions.push({ node: controller, id: shared.session.id });
    await json(`${controller.url}/api/sessions/${shared.session.id}/stop`, post());
    await expectRefusal(
      `${review}/restore`,
      {
        checkpointId: beforeCheckpoint.id,
        expectedWorktreeTree: reviewedBeforeSharing.worktreeTree,
      },
      /Another session shares this worktree/,
    );
    assert.equal(
      (await json(`${review}/diff`, post({ scope: "working-tree" }))).snapshot.worktreeTree,
      reviewedBeforeSharing.worktreeTree,
    );
    assert.equal(git(["-C", targetPath, "write-tree"]), laterIndexTree);
    evidence.scenarios.push(
      "a second real session created after review makes the same target shared; execution-time restore guard refuses without changing worktree or index",
    );
    evidence.restore = {
      beforeCheckpointId: beforeCheckpoint.id,
      afterCheckpointId: afterCheckpoint.id,
      backupCheckpointId: restored.backup.id,
      sourceTurnId: beforeCheckpoint.turnId,
    };
  }
  for (const node of [owner, controller]) {
    assert.equal(
      createHash("sha256")
        .update(await readFile(join(node.home, "auth.json")))
        .digest("hex"),
      node.authDigest,
    );
    assert.equal(await readFile(join(node.home, "config.toml"), "utf8"), node.configBytes);
    assert.equal(
      await readFile(join(node.fallback, "config.toml"), "utf8"),
      'model = "UNUSABLE_DAEMON_FALLBACK"\n',
    );
  }
  evidence.scenarios.push(
    "both selected private profile auth/config files and daemon fallback configuration remain unchanged",
  );
  evidence.codexVersion = Bun.spawnSync([binary, "--version"], { stdout: "pipe" })
    .stdout.toString()
    .trim();
  evidence.result = "passed";
  await writeFile(
    interruptAttachment
      ? "/tmp/agent-canvas-conversation-relocation-interrupted-evidence.json"
      : "/tmp/agent-canvas-conversation-relocation-evidence.json",
    JSON.stringify(evidence, null, 2),
  );
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error("Relocation acceptance failed:", error);
  console.error("Completed evidence", JSON.stringify(evidence));
  for (const node of [owner, controller]) {
    const diag = new Database(join(node.data, "agent-canvas.sqlite"), { readonly: true });
    console.error(
      node.id,
      diag
        .prepare(
          "SELECT event_json FROM conversation_items WHERE session_id=? AND json_extract(event_json, '$.type') IN ('error','notice') ORDER BY last_sequence DESC LIMIT 8",
        )
        .all(sessionId),
    );
    diag.close();
  }
  console.error(ownerDaemon?.logs().slice(-7000), controllerDaemon?.logs().slice(-7000));
  process.exitCode = 1;
} finally {
  for (const extra of extraSessions)
    await fetch(`${extra.node.url}/api/sessions/${extra.id}/stop`, post()).catch(() => {});
  for (const node of [owner, controller])
    if (sessionId)
      await fetch(`${node.url}/api/sessions/${sessionId}/stop`, post()).catch(() => {});
  await Promise.all([stop(ownerDaemon), stop(controllerDaemon)]);
  await blobProxy?.close();
  await rm(root, { recursive: true, force: true });
}
function conversation() {
  return `${evidence.phase === "completed" ? controller.url : owner.url}/api/sessions/${sessionId}/conversation`;
}
function completed(events) {
  return events.filter(
    (event) => event.type === "turn_finished" && event.stopReason === "completed",
  ).length;
}
async function waitEvents(predicate) {
  let latest = [];
  await wait(async () => {
    const page = await json(`${conversation()}/history`);
    latest = page.events.map((value) => value.event);
    const fatal = latest.find((event) => event.type === "error" && event.fatal);
    if (fatal) throw new Error(fatal.message);
    return predicate(latest);
  }, 90000);
  return latest;
}
async function wait(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(200);
  }
  throw new Error("Acceptance condition timed out.");
}
function post(body) {
  return {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
}
async function json(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(90000) });
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `${init?.method ?? "GET"} ${new URL(url).pathname}: ${response.status} ${text.slice(0, 1200)}`,
    );
  return text ? JSON.parse(text) : {};
}
async function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port;
  await server.stop(true);
  assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
  return port;
}
function git(args) {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
async function expectRefusal(url, body, reason) {
  const response = await fetch(url, post(body));
  assert.ok(
    [400, 409, 422].includes(response.status),
    `Expected refusal, received ${response.status}`,
  );
  assert.match(await response.text(), reason);
}
function start(node) {
  let output = "";
  const proc = Bun.spawn(
    daemonBinary ? [daemonBinary] : [process.execPath, "packages/daemon/src/index.ts"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENT_CANVAS_DATA_DIR: node.data,
        AGENT_CANVAS_HOST_ID: node.id,
        AGENT_CANVAS_DAEMON_PORT: String(node.port),
        AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
        AGENT_CANVAS_ALLOWED_ROOTS: root,
        CODEX_HOME: node.fallback,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      for await (const chunk of stream)
        output = (output + Buffer.from(chunk).toString("utf8")).slice(-16000);
    })();
  return { proc, logs: () => output };
}
async function attachmentFaultProxy(upstream, sha256) {
  const state = { sha256, enabled: true, failures: [], successes: 0 };
  const server = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    const isAttachment = target.pathname === `/api/content/blobs/${sha256}`;
    const interrupt = isAttachment && state.enabled;
    const request = httpRequest(
      target,
      { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
      (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        if (!interrupt) {
          if (isAttachment) state.successes++;
          response.pipe(outgoing);
          return;
        }
        const attempt = {
          range: incoming.headers.range ?? null,
          status: response.statusCode,
          forwardedBytes: 0,
        };
        state.failures.push(attempt);
        const remaining = Number(response.headers["content-length"]);
        const limit = Math.max(0, Math.min(remaining - 1, Math.floor(remaining / 4)));
        let interrupted = false;
        response.on("data", (bytes) => {
          if (interrupted) return;
          const fragment = bytes.subarray(0, limit - attempt.forwardedBytes);
          outgoing.write(fragment);
          attempt.forwardedBytes += fragment.length;
          if (attempt.forwardedBytes >= limit) {
            interrupted = true;
            response.pause();
            // Flush real source bytes before breaking transport with the original
            // full Content-Length intact. No fabricated provider response succeeds.
            setTimeout(() => {
              outgoing.destroy();
              response.destroy();
            }, 40);
          }
        });
      },
    );
    request.on("error", () => outgoing.destroy());
    incoming.on("error", () => request.destroy());
    incoming.pipe(request);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return Object.assign(state, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}
async function ready(node) {
  await wait(async () => {
    try {
      return Boolean((await json(`${node.url}/api/identity`)).host?.id);
    } catch {
      return false;
    }
  }, 45000);
}
async function stop(daemon) {
  if (!daemon || daemon.proc.exitCode !== null) return;
  daemon.proc.kill("SIGTERM");
  await Promise.race([daemon.proc.exited, Bun.sleep(3000)]);
  if (daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
}
