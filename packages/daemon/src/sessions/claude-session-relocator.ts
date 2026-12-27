import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  getSessionMessages,
  importSessionToStore,
  type SessionStore,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  FilesystemContextRecord,
  RuntimeEvent,
  SessionContinuityMode,
} from "@agent-canvas/shared";
import type {
  SessionCheckpointRelocator,
  SessionRelocationAdapterContext,
  SessionRelocationCheckpointTransfer,
} from "./relocation-adapters";
import {
  SessionRelocationArtifactRepository,
  sealRelocationArtifact,
  type SessionRelocationCheckpointArtifact,
  type SessionRelocationImportArtifact,
  type SessionRelocationProviderDescriptor,
} from "./relocation-artifacts";
import { PortableClaudeSessionStore } from "./claude-relocation-session-store";
import {
  buildProviderReplayPrompt,
  buildRelocationHandoffSummary,
  normalizeClaudeSessionMessages,
  normalizeRuntimeEventHistory,
  type RelocationHistoryEntry,
} from "./relocation-history";
import {
  assertProviderCheckpointTransfer,
  sealProviderCheckpointTransfer,
} from "./provider-checkpoint-transfer";
import { commandPath } from "../system/commands";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
let cachedLocalVersions: ClaudeRelocationVersions | undefined;

export type ClaudeRelocationVersions = {
  sdk: string;
  claudeCode: string;
  claudePty?: string;
};

/** Apply one-way local safety controls to detected provider versions. */
export function applyClaudeRelocationVersionPolicy(
  versions: ClaudeRelocationVersions,
  environment: NodeJS.ProcessEnv = process.env,
): ClaudeRelocationVersions {
  if (environment.AGENT_CANVAS_CLAUDE_RELOCATION_FORCE_REPLAY !== "1") return versions;
  return {
    sdk: "unknown-forced-replay",
    claudeCode: "unknown-forced-replay",
    claudePty: "unknown-forced-replay",
  };
}

/** Resolve the exact SDK/embedded Claude Code versions used by this daemon. */
export function localClaudeRelocationVersions(): ClaudeRelocationVersions {
  // This is a one-way safety control: it can only disable exact portability.
  // It is useful during provider rollouts and for exercising the real replay
  // boundary without lying about a compatible installed version.
  if (cachedLocalVersions?.claudePty && cachedLocalVersions.claudePty !== "unknown") {
    return applyClaudeRelocationVersionPolicy(cachedLocalVersions);
  }
  let sdk = "unknown";
  let claudeCode = "unknown";
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@anthropic-ai/claude-agent-sdk");
    const manifest = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")) as {
      version?: unknown;
      claudeCodeVersion?: unknown;
    };
    sdk = typeof manifest.version === "string" ? manifest.version : "unknown";
    claudeCode =
      typeof manifest.claudeCodeVersion === "string" ? manifest.claudeCodeVersion : "unknown";
  } catch {
    // A compiled daemon may not expose the SDK package manifest to
    // require.resolve. PTY exact continuity depends on the separately installed
    // Claude CLI version, so detect it independently below.
  }
  cachedLocalVersions = { sdk, claudeCode, claudePty: installedClaudeCodeVersion() };
  return applyClaudeRelocationVersionPolicy(cachedLocalVersions);
}

export type ClaudeRelocationActivation = {
  adapterSessionId: string;
  continuityMode: SessionContinuityMode;
  sessionStore?: SessionStore;
  replayPrompt?: string;
};

export type ClaudeSessionRelocatorDeps = {
  stagingRoot: string;
  contextFor: (
    context: SessionRelocationAdapterContext,
    hostId: string,
  ) => FilesystemContextRecord | undefined;
  historyForSession: (sessionId: string) => RuntimeEvent[] | Promise<RuntimeEvent[]>;
  sourceVersions: () => ClaudeRelocationVersions;
  targetVersions: (hostId: string) => ClaudeRelocationVersions | undefined;
  transportFor: (
    context: SessionRelocationAdapterContext,
    hostId: string,
  ) => "claude-sdk" | "claude-pty";
  activateTarget: (
    context: SessionRelocationAdapterContext,
    activation: ClaudeRelocationActivation,
  ) => Promise<{ adapterSessionId: string }>;
  quiesceSource?: (context: SessionRelocationAdapterContext) => Promise<void>;
  resumeSource?: (context: SessionRelocationAdapterContext) => Promise<void>;
  cleanupTarget?: (context: SessionRelocationAdapterContext) => Promise<void>;
  verifySourceTranscript?: (
    adapterSessionId: string,
    sourceContext: FilesystemContextRecord,
  ) => Promise<void>;
  nonce?: () => string;
  importToStore?: typeof importSessionToStore;
  readMessages?: typeof getSessionMessages;
};

function descriptor(
  versions: ClaudeRelocationVersions,
  transport: "claude-sdk" | "claude-pty",
): SessionRelocationProviderDescriptor {
  if (transport === "claude-pty") {
    return {
      transport,
      name: "claude",
      version: versions.claudePty ?? versions.claudeCode,
      format: "claude-native-jsonl@1",
    };
  }
  return {
    transport,
    name: "@anthropic-ai/claude-agent-sdk",
    version: `${versions.sdk}+claude-code.${versions.claudeCode}`,
    format: "claude-session-store@1",
  };
}

function replayCheckpoint(
  context: SessionRelocationAdapterContext,
  provider: SessionRelocationProviderDescriptor,
  validationNonce: string,
  history: RelocationHistoryEntry[],
  fallbackReason: string,
): SessionRelocationCheckpointArtifact {
  const handoffSummary = buildRelocationHandoffSummary(context.session, history);
  return sealRelocationArtifact({
    schemaVersion: 1 as const,
    operationId: context.operation.id,
    attempt: context.operation.attempt,
    sessionId: context.session.id,
    sourceHostId: context.operation.sourceHostId,
    targetHostId: context.operation.targetHostId,
    targetPlacementEpoch: context.operation.targetPlacementEpoch,
    continuityMode: "replay" as const,
    provider,
    sourceAdapterSessionId: context.session.adapterSessionId,
    validationNonce,
    history,
    handoffSummary,
    replayPrompt: buildProviderReplayPrompt(history, handoffSummary),
    fallbackReason,
  });
}

export function createClaudeSessionRelocator(
  deps: ClaudeSessionRelocatorDeps,
): SessionCheckpointRelocator {
  const repository = new SessionRelocationArtifactRepository(deps.stagingRoot);
  const importToStore = deps.importToStore ?? importSessionToStore;
  const readMessages = deps.readMessages ?? getSessionMessages;
  const nonce = deps.nonce ?? randomUUID;

  const preflight = async (context: SessionRelocationAdapterContext): Promise<void> => {
    if (context.session.externalClaudeBackground) {
      throw new Error(
        "An attached external Claude background session cannot be relocated while its original worker owns the conversation. Fork it into a Canvas-managed session first.",
      );
    }
    if (context.session.runtimeAdapter !== "claude-code") {
      throw new Error("Claude relocation adapter received a non-Claude session.");
    }
    if (!deps.contextFor(context, context.operation.sourceHostId)) {
      throw new Error("Claude relocation source context is unavailable.");
    }
    deps.sourceVersions();
  };

  const preflightTarget = async (context: SessionRelocationAdapterContext): Promise<void> => {
    if (!deps.contextFor(context, context.operation.targetHostId)) {
      throw new Error("Claude relocation target context is unavailable.");
    }
    if (!deps.targetVersions(context.operation.targetHostId)) {
      throw new Error("Claude relocation target version is unavailable.");
    }
  };

  const snapshot = async (context: SessionRelocationAdapterContext) => {
    const existing = await repository.loadCheckpoint(context);
    if (existing) {
      return {
        checkpointRef: repository.checkpointRef(context),
        continuityMode: existing.continuityMode,
        providerMetadata: checkpointMetadata(existing),
      };
    }
    const sourceContext = deps.contextFor(context, context.operation.sourceHostId)!;
    const provider = descriptor(
      deps.sourceVersions(),
      deps.transportFor(context, context.operation.sourceHostId),
    );
    const runtimeHistory = normalizeRuntimeEventHistory(
      await deps.historyForSession(context.session.id),
    );
    const adapterSessionId = context.session.adapterSessionId;
    let artifact: SessionRelocationCheckpointArtifact;
    if (!adapterSessionId || !UUID_PATTERN.test(adapterSessionId)) {
      artifact = replayCheckpoint(
        context,
        provider,
        nonce(),
        runtimeHistory,
        "Claude adapterSessionId is missing or invalid.",
      );
    } else {
      try {
        await (deps.verifySourceTranscript ?? verifyLocalClaudeTranscript)(
          adapterSessionId,
          sourceContext,
        );
        const store = new PortableClaudeSessionStore();
        await importToStore(adapterSessionId, store, {
          dir: sourceContext.path,
          includeSubagents: true,
        });
        if (!store.hasMainTranscript(adapterSessionId)) {
          throw new Error("Claude SessionStore export produced no main transcript.");
        }
        const nativeHistory = normalizeClaudeSessionMessages(
          await readMessages(adapterSessionId, {
            dir: sourceContext.path,
            sessionStore: store,
            includeSystemMessages: true,
          }),
        );
        const history = nativeHistory.length > 0 ? nativeHistory : runtimeHistory;
        const handoffSummary = buildRelocationHandoffSummary(context.session, history);
        artifact = sealRelocationArtifact({
          schemaVersion: 1 as const,
          operationId: context.operation.id,
          attempt: context.operation.attempt,
          sessionId: context.session.id,
          sourceHostId: context.operation.sourceHostId,
          targetHostId: context.operation.targetHostId,
          targetPlacementEpoch: context.operation.targetPlacementEpoch,
          continuityMode: "exact" as const,
          provider,
          sourceAdapterSessionId: adapterSessionId,
          validationNonce: nonce(),
          history,
          handoffSummary,
          replayPrompt: buildProviderReplayPrompt(history, handoffSummary),
          exactPayload: store.snapshot(),
        });
      } catch (error) {
        artifact = replayCheckpoint(
          context,
          provider,
          nonce(),
          runtimeHistory,
          `Claude transcript was not portable: ${errorMessage(error)}`,
        );
      }
    }
    await repository.saveCheckpoint(context, artifact);
    return {
      checkpointRef: repository.checkpointRef(context),
      continuityMode: artifact.continuityMode,
      providerMetadata: checkpointMetadata(artifact),
    };
  };

  const exportCheckpoint = async (context: SessionRelocationAdapterContext) => {
    const checkpoint = await requiredCheckpoint(repository, context);
    return sealProviderCheckpointTransfer({
      context,
      kind: "claude",
      continuityMode: checkpoint.continuityMode,
      payload: checkpoint,
    });
  };

  const stageCheckpoint = async (
    context: SessionRelocationAdapterContext,
    transfer: SessionRelocationCheckpointTransfer,
  ) => {
    assertProviderCheckpointTransfer(transfer, context.operation, "claude");
    await repository.saveCheckpoint(
      context,
      transfer.payload as SessionRelocationCheckpointArtifact,
    );
  };

  const importCheckpoint = async (context: SessionRelocationAdapterContext) => {
    const existing = await repository.loadImport(context);
    if (existing) {
      return {
        importRef: repository.importRef(context),
        continuityMode: existing.continuityMode,
        providerMetadata: importMetadata(existing),
      };
    }
    const checkpoint = await requiredCheckpoint(repository, context);
    const target = deps.targetVersions(context.operation.targetHostId)!;
    const targetDescriptor = descriptor(
      target,
      deps.transportFor(context, context.operation.targetHostId),
    );
    let continuityMode = checkpoint.continuityMode;
    let exactPayload = checkpoint.exactPayload;
    if (
      continuityMode === "exact" &&
      (!verifiedExactDescriptor(checkpoint.provider) ||
        !verifiedExactDescriptor(targetDescriptor) ||
        targetDescriptor.transport !== checkpoint.provider.transport ||
        targetDescriptor.version !== checkpoint.provider.version ||
        targetDescriptor.format !== checkpoint.provider.format)
    ) {
      continuityMode = "replay";
      exactPayload = undefined;
    }
    if (continuityMode === "exact") {
      const store = new PortableClaudeSessionStore(
        exactPayload as ConstructorParameters<typeof PortableClaudeSessionStore>[0],
      );
      if (
        !checkpoint.sourceAdapterSessionId ||
        !store.hasMainTranscript(checkpoint.sourceAdapterSessionId)
      ) {
        throw new Error("Claude exact import has no resumable native transcript.");
      }
      const targetContext = deps.contextFor(context, context.operation.targetHostId)!;
      const messages = await readMessages(checkpoint.sourceAdapterSessionId, {
        dir: targetContext.path,
        sessionStore: store,
        includeSystemMessages: true,
      });
      if (messages.length === 0)
        throw new Error("Claude exact import failed transcript validation.");
    }
    const imported = sealRelocationArtifact({
      schemaVersion: 1 as const,
      operationId: context.operation.id,
      attempt: context.operation.attempt,
      continuityMode,
      checkpointDigest: checkpoint.digest,
      validationNonce: checkpoint.validationNonce,
      provider: targetDescriptor,
      targetAdapterSessionId:
        continuityMode === "exact" ? checkpoint.sourceAdapterSessionId : undefined,
      exactPayload,
      replayPrompt: checkpoint.replayPrompt,
    });
    await repository.saveImport(context, imported);
    return {
      importRef: repository.importRef(context),
      continuityMode,
      providerMetadata: importMetadata(imported),
    };
  };

  return {
    preflight,
    preflightTarget,
    quiesce: async (context) => {
      await deps.quiesceSource?.(context);
      return { quiesceRef: `claude-quiesced:${context.operation.id}:${context.operation.attempt}` };
    },
    snapshot,
    exportCheckpoint,
    stageCheckpoint,
    importCheckpoint,
    validate: async (context) => {
      const checkpoint = await requiredCheckpoint(repository, context);
      const imported = await requiredImport(repository, context);
      if (
        imported.checkpointDigest !== checkpoint.digest ||
        imported.validationNonce !== checkpoint.validationNonce ||
        imported.continuityMode !== context.operation.continuityMode
      ) {
        throw new Error("Claude target validation nonce or continuity mode mismatch.");
      }
      return {
        validationRef: `sha256:${imported.digest}:nonce:${imported.validationNonce}`,
        continuityMode: imported.continuityMode,
        providerMetadata: importMetadata(imported),
      };
    },
    activateTarget: async (context) => {
      const imported = await requiredImport(repository, context);
      const sourceAdapterSessionId = context.session.adapterSessionId;
      if (imported.continuityMode === "exact") {
        if (!imported.targetAdapterSessionId || !imported.exactPayload) {
          throw new Error("Claude exact activation is missing its native session import.");
        }
        return deps.activateTarget(context, {
          adapterSessionId: imported.targetAdapterSessionId,
          continuityMode: "exact",
          sessionStore: new PortableClaudeSessionStore(
            imported.exactPayload as ConstructorParameters<typeof PortableClaudeSessionStore>[0],
          ),
        });
      }
      const activation = await deps.activateTarget(context, {
        adapterSessionId: "",
        continuityMode: "replay",
        replayPrompt: imported.replayPrompt,
      });
      if (!activation.adapterSessionId || activation.adapterSessionId === sourceAdapterSessionId) {
        throw new Error("Claude replay activation did not create a new native session identity.");
      }
      return activation;
    },
    rollbackTarget: async (context) => {
      await deps.cleanupTarget?.(context);
      await repository.rollbackTarget(context);
    },
    cleanupTarget: async (context) => {
      await repository.cleanupTarget(context);
    },
    resumeSource: async (context) => {
      await deps.resumeSource?.(context);
    },
    cleanupSource: async (context) => {
      await repository.cleanupSource(context);
    },
  };
}

function checkpointMetadata(checkpoint: SessionRelocationCheckpointArtifact) {
  return {
    provider: checkpoint.provider,
    sourceAdapterSessionId: checkpoint.sourceAdapterSessionId,
    fallbackReason: checkpoint.fallbackReason,
    checkpointDigest: checkpoint.digest,
    targetPlacementEpoch: checkpoint.targetPlacementEpoch,
  };
}

function importMetadata(imported: SessionRelocationImportArtifact) {
  return {
    provider: imported.provider,
    targetAdapterSessionId: imported.targetAdapterSessionId,
    checkpointDigest: imported.checkpointDigest,
    importDigest: imported.digest,
  };
}

async function requiredCheckpoint(
  repository: SessionRelocationArtifactRepository,
  context: SessionRelocationAdapterContext,
) {
  const checkpoint = await repository.loadCheckpoint(context);
  if (!checkpoint) throw new Error("Claude relocation checkpoint is missing.");
  return checkpoint;
}

function verifiedExactDescriptor(provider: SessionRelocationProviderDescriptor): boolean {
  return !provider.version.toLowerCase().includes("unknown");
}

async function requiredImport(
  repository: SessionRelocationArtifactRepository,
  context: SessionRelocationAdapterContext,
) {
  const imported = await repository.loadImport(context);
  if (!imported) throw new Error("Claude relocation target import is missing.");
  return imported;
}

export async function verifyLocalClaudeTranscript(
  adapterSessionId: string,
  _context: FilesystemContextRecord,
  explicitConfigDir?: string,
): Promise<void> {
  const transcriptPath = await findLocalClaudeTranscript(adapterSessionId, explicitConfigDir);
  assertClaudeTranscriptContent(await readFile(transcriptPath, "utf8"));
}

export async function waitForLocalClaudeTranscriptStable(
  adapterSessionId: string,
  _context: FilesystemContextRecord,
  options: {
    explicitConfigDir?: string;
    timeoutMs?: number;
    quietMs?: number;
    pollMs?: number;
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const quietMs = options.quietMs ?? 250;
  const pollMs = options.pollMs ?? 50;
  const deadline = now() + timeoutMs;
  let previousContent: string | undefined;
  let stableSince = now();
  let lastError: unknown;

  while (now() <= deadline) {
    try {
      const transcriptPath = await findLocalClaudeTranscript(
        adapterSessionId,
        options.explicitConfigDir,
      );
      const content = await readFile(transcriptPath, "utf8");
      assertClaudeTranscriptContent(content);
      if (content === previousContent) {
        if (now() - stableSince >= quietMs) return;
      } else {
        previousContent = content;
        stableSince = now();
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
      previousContent = undefined;
      stableSince = now();
    }
    await sleep(pollMs);
  }

  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`Claude transcript did not stabilize before relocation${detail}`);
}

export async function latestLocalClaudeInterruptionReceipt(
  adapterSessionId: string,
  _context: FilesystemContextRecord,
  explicitConfigDir?: string,
): Promise<string | undefined> {
  const transcriptPath = await findLocalClaudeTranscript(adapterSessionId, explicitConfigDir);
  const lines = (await readFile(transcriptPath, "utf8")).split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line) as {
        type?: unknown;
        uuid?: unknown;
        interruptedMessageId?: unknown;
      };
      if (
        value.type === "user" &&
        typeof value.uuid === "string" &&
        typeof value.interruptedMessageId === "string"
      ) {
        return `${value.uuid}:${value.interruptedMessageId}`;
      }
    } catch {
      // The stability barrier validates the complete JSONL. A partially written
      // final line cannot count as an interruption receipt yet.
    }
  }
  return undefined;
}

async function findLocalClaudeTranscript(
  adapterSessionId: string,
  explicitConfigDir?: string,
): Promise<string> {
  const ambientConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  const configDir = explicitConfigDir ?? (ambientConfigDir || join(homedir(), ".claude"));
  const projectsDir = join(configDir, "projects");
  const projectDirectories = await readdir(projectsDir, { withFileTypes: true });
  let transcriptPath: string | undefined;
  for (const entry of projectDirectories) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidate = join(projectsDir, entry.name, `${adapterSessionId}.jsonl`);
    try {
      await readFile(candidate, "utf8");
      transcriptPath = candidate;
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  if (!transcriptPath) throw new Error(`Claude transcript ${adapterSessionId} was not found.`);
  return transcriptPath;
}

function assertClaudeTranscriptContent(content: string): void {
  let records = 0;
  for (const [index, line] of content.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Claude transcript is corrupt at line ${index + 1}.`);
    }
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as { type?: unknown }).type !== "string"
    ) {
      throw new Error(`Claude transcript has an invalid record at line ${index + 1}.`);
    }
    records += 1;
  }
  if (records === 0) throw new Error("Claude transcript is empty.");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function installedClaudeCodeVersion(): string {
  try {
    const binaryPath = commandPath("claude");
    if (!binaryPath) return "unknown";
    const output = execFileSync(binaryPath, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    }).trim();
    return output.match(/\d+\.\d+\.\d+/u)?.[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}
