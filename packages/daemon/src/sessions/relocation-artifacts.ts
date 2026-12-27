import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionContinuityMode } from "@agent-canvas/shared";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";
import type { RelocationHistoryEntry } from "./relocation-history";

export const SESSION_RELOCATION_ARTIFACT_VERSION = 1;

export type SessionRelocationProviderDescriptor = {
  transport: "claude-sdk" | "claude-pty";
  name: string;
  version: string;
  format: string;
};

export type SessionRelocationCheckpointArtifact = {
  schemaVersion: typeof SESSION_RELOCATION_ARTIFACT_VERSION;
  operationId: string;
  attempt: number;
  sessionId: string;
  sourceHostId: string;
  targetHostId: string;
  targetPlacementEpoch: number;
  continuityMode: SessionContinuityMode;
  provider: SessionRelocationProviderDescriptor;
  sourceAdapterSessionId?: string;
  validationNonce: string;
  history: RelocationHistoryEntry[];
  handoffSummary: string;
  replayPrompt: string;
  fallbackReason?: string;
  exactPayload?: unknown;
  digest: string;
};

export type SessionRelocationImportArtifact = {
  schemaVersion: typeof SESSION_RELOCATION_ARTIFACT_VERSION;
  operationId: string;
  attempt: number;
  continuityMode: SessionContinuityMode;
  checkpointDigest: string;
  validationNonce: string;
  provider: SessionRelocationProviderDescriptor;
  targetAdapterSessionId?: string;
  importToken?: string;
  exactPayload?: unknown;
  replayPrompt: string;
  digest: string;
};

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sorted(child)]),
  );
}

export function relocationArtifactDigest(value: object): string {
  const withoutDigest = { ...(value as Record<string, unknown>) };
  delete withoutDigest.digest;
  return createHash("sha256")
    .update(JSON.stringify(sorted(withoutDigest)))
    .digest("hex");
}

export function sealRelocationArtifact<T extends object>(value: T): T & { digest: string } {
  return { ...value, digest: relocationArtifactDigest(value) };
}

export function assertRelocationArtifactDigest(value: { digest: string }): void {
  const actual = relocationArtifactDigest(value);
  if (actual !== value.digest) throw new Error("Session relocation artifact digest mismatch.");
}

function operationSegment(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex");
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporaryPath, path);
}

export class SessionRelocationArtifactRepository {
  constructor(private readonly root: string) {}

  checkpointRef(context: SessionRelocationAdapterContext): string {
    return `session-relocation-checkpoint:v1:${context.operation.id}:${context.operation.attempt}`;
  }

  importRef(context: SessionRelocationAdapterContext): string {
    return `session-relocation-import:v1:${context.operation.id}:${context.operation.attempt}`;
  }

  async saveCheckpoint(
    context: SessionRelocationAdapterContext,
    artifact: SessionRelocationCheckpointArtifact,
  ): Promise<void> {
    const directory = this.directory(context, "source");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.writeIdempotently(join(directory, "checkpoint.json"), artifact);
  }

  async loadCheckpoint(
    context: SessionRelocationAdapterContext,
  ): Promise<SessionRelocationCheckpointArtifact | undefined> {
    const artifact = await readJson<SessionRelocationCheckpointArtifact>(
      join(this.directory(context, "source"), "checkpoint.json"),
    );
    if (artifact) this.assertMatches(context, artifact);
    return artifact;
  }

  async saveImport(
    context: SessionRelocationAdapterContext,
    artifact: SessionRelocationImportArtifact,
  ): Promise<void> {
    const directory = this.directory(context, "target");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.writeIdempotently(join(directory, "import.json"), artifact);
  }

  async loadImport(
    context: SessionRelocationAdapterContext,
  ): Promise<SessionRelocationImportArtifact | undefined> {
    const artifact = await readJson<SessionRelocationImportArtifact>(
      join(this.directory(context, "target"), "import.json"),
    );
    if (artifact) this.assertMatches(context, artifact);
    return artifact;
  }

  async rollbackTarget(context: SessionRelocationAdapterContext): Promise<void> {
    await rm(this.directory(context, "target"), { recursive: true, force: true });
  }

  async cleanupTarget(context: SessionRelocationAdapterContext): Promise<void> {
    await rm(this.directory(context, "target"), { recursive: true, force: true });
  }

  async cleanupSource(context: SessionRelocationAdapterContext): Promise<void> {
    await rm(this.directory(context, "source"), { recursive: true, force: true });
  }

  private directory(context: SessionRelocationAdapterContext, side: "source" | "target"): string {
    return join(
      this.root,
      side,
      operationSegment(context.operation.id),
      `attempt-${context.operation.attempt}`,
    );
  }

  private assertMatches(
    context: SessionRelocationAdapterContext,
    artifact: SessionRelocationCheckpointArtifact | SessionRelocationImportArtifact,
  ): void {
    assertRelocationArtifactDigest(artifact);
    if (
      artifact.schemaVersion !== SESSION_RELOCATION_ARTIFACT_VERSION ||
      artifact.operationId !== context.operation.id ||
      artifact.attempt !== context.operation.attempt
    ) {
      throw new Error("Session relocation artifact version or operation mismatch.");
    }
    if ("sessionId" in artifact && artifact.sessionId !== context.session.id) {
      throw new Error("Session relocation artifact session mismatch.");
    }
  }

  private async writeIdempotently(
    path: string,
    artifact: SessionRelocationCheckpointArtifact | SessionRelocationImportArtifact,
  ): Promise<void> {
    assertRelocationArtifactDigest(artifact);
    const existing = await readJson<
      SessionRelocationCheckpointArtifact | SessionRelocationImportArtifact
    >(path);
    if (existing) {
      assertRelocationArtifactDigest(existing);
      if (existing.digest !== artifact.digest) {
        throw new Error("Session relocation artifact already exists with different content.");
      }
      return;
    }
    await atomicWriteJson(path, artifact);
  }
}
