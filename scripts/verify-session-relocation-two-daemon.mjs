import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Database } from "bun:sqlite";
import { reconcileSessionPlacements, sessionPlacement } from "@agent-canvas/shared";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import {
  createCodexRelocationAppServer,
  VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS,
} from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-session-checkpoint-relocator";
import { insertSession, upsertProviderSessionBinding } from "../packages/daemon/src/sessions/store";
import { githubRepositoryIdentity } from "../packages/daemon/src/sessions/workspace-capsule";

const repoRoot = process.cwd();
const codexBinary = Bun.which("codex");
if (!codexBinary) throw new Error("Two-daemon relocation acceptance requires Codex on PATH.");
const claudeBinary = Bun.which("claude");
if (!claudeBinary)
  throw new Error("Two-daemon relocation acceptance requires Claude Code on PATH.");
const githubCli = Bun.which("gh");
if (!githubCli) throw new Error("Two-daemon relocation acceptance requires GitHub CLI on PATH.");

const root = await mkdtemp(join(tmpdir(), "agent-canvas-relocation-two-daemon-"));
const sourceData = join(root, "source-data");
const targetData = join(root, "target-data");
const sourceCodexHome = join(root, "source-codex-home");
const targetCodexHome = join(root, "target-codex-home");
const sourceWorkspace = join(root, "source-workspace");
const targetRoot = join(root, "target-root");
const githubOrigin = githubRepositoryIdentity(
  (
    process.env.AGENT_CANVAS_RELOCATION_GITHUB_REMOTE ?? run("git", ["remote", "get-url", "origin"])
  ).trim(),
);
const sourceHostId = "relocation-source-host";
const targetHostId = "relocation-target-host";
const sourcePort = await freePort();
const targetPort = await freePort();
const sourceAddress = `http://127.0.0.1:${sourcePort}`;
const targetAddress = `http://127.0.0.1:${targetPort}`;
const sourceSecret = "source-auth-must-not-transfer-7e23630d";
const sourceConfig = "source-config-must-not-transfer-4c894823";
const sourceEnvironment = "source-environment-must-not-transfer-2209d301";
let sourceDaemon;
let targetDaemon;
let claudeAcceptance;

try {
  await Promise.all(
    [sourceData, targetData, sourceCodexHome, targetCodexHome, targetRoot].map((path) =>
      mkdir(path, { recursive: true, mode: 0o700 }),
    ),
  );
  await setupGitRepository();

  const appServer = createCodexRelocationAppServer();
  const sourceHarness = {
    binaryPath: codexBinary,
    codexHome: sourceCodexHome,
    cwd: sourceWorkspace,
  };
  const codexVersion = await appServer.version(sourceHarness);
  assert.ok(
    VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS.includes(codexVersion),
    `Installed Codex ${codexVersion} is not exact-relocation allow-listed.`,
  );
  const threadIds = [];
  for (const label of ["success", "rollback-retry", "source-restart"]) {
    const created = await appServer.createThreadWithItems(
      sourceHarness,
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `two-daemon ${label} history` }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `two-daemon ${label} acknowledged` }],
        },
      ],
      `Two daemon ${label}`,
    );
    threadIds.push(created.threadId);
  }
  await writeFile(
    join(sourceCodexHome, "auth.json"),
    `${JSON.stringify({ OPENAI_API_KEY: sourceSecret })}\n`,
    { mode: 0o600 },
  );
  await writeFile(join(sourceCodexHome, "config.toml"), `model = "${sourceConfig}"\n`, {
    mode: 0o600,
  });
  seedSourceDatabase(threadIds);

  targetDaemon = startDaemon({
    dataDir: targetData,
    codexHome: targetCodexHome,
    hostId: targetHostId,
    port: targetPort,
    allowedRoot: targetRoot,
  });
  sourceDaemon = startDaemon({
    dataDir: sourceData,
    codexHome: sourceCodexHome,
    hostId: sourceHostId,
    port: sourcePort,
    allowedRoot: root,
    environmentSentinel: sourceEnvironment,
  });
  await Promise.all([waitReady(sourceAddress), waitReady(targetAddress)]);
  await pairDaemons();

  claudeAcceptance = await verifyClaudePtyRelocation();

  const successTarget = join(targetRoot, "different-success-path");
  const success = await startRelocation("session-success", successTarget, "accept-success");
  const completedSuccess = await waitForOperation(success.id, "completed");
  assert.equal(completedSuccess.continuityMode, "exact");
  assert.equal(completedSuccess.targetAdapterSessionId, threadIds[0]);
  assert.match(String(completedSuccess.providerMetadata?.validationNonceSha256), /^[a-f0-9]{64}$/);
  await assertWorkspaceState(successTarget);

  const retryTarget = join(targetRoot, "occupied-then-retried");
  const rollback = await startRelocation("session-rollback", retryTarget, "accept-rollback");
  await waitForOperationToLeavePreflight(rollback.id);
  // Race a blocker into the target only after signed source/target preflight
  // succeeds. Workspace transfer then fails post-quiesce and must run the real
  // target cleanup + source resume/cleanup rollback hooks.
  await mkdir(retryTarget, { recursive: true });
  await writeFile(join(retryTarget, "blocker"), "occupied");
  const failed = await waitForOperation(rollback.id, "failed");
  assert.equal(failed.failurePhase, "transferring");
  assert.ok(failed.rolledBackAt, "pre-commit failure must complete rollback");
  assert.equal(failed.committedAt, undefined);

  await stopDaemon(targetDaemon);
  targetDaemon = startDaemon({
    dataDir: targetData,
    codexHome: targetCodexHome,
    hostId: targetHostId,
    port: targetPort,
    allowedRoot: targetRoot,
  });
  await waitReady(targetAddress);
  await rm(retryTarget, { recursive: true, force: true });
  await json(`${sourceAddress}/api/session-relocations/${encodeURIComponent(rollback.id)}/retry`, {
    method: "POST",
  });
  const retried = await waitForOperation(rollback.id, "completed");
  assert.equal(retried.attempt, 2);
  assert.equal(retried.continuityMode, "exact");
  assert.equal(retried.targetAdapterSessionId, threadIds[1]);
  await assertWorkspaceState(retryTarget);

  const restartTarget = join(targetRoot, "source-restart-recovery");
  const restartBlob = join(sourceWorkspace, "large-untracked.bin");
  await writeFile(restartBlob, "");
  await truncate(restartBlob, 96 * 1024 * 1024);
  const restarting = await startRelocation(
    "session-restart",
    restartTarget,
    "accept-source-restart",
  );
  assert.equal(restarting.phase, "preflight");
  await stopDaemon(sourceDaemon);
  sourceDaemon = startDaemon({
    dataDir: sourceData,
    codexHome: sourceCodexHome,
    hostId: sourceHostId,
    port: sourcePort,
    allowedRoot: root,
    environmentSentinel: sourceEnvironment,
  });
  await waitReady(sourceAddress);
  const recovered = await waitForOperation(restarting.id, "completed", 180_000);
  assert.equal(recovered.continuityMode, "exact");
  assert.equal(recovered.targetAdapterSessionId, threadIds[2]);
  assert.ok((await stat(join(restartTarget, "large-untracked.bin"))).size === 96 * 1024 * 1024);

  const staleAttempt = await json(
    `${sourceAddress}/api/session-relocations`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: "stale-source-reclaim",
        sessionId: "session-restart",
        targetHostId,
        expectedPlacementEpoch: 0,
      }),
    },
    false,
  );
  assert.equal(staleAttempt.status, 409);
  const sourceLocal = await json(`${sourceAddress}/api/sessions?scope=local`);
  assert.equal(
    sourceLocal.some((session) => session.id === "session-restart"),
    false,
  );
  const fleet = await json(`${sourceAddress}/api/sessions`);
  const fleetSession = fleet.find((session) => session.id === "session-restart");
  assert.equal(fleetSession?.hostId, targetHostId);
  assert.equal(sessionPlacement(fleetSession).ownerHostId, targetHostId);
  assert.equal(sessionPlacement(fleetSession).epoch, 1);
  assert.equal(sessionPlacement(fleetSession).conflictingOwnerHostIds, undefined);
  const conflict = reconcileSessionPlacements([
    fleetSession,
    {
      ...fleetSession,
      hostId: sourceHostId,
      placement: { ownerHostId: sourceHostId, epoch: 1 },
    },
  ])[0];
  assert.deepEqual(conflict.placement?.conflictingOwnerHostIds, [sourceHostId, targetHostId]);

  const audit = await auditTargetArtifacts();
  assert.equal(audit.forbiddenMatches.length, 0, audit.forbiddenMatches.join("\n"));
  const sourceDb = new Database(join(sourceData, "agent-canvas.sqlite"), { readonly: true });
  const sourceRows = sourceDb
    .prepare(
      "SELECT id, host_id, placement_owner_host_id, placement_epoch FROM sessions WHERE id LIKE 'session-%' ORDER BY id",
    )
    .all();
  sourceDb.close();
  assert.equal(
    sourceRows.every(
      (row) => row.host_id === targetHostId && row.placement_owner_host_id === targetHostId,
    ),
    true,
  );

  console.log(
    JSON.stringify(
      {
        acceptance: "two-daemon-signed-http-rpc",
        source: { hostId: sourceHostId, port: sourcePort, restarted: true },
        target: { hostId: targetHostId, port: targetPort, restarted: true },
        codex: { version: codexVersion, boundary: "real codex app-server", exact: 3 },
        claude: claudeAcceptance,
        operations: {
          completed: 8,
          claudeExactMoves: 4,
          inducedRollback: 1,
          retriedAfterTargetRestart: true,
          recoveredAfterSourceRestart: true,
          targetRestartedForClaudeReplayGate: true,
        },
        workspace: {
          githubBaseline: githubOrigin,
          githubCliVersion: run("gh", ["--version"]).split(/\r?\n/u)[0],
          githubWrites: 0,
          dirty: true,
          staged: true,
          untracked: true,
          unpushed: true,
          differingTargetPaths: true,
          largeRestartBlobBytes: 96 * 1024 * 1024,
        },
        fencing: {
          staleSourceRejected: true,
          fleetOwner: targetHostId,
          epoch: 1,
          equalEpochConflictDetected: true,
        },
        validationNonces: [
          completedSuccess.providerMetadata?.validationNonceSha256,
          retried.providerMetadata?.validationNonceSha256,
          recovered.providerMetadata?.validationNonceSha256,
        ],
        artifactAudit: audit,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error("Two-daemon relocation acceptance failed.");
  console.error(error);
  if (sourceDaemon?.logs) console.error(`SOURCE LOGS\n${sourceDaemon.logs()}`);
  if (targetDaemon?.logs) console.error(`TARGET LOGS\n${targetDaemon.logs()}`);
  process.exitCode = 1;
} finally {
  await Promise.all([stopDaemon(sourceDaemon), stopDaemon(targetDaemon)]);
  if (!process.exitCode) await rm(root, { recursive: true, force: true });
  else console.error(`Acceptance artifacts retained at ${root}`);
}

async function verifyClaudePtyRelocation() {
  const nonce = `CLAUDE-PTY-${randomUUID().slice(0, 8)}`;
  const sourceMarker = `SOURCE_${nonce}`;
  const targetMarker = `TARGET_RECALLED_${nonce}`;
  const created = await json(`${sourceAddress}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contextId: "source-context",
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-code",
      mode: "real",
      title: "Two-daemon Claude PTY relocation acceptance",
      prompt: `Remember the relocation nonce ${nonce}. Reply exactly ${sourceMarker}. Do not use tools.`,
      launchOptions: { runtimeMode: "approval-required" },
    }),
  });
  const sessionId = created.session.id;
  const sourceTurn = await waitForClaudeTurn(sourceAddress, sessionId, 0, sourceMarker, 180_000);
  const sourceSessions = await json(`${sourceAddress}/api/sessions?scope=local`);
  const sourceSession = sourceSessions.find((session) => session.id === sessionId);
  assert.equal(sourceSession?.transport, "claude-pty");
  assert.equal(sourceSession?.adapterSessionId, sessionId);

  const targetWorkspacePath = join(targetRoot, "claude-pty-exact");
  const operation = await startRelocation(
    sessionId,
    targetWorkspacePath,
    `accept-claude-pty-${nonce}`,
  );
  const completed = await waitForOperation(operation.id, "completed", 180_000);
  assert.equal(completed.continuityMode, "exact");
  assert.equal(completed.targetAdapterSessionId, sessionId);
  assert.equal(completed.providerMetadata?.provider?.transport, "claude-pty");
  assert.equal(completed.providerMetadata?.provider?.format, "claude-native-jsonl@1");
  await assertWorkspaceState(targetWorkspacePath);
  const [sourceLocalAfterCommit, targetLocalAfterCommit] = await Promise.all([
    json(`${sourceAddress}/api/sessions?scope=local`),
    json(`${targetAddress}/api/sessions?scope=local`),
  ]);
  assert.equal(
    sourceLocalAfterCommit.some((session) => session.id === sessionId),
    false,
  );
  const targetSession = targetLocalAfterCommit.find((session) => session.id === sessionId);
  assert.ok(targetSession, "Claude PTY target session is missing after placement commit.");
  assert.equal(sessionPlacement(targetSession).ownerHostId, targetHostId);
  assert.equal(sessionPlacement(targetSession).epoch, 1);

  // A different target path is intentionally a new Claude trust boundary. Let
  // the resumed PTY surface that real TUI gate, approve it explicitly, and wait
  // until the imported source history is visible before sending a new turn.
  // This avoids racing user input into the folder-trust selector itself.
  const targetReady = await waitForClaudeHistoryOnTarget(
    targetAddress,
    sessionId,
    sourceMarker,
    180_000,
  );

  await json(`${targetAddress}/api/sessions/${encodeURIComponent(sessionId)}/follow-ups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "What relocation nonce did I ask you to remember before relocation? Reply exactly TARGET_RECALLED_<that nonce>. Do not use tools.",
    }),
  });
  const targetTurn = await waitForClaudeTurn(
    targetAddress,
    sessionId,
    targetReady.cursor,
    targetMarker,
    180_000,
  );
  await fetch(`${targetAddress}/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: "POST",
  }).catch(() => undefined);

  const fleetAfterRelocation = await json(`${sourceAddress}/api/sessions`);
  const relocatedSession = fleetAfterRelocation.find((session) => session.id === sessionId);
  assert.ok(relocatedSession, "Relocated Claude PTY session is missing from the fleet read model.");
  const workspaceCopies = relocatedSession.contextSnapshot?.workspaceCopies ?? [];
  const sourceCopy = workspaceCopies.find((copy) => copy.contextId === "source-context");
  const firstTargetCopy = workspaceCopies.find(
    (copy) => copy.hostId === targetHostId && copy.path === targetWorkspacePath,
  );
  assert.equal(sourceCopy?.managedBy, "user");
  assert.ok(firstTargetCopy, "Relocated Claude PTY target is missing from workspace lineage.");
  assert.equal(firstTargetCopy.managedBy, "agent-canvas");
  assert.equal(firstTargetCopy.type, "controlled_workspace");

  const reverseWorkspacePath = join(root, "claude-pty-return-managed");
  const reverse = await startRelocationAt({
    address: targetAddress,
    sessionId,
    targetHostId: sourceHostId,
    targetWorkspacePath: reverseWorkspacePath,
    idempotencyKey: `accept-claude-reverse-${nonce}`,
    expectedPlacementEpoch: 1,
  });
  const completedReverse = await waitForOperationAt(
    targetAddress,
    reverse.id,
    "completed",
    180_000,
  );
  assert.equal(completedReverse.continuityMode, "exact");
  assert.equal(completedReverse.targetAdapterSessionId, sessionId);
  await assertWorkspaceState(reverseWorkspacePath);

  const forwardWorkspacePath = join(targetRoot, "claude-pty-forward-managed");
  const forward = await startRelocationAt({
    address: sourceAddress,
    sessionId,
    targetHostId,
    targetWorkspacePath: forwardWorkspacePath,
    idempotencyKey: `accept-claude-forward-${nonce}`,
    expectedPlacementEpoch: 2,
  });
  const completedForward = await waitForOperationAt(
    sourceAddress,
    forward.id,
    "completed",
    180_000,
  );
  assert.equal(completedForward.continuityMode, "exact");
  assert.equal(completedForward.targetAdapterSessionId, sessionId);
  await assertWorkspaceState(forwardWorkspacePath);

  const targetLocalBeforeCleanup = await json(`${targetAddress}/api/sessions?scope=local`);
  const authoritativeBeforeCleanup = targetLocalBeforeCleanup.find(
    (session) => session.id === sessionId,
  );
  assert.ok(authoritativeBeforeCleanup, "Authoritative target session is missing before cleanup.");
  assert.equal(sessionPlacement(authoritativeBeforeCleanup).ownerHostId, targetHostId);
  assert.equal(sessionPlacement(authoritativeBeforeCleanup).epoch, 3);
  const authoritativeCopies = authoritativeBeforeCleanup.contextSnapshot?.workspaceCopies ?? [];
  const reverseCopy = authoritativeCopies.find((copy) => copy.path === reverseWorkspacePath);
  assert.ok(reverseCopy, "Reverse relocation copy is missing from authoritative lineage.");

  // Initiate from the stale source coordinator after authority has moved to the
  // target. The request must route to the authoritative daemon, which removes
  // the superseded target-local copy and writes the tombstone into its ledger.
  const cleanupRequest = await json(`${sourceAddress}/api/context-cleanups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idempotencyKey: `accept-claude-cleanup-${nonce}`,
      contextId: firstTargetCopy.contextId,
      contextHint: firstTargetCopy,
      ownerSessionId: sessionId,
      cleanupIntent: "delete",
      discardChanges: true,
    }),
  });
  assert.equal(cleanupRequest.operation.hostId, targetHostId);
  const cleaned = await waitForWorkspaceCleanupAt(
    targetAddress,
    cleanupRequest.operation.id,
    "cleaned",
    60_000,
  );
  assert.equal(cleaned.contextId, firstTargetCopy.contextId);
  assert.equal(cleaned.removed, true);
  assert.equal(await exists(targetWorkspacePath), false);
  assert.equal(await exists(sourceWorkspace), true);
  await assertWorkspaceState(sourceWorkspace);

  const targetAfterFirstCleanup = (await json(`${targetAddress}/api/sessions?scope=local`)).find(
    (session) => session.id === sessionId,
  );
  const firstRemovedAt = targetAfterFirstCleanup?.contextSnapshot?.workspaceCopies?.find(
    (copy) => copy.contextId === firstTargetCopy.contextId,
  )?.removedAt;
  assert.match(String(firstRemovedAt), /^\d{4}-\d{2}-\d{2}T/);

  // The superseded reverse copy is dirty. Queue its explicit discard while its
  // host is offline, then prove the durable operation retries after reconnect.
  await stopDaemon(sourceDaemon);
  const offlineCleanupRequest = await json(`${targetAddress}/api/context-cleanups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idempotencyKey: `accept-claude-offline-cleanup-${nonce}`,
      contextId: reverseCopy.contextId,
      contextHint: reverseCopy,
      ownerSessionId: sessionId,
      cleanupIntent: "discarded",
      discardChanges: true,
    }),
  });
  const deferredCleanup = await waitForWorkspaceCleanupDeferred(
    targetAddress,
    offlineCleanupRequest.operation.id,
    30_000,
  );
  assert.equal(deferredCleanup.phase, "queued");
  assert.match(String(deferredCleanup.nextAttemptAt), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await exists(reverseWorkspacePath), true);

  sourceDaemon = startDaemon({
    dataDir: sourceData,
    codexHome: sourceCodexHome,
    hostId: sourceHostId,
    port: sourcePort,
    allowedRoot: root,
    environmentSentinel: sourceEnvironment,
  });
  await waitReady(sourceAddress);
  const offlineCleaned = await waitForWorkspaceCleanupAt(
    targetAddress,
    offlineCleanupRequest.operation.id,
    "cleaned",
    120_000,
  );
  assert.equal(offlineCleaned.removed, true);
  assert.equal(await exists(reverseWorkspacePath), false);

  const targetAfterOfflineCleanup = (await json(`${targetAddress}/api/sessions?scope=local`)).find(
    (session) => session.id === sessionId,
  );
  const reverseRemovedAt = targetAfterOfflineCleanup?.contextSnapshot?.workspaceCopies?.find(
    (copy) => copy.contextId === reverseCopy.contextId,
  )?.removedAt;
  assert.match(String(reverseRemovedAt), /^\d{4}-\d{2}-\d{2}T/);

  const finalWorkspacePath = join(root, "claude-pty-final-managed");
  const finalMove = await startRelocationAt({
    address: targetAddress,
    sessionId,
    targetHostId: sourceHostId,
    targetWorkspacePath: finalWorkspacePath,
    idempotencyKey: `accept-claude-final-${nonce}`,
    expectedPlacementEpoch: 3,
  });
  const completedFinalMove = await waitForOperationAt(
    targetAddress,
    finalMove.id,
    "completed",
    180_000,
  );
  assert.equal(completedFinalMove.continuityMode, "exact");
  assert.equal(completedFinalMove.targetAdapterSessionId, sessionId);
  await assertWorkspaceState(finalWorkspacePath);
  const sourceAfterFinalMove = (await json(`${sourceAddress}/api/sessions?scope=local`)).find(
    (session) => session.id === sessionId,
  );
  assert.ok(sourceAfterFinalMove, "Final authoritative source session is missing.");
  assert.equal(sessionPlacement(sourceAfterFinalMove).ownerHostId, sourceHostId);
  assert.equal(sessionPlacement(sourceAfterFinalMove).epoch, 4);
  const finalCopies = sourceAfterFinalMove.contextSnapshot?.workspaceCopies ?? [];
  assert.equal(
    finalCopies.find((copy) => copy.contextId === firstTargetCopy.contextId)?.removedAt,
    firstRemovedAt,
  );
  assert.equal(
    finalCopies.find((copy) => copy.contextId === reverseCopy.contextId)?.removedAt,
    reverseRemovedAt,
  );

  // Restart only the target with the fail-safe exact-continuity kill switch.
  // Provider execution still uses the installed Claude binary, so this exercises
  // the real PTY while deterministically forcing the compatibility gate to
  // choose replay and a new native session identity.
  await stopDaemon(targetDaemon);
  targetDaemon = startDaemon({
    dataDir: targetData,
    codexHome: targetCodexHome,
    hostId: targetHostId,
    port: targetPort,
    allowedRoot: targetRoot,
    forceClaudeReplay: true,
  });
  await waitReady(targetAddress);
  const replay = await verifyClaudePtyReplayRelocation();

  return {
    version: run("claude", ["--version"]).trim(),
    boundary: "real Claude Code PTY via rmux and signed daemon relocation RPC",
    transport: "claude-pty",
    continuityMode: completed.continuityMode,
    sameNativeSessionId: completed.targetAdapterSessionId === sessionId,
    sourceTurnStopReason: sourceTurn.stopReason,
    targetTurnStopReason: targetTurn.stopReason,
    folderTrustApprovals: sourceTurn.approvals + targetReady.approvals + targetTurn.approvals,
    historyNonceRecalled: true,
    workspaceLineageCleanup: {
      queuedOnHost: sourceHostId,
      removedOnHost: cleaned.hostId,
      removedManagedTarget: cleaned.removed,
      retainedUserSource: true,
      dirtyTargetExplicitlyDiscarded: cleaned.discardChanges,
      authoritativeRemovedAt: firstRemovedAt,
      offlineCleanupRetried: offlineCleaned.attempt > 1,
      offlineRemovedAt: reverseRemovedAt,
      tombstonesPreservedThroughNextRelocation: true,
    },
    replay,
  };
}

async function verifyClaudePtyReplayRelocation() {
  const nonce = `CLAUDE-REPLAY-${randomUUID().slice(0, 8)}`;
  const sourceMarker = `SOURCE_${nonce}`;
  const targetMarker = `TARGET_RECALLED_${nonce}`;
  const created = await json(`${sourceAddress}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contextId: "source-context",
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-code",
      mode: "real",
      title: "Two-daemon Claude PTY replay acceptance",
      prompt: `Remember the replay nonce ${nonce}. Reply exactly ${sourceMarker}. Do not use tools.`,
      launchOptions: { runtimeMode: "approval-required" },
    }),
  });
  const sessionId = created.session.id;
  const sourceTurn = await waitForClaudeTurn(sourceAddress, sessionId, 0, sourceMarker, 180_000);
  const sourceSessions = await json(`${sourceAddress}/api/sessions?scope=local`);
  const sourceSession = sourceSessions.find((session) => session.id === sessionId);
  assert.equal(sourceSession?.transport, "claude-pty");
  assert.equal(sourceSession?.adapterSessionId, sessionId);

  const targetWorkspacePath = join(targetRoot, "claude-pty-replay");
  const operation = await startRelocation(
    sessionId,
    targetWorkspacePath,
    `accept-claude-pty-replay-${nonce}`,
  );
  const completed = await waitForOperation(operation.id, "completed", 180_000);
  assert.equal(completed.continuityMode, "replay");
  assert.ok(completed.targetAdapterSessionId, "Claude PTY replay returned no native session id.");
  assert.notEqual(completed.targetAdapterSessionId, sessionId);
  assert.equal(completed.providerMetadata?.provider?.transport, "claude-pty");
  await assertWorkspaceState(targetWorkspacePath);

  const targetReady = await waitForClaudeReplayReady(
    targetAddress,
    sessionId,
    sourceMarker,
    180_000,
  );
  await json(`${targetAddress}/api/sessions/${encodeURIComponent(sessionId)}/follow-ups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "What replay nonce was carried in the source history? Reply exactly TARGET_RECALLED_<that nonce>. Do not use tools.",
    }),
  });
  const targetTurn = await waitForClaudeTurn(
    targetAddress,
    sessionId,
    targetReady.cursor,
    targetMarker,
    180_000,
  );
  await fetch(`${targetAddress}/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: "POST",
  }).catch(() => undefined);

  return {
    targetReportedVersion: "forced-replay",
    continuityMode: completed.continuityMode,
    createdNewNativeSessionId: completed.targetAdapterSessionId !== sessionId,
    sourceTurnStopReason: sourceTurn.stopReason,
    targetTurnStopReason: targetTurn.stopReason,
    folderTrustApprovals: sourceTurn.approvals + targetReady.approvals + targetTurn.approvals,
    replayPromptContainedSourceHistory: true,
    historyNonceRecalled: true,
  };
}

async function waitForClaudeReplayReady(address, sessionId, sourceMarker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let cursor = 0;
  let replayPromptContainedSourceHistory = false;
  let replayTurnFinished = false;
  const approvedRequests = new Set();
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "message_chunk" && event.text.includes(sourceMarker)) {
        replayPromptContainedSourceHistory = true;
      }
      if (event.type === "turn_finished") replayTurnFinished = true;
      if (event.type === "approval_request" && !approvedRequests.has(event.requestId)) {
        approvedRequests.add(event.requestId);
        await json(`${address}/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "Acceptance harness approved the replay target folder-trust prompt.",
          }),
        });
      }
      if (isClaudeAuthenticationFailure(event.text ?? event.message ?? "")) {
        throw new Error(`Claude PTY replay authentication failed: ${event.text ?? event.message}`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Claude PTY replay failed during target startup: ${event.message}`);
      }
    }
    if (replayPromptContainedSourceHistory && replayTurnFinished) {
      return { cursor, approvals: approvedRequests.size };
    }
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for real Claude PTY replay history ${sourceMarker}.`);
}

async function waitForClaudeHistoryOnTarget(address, sessionId, sourceMarker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let cursor = 0;
  let importedSourceHistory = false;
  let resumedSessionStarted = false;
  const approvedRequests = new Set();
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.text.includes(sourceMarker)
      ) {
        importedSourceHistory = true;
      }
      if (event.type === "notice" && event.text.startsWith("Transcript: ")) {
        resumedSessionStarted = true;
      }
      if (event.type === "approval_request" && !approvedRequests.has(event.requestId)) {
        approvedRequests.add(event.requestId);
        await json(`${address}/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "Acceptance harness approved the explicit target folder-trust prompt.",
          }),
        });
      }
      if (isClaudeAuthenticationFailure(event.text ?? event.message ?? "")) {
        throw new Error(`Claude PTY authentication failed: ${event.text ?? event.message}`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Claude PTY failed while resuming target history: ${event.message}`);
      }
    }
    if (importedSourceHistory && resumedSessionStarted) {
      await Bun.sleep(250);
      return { cursor, approvals: approvedRequests.size };
    }
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for imported Claude PTY history ${sourceMarker}.`);
}

async function waitForClaudeTurn(address, sessionId, afterSequence, marker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let cursor = afterSequence;
  let assistantText = "";
  let sawTurn = false;
  let stopReason;
  let finishedAt;
  const approvedRequests = new Set();
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") {
        assistantText += event.text;
      }
      if (event.type === "approval_request" && !approvedRequests.has(event.requestId)) {
        approvedRequests.add(event.requestId);
        await json(`${address}/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "Acceptance harness approved the explicit Claude folder-trust prompt.",
          }),
        });
      }
      if (isClaudeAuthenticationFailure(event.text ?? event.message ?? "")) {
        throw new Error(`Claude PTY authentication failed: ${event.text ?? event.message}`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Claude PTY failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        stopReason = event.stopReason;
        finishedAt = Date.now();
      }
    }
    if (finishedAt && assistantText.includes(marker)) {
      return {
        cursor,
        assistantText: assistantText.trim(),
        stopReason,
        approvals: approvedRequests.size,
      };
    }
    if (finishedAt && Date.now() - finishedAt > 5_000) {
      throw new Error(`Claude PTY turn finished without ${marker}: ${assistantText.trim()}`);
    }
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for Claude PTY marker ${marker}.`);
}

function isClaudeAuthenticationFailure(value) {
  return (
    /oauth access token has expired/iu.test(value) ||
    /\b401\b.{0,120}\b(?:unauthorized|oauth|authentication|token)\b/iu.test(value)
  );
}

async function setupGitRepository() {
  const githubSlug = new URL(githubOrigin).pathname.replace(/^\/+|\.git$/gu, "");
  const githubCredential = githubCliCredentialForRepository(githubSlug);
  run(
    "gh",
    ["repo", "clone", githubSlug, sourceWorkspace, "--", "--no-checkout", "--no-local"],
    githubCredential.env,
  );
  run("git", ["-C", sourceWorkspace, "config", "user.email", "relocation@example.test"]);
  run("git", ["-C", sourceWorkspace, "config", "user.name", "Relocation Acceptance"]);
  const defaultRef = run("git", [
    "-C",
    sourceWorkspace,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
  ]).trim();
  run("git", [
    "-C",
    sourceWorkspace,
    "checkout",
    "-b",
    "agent-canvas-relocation-acceptance",
    defaultRef,
  ]);
  const stateRoot = join(sourceWorkspace, "relocation-acceptance-state");
  await mkdir(stateRoot, { recursive: true });
  await Bun.write(join(stateRoot, "tracked.txt"), "baseline\n");
  run("git", ["-C", sourceWorkspace, "add", "relocation-acceptance-state/tracked.txt"]);
  run("git", ["-C", sourceWorkspace, "commit", "-m", "relocation acceptance baseline"]);
  await Bun.write(join(stateRoot, "unpushed.txt"), "unpushed commit\n");
  run("git", ["-C", sourceWorkspace, "add", "relocation-acceptance-state/unpushed.txt"]);
  run("git", ["-C", sourceWorkspace, "commit", "-m", "unpushed"]);
  await Bun.write(join(stateRoot, "staged.txt"), "staged state\n");
  run("git", ["-C", sourceWorkspace, "add", "relocation-acceptance-state/staged.txt"]);
  await Bun.write(join(stateRoot, "tracked.txt"), "baseline\ndirty state\n");
  await Bun.write(join(stateRoot, "untracked.txt"), "untracked state\n");
}

function seedSourceDatabase(threadIds) {
  const database = new Database(join(sourceData, "agent-canvas.sqlite"));
  initializeDaemonDatabase(database);
  const timestamp = new Date().toISOString();
  database
    .prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("local-phase-1", "Relocation acceptance", timestamp, timestamp);
  persistContext(database, {
    id: "source-context",
    hostId: sourceHostId,
    path: sourceWorkspace,
    type: "repo_main",
    label: "Two-daemon source",
    repo: {
      root: sourceWorkspace,
      branch: "agent-canvas-relocation-acceptance",
      remote: githubOrigin,
    },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: timestamp,
    lastUsedAt: timestamp,
  });
  for (const [index, id] of ["session-success", "session-rollback", "session-restart"].entries()) {
    insertSession(database, {
      id,
      hostId: sourceHostId,
      placement: { ownerHostId: sourceHostId, epoch: 0 },
      contextId: "source-context",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: `Two daemon ${id}`,
      prompt: `two-daemon ${id} history`,
      launchOptions: { runtimeMode: "approval-required" },
      adapterSessionId: threadIds[index],
      contextSnapshot: {
        contextId: "source-context",
        label: "Two-daemon source",
        path: sourceWorkspace,
        type: "repo_main",
        repoRoot: sourceWorkspace,
        repoRemote: githubOrigin,
        branch: "agent-canvas-relocation-acceptance",
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    upsertProviderSessionBinding(database, {
      sessionId: id,
      providerInstanceId: "codex-app-server",
      adapterSessionId: threadIds[index],
      status: "running",
    });
  }
  database.close();
}

function startDaemon({
  dataDir,
  codexHome,
  hostId,
  port,
  allowedRoot,
  environmentSentinel,
  forceClaudeReplay,
}) {
  let output = "";
  const proc = Bun.spawn([process.execPath, "packages/daemon/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: allowedRoot,
      CODEX_HOME: codexHome,
      RELOCATION_ENV_SENTINEL: environmentSentinel ?? "",
      AGENT_CANVAS_CLAUDE_RELOCATION_FORCE_REPLAY: forceClaudeReplay ? "1" : "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [proc.stdout, proc.stderr]) {
    void (async () => {
      for await (const chunk of stream) {
        output = `${output}${Buffer.from(chunk).toString("utf8")}`.slice(-64 * 1024);
      }
    })();
  }
  return { proc, logs: () => output };
}

async function stopDaemon(daemon) {
  if (!daemon?.proc || daemon.proc.exitCode !== null) return;
  daemon.proc.kill("SIGTERM");
  await Promise.race([daemon.proc.exited, Bun.sleep(5_000)]);
  if (daemon.proc.exitCode === null) daemon.proc.kill("SIGKILL");
}

async function waitReady(address) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const identity = await json(`${address}/api/identity`);
      if (identity.host?.id) return identity;
    } catch {
      // Startup is still in progress.
    }
    await Bun.sleep(100);
  }
  throw new Error(`Daemon did not become ready: ${address}`);
}

async function pairDaemons() {
  const token = await json(`${targetAddress}/api/pairing/token`, { method: "POST" });
  const response = await json(`${sourceAddress}/api/hosts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      address: targetAddress,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "unused-for-token-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [targetRoot],
        allowedRuntimeAdapters: ["claude-code", "codex-cli"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    }),
  });
  assert.equal(response.host.id, targetHostId);
  const sourceHosts = await json(`${sourceAddress}/api/hosts`);
  const targetHosts = await json(`${targetAddress}/api/hosts`);
  assert.equal(
    sourceHosts.some((host) => host.id === targetHostId),
    true,
  );
  assert.equal(
    targetHosts.some((host) => host.id === sourceHostId),
    true,
  );
}

async function startRelocation(sessionId, targetWorkspacePath, idempotencyKey) {
  return startRelocationAt({
    address: sourceAddress,
    sessionId,
    targetHostId,
    targetWorkspacePath,
    idempotencyKey,
    expectedPlacementEpoch: 0,
  });
}

async function startRelocationAt({
  address,
  sessionId,
  targetHostId: requestedTargetHostId,
  targetWorkspacePath,
  idempotencyKey,
  expectedPlacementEpoch,
}) {
  const response = await json(`${address}/api/session-relocations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idempotencyKey,
      sessionId,
      targetHostId: requestedTargetHostId,
      targetWorkspacePath,
      expectedPlacementEpoch,
    }),
  });
  return response.operation;
}

async function waitForOperation(operationId, expectedPhase, timeoutMs = 120_000) {
  return waitForOperationAt(sourceAddress, operationId, expectedPhase, timeoutMs);
}

async function waitForOperationAt(address, operationId, expectedPhase, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let operation;
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/session-relocations/${encodeURIComponent(operationId)}`,
    );
    operation = response.operation;
    if (operation.phase === expectedPhase) return operation;
    if (operation.phase === "failed" && expectedPhase !== "failed") {
      throw new Error(`Relocation ${operationId} failed: ${operation.error}`);
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `Relocation ${operationId} did not reach ${expectedPhase}; last phase=${operation?.phase}.`,
  );
}

async function waitForOperationToLeavePreflight(operationId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await json(
      `${sourceAddress}/api/session-relocations/${encodeURIComponent(operationId)}`,
    );
    if (response.operation.phase !== "preflight") return response.operation;
    await Bun.sleep(5);
  }
  throw new Error(`Relocation ${operationId} did not leave preflight.`);
}

async function waitForWorkspaceCleanupAt(address, operationId, expectedPhase, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let operation;
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/context-cleanups/${encodeURIComponent(operationId)}`,
    );
    operation = response.operation;
    if (operation.phase === expectedPhase) return operation;
    if (operation.phase === "failed" && expectedPhase !== "failed") {
      throw new Error(`Workspace cleanup ${operationId} failed: ${operation.error}`);
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `Workspace cleanup ${operationId} did not reach ${expectedPhase}; last phase=${operation?.phase}.`,
  );
}

async function waitForWorkspaceCleanupDeferred(address, operationId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let operation;
  while (Date.now() < deadline) {
    const response = await json(
      `${address}/api/context-cleanups/${encodeURIComponent(operationId)}`,
    );
    operation = response.operation;
    if (operation.phase === "queued" && operation.nextAttemptAt) return operation;
    if (operation.phase === "failed" || operation.phase === "canceled") {
      throw new Error(
        `Workspace cleanup ${operationId} did not defer safely: ${operation.error ?? operation.phase}`,
      );
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `Workspace cleanup ${operationId} was not durably deferred; last phase=${operation?.phase}.`,
  );
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function assertWorkspaceState(path) {
  const stateRoot = join(path, "relocation-acceptance-state");
  assert.equal(await readFile(join(stateRoot, "tracked.txt"), "utf8"), "baseline\ndirty state\n");
  assert.equal(await readFile(join(stateRoot, "staged.txt"), "utf8"), "staged state\n");
  assert.equal(await readFile(join(stateRoot, "untracked.txt"), "utf8"), "untracked state\n");
  assert.equal(await readFile(join(stateRoot, "unpushed.txt"), "utf8"), "unpushed commit\n");
  const log = run("git", ["-C", path, "log", "-1", "--pretty=%s"]);
  assert.equal(log.trim(), "unpushed");
  const status = run("git", ["-C", path, "status", "--porcelain"]);
  assert.match(status, /M relocation-acceptance-state\/tracked\.txt/);
  assert.match(status, /A {2}relocation-acceptance-state\/staged\.txt/);
  assert.match(status, /\?\? relocation-acceptance-state\/untracked\.txt/);
}

async function auditTargetArtifacts() {
  const roots = [
    join(targetData, "content"),
    join(targetData, "session-relocations"),
    join(targetData, "session-workspace-relocations"),
    targetCodexHome,
  ];
  const files = [];
  for (const auditRoot of roots) await collectFiles(auditRoot, files);
  const forbiddenMatches = [];
  let bytes = 0;
  for (const path of files) {
    let value;
    try {
      value = await readFile(path);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    bytes += value.byteLength;
    const text = value.toString("utf8");
    for (const forbidden of [sourceSecret, sourceConfig, sourceEnvironment]) {
      if (text.includes(forbidden)) forbiddenMatches.push(`${path}: contains ${forbidden}`);
    }
    if (["auth.json", "config.toml"].includes(basename(path))) {
      forbiddenMatches.push(`${path}: copied provider auth/config filename`);
    }
  }
  return {
    files: files.length,
    bytes,
    sha256: createHash("sha256").update(files.sort().join("\n")).digest("hex"),
    forbiddenMatches,
    credentialsTransferred: false,
    providerConfigTransferred: false,
    environmentTransferred: false,
  };
}

async function collectFiles(path, output) {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await collectFiles(child, output);
    else if (entry.isFile()) output.push(child);
  }
}

async function json(url, init = {}, throwOnError = true) {
  const response = await fetch(url, init);
  const text = await response.text();
  const body = text ? JSON.parse(text) : undefined;
  if (!response.ok && throwOnError) {
    const error = new Error(body?.error ?? `${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return throwOnError ? body : { status: response.status, body };
}

function githubCliCredentialForRepository(repository) {
  const status = JSON.parse(run("gh", ["auth", "status", "--json", "hosts"]));
  const accounts = status.hosts?.["github.com"] ?? [];
  for (const account of accounts) {
    if (account.state !== "success" || !/^[a-zA-Z0-9-]+$/u.test(account.login ?? "")) continue;
    const token = run("gh", [
      "auth",
      "token",
      "--hostname",
      "github.com",
      "--user",
      account.login,
    ]).trim();
    if (!token) continue;
    const env = { ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: "1" };
    const probe = Bun.spawnSync(["gh", "repo", "view", repository, "--json", "nameWithOwner"], {
      cwd: repoRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode === 0) return { login: account.login, env };
  }
  throw new Error(`No target-local GitHub CLI account can read ${repository}.`);
}

function run(command, args, env = process.env) {
  const result = Bun.spawnSync([command, ...args], {
    cwd: repoRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${result.stderr.toString("utf8").trim()}`,
    );
  }
  return result.stdout.toString("utf8");
}

async function freePort() {
  const server = Bun.serve({ port: 0, fetch: () => new Response("reserved") });
  const selected = server.port;
  server.stop(true);
  return selected;
}
