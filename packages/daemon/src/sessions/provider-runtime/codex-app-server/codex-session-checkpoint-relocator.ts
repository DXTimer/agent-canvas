import { spawn } from "node:child_process";
import { trackCodexProcess } from "../../../codex-runtime/processes";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, readdirSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionContinuityMode } from "@agent-canvas/shared";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
} from "../../relocation-adapters";
import {
  assertProviderCheckpointTransfer,
  sealProviderCheckpointTransfer,
} from "../../provider-checkpoint-transfer";
import { CodexStderrTail, capturePrivateCodexStderr } from "./codex-stderr-tail";
import { JsonRpcStdioClient } from "./json-rpc-stdio-client";

const CHECKPOINT_FORMAT = "agent-canvas.codex-checkpoint";
const CHECKPOINT_VERSION = 1;
const RECEIPT_FORMAT = "agent-canvas.codex-import";
const MAX_ROLLOUT_BYTES = 128 * 1024 * 1024;
const MAX_TRANSFER_ROLLOUT_BYTES = 32 * 1024 * 1024;
const RPC_TIMEOUT_MS = 30_000;
const QUIESCE_TIMEOUT_MS = 5_000;
const VALIDATION_TITLE_PREFIX = "Agent Canvas relocation validation ";

/**
 * Rollout files are an internal Codex persistence format, not a documented
 * portability contract. Keep this allow-list deliberately narrow: add a version
 * only after the real isolated-home harness has copied, read, validated, and
 * resumed the same thread id with that exact version.
 */
export const VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS = [
  "0.144.1",
  "0.148.0-alpha.21",
  "0.153.4",
  "0.154.0",
  "0.156.1",
  "0.160.0",
] as const;

export type CodexNormalizedHistoryItem = {
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
};

export type CodexRelocationHarness = {
  binaryPath: string;
  codexHome: string;
  /** Host-local selected-profile CLI settings; never part of checkpoint transfer. */
  appServerArgs?: string[];
  cwd: string;
  /** Host-local process environment. It is never written to the checkpoint. */
  environment?: NodeJS.ProcessEnv;
};

export type CodexRelocationAppServer = {
  version(harness: CodexRelocationHarness, signal?: AbortSignal): Promise<string>;
  request(
    harness: CodexRelocationHarness,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  createThreadWithItems(
    harness: CodexRelocationHarness,
    items: unknown[],
    name: string,
    signal?: AbortSignal,
  ): Promise<{ threadId: string }>;
};

export type CodexRelocationProviderMetadata = {
  checkpointFormat: typeof CHECKPOINT_FORMAT;
  checkpointVersion: typeof CHECKPOINT_VERSION;
  continuityMode: SessionContinuityMode;
  sourceThreadId: string;
  targetThreadId?: string;
  sourceCliVersion: string;
  targetCliVersion: string;
  targetPlacementEpoch: number;
  exactUnsupportedReason?: string;
  validationNonceSha256?: string;
};

type CheckpointManifest = {
  format: typeof CHECKPOINT_FORMAT;
  version: typeof CHECKPOINT_VERSION;
  operationId: string;
  sourceHostId: string;
  targetHostId: string;
  basePlacementEpoch: number;
  targetPlacementEpoch: number;
  sourceThreadId: string;
  sourceCliVersion: string;
  targetCliVersion: string;
  continuityMode: SessionContinuityMode;
  exactUnsupportedReason?: string;
  createdAt: string;
  replay: {
    history: CodexNormalizedHistoryItem[];
    handoffSummary: string;
  };
  rollout?: {
    relativePath: string;
    sha256: string;
    bytes: number;
  };
};

type ImportReceipt = {
  format: typeof RECEIPT_FORMAT;
  version: 1;
  operationId: string;
  state: "imported" | "validated" | "activating" | "activated";
  continuityMode: SessionContinuityMode;
  sourceThreadId: string;
  targetThreadId: string;
  sourceCliVersion: string;
  targetCliVersion: string;
  targetPlacementEpoch: number;
  exactUnsupportedReason?: string;
  rolloutRelativePath: string;
  rolloutSha256: string;
  originalThreadName: string;
  validationNonce: string;
  validationNonceSha256: string;
  importedAt: string;
  validatedAt?: string;
  activatedAt?: string;
  /** Local install authority only; never exported with the checkpoint. */
  activationCodexHome?: string;
  activationRolloutPath?: string;
};

type CodexSessionCheckpointRelocatorOptions = {
  artifactRoot: string;
  sourceHarness(context: SessionRelocationAdapterContext): CodexRelocationHarness;
  targetHarness(context: SessionRelocationAdapterContext): CodexRelocationHarness;
  normalizedHistory?: (
    context: SessionRelocationAdapterContext,
  ) => Promise<CodexNormalizedHistoryItem[]>;
  handoffSummary?: (
    context: SessionRelocationAdapterContext,
    history: CodexNormalizedHistoryItem[],
  ) => Promise<string> | string;
  quiesceSource?: (context: SessionRelocationAdapterContext) => Promise<void>;
  resumeSource?: (context: SessionRelocationAdapterContext) => Promise<void>;
  onTargetActivated?: (
    context: SessionRelocationAdapterContext,
    metadata: CodexRelocationProviderMetadata,
  ) => Promise<void>;
  exactCheckpointVersions?: readonly string[];
  appServer?: CodexRelocationAppServer;
  now?: () => string;
  nonce?: () => string;
};

export function createCodexSessionCheckpointRelocator(
  options: CodexSessionCheckpointRelocatorOptions,
): SessionCheckpointRelocator {
  const appServer = options.appServer ?? createCodexRelocationAppServer();
  const exactVersions = new Set(
    options.exactCheckpointVersions ?? VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS,
  );
  const now = options.now ?? (() => new Date().toISOString());
  const nonce = options.nonce ?? (() => randomBytes(24).toString("hex"));
  const artifactRoot = resolve(options.artifactRoot);

  const operationDir = (context: SessionRelocationAdapterContext) => {
    assertSafeOperationId(context.operation.id);
    return join(artifactRoot, context.operation.id);
  };
  const checkpointPath = (context: SessionRelocationAdapterContext) =>
    join(operationDir(context), "checkpoint.json");
  const exactRolloutPath = (context: SessionRelocationAdapterContext) =>
    join(operationDir(context), "checkpoint-rollout.jsonl");
  const stageHome = (context: SessionRelocationAdapterContext) =>
    join(operationDir(context), "target-stage", "codex-home");
  const receiptPath = (context: SessionRelocationAdapterContext) =>
    join(operationDir(context), "import-receipt.json");
  const stagedHarness = (
    target: CodexRelocationHarness,
    context: SessionRelocationAdapterContext,
  ): CodexRelocationHarness => ({
    ...target,
    codexHome: stageHome(context),
    // Native indexes contain absolute rollout paths. Never register a temporary
    // staged rollout in the target account's persistent SQLite database.
    environment: { ...harnessEnvironment(target), CODEX_SQLITE_HOME: stageHome(context) },
  });

  const preflight: SessionCheckpointRelocator["preflight"] = async (context) => {
    assertCodexSession(context);
    const source = normalizedHarness(options.sourceHarness(context));
    await appServer.version(source, context.signal);
    await mkdir(operationDir(context), { recursive: true, mode: 0o700 });
    await chmod(operationDir(context), 0o700);
  };

  const preflightTarget: SessionCheckpointRelocator["preflightTarget"] = async (context) => {
    assertCodexSession(context);
    const target = normalizedHarness(options.targetHarness(context));
    await appServer.version(target, context.signal);
  };

  const quiesce: SessionCheckpointRelocator["quiesce"] = async (context) => {
    assertCodexSession(context);
    await options.quiesceSource?.(context);
    const source = normalizedHarness(options.sourceHarness(context));
    const deadline = Date.now() + QUIESCE_TIMEOUT_MS;
    while (true) {
      const read = await appServer.request(
        source,
        "thread/read",
        { threadId: context.session.adapterSessionId, includeTurns: false },
        context.signal,
      );
      if (threadStatusType(read) !== "active") break;
      if (Date.now() >= deadline) {
        throw new Error("Codex source thread is still active after the quiesce request.");
      }
      await abortableDelay(50, context.signal);
    }
    return {
      quiesceRef: `codex-quiesce-v1:${context.operation.id}:${context.session.adapterSessionId}`,
    };
  };

  const snapshot: SessionCheckpointRelocator["snapshot"] = async (context) => {
    assertCodexSession(context);
    const existing = await readManifestIfValid(checkpointPath(context), context.operation.id);
    if (existing) return checkpointResult(existing);

    const source = normalizedHarness(options.sourceHarness(context));
    const [sourceCliVersion, history] = await Promise.all([
      appServer.version(source, context.signal),
      loadHistory(context, source, appServer, options.normalizedHistory),
    ]);
    const handoffSummary = options.handoffSummary
      ? await options.handoffSummary(context, history)
      : defaultHandoffSummary(context, history);

    let continuityMode: SessionContinuityMode = "replay";
    let exactUnsupportedReason: string | undefined;
    let rollout: CheckpointManifest["rollout"];
    if (!exactVersions.has(sourceCliVersion)) {
      exactUnsupportedReason = `Codex CLI ${sourceCliVersion} is not allow-listed for rollout portability.`;
    } else {
      try {
        const inspected = await inspectSourceRollout(
          source.codexHome,
          context.session.adapterSessionId!,
        );
        if (inspected.bytes > MAX_TRANSFER_ROLLOUT_BYTES) {
          throw new Error("Codex rollout exceeds the signed cross-host transfer limit.");
        }
        await mkdir(dirname(exactRolloutPath(context)), { recursive: true, mode: 0o700 });
        await copyFile(inspected.path, exactRolloutPath(context));
        await chmod(exactRolloutPath(context), 0o600);
        continuityMode = "exact";
        rollout = {
          relativePath: inspected.relativePath,
          sha256: inspected.sha256,
          bytes: inspected.bytes,
        };
      } catch (error) {
        exactUnsupportedReason = `Exact rollout unavailable: ${errorMessage(error)}`;
      }
    }

    const manifest: CheckpointManifest = {
      format: CHECKPOINT_FORMAT,
      version: CHECKPOINT_VERSION,
      operationId: context.operation.id,
      sourceHostId: context.operation.sourceHostId,
      targetHostId: context.operation.targetHostId,
      basePlacementEpoch: context.operation.basePlacementEpoch,
      targetPlacementEpoch: context.operation.targetPlacementEpoch,
      sourceThreadId: context.session.adapterSessionId!,
      sourceCliVersion,
      // The target daemon re-evaluates this capability at import time. Recording
      // the source version here makes an exact checkpoint's expectation explicit
      // without probing or trusting target-local state from the source process.
      targetCliVersion: sourceCliVersion,
      continuityMode,
      exactUnsupportedReason,
      createdAt: now(),
      replay: { history, handoffSummary },
      rollout,
    };
    await writeJsonAtomic(checkpointPath(context), manifest);
    return checkpointResult(manifest);
  };

  const exportCheckpoint: NonNullable<SessionCheckpointRelocator["exportCheckpoint"]> = async (
    context,
  ) => {
    const manifest = await readReferencedManifest(context, checkpointPath(context));
    const rolloutBase64 = manifest.rollout
      ? (await readBounded(exactRolloutPath(context), MAX_TRANSFER_ROLLOUT_BYTES)).toString(
          "base64",
        )
      : undefined;
    return sealProviderCheckpointTransfer({
      context,
      kind: "codex",
      continuityMode: manifest.continuityMode,
      payload: { manifest, rolloutBase64 },
    });
  };

  const stageCheckpoint: NonNullable<SessionCheckpointRelocator["stageCheckpoint"]> = async (
    context,
    transfer,
  ) => {
    assertProviderCheckpointTransfer(transfer, context.operation, "codex");
    const payload = objectRecord(transfer.payload);
    if (!payload) throw new Error("Codex checkpoint transfer payload is invalid.");
    const manifest = payload?.manifest as CheckpointManifest | undefined;
    if (!manifest) throw new Error("Codex checkpoint transfer has no manifest.");
    assertManifest(manifest, context.operation.id);
    if (checkpointResult(manifest).checkpointRef !== transfer.checkpointRef) {
      throw new Error("Codex checkpoint transfer reference does not match its manifest.");
    }
    const existing = await readManifestIfValid(checkpointPath(context), context.operation.id);
    if (existing) {
      if (checkpointResult(existing).checkpointRef !== transfer.checkpointRef) {
        throw new Error("Codex checkpoint staging conflicts with an existing operation.");
      }
    } else {
      await writeJsonAtomic(checkpointPath(context), manifest);
    }
    if (manifest.rollout) {
      if (typeof payload.rolloutBase64 !== "string") {
        throw new Error("Codex exact checkpoint transfer has no rollout payload.");
      }
      const rollout = Buffer.from(payload.rolloutBase64, "base64");
      if (
        rollout.byteLength !== manifest.rollout.bytes ||
        rollout.byteLength > MAX_TRANSFER_ROLLOUT_BYTES ||
        sha256(rollout) !== manifest.rollout.sha256
      ) {
        throw new Error("Codex exact checkpoint transfer rollout is invalid.");
      }
      await installRollout(exactRolloutPath(context), rollout);
    } else if (payload.rolloutBase64 !== undefined) {
      throw new Error("Codex replay checkpoint unexpectedly contains a rollout payload.");
    }
  };

  const importCheckpoint: SessionCheckpointRelocator["importCheckpoint"] = async (context) => {
    assertCodexSession(context);
    const existing = await readReceiptIfValid(receiptPath(context), context.operation.id);
    if (existing) return importResult(existing);

    const manifest = await readReferencedManifest(context, checkpointPath(context));
    const target = normalizedHarness(options.targetHarness(context));
    await rm(join(operationDir(context), "target-stage"), { recursive: true, force: true });
    await mkdir(join(stageHome(context), "sessions"), { recursive: true, mode: 0o700 });

    let mode = manifest.continuityMode;
    let exactUnsupportedReason = manifest.exactUnsupportedReason;
    let targetThreadId: string | undefined;
    let rolloutRelativePath: string | undefined;
    let originalThreadName: string | undefined;
    const validationNonce = nonce();
    if (mode === "exact") {
      try {
        const currentTargetVersion = await appServer.version(target, context.signal);
        if (
          currentTargetVersion !== manifest.targetCliVersion ||
          manifest.sourceCliVersion !== currentTargetVersion ||
          !exactVersions.has(currentTargetVersion)
        ) {
          throw new Error("Codex version compatibility changed after checkpoint creation.");
        }
        if (!manifest.rollout) throw new Error("Exact checkpoint has no rollout descriptor.");
        const payload = await readBounded(exactRolloutPath(context), MAX_ROLLOUT_BYTES);
        if (sha256(payload) !== manifest.rollout.sha256) {
          throw new Error("Exact checkpoint rollout digest does not match the manifest.");
        }
        rolloutRelativePath = safeRolloutRelativePath(manifest.rollout.relativePath);
        const stagedRollout = join(stageHome(context), rolloutRelativePath);
        await mkdir(dirname(stagedRollout), { recursive: true, mode: 0o700 });
        await writeFile(stagedRollout, payload, { mode: 0o600 });
        const read = await appServer.request(
          stagedHarness(target, context),
          "thread/read",
          { threadId: manifest.sourceThreadId, includeTurns: true },
          context.signal,
        );
        targetThreadId = threadIdFrom(read);
        if (targetThreadId !== manifest.sourceThreadId) {
          throw new Error("Staged exact checkpoint did not preserve the Codex thread id.");
        }
      } catch (error) {
        mode = "replay";
        exactUnsupportedReason = `Exact import fell back to replay: ${errorMessage(error)}`;
      }
    }

    if (mode === "replay") {
      const stagedTarget = stagedHarness(target, context);
      const replayItems = responsesItemsForReplay(
        manifest.replay.history,
        manifest.replay.handoffSummary,
      );
      const created = await appServer.createThreadWithItems(
        stagedTarget,
        replayItems,
        `${VALIDATION_TITLE_PREFIX}${validationNonce}`,
        context.signal,
      );
      targetThreadId = created.threadId;
      if (!targetThreadId) throw new Error("Codex replay import returned no target thread id.");
      originalThreadName = context.session.title;
      const rolloutPath = findCodexRolloutFileById(stageHome(context), targetThreadId);
      if (!rolloutPath) throw new Error("Codex replay import did not persist a rollout file.");
      rolloutRelativePath = relative(stageHome(context), rolloutPath);
    }

    if (!targetThreadId || !rolloutRelativePath) {
      throw new Error("Codex import did not produce staged thread state.");
    }
    const stagedRollout = join(stageHome(context), safeRolloutRelativePath(rolloutRelativePath));
    if (!originalThreadName) {
      originalThreadName =
        (await readThreadName(
          appServer,
          stagedHarness(target, context),
          targetThreadId,
          context.signal,
        )) ?? context.session.title;
      await appServer.request(
        stagedHarness(target, context),
        "thread/name/set",
        { threadId: targetThreadId, name: `${VALIDATION_TITLE_PREFIX}${validationNonce}` },
        context.signal,
      );
    }
    const rolloutBytes = await readBounded(stagedRollout, MAX_ROLLOUT_BYTES);
    const receipt: ImportReceipt = {
      format: RECEIPT_FORMAT,
      version: 1,
      operationId: context.operation.id,
      state: "imported",
      continuityMode: mode,
      sourceThreadId: manifest.sourceThreadId,
      targetThreadId,
      sourceCliVersion: manifest.sourceCliVersion,
      targetCliVersion: await appServer.version(target, context.signal),
      targetPlacementEpoch: manifest.targetPlacementEpoch,
      exactUnsupportedReason,
      rolloutRelativePath: safeRolloutRelativePath(rolloutRelativePath),
      rolloutSha256: sha256(rolloutBytes),
      originalThreadName,
      validationNonce,
      validationNonceSha256: sha256(validationNonce),
      importedAt: now(),
    };
    await writeJsonAtomic(receiptPath(context), receipt);
    return importResult(receipt);
  };

  const validate: SessionCheckpointRelocator["validate"] = async (context) => {
    const receipt = await requireReceipt(receiptPath(context), context.operation.id);
    if (
      receipt.state === "validated" ||
      receipt.state === "activating" ||
      receipt.state === "activated"
    ) {
      return validationResult(receipt);
    }
    const target = normalizedHarness(options.targetHarness(context));
    const stagedTarget = stagedHarness(target, context);
    const read = await appServer.request(
      stagedTarget,
      "thread/read",
      { threadId: receipt.targetThreadId, includeTurns: true },
      context.signal,
    );
    if (threadIdFrom(read) !== receipt.targetThreadId) {
      throw new Error("Codex validation read a different staged thread.");
    }
    const expectedTitle = `${VALIDATION_TITLE_PREFIX}${receipt.validationNonce}`;
    if (threadNameFrom(read) !== expectedTitle) {
      throw new Error("Codex validation nonce was not persisted by the staged thread.");
    }
    const stagedRollout = join(
      stageHome(context),
      safeRolloutRelativePath(receipt.rolloutRelativePath),
    );
    const rolloutBytes = await readBounded(stagedRollout, MAX_ROLLOUT_BYTES);
    if (sha256(rolloutBytes) !== receipt.rolloutSha256) {
      throw new Error("Staged Codex rollout changed after import.");
    }
    await appServer.request(
      stagedTarget,
      "thread/name/set",
      { threadId: receipt.targetThreadId, name: receipt.originalThreadName },
      context.signal,
    );
    const restoredBytes = await readBounded(stagedRollout, MAX_ROLLOUT_BYTES);
    receipt.rolloutSha256 = sha256(restoredBytes);
    receipt.state = "validated";
    receipt.validatedAt = now();
    await writeJsonAtomic(receiptPath(context), receipt);
    return validationResult(receipt);
  };

  const activateTarget: SessionCheckpointRelocator["activateTarget"] = async (context) => {
    const receipt = await requireReceipt(receiptPath(context), context.operation.id);
    if (
      receipt.state !== "validated" &&
      receipt.state !== "activating" &&
      receipt.state !== "activated"
    ) {
      throw new Error("Codex target cannot activate before staged validation.");
    }
    if (receipt.targetPlacementEpoch !== context.operation.targetPlacementEpoch) {
      throw new Error("Codex target activation placement epoch does not match the staged import.");
    }
    const target = normalizedHarness(options.targetHarness(context));
    if (
      receipt.activationCodexHome &&
      receipt.activationCodexHome !== (await realpath(target.codexHome))
    ) {
      throw new Error("Codex activation target home changed after its durable installation.");
    }
    if (receipt.state === "activated") {
      await options.onTargetActivated?.(context, metadataFromReceipt(receipt));
      return { adapterSessionId: receipt.targetThreadId };
    }
    const sourcePath = join(
      stageHome(context),
      safeRolloutRelativePath(receipt.rolloutRelativePath),
    );
    const destinationPath = join(
      target.codexHome,
      safeRolloutRelativePath(receipt.rolloutRelativePath),
    );
    const sourceBytes = await readBounded(sourcePath, MAX_ROLLOUT_BYTES);
    if (sha256(sourceBytes) !== receipt.rolloutSha256) {
      throw new Error("Validated Codex rollout changed before activation.");
    }
    if (receipt.state === "activating") {
      // A prior RPC can have succeeded natively before its response was lost.
      // Preserve appended native records; never reinstall stale checkpoint bytes.
      if ((await realpath(destinationPath)) !== receipt.activationRolloutPath)
        throw new Error("Codex activation rollout moved after its durable installation.");
      const current = await readBounded(destinationPath, MAX_ROLLOUT_BYTES);
      if (
        current.byteLength < sourceBytes.byteLength ||
        !current.subarray(0, sourceBytes.byteLength).equals(sourceBytes)
      )
        throw new Error(
          "Codex activation rollout no longer extends its validated checkpoint; reconciliation is required.",
        );
      assertValidRollout(current, receipt.targetThreadId);
    } else {
      await installRollout(destinationPath, sourceBytes);
      receipt.state = "activating";
      receipt.activationCodexHome = await realpath(target.codexHome);
      receipt.activationRolloutPath = await realpath(destinationPath);
      await writeJsonAtomic(receiptPath(context), receipt);
    }
    const resumed = await appServer.request(
      target,
      "thread/resume",
      { threadId: receipt.targetThreadId, cwd: target.cwd },
      context.signal,
    );
    if (threadIdFrom(resumed) !== receipt.targetThreadId) {
      throw new Error("Activated Codex target resumed a different thread.");
    }
    // User-facing names are indexed in the target host's local Codex state, not
    // guaranteed to live in the portable rollout itself. Reapply the validated
    // name through the target's own app-server instead of copying its state DB.
    await appServer.request(
      target,
      "thread/name/set",
      { threadId: receipt.targetThreadId, name: receipt.originalThreadName },
      context.signal,
    );
    const metadata = metadataFromReceipt(receipt);
    await options.onTargetActivated?.(context, metadata);
    receipt.state = "activated";
    receipt.activatedAt = now();
    await writeJsonAtomic(receiptPath(context), receipt);
    await rm(join(operationDir(context), "target-stage"), { recursive: true, force: true });
    return { adapterSessionId: receipt.targetThreadId };
  };

  const rollbackTarget: SessionCheckpointRelocator["rollbackTarget"] = async (context) => {
    assertSafeOperationId(context.operation.id);
    const receipt = await readReceiptIfValid(receiptPath(context), context.operation.id);
    if (receipt?.state === "activating")
      throw new Error("Codex target activation is uncertain and cannot be rolled back.");
    if (receipt?.state === "activated") return;
    await rm(join(operationDir(context), "target-stage"), { recursive: true, force: true });
    await rm(receiptPath(context), { force: true });
  };

  const resumeSource: SessionCheckpointRelocator["resumeSource"] = async (context) => {
    if (options.resumeSource) {
      await options.resumeSource(context);
      return;
    }
    assertCodexSession(context);
    const source = normalizedHarness(options.sourceHarness(context));
    const resumed = await appServer.request(
      source,
      "thread/resume",
      { threadId: context.session.adapterSessionId, cwd: source.cwd },
      context.signal,
    );
    if (threadIdFrom(resumed) !== context.session.adapterSessionId) {
      throw new Error("Codex source resume returned a different thread.");
    }
  };

  const cleanupSource: SessionCheckpointRelocator["cleanupSource"] = async (context) => {
    assertSafeOperationId(context.operation.id);
    await rm(operationDir(context), { recursive: true, force: true });
  };

  const cleanupTarget: NonNullable<SessionCheckpointRelocator["cleanupTarget"]> = async (
    context,
  ) => {
    assertSafeOperationId(context.operation.id);
    await rm(operationDir(context), { recursive: true, force: true });
  };

  return {
    preflight,
    preflightTarget,
    quiesce,
    snapshot,
    exportCheckpoint,
    stageCheckpoint,
    importCheckpoint,
    validate,
    activateTarget,
    rollbackTarget,
    cleanupTarget,
    resumeSource,
    cleanupSource,
  };
}

export function createCodexRelocationAppServer(): CodexRelocationAppServer {
  return {
    version: (harness, signal) => codexVersion(harness, signal),
    request: (harness, method, params, signal) =>
      codexAppServerRequest(harness, method, params, signal),
    createThreadWithItems: (harness, items, name, signal) =>
      codexAppServerCreateThread(harness, items, name, signal),
  };
}

async function codexVersion(harness: CodexRelocationHarness, signal?: AbortSignal) {
  const output = await spawnOutput(
    harness.binaryPath,
    ["--version"],
    harness.cwd,
    harnessEnvironment(harness),
    signal,
  );
  const match = output.trim().match(/(?:codex-cli\s+)?([^\s]+)$/u);
  if (!match?.[1]) throw new Error("Could not parse Codex CLI version.");
  return match[1];
}

async function codexAppServerRequest(
  harness: CodexRelocationHarness,
  method: string,
  params: unknown,
  signal?: AbortSignal,
) {
  return withCodexAppServerClient(harness, signal, (client) =>
    client.request(method, params, { timeoutMs: RPC_TIMEOUT_MS }),
  );
}

async function codexAppServerCreateThread(
  harness: CodexRelocationHarness,
  items: unknown[],
  name: string,
  signal?: AbortSignal,
) {
  return withCodexAppServerClient(harness, signal, async (client) => {
    const started = await client.request(
      "thread/start",
      { cwd: harness.cwd },
      { timeoutMs: RPC_TIMEOUT_MS },
    );
    const threadId = threadIdFrom(started);
    if (!threadId) throw new Error("Codex thread/start returned no thread id.");
    if (items.length) {
      await client.request(
        "thread/inject_items",
        { threadId, items },
        { timeoutMs: RPC_TIMEOUT_MS },
      );
    }
    await client.request("thread/name/set", { threadId, name }, { timeoutMs: RPC_TIMEOUT_MS });
    return { threadId };
  });
}

async function withCodexAppServerClient<T>(
  harness: CodexRelocationHarness,
  signal: AbortSignal | undefined,
  action: (client: JsonRpcStdioClient) => Promise<T>,
) {
  const child = spawn(harness.binaryPath, harness.appServerArgs ?? ["app-server", "--stdio"], {
    cwd: harness.cwd,
    env: harnessEnvironment(harness),
    stdio: ["pipe", "pipe", "pipe"],
  });
  trackCodexProcess(child, harness.binaryPath);
  // Native thread writer locks belong to the process. Wait for its exit before
  // a subsequent relocation request opens the same thread.
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const stderr = new CodexStderrTail();
  child.stderr?.on("data", (chunk) => stderr.push(chunk));
  child.stderr?.on("error", () => undefined);
  const client = new JsonRpcStdioClient({
    stdin: child.stdin,
    stdout: child.stdout,
    onExit: (handler) => child.on("exit", handler),
  });
  client.onServerRequest((requestMethod, id) => {
    client.respondError(id, {
      code: -32601,
      message: `Relocation client does not support server request "${requestMethod}".`,
    });
  });
  const abort = () => child.kill("SIGTERM");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await client.request(
      "initialize",
      {
        clientInfo: {
          name: "agent-canvas-relocation",
          title: "Agent Canvas Relocation",
          version: "1",
        },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
      { timeoutMs: RPC_TIMEOUT_MS },
    );
    client.notify("initialized");
    return await action(client);
  } catch (error) {
    capturePrivateCodexStderr("relocation", stderr);
    throw new Error(errorMessage(error), { cause: error });
  } finally {
    signal?.removeEventListener("abort", abort);
    client.dispose();
    child.kill("SIGTERM");
    const forceExit = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      await exited;
    } finally {
      clearTimeout(forceExit);
    }
  }
}

function harnessEnvironment(harness: CodexRelocationHarness): NodeJS.ProcessEnv {
  if (harness.environment) {
    return { ...harness.environment, CODEX_HOME: harness.codexHome };
  }
  const result: NodeJS.ProcessEnv = { CODEX_HOME: harness.codexHome };
  for (const key of ["PATH", "LANG", "LC_ALL", "SHELL", "TERM", "TMPDIR"] as const) {
    if (process.env[key]) result[key] = process.env[key];
  }
  return result;
}

async function spawnOutput(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const stderr = new CodexStderrTail();
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk) => stderr.push(chunk));
    child.stderr?.on("error", () => undefined);
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", reject);
    child.on("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      if (code === 0) resolvePromise(stdout);
      else {
        capturePrivateCodexStderr("relocation-version", stderr);
        reject(new Error(`${basename(binary)} exited with code ${code}.`));
      }
    });
  });
}

async function loadHistory(
  context: SessionRelocationAdapterContext,
  source: CodexRelocationHarness,
  appServer: CodexRelocationAppServer,
  fallback?: (context: SessionRelocationAdapterContext) => Promise<CodexNormalizedHistoryItem[]>,
) {
  let native: CodexNormalizedHistoryItem[] = [];
  try {
    const result = await appServer.request(
      source,
      "thread/read",
      { threadId: context.session.adapterSessionId, includeTurns: true },
      context.signal,
    );
    native = normalizedHistoryFromThread(result);
  } catch {
    // The provider-neutral event history below remains the universal fallback.
  }
  if (!native.length) {
    try {
      const rolloutPath = findCodexRolloutFileById(
        source.codexHome,
        context.session.adapterSessionId!,
      );
      if (rolloutPath) {
        native = normalizedHistoryFromRollout(await readBounded(rolloutPath, MAX_ROLLOUT_BYTES));
      }
    } catch {
      // A corrupt rollout can still fall through to the daemon's normalized log.
    }
  }
  const normalized = native.length ? native : ((await fallback?.(context)) ?? []);
  if (!normalized.length && context.session.prompt.trim()) {
    normalized.push({ role: "user", text: context.session.prompt.trim() });
  }
  return sanitizeHistory(normalized);
}

export function normalizedHistoryFromThread(result: unknown): CodexNormalizedHistoryItem[] {
  const thread = objectRecord(result)?.thread;
  const turns = objectRecord(thread)?.turns;
  if (!Array.isArray(turns)) return [];
  const history: CodexNormalizedHistoryItem[] = [];
  for (const turn of turns) {
    const items = objectRecord(turn)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const record = objectRecord(item);
      if (!record) continue;
      if (record.type === "userMessage" && Array.isArray(record.content)) {
        const text = record.content
          .map((content) => objectRecord(content))
          .filter((content) => content?.type === "text" && typeof content.text === "string")
          .map((content) => String(content!.text))
          .join("\n")
          .trim();
        if (text) history.push({ role: "user", text });
      } else if (record.type === "agentMessage" && typeof record.text === "string") {
        const text = record.text.trim();
        if (text) history.push({ role: "assistant", text });
      }
    }
  }
  return sanitizeHistory(history);
}

export function normalizedHistoryFromRollout(bytes: Buffer): CodexNormalizedHistoryItem[] {
  const history: CodexNormalizedHistoryItem[] = [];
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = objectRecord(entry.payload);
    if (!payload) continue;
    if (entry.type === "event_msg" && typeof payload.message === "string") {
      if (payload.type === "user_message") {
        history.push({ role: "user", text: payload.message });
      } else if (payload.type === "agent_message") {
        history.push({ role: "assistant", text: payload.message });
      }
      continue;
    }
    if (entry.type !== "response_item" || payload.type !== "message") continue;
    const role = payload.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content
      .map((item) => objectRecord(item)?.text)
      .filter((item): item is string => typeof item === "string")
      .join("\n")
      .trim();
    if (text) history.push({ role, text });
  }
  return sanitizeHistory(history);
}

function sanitizeHistory(history: CodexNormalizedHistoryItem[]) {
  const result: CodexNormalizedHistoryItem[] = [];
  for (const item of history) {
    if (item.role !== "user" && item.role !== "assistant") continue;
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const normalized = { role: item.role, text, timestamp: item.timestamp };
    const previous = result.at(-1);
    if (previous?.role === normalized.role && previous.text === normalized.text) continue;
    result.push(normalized);
  }
  return result;
}

function responsesItemsForReplay(history: CodexNormalizedHistoryItem[], handoffSummary: string) {
  const items = history.map((item) => ({
    type: "message",
    role: item.role,
    content: [
      {
        type: item.role === "assistant" ? "output_text" : "input_text",
        text: item.text,
      },
    ],
  }));
  items.push({
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: `[Agent Canvas relocation handoff]\n${handoffSummary}`,
      },
    ],
  });
  return items;
}

function defaultHandoffSummary(
  context: SessionRelocationAdapterContext,
  history: CodexNormalizedHistoryItem[],
) {
  const recent = history
    .slice(-6)
    .map((item) => `${item.role}: ${item.text.slice(0, 800)}`)
    .join("\n");
  return [
    `Continue "${context.session.title}" on host ${context.operation.targetHostId}.`,
    `The source Codex thread was ${context.session.adapterSessionId}.`,
    recent
      ? `Recent normalized history:\n${recent}`
      : "No normalized message history was available.",
  ].join("\n");
}

async function inspectSourceRollout(codexHome: string, threadId: string) {
  const sessionsRoot = resolve(codexHome, "sessions");
  const discovered = findCodexRolloutFileById(codexHome, threadId);
  if (!discovered) throw new Error(`No rollout file exists for thread ${threadId}.`);
  const info = await lstat(discovered);
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error("Codex rollout is not a regular file.");
  if (info.size > MAX_ROLLOUT_BYTES) throw new Error("Codex rollout exceeds the checkpoint limit.");
  const root = await realpath(sessionsRoot);
  const actual = await realpath(discovered);
  if (!isPathWithin(root, actual))
    throw new Error("Codex rollout resolves outside the sessions root.");
  const bytes = await readBounded(actual, MAX_ROLLOUT_BYTES);
  assertValidRollout(bytes, threadId);
  return {
    path: actual,
    relativePath: join("sessions", relative(root, actual)),
    sha256: sha256(bytes),
    bytes: bytes.byteLength,
  };
}

function assertValidRollout(bytes: Buffer, expectedThreadId: string) {
  let found = false;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (entry.type !== "session_meta") continue;
    const payload = objectRecord(entry.payload);
    const id = payload?.session_id ?? payload?.id;
    if (id === expectedThreadId) found = true;
  }
  if (!found) throw new Error("Codex rollout has no matching session_meta record.");
}

/** Locate one rollout by native thread id inside an explicit, isolated Codex home. */
export function findCodexRolloutFileById(codexHome: string, threadId: string) {
  const normalized = threadId.trim();
  if (!normalized) return "";
  for (const path of rolloutFiles(join(resolve(codexHome), "sessions"))) {
    try {
      const fd = openSync(path, "r");
      let head = "";
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
        head = buffer.toString("utf8", 0, bytesRead);
      } finally {
        closeSync(fd);
      }
      for (const line of head.split("\n").slice(0, 20)) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type !== "session_meta") continue;
        const payload = objectRecord(entry.payload);
        if (payload?.session_id === normalized || payload?.id === normalized) return path;
      }
    } catch {
      // A malformed candidate cannot identify the requested thread.
    }
  }
  return "";
}

function rolloutFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...rolloutFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
  }
  return files;
}

function checkpointResult(manifest: CheckpointManifest) {
  const checkpointRef = `codex-checkpoint-v1:${manifest.operationId}:${sha256Json(manifest)}`;
  return {
    checkpointRef,
    continuityMode: manifest.continuityMode,
    providerMetadata: metadataFromManifest(manifest),
  };
}

function importResult(receipt: ImportReceipt) {
  return {
    importRef: `codex-import-v1:${receipt.operationId}:${receipt.targetThreadId}`,
    continuityMode: receipt.continuityMode,
    providerMetadata: metadataFromReceipt(receipt),
  };
}

function validationResult(receipt: ImportReceipt) {
  return {
    validationRef: `codex-validation-v1:${receipt.operationId}:${receipt.validationNonceSha256}`,
    continuityMode: receipt.continuityMode,
    providerMetadata: metadataFromReceipt(receipt),
  };
}

function metadataFromManifest(manifest: CheckpointManifest): CodexRelocationProviderMetadata {
  return {
    checkpointFormat: CHECKPOINT_FORMAT,
    checkpointVersion: CHECKPOINT_VERSION,
    continuityMode: manifest.continuityMode,
    sourceThreadId: manifest.sourceThreadId,
    sourceCliVersion: manifest.sourceCliVersion,
    targetCliVersion: manifest.targetCliVersion,
    targetPlacementEpoch: manifest.targetPlacementEpoch,
    exactUnsupportedReason: manifest.exactUnsupportedReason,
  };
}

function metadataFromReceipt(receipt: ImportReceipt): CodexRelocationProviderMetadata {
  return {
    checkpointFormat: CHECKPOINT_FORMAT,
    checkpointVersion: CHECKPOINT_VERSION,
    continuityMode: receipt.continuityMode,
    sourceThreadId: receipt.sourceThreadId,
    targetThreadId: receipt.targetThreadId,
    sourceCliVersion: receipt.sourceCliVersion,
    targetCliVersion: receipt.targetCliVersion,
    targetPlacementEpoch: receipt.targetPlacementEpoch,
    exactUnsupportedReason: receipt.exactUnsupportedReason,
    validationNonceSha256: receipt.validationNonceSha256,
  };
}

async function readReferencedManifest(
  context: SessionRelocationAdapterContext,
  path: string,
): Promise<CheckpointManifest> {
  if (!context.operation.checkpointRef) throw new Error("Codex checkpoint reference is missing.");
  const manifest = await requireManifest(path, context.operation.id);
  const expected = checkpointResult(manifest).checkpointRef;
  if (context.operation.checkpointRef !== expected) {
    throw new Error("Codex checkpoint reference does not match its manifest.");
  }
  return manifest;
}

async function readManifestIfValid(path: string, operationId: string) {
  try {
    return await requireManifest(path, operationId);
  } catch {
    return undefined;
  }
}

async function requireManifest(path: string, operationId: string): Promise<CheckpointManifest> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as CheckpointManifest;
  assertManifest(parsed, operationId);
  return parsed;
}

function assertManifest(parsed: CheckpointManifest, operationId: string) {
  if (
    parsed.format !== CHECKPOINT_FORMAT ||
    parsed.version !== CHECKPOINT_VERSION ||
    parsed.operationId !== operationId ||
    !Number.isSafeInteger(parsed.targetPlacementEpoch) ||
    (parsed.continuityMode !== "exact" && parsed.continuityMode !== "replay") ||
    !parsed.replay ||
    !Array.isArray(parsed.replay.history)
  ) {
    throw new Error("Codex checkpoint manifest is invalid.");
  }
}

async function readReceiptIfValid(path: string, operationId: string) {
  try {
    return await requireReceipt(path, operationId);
  } catch {
    return undefined;
  }
}

async function requireReceipt(path: string, operationId: string): Promise<ImportReceipt> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as ImportReceipt;
  if (
    parsed.format !== RECEIPT_FORMAT ||
    parsed.version !== 1 ||
    parsed.operationId !== operationId ||
    !Number.isSafeInteger(parsed.targetPlacementEpoch) ||
    !parsed.targetThreadId ||
    !parsed.validationNonce ||
    !["imported", "validated", "activating", "activated"].includes(parsed.state) ||
    (parsed.state === "activating" &&
      (!parsed.activationCodexHome || !parsed.activationRolloutPath)) ||
    (parsed.continuityMode !== "exact" && parsed.continuityMode !== "replay")
  ) {
    throw new Error("Codex import receipt is invalid.");
  }
  return parsed;
}

async function readThreadName(
  appServer: CodexRelocationAppServer,
  harness: CodexRelocationHarness,
  threadId: string,
  signal?: AbortSignal,
) {
  const read = await appServer.request(
    harness,
    "thread/read",
    { threadId, includeTurns: false },
    signal,
  );
  return threadNameFrom(read);
}

function threadIdFrom(result: unknown) {
  const thread = objectRecord(objectRecord(result)?.thread);
  return typeof thread?.id === "string" ? thread.id : undefined;
}

function threadNameFrom(result: unknown) {
  const thread = objectRecord(objectRecord(result)?.thread);
  return typeof thread?.name === "string" ? thread.name : undefined;
}

function threadStatusType(result: unknown) {
  const thread = objectRecord(objectRecord(result)?.thread);
  const status = objectRecord(thread?.status);
  return typeof status?.type === "string" ? status.type : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizedHarness(harness: CodexRelocationHarness): CodexRelocationHarness {
  const binaryPath = String(harness.binaryPath ?? "").trim();
  if (!binaryPath) throw new Error("Codex relocation has no CLI binary path.");
  return {
    ...harness,
    binaryPath,
    codexHome: resolve(harness.codexHome || join(homedir(), ".codex")),
    cwd: resolve(harness.cwd),
  };
}

function assertCodexSession(context: SessionRelocationAdapterContext) {
  if (context.session.runtimeAdapter !== "codex-cli") {
    throw new Error("Codex checkpoint relocation only supports codex-cli sessions.");
  }
  if (!context.session.adapterSessionId?.trim()) {
    throw new Error("Codex checkpoint relocation requires a native thread id.");
  }
  assertSafeOperationId(context.operation.id);
}

function assertSafeOperationId(operationId: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(operationId)) {
    throw new Error("Session relocation operation id is not filesystem-safe.");
  }
}

function safeRolloutRelativePath(path: string) {
  const normalized = path.replaceAll("\\", "/");
  if (
    !normalized.startsWith("sessions/") ||
    isAbsolute(normalized) ||
    normalized.split("/").includes("..") ||
    !normalized.endsWith(".jsonl")
  ) {
    throw new Error("Codex rollout path is not a safe sessions-relative JSONL path.");
  }
  return normalized.split("/").join(sep);
}

function isPathWithin(root: string, candidate: string) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

async function readBounded(path: string, maxBytes: number) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Codex checkpoint payload is not a regular file.");
  if (info.size > maxBytes) throw new Error("Codex checkpoint payload exceeds the size limit.");
  return readFile(path);
}

async function writeJsonAtomic(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600);
}

async function installRollout(path: string, bytes: Buffer) {
  try {
    const existing = await readBounded(path, MAX_ROLLOUT_BYTES);
    if (sha256(existing) !== sha256(bytes)) {
      throw new Error("Target Codex home already contains a different thread rollout.");
    }
    return;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
  try {
    // Linking is an atomic create-if-absent; rename would overwrite a concurrent native file.
    try {
      await link(temporary, path);
    } catch (error) {
      if (objectRecord(error)?.code !== "EEXIST") throw error;
      const existing = await readBounded(path, MAX_ROLLOUT_BYTES);
      if (!existing.equals(bytes))
        throw new Error("Target Codex home already contains a different thread rollout.", {
          cause: error,
        });
    }
    await chmod(path, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

function isMissingFile(error: unknown) {
  return objectRecord(error)?.code === "ENOENT";
}

function abortableDelay(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Relocation aborted."));
  return new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      resolvePromise();
    };
    const timer = setTimeout(finish, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Relocation aborted."));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Json(value: unknown) {
  return sha256(JSON.stringify(value));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
