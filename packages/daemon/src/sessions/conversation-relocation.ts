import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostRecord } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import type { DbClient } from "../db/worker/db-client";
import { createContentStore, withVerifiedRegularFile } from "../external-data/content-store";
import { hostDaemonAddress } from "../hosts/records";
import {
  CONVERSATION_RELOCATION_LIMITS as limits,
  CONVERSATION_RELOCATION_TABLES,
  hasConversationRelocationState,
  validateConversationRelocationRow,
  type ConversationRelocationTable,
} from "./conversation-relocation-store";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";
import { receiveBlob, type createWorkspaceTransferService } from "./workspace-transfer";
import type { WorkspaceCapsuleBlob } from "./workspace-capsule";

const exec = promisify(execFile);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sha = /^[a-f0-9]{64}$/;
const attachmentId = /^[a-f0-9-]{36}$/i;
const reviewFile = /^(?:checkpoint|snapshot|comment|restore)-[a-f0-9-]{36}\.json$/i;
export const CONVERSATION_RELOCATION_CAPABILITY = "coding.conversation-relocation.v1";
export type ConversationRelocationTransfer = {
  version: 1;
  operationId: string;
  attempt: number;
  sessionId: string;
  sourceHostId: string;
  targetHostId: string;
  epoch: number;
  manifest: WorkspaceCapsuleBlob;
  blobs: WorkspaceCapsuleBlob[];
  correlationId: string;
};
type Envelope =
  | {
      table: ConversationRelocationTable;
      row: Record<string, string | number | null>;
      attachmentBlob?: WorkspaceCapsuleBlob;
    }
  | { reviewFile: string; record: { sessionId: string; id: string } };
type Options = {
  db: SchemaDatabase;
  client: DbClient;
  dataDir: string;
  localHostId: string;
  contentStore: ReturnType<typeof createContentStore>;
  grants: Pick<ReturnType<typeof createWorkspaceTransferService>, "grantTransfer">;
  listHosts: () => HostRecord[];
  signedRequestHeaders: (url: string, init?: RequestInit) => Headers;
  sourceWorkspace: (context: SessionRelocationAdapterContext) => string;
  beforeExport?: () => Promise<void>;
  afterImport?: (sessionId: string) => void | Promise<void>;
};
export function portableConversationValue(
  value: unknown,
  sessionId: string,
  attachmentIds: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value))
    return value.map((entry) => portableConversationValue(entry, sessionId, attachmentIds));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id === "string" &&
    attachmentIds.has(record.id) &&
    ["image", "local_image", "resource"].includes(String(record.type))
  ) {
    const { path: _path, uri: _uri, ...rest } = record;
    return {
      ...rest,
      url: `/api/sessions/${encodeURIComponent(sessionId)}/conversation/attachments/${encodeURIComponent(record.id)}`,
    };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      portableConversationValue(entry, sessionId, attachmentIds),
    ]),
  );
}
export function portableConversationSubmission(
  record: Record<string, unknown>,
  relocateSkill: (path: string) => string,
) {
  if (!["queued", "dispatching", "delivery_unknown"].includes(String(record.state))) return record;
  const input = record.input as { skills?: Array<{ name: string; path: string }> } | undefined;
  if (!input?.skills?.length) return record;
  return {
    ...record,
    input: {
      ...input,
      skills: input.skills.map((skill) => ({ ...skill, path: relocateSkill(skill.path) })),
    },
  };
}
async function* lines(path: string): AsyncGenerator<unknown> {
  let pending = Buffer.alloc(0),
    total = 0,
    count = 0;
  for await (const part of createReadStream(path, { highWaterMark: 64 * 1024 })) {
    const chunk = part as Buffer;
    total += chunk.length;
    if (total > limits.bytes) throw new Error("Conversation sidecar exceeds byte limit.");
    pending = Buffer.concat([pending, chunk]);
    let index: number;
    while ((index = pending.indexOf(10)) >= 0) {
      if (index > limits.rowBytes || ++count > limits.rows)
        throw new Error("Conversation sidecar exceeds row limit.");
      yield JSON.parse(pending.subarray(0, index).toString("utf8"));
      pending = pending.subarray(index + 1);
    }
    if (pending.length > limits.rowBytes) throw new Error("Conversation sidecar row is too large.");
  }
  if (pending.length) throw new Error("Conversation sidecar is truncated.");
}
export function createConversationRelocation(options: Options) {
  const root = join(options.dataDir, "conversation-relocations");
  const operations = new Map<string, Promise<unknown>>();
  const serialized = async <T>(
    context: SessionRelocationAdapterContext,
    work: () => Promise<T>,
  ): Promise<T> => {
    const key = `${context.operation.id}:${context.operation.attempt}`;
    const previous = operations.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    operations.set(key, next);
    try {
      return await next;
    } finally {
      if (operations.get(key) === next) operations.delete(key);
    }
  };
  const location = (context: SessionRelocationAdapterContext, kind: "export" | "import") =>
    join(root, kind, digest(`${context.operation.id}:${context.operation.attempt}`));
  const identity = (context: SessionRelocationAdapterContext) => ({
    version: 1 as const,
    operationId: context.operation.id,
    attempt: context.operation.attempt,
    sessionId: context.session.id,
    sourceHostId: context.operation.sourceHostId,
    targetHostId: context.operation.targetHostId,
    epoch: context.operation.targetPlacementEpoch,
  });
  const required = (context: SessionRelocationAdapterContext) =>
    hasConversationRelocationState(options.db, context.session.id);
  const skillPath = (context: SessionRelocationAdapterContext, path: string): string => {
    const source = options.sourceWorkspace(context);
    if (typeof path !== "string" || !isAbsolute(path))
      throw new Error("Selected skill path is invalid for relocation.");
    const suffix = relative(source, path);
    if (suffix.startsWith(".." + sep) || suffix === ".." || isAbsolute(suffix))
      throw new Error(
        "Relocation cannot carry host-global selected skills in conversation history. A target skill mapping is required before this session can move.",
      );
    return resolve(context.operation.targetWorkspacePath ?? source, suffix);
  };
  const preflight = async (context: SessionRelocationAdapterContext) => {
    const overlay = context.session.launchOptions?.libraryOverlay;
    if (context.session.launchOptions?.libraryOverlayError || overlay?.items.length)
      throw new Error(
        "Relocation requires target Library configuration. Remove host-bound Library items or configure a supported target handoff before moving this session.",
      );
    if (context.operation.sourceHostId === options.localHostId) {
      let cursor = 0;
      for (;;) {
        const page = await options.client.call("conversation_relocation_page", {
          sessionId: context.session.id,
          table: "conversation_submissions",
          afterRowid: cursor,
        });
        if (!page.length) break;
        for (const row of page) {
          cursor = row.cursor;
          portableConversationSubmission(JSON.parse(String(row.record_json)), (path) =>
            skillPath(context, path),
          );
        }
        context.signal.throwIfAborted();
      }
    }
  };
  const exportSidecar = async (context: SessionRelocationAdapterContext) => {
    await preflight(context);
    await options.beforeExport?.();
    const directory = location(context, "export"),
      recordPath = join(directory, "transfer.json");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let transfer: Omit<ConversationRelocationTransfer, "correlationId"> | undefined;
    try {
      transfer = JSON.parse(await readFile(recordPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!transfer) {
      const canonicalAttachments = new Set<string>();
      let attachmentCursor = 0;
      for (;;) {
        const page = await options.client.call("conversation_relocation_page", {
          sessionId: context.session.id,
          table: "conversation_attachments",
          afterRowid: attachmentCursor,
        });
        if (!page.length) break;
        for (const row of page) {
          attachmentCursor = row.cursor;
          canonicalAttachments.add(String(row.attachment_id));
          if (canonicalAttachments.size > limits.attachments)
            throw new Error("Too many attachments to relocate.");
        }
      }
      const path = join(directory, "manifest.ndjson"),
        file = await open(path, "w", 0o600),
        blobs = new Map<string, WorkspaceCapsuleBlob>();
      let bytes = 0,
        count = 0,
        attachments = 0;
      const append = async (record: Envelope) => {
        const line = JSON.stringify(record) + "\n";
        bytes += Buffer.byteLength(line);
        if (
          bytes > limits.bytes ||
          Buffer.byteLength(line) > limits.rowBytes ||
          ++count > limits.rows
        )
          throw new Error("Conversation exceeds bounded relocation limits.");
        await file.write(line);
      };
      try {
        for (const table of Object.keys(
          CONVERSATION_RELOCATION_TABLES,
        ) as ConversationRelocationTable[]) {
          let cursor = 0;
          for (;;) {
            context.signal.throwIfAborted();
            const page = await options.client.call("conversation_relocation_page", {
              sessionId: context.session.id,
              table,
              afterRowid: cursor,
            });
            if (!page.length) break;
            for (const source of page) {
              const { cursor: next, ...row } = source;
              cursor = next;
              let attachmentBlob: WorkspaceCapsuleBlob | undefined;
              if (table === "conversation_attachments") {
                if (++attachments > limits.attachments)
                  throw new Error("Too many attachments to relocate.");
                const attachment = JSON.parse(String(row.record_json)) as {
                  id: string;
                  path?: string;
                  mimeType?: string;
                };
                if (!attachmentId.test(attachment.id) || !attachment.path)
                  throw new Error("Stored attachment has no portable bytes.");
                const approved = await realpath(join(options.dataDir, "conversation-attachments"));
                const captured = await withVerifiedRegularFile({
                  sourcePath: attachment.path,
                  assertResolvedPathApproved: (path) => {
                    if (!path.startsWith(approved + sep))
                      throw new Error("Attachment is outside private storage.");
                  },
                  work: async (source, metadata) => {
                    if (metadata.size > limits.attachmentBytes)
                      throw new Error("Attachment exceeds relocation limit.");
                    return options.contentStore.putOpenedFileWithOutcome(
                      source,
                      attachment.mimeType ?? "application/octet-stream",
                      { writeStorageClass: "cache", writeEvictable: true },
                    );
                  },
                });
                attachmentBlob = {
                  sha256: captured.result.blob.sha256,
                  sizeBytes: captured.result.blob.sizeBytes,
                };
                blobs.set(attachmentBlob.sha256, attachmentBlob);
              }
              for (const [column, value] of Object.entries(row)) {
                if (
                  column === "catalog_json" ||
                  !column.endsWith("_json") ||
                  typeof value !== "string"
                )
                  continue;
                let record = JSON.parse(value);
                if (table === "conversation_submissions" && column === "record_json")
                  record = portableConversationSubmission(record, (path) =>
                    skillPath(context, path),
                  );
                if (column === "event_json" && record?.type === "provider_catalog")
                  record = {
                    ...record,
                    catalog: { models: [], skills: [], commands: [], configOptions: [] },
                  };
                row[column] = JSON.stringify(
                  portableConversationValue(record, context.session.id, canonicalAttachments),
                );
              }
              if (table === "conversation_state") row.catalog_json = null;
              await append({ table, row, ...(attachmentBlob ? { attachmentBlob } : {}) });
            }
          }
        }
        const workspace = options.sourceWorkspace(context);
        const common = (
          await exec("git", ["rev-parse", "--git-common-dir"], {
            cwd: workspace,
            encoding: "utf8",
            timeout: 10000,
          })
        ).stdout.trim();
        const reviewDirectory = resolve(workspace, common, "agent-canvas-review");
        const files = await readdir(reviewDirectory).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        if (files.length > limits.rows)
          throw new Error("Review metadata exceeds relocation limits.");
        for (const name of files) {
          if (!reviewFile.test(name)) continue;
          const path = join(reviewDirectory, name);
          if ((await stat(path)).size > limits.rowBytes)
            throw new Error("Review metadata is too large.");
          const record = JSON.parse(await readFile(path, "utf8"));
          if (record.sessionId === context.session.id) await append({ reviewFile: name, record });
        }
      } finally {
        await file.close();
      }
      const { blob: manifestBlob } = await options.contentStore.putFileWithOutcome(
        path,
        "application/x-ndjson",
        { writeStorageClass: "cache", writeEvictable: true },
      );
      const manifest = { sha256: manifestBlob.sha256, sizeBytes: manifestBlob.sizeBytes };
      blobs.set(manifest.sha256, manifest);
      transfer = { ...identity(context), manifest, blobs: [...blobs.values()] };
      await writeFile(`${recordPath}.tmp`, JSON.stringify(transfer), { mode: 0o600 });
      await rename(`${recordPath}.tmp`, recordPath);
    }
    const grant = options.grants.grantTransfer({
      operationId: context.operation.id,
      targetHostId: context.operation.targetHostId,
      blobPlan: transfer.blobs,
    });
    return {
      transfer: { ...transfer, correlationId: grant.correlationId },
      release: grant.release,
    };
  };
  const stage = async (
    context: SessionRelocationAdapterContext,
    transfer: ConversationRelocationTransfer,
    workspacePath: string,
  ) => {
    if (
      JSON.stringify(identity(context)) !==
      JSON.stringify(
        Object.fromEntries(
          Object.keys(identity(context)).map((key) => [
            key,
            (transfer as unknown as Record<string, unknown>)[key],
          ]),
        ),
      )
    )
      throw new Error("Conversation transfer identity does not match relocation.");
    if (
      options.localHostId !== transfer.targetHostId ||
      !Array.isArray(transfer.blobs) ||
      transfer.blobs.length < 1 ||
      transfer.blobs.length > limits.attachments + 1 ||
      !sha.test(transfer.manifest.sha256) ||
      transfer.manifest.sizeBytes > limits.bytes
    )
      throw new Error("Invalid conversation transfer manifest.");
    const plan = new Map<string, WorkspaceCapsuleBlob>();
    let total = 0;
    for (const blob of transfer.blobs) {
      if (
        !sha.test(blob.sha256) ||
        !Number.isSafeInteger(blob.sizeBytes) ||
        blob.sizeBytes < 0 ||
        blob.sizeBytes > limits.bytes ||
        plan.has(blob.sha256)
      )
        throw new Error("Invalid conversation blob plan.");
      plan.set(blob.sha256, blob);
      total += blob.sizeBytes;
    }
    if (
      total > 2 * 1024 * 1024 * 1024 ||
      plan.get(transfer.manifest.sha256)?.sizeBytes !== transfer.manifest.sizeBytes
    )
      throw new Error("Conversation blob plan exceeds limits or omits manifest.");
    const host = options.listHosts().find((host) => host.id === transfer.sourceHostId);
    if (!host) throw new Error("Conversation source host is unavailable.");
    const directory = location(context, "import");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const previous = (await readFile(join(directory, "ready.json"), "utf8").then(
      JSON.parse,
      () => undefined,
    )) as { digest: string } | undefined;
    if (previous) {
      if (previous.digest !== transfer.manifest.sha256)
        throw new Error("Conversation manifest changed across retry.");
      return;
    }
    for (const blob of plan.values())
      if (!(await options.contentStore.verify(blob.sha256)))
        await receiveBlob({
          sourceBaseUrl: hostDaemonAddress(host),
          operationId: transfer.operationId,
          correlationId: transfer.correlationId,
          expected: blob,
          contentStore: options.contentStore,
          signedRequestHeaders: options.signedRequestHeaders,
          partialPath: join(directory, `${blob.sha256}.partial`),
          maxTransferAttempts: 3,
          signal: context.signal,
        });
    const rows = await open(join(directory, "rows.ndjson"), "w", 0o600),
      used = new Set([transfer.manifest.sha256]);
    const attachmentDirectory = join(
      options.dataDir,
      "conversation-attachments",
      `relocated-${digest(`${context.operation.id}:${context.operation.attempt}`)}`,
    );
    const reviews = join(directory, "reviews");
    await mkdir(reviews, { recursive: true, mode: 0o700 });
    try {
      for await (const value of lines(options.contentStore.blobPath(transfer.manifest.sha256))) {
        context.signal.throwIfAborted();
        const item = value as Envelope;
        if ("reviewFile" in item) {
          if (
            !reviewFile.test(item.reviewFile) ||
            item.record?.sessionId !== context.session.id ||
            !item.reviewFile.includes(item.record.id)
          )
            throw new Error("Invalid review sidecar record.");
          await writeFile(join(reviews, item.reviewFile), JSON.stringify(item.record), {
            mode: 0o600,
          });
          continue;
        }
        const { table, row } = validateConversationRelocationRow(item, context.session.id);
        if (table === "conversation_attachments") {
          const attachment = JSON.parse(String(row.record_json)),
            blob = item.attachmentBlob;
          if (
            !attachmentId.test(attachment.id) ||
            !blob ||
            plan.get(blob.sha256)?.sizeBytes !== blob.sizeBytes ||
            blob.sizeBytes > limits.attachmentBytes
          )
            throw new Error("Attachment does not match its blob plan.");
          used.add(blob.sha256);
          await mkdir(attachmentDirectory, { recursive: true, mode: 0o700 });
          const path = join(attachmentDirectory, attachment.id);
          await copyFile(options.contentStore.blobPath(blob.sha256), path);
          await import("node:fs/promises").then((fs) => fs.chmod(path, 0o600));
          row.record_json = JSON.stringify({
            ...(portableConversationValue(
              attachment,
              context.session.id,
              new Set([attachment.id]),
            ) as object),
            path,
            uri: `file://${path}`,
          });
        } else if (item.attachmentBlob) throw new Error("Unexpected attachment blob.");
        await rows.write(JSON.stringify({ table, row }) + "\n");
      }
    } finally {
      await rows.close();
    }
    if (used.size !== plan.size)
      throw new Error("Conversation blob plan contains unreferenced content.");
    const common = (
      await exec("git", ["rev-parse", "--git-common-dir"], {
        cwd: workspacePath,
        encoding: "utf8",
        timeout: 10000,
      })
    ).stdout.trim();
    const reviewTarget = resolve(workspacePath, common, "agent-canvas-review");
    await mkdir(reviewTarget, { recursive: true, mode: 0o700 });
    for (const name of await readdir(reviews))
      await copyFile(join(reviews, name), join(reviewTarget, name));
    await writeFile(
      join(directory, "ready.tmp"),
      JSON.stringify({ digest: transfer.manifest.sha256, ...identity(context) }),
      { mode: 0o600 },
    );
    await rename(join(directory, "ready.tmp"), join(directory, "ready.json"));
  };
  const activate = async (context: SessionRelocationAdapterContext) => {
    const directory = location(context, "import"),
      record = JSON.parse(await readFile(join(directory, "ready.json"), "utf8"));
    const imported = await options.client.call("import_conversation_relocation", {
      operationId: context.operation.id,
      sessionId: context.session.id,
      targetHostId: options.localHostId,
      epoch: context.operation.targetPlacementEpoch,
      digest: record.digest,
      path: join(directory, "rows.ndjson"),
    });
    if (imported.imported) await options.afterImport?.(context.session.id);
    await rm(join(directory, "rows.ndjson"), { force: true });
    await rm(join(directory, "reviews"), { recursive: true, force: true });
  };
  const rollback = async (context: SessionRelocationAdapterContext) => {
    if (
      options.db
        .prepare("SELECT 1 FROM conversation_relocation_imports WHERE operation_id = ?")
        .get(context.operation.id)
    )
      throw new Error("Committed conversation import cannot be rolled back.");
    await rm(location(context, "import"), { recursive: true, force: true });
    await rm(
      join(
        options.dataDir,
        "conversation-attachments",
        `relocated-${digest(`${context.operation.id}:${context.operation.attempt}`)}`,
      ),
      { recursive: true, force: true },
    );
  };
  return {
    required,
    preflight,
    cleanupSource: (context: SessionRelocationAdapterContext) =>
      serialized(context, () => rm(location(context, "export"), { recursive: true, force: true })),
    exportSidecar: (context: SessionRelocationAdapterContext) =>
      serialized(context, () => exportSidecar(context)),
    stage: (
      context: SessionRelocationAdapterContext,
      transfer: ConversationRelocationTransfer,
      workspacePath: string,
    ) => serialized(context, () => stage(context, transfer, workspacePath)),
    activate: (context: SessionRelocationAdapterContext) =>
      serialized(context, () => activate(context)),
    rollback: (context: SessionRelocationAdapterContext) =>
      serialized(context, () => rollback(context)),
  };
}
