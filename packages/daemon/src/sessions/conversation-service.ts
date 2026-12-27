import { conversationHasActiveChildWork } from "./conversation-child-work";
import {
  withRetainedProviderDiagnostics,
  type RetainedProviderDiagnostics,
} from "./provider-runtime/retained-diagnostics";
import { conversationOperations, type ConversationOperation } from "./conversation-operations";
import { conversationAnswer } from "./conversation-answers";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  COMPOSER_LIMITS,
  ProviderTurnNotSentError,
  CONVERSATION_PROTOCOL_VERSION,
  type ConversationAttachment,
  type ConversationContext,
  type ConversationSubmission,
  type ConversationState,
  type FilesystemContextRecord,
  type ProviderCatalog,
  type RuntimeEvent,
  type RuntimeUserInputResponse,
  type RuntimeUserInputQuestion,
  type SessionRecord,
  type StructuredTurnInput,
} from "@agent-canvas/shared";
import type { DbClient } from "../db/worker/db-client";
import type { SchemaDatabase } from "../db/migrations";
import { httpError } from "../http";
import { ripgrepExecutable } from "../bundled-ripgrep";
import { catalogSkillPreview, workspaceContextPreview } from "./composer-context-preview";
import type { ProviderService } from "./provider-runtime/provider-service";
import { listApprovals } from "./approval-lifecycle-store";
import {
  conversationActiveTurn,
  conversationCatalog,
  conversationHistory,
  getConversationAttachment,
  getConversationSubmission,
  getConversationSubmissionByTurn,
  findUnboundConversationSubmission,
  listPendingConversationSubmissions,
  listConversationSubmissions,
  pendingConversationQuestions,
} from "./conversation-store";

const run = promisify(execFile);
const attachmentSchema = z
  .object({
    id: z.string().uuid(),
    type: z.enum(["image", "local_image", "resource"]),
    name: z.string().max(2000).optional(),
    mimeType: z.string().max(200).optional(),
    sizeBytes: z.number().nonnegative().optional(),
    url: z.string().max(8192).optional(),
  })
  .strip();
const contextSchema = z.object({
  attachments: z.array(attachmentSchema).max(COMPOSER_LIMITS.attachments).optional(),
  id: z.string().min(1).max(200),
  kind: z.enum([
    "file",
    "skill",
    "quote",
    "terminal",
    "review",
    "pull_request",
    "preview",
    "source",
  ]),
  label: z.string().max(2000),
  text: z.string().max(COMPOSER_LIMITS.textCharacters).optional(),
  path: z.string().max(4096).optional(),
  url: z.string().max(8192).optional(),
  revision: z.string().max(200).optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
const turnSchema = z
  .object({
    text: z.string().max(COMPOSER_LIMITS.textCharacters),
    attachments: z.array(attachmentSchema).max(COMPOSER_LIMITS.attachments).optional(),
    contexts: z.array(contextSchema).max(100).optional(),
    skills: z
      .array(z.object({ name: z.string().min(1).max(200), path: z.string().min(1).max(4096) }))
      .max(100)
      .optional(),
    model: z.string().max(500).optional(),
    reasoningEffort: z.string().max(100).optional(),
    serviceTier: z.string().max(100).optional(),
    mode: z.enum(["default", "plan"]).optional(),
    config: z.record(z.string().max(100), z.string().max(1000)).optional(),
  })
  .strict();

function inputFrom(value: unknown): StructuredTurnInput {
  const parsed = turnSchema.safeParse(value);
  if (!parsed.success)
    throw httpError(
      400,
      `Invalid turn input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  const input = parsed.data;
  const attachments = [
    ...new Map(
      [
        ...(input.attachments ?? []),
        ...(input.contexts ?? []).flatMap((context) => context.attachments ?? []),
      ].map((attachment) => [attachment.id, attachment]),
    ).values(),
  ];
  if (attachments.length > COMPOSER_LIMITS.attachments)
    throw httpError(400, "Use at most eight attachments, including context screenshots.");
  if (attachments.length) input.attachments = attachments;
  const length =
    input.text.length + (input.contexts ?? []).reduce((sum, c) => sum + (c.text?.length ?? 0), 0);
  if (length > COMPOSER_LIMITS.textCharacters)
    throw httpError(400, "Message and context exceed the input limit.");
  if (!input.text.trim() && !input.attachments?.length && !input.contexts?.length)
    throw httpError(400, "A message or attachment is required.");
  return input;
}

export function createConversationService(options: {
  db: SchemaDatabase;
  retainedDiagnostics?: (instanceId: string) => RetainedProviderDiagnostics | undefined;
  client: DbClient;
  reader?: DbClient;
  dataDir: string;
  getSession: (id: string) => SessionRecord | undefined;
  getContext: (id: string) => FilesystemContextRecord | undefined;
  providers: () => ProviderService;
  assertWritable: (action: string) => void;
  assertInputAllowed: (id: string) => void;
  emit: (event: RuntimeEvent, expectedActiveTurnId?: string) => Promise<void>;
  searchPullRequests?: (session: SessionRecord, query: string) => Promise<ConversationContext[]>;
  orderedAdmission?: (id: string) => boolean;
  preferHumanAdmission?: (id: string) => boolean;
  defaultProvenance?: (id: string) => StructuredTurnInput["provenance"];
  assertNewAdmission?: (id: string) => void;
  preserveQueuedOnInterrupt?: (id: string) => boolean;
  beforeInterrupt?: (id: string) => Promise<void>;
  beforeDispatch?: (id: string) => Promise<void>;
  beforeTurn?: (
    session: SessionRecord,
    submission: ConversationSubmission,
  ) => Promise<void | boolean | "cancel" | StructuredTurnInput>;
  afterTurn?: (session: SessionRecord, submission: ConversationSubmission) => Promise<void>;
}) {
  const { db, client } = options;
  const locks = new Map<string, Promise<unknown>>();
  const inFlight = new Set<string>();
  const awaitingTurn = new Set<string>();
  const drainRequested = new Set<string>();
  const recoveredTurns = new Map<string, NonNullable<ConversationState["recovery"]>>();
  const recoveryChecks = new Map<string, Promise<void>>();
  const recoveryCheckedAt = new Map<string, number>();
  const catalogs = new Map<
    string,
    { value: ProviderCatalog; expires: number; instanceId?: string }
  >();
  const attachmentRoot = join(options.dataDir, "conversation-attachments");
  const session = (id: string) => {
    const found = options.getSession(id);
    if (!found) throw httpError(404, `Unknown session: ${id}`);
    return found;
  };
  const bound = (id: string) => {
    const record = session(id);
    const service = options.providers();
    const binding = service.getBinding(id);
    if (!binding) throw httpError(409, "Resume the session before sending a message.");
    return { record, binding, provider: service.providerFor(record) };
  };
  const checkWrite = (id: string) => {
    options.assertWritable("Conversation");
    options.assertInputAllowed(id);
    const record = session(id);
    if (record.launchOptions?.libraryOverlayError)
      throw httpError(409, record.launchOptions.libraryOverlayError);
  };
  const serial = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    const previous = locks.get(id) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    locks.set(id, current);
    try {
      return await current;
    } finally {
      if (locks.get(id) === current) locks.delete(id);
    }
  };
  const save = async (record: ConversationSubmission) => {
    await client.call("save_conversation_submission", record);
    return record;
  };
  const currentQuestions = (id: string) => {
    const summary = session(id).runtimeSummary;
    if (summary?.historyOnly) return [];
    return pendingConversationQuestions(db, id).filter(
      (event) =>
        !summary?.runtimeGenerationId || event.runtimeGenerationId === summary.runtimeGenerationId,
    );
  };
  const questionFor = (id: string, requestId: string) => {
    const matches = currentQuestions(id).filter(
      (event) => event.type === "user_input_request" && event.requestId === requestId,
    );
    if (matches.length > 1)
      throw httpError(409, "Request identity is ambiguous across native threads.");
    return matches[0];
  };
  const interactionsPending = (id: string) => {
    const summary = session(id).runtimeSummary;
    if (summary?.historyOnly) return false;
    return (
      listApprovals(db, id).some(
        (a) =>
          (!summary?.runtimeGenerationId ||
            a.runtimeGenerationId === summary.runtimeGenerationId) &&
          (a.state === "pending" || a.state === "delivery_unknown"),
      ) || currentQuestions(id).length > 0
    );
  };

  async function catalog(id: string, fresh = false): Promise<ProviderCatalog> {
    const cached = catalogs.get(id);
    const currentInstanceId = options.providers().getBinding(id)?.providerInstanceId;
    if (!fresh && cached && cached.instanceId === currentInstanceId && cached.expires > Date.now())
      return cached.value;
    session(id);
    const persisted = conversationCatalog(db, id);
    const fallback: ProviderCatalog = persisted ?? {
      models: [],
      skills: [],
      commands: [],
      configOptions: [],
      capabilities: { structuredInput: session(id).role === "maestro" },
    };
    try {
      const { provider, binding } = bound(id);
      if (!provider.discoverCatalog) throw new Error("Native provider catalog is unavailable.");
      const requestedInstanceId = binding.providerInstanceId;
      const discovered = await provider.discoverCatalog(binding);
      if (options.providers().getBinding(id)?.providerInstanceId !== requestedInstanceId)
        throw new Error(
          "Provider instance changed while account information was loading. Refresh to retry.",
        );
      const value = withRetainedProviderDiagnostics(
        {
          ...discovered,
          metadata: {
            ...discovered.metadata,
            catalogObservedAt: new Date().toISOString(),
            catalogProviderInstanceId: requestedInstanceId,
          },
        },
        options.retainedDiagnostics?.(binding.providerInstanceId),
      );
      catalogs.set(id, {
        value,
        expires: Date.now() + 15_000,
        instanceId: requestedInstanceId,
      });
      return value;
    } catch (error) {
      // Conversation history stays readable while its native process is stopped.
      const instanceId = options.providers().getBinding(id)?.providerInstanceId;
      const observed =
        cached && cached.instanceId === instanceId
          ? cached.value.metadata?.catalogObservedAt
          : fallback.metadata?.catalogProviderInstanceId === instanceId
            ? fallback.metadata?.catalogObservedAt
            : undefined;
      catalogs.delete(id);
      return withRetainedProviderDiagnostics(
        {
          ...fallback,
          metadata: {
            ...fallback.metadata,
            account: null,
            rateLimits: null,
            catalogObservedAt: observed ?? null,
            catalogProviderInstanceId: instanceId,
            catalogUnavailable: error instanceof Error ? error.message : String(error),
          },
        },
        instanceId ? options.retainedDiagnostics?.(instanceId) : undefined,
      );
    }
  }

  async function resolvedInput(
    id: string,
    input: StructuredTurnInput,
  ): Promise<StructuredTurnInput> {
    const attachments = (input.attachments ?? []).map((a) => {
      const stored = a.id && getConversationAttachment(db, id, a.id);
      if (!stored) throw httpError(400, "An attached file is no longer available in this session.");
      return stored;
    });
    const contexts = (input.contexts ?? [])
      .map(
        (c) =>
          `[${c.kind}: ${c.label}${c.revision ? ` @ ${c.revision}` : ""}]\n${[c.path, c.url, c.text].filter(Boolean).join("\n")}`,
      )
      .join("\n\n");
    return { ...input, text: [input.text, contexts].filter(Boolean).join("\n\n"), attachments };
  }

  function safeInput(
    original: StructuredTurnInput,
    resolved: StructuredTurnInput,
  ): StructuredTurnInput {
    const attachments = resolved.attachments?.map(
      ({ path: _path, uri: _uri, ...attachment }) => attachment,
    );
    const byId = new Map(attachments?.map((attachment) => [attachment.id, attachment]));
    return {
      ...original,
      ...(attachments ? { attachments } : {}),
      ...(original.contexts
        ? {
            contexts: original.contexts.map((context) => ({
              ...context,
              ...(context.attachments
                ? { attachments: context.attachments.map((attachment) => byId.get(attachment.id)!) }
                : {}),
            })),
          }
        : {}),
    };
  }
  async function copyAttachmentToScope(
    destination: string,
    prefix: string,
    sourceScope: string,
    attachmentId: string,
  ) {
    if (!z.string().uuid().safeParse(attachmentId).success || typeof sourceScope !== "string")
      throw httpError(400, "Invalid attachment copy scope.");
    if (sourceScope.startsWith("draft:")) {
      if (!z.string().uuid().safeParse(sourceScope.slice(6)).success)
        throw httpError(400, "Invalid source draft.");
    } else session(sourceScope);
    const source = getConversationAttachment(db, sourceScope, attachmentId);
    if (!source?.path)
      throw httpError(
        404,
        "The original attachment is no longer available. Attach the file again.",
      );
    return uploadToScope(
      destination,
      source.name ?? "attachment",
      source.mimeType ?? "application/octet-stream",
      await readFile(source.path),
      prefix,
    );
  }

  async function uploadToScope(
    id: string,
    name: string,
    mimeType: string,
    bytes: Buffer,
    previewPrefix: string,
  ) {
    const image = mimeType.startsWith("image/");
    if (bytes.length > (image ? COMPOSER_LIMITS.imageBytes : COMPOSER_LIMITS.fileBytes))
      throw httpError(413, "File exceeds the attachment size limit.");
    const attachmentId = crypto.randomUUID();
    const directory = join(attachmentRoot, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filename =
      basename(name)
        .replace(/[\x00-\x1f]/gu, "_")
        .slice(0, 200) || "attachment";
    const path = join(directory, `${attachmentId}-${filename}`);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    const attachment: ConversationAttachment = {
      id: attachmentId,
      type: image ? "local_image" : "resource",
      name: filename,
      mimeType,
      sizeBytes: bytes.length,
      path,
      uri: `file://${path}`,
      url: `${previewPrefix}/${attachmentId}`,
    };
    try {
      await client.call("save_conversation_attachment", { sessionId: id, attachment });
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return { attachment: { ...attachment, path: undefined, uri: undefined } };
  }

  async function findPaths(contextId: string, query: string) {
    const context = options.getContext(contextId);
    if (!context) throw httpError(404, "Session workspace is unavailable.");
    const result = await run(
      ripgrepExecutable(),
      ["--files", "--hidden", "-g", "!.git", "-g", "!node_modules"],
      {
        cwd: context.path,
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
      },
    ).catch((error: { code?: number }) => {
      if (error.code === 1) return { stdout: "" };
      throw error;
    });
    const needle = query.toLowerCase();
    const paths = result.stdout.split("\n").filter(Boolean);
    const candidates = new Set(paths);
    for (const path of paths) {
      const segments = path.split("/");
      for (let i = 1; i < segments.length; i++)
        candidates.add(`${segments.slice(0, i).join("/")}/`);
    }
    const contexts: ConversationContext[] = [...candidates]
      .filter((path) => path.toLowerCase().includes(needle))
      .sort((a, b) => Number(b.endsWith("/")) - Number(a.endsWith("/")) || a.localeCompare(b))
      .slice(0, 40)
      .map((path) => ({ id: `file:${path}`, kind: "file", label: path, path }));
    return { contexts };
  }

  const operationPending = (id: string) =>
    conversationOperations(db, id).some((operation) => operation.state !== "confirmed");
  async function reconcileOperations(id: string) {
    const operations = conversationOperations(db, id).filter(
      (operation) => operation.state === "delivery_unknown",
    );
    if (!operations.length) return;
    const { provider, binding } = bound(id);
    if (!provider.readNativeTurnIds) return;
    const nativeIds = await provider.readNativeTurnIds(binding);
    for (const operation of operations) {
      if (JSON.stringify(nativeIds) === JSON.stringify(operation.retainedTurnIds))
        await client.call("confirm_conversation_rewind", operation);
    }
  }

  function clearRecoveredTurn(id: string, turnId: string, drain: boolean): void {
    if (recoveredTurns.get(id)?.turnId !== turnId) return;
    recoveredTurns.delete(id);
    if (drain && !conversationActiveTurn(db, id)) {
      if (inFlight.has(id)) drainRequested.add(id);
      else void dispatch(id);
    }
  }

  async function reconcileRecoveredTurn(id: string): Promise<void> {
    const recovering = recoveredTurns.get(id);
    if (!recovering) return;
    if (conversationActiveTurn(db, id) !== recovering.turnId) {
      clearRecoveredTurn(id, recovering.turnId, true);
      return;
    }
    const pending = recoveryChecks.get(id);
    if (pending) return pending;
    if (Date.now() - (recoveryCheckedAt.get(id) ?? 0) < 5_000) return;
    recoveryCheckedAt.set(id, Date.now());
    const check = (async () => {
      const uncertain = (reason?: string) => {
        if (conversationActiveTurn(db, id) === recovering.turnId)
          recoveredTurns.set(id, {
            turnId: recovering.turnId,
            state: "unknown",
            message: `${reason?.slice(0, 1000) ?? "The provider has not confirmed this turn's status after reconnecting."} Queued messages remain paused; the prompt will not be resent. You can Stop the session, then Resume it to explicitly end recovery.`,
          });
      };
      try {
        const { provider, binding } = bound(id);
        if (!provider.reconcileNativeTurn) return uncertain();
        const result = await provider.reconcileNativeTurn(binding, recovering.turnId);
        if (conversationActiveTurn(db, id) !== recovering.turnId) {
          clearRecoveredTurn(id, recovering.turnId, true);
          return;
        }
        if (result.state === "unknown") return uncertain(result.reason);
        if (result.state === "active") {
          // The adapter restored the exact native active turn for interruption.
          recoveredTurns.delete(id);
          return;
        }
        if (result.turnId !== recovering.turnId) return uncertain();
        for (const event of result.events) {
          if (conversationActiveTurn(db, id) !== recovering.turnId) {
            clearRecoveredTurn(id, recovering.turnId, true);
            return;
          }
          if (
            event.sessionId !== id ||
            event.providerInstanceId !== binding.providerInstanceId ||
            event.threadId !== result.threadId ||
            event.turnId !== recovering.turnId ||
            event.parentThreadId ||
            event.type === "turn_started" ||
            event.type === "turn_finished" ||
            event.type === "session_status"
          )
            continue;
          await options.emit(event, recovering.turnId);
        }
        if (conversationActiveTurn(db, id) !== recovering.turnId) {
          clearRecoveredTurn(id, recovering.turnId, true);
          return;
        }
        // The fence stays until the exact completion is persisted and observed.
        await options.emit(
          {
            sessionId: id,
            providerInstanceId: binding.providerInstanceId,
            providerKind: provider.instance.kind,
            timestamp: new Date().toISOString(),
            eventId: `recovered:${result.threadId}:${result.turnId}:finished`,
            threadId: result.threadId,
            turnId: result.turnId,
            type: "turn_finished",
            stopReason: result.state,
            assistantTextSnapshot: result.assistantTextSnapshot,
          },
          recovering.turnId,
        );
        clearRecoveredTurn(id, recovering.turnId, true);
      } catch {
        // Lack of native evidence never proves idleness or authorizes a resend.
        uncertain();
      }
    })();
    recoveryChecks.set(id, check);
    try {
      await check;
    } finally {
      recoveryChecks.delete(id);
    }
  }

  async function dispatch(id: string, submissionId?: string, force = false): Promise<void> {
    if (inFlight.has(id)) return;
    inFlight.add(id);
    let submission: ConversationSubmission | undefined;
    let attempted = false;
    try {
      const reservation = await serial(id, async () => {
        checkWrite(id);
        const queue = listPendingConversationSubmissions(db, id);
        const queued =
          submissionId && !options.orderedAdmission?.(id)
            ? getConversationSubmission(db, id, submissionId)
            : ((options.preferHumanAdmission?.(id)
                ? queue.find(
                    (s) => s.state === "queued" && s.input.provenance?.kind !== "worker_event",
                  )
                : undefined) ?? queue.find((s) => s.state === "queued"));
        if (!queued || queued.state !== "queued" || interactionsPending(id) || operationPending(id))
          return;
        if (recoveredTurns.has(id)) return;
        if (awaitingTurn.has(id) || (conversationActiveTurn(db, id) && !force)) return;
        // An uncertain dispatch fences every subsequent prompt until reconciled.
        if (queue.some((s) => s.state === "delivery_unknown" || s.state === "dispatching")) return;
        if (force && conversationActiveTurn(db, id) && !(await catalog(id)).capabilities?.steering)
          return;
        submission = await save({
          ...queued,
          state: "dispatching",
          updatedAt: new Date().toISOString(),
        });
        awaitingTurn.add(id);
        await options.beforeDispatch?.(id);
        const target = bound(id);
        if (!target.provider.sendStructuredTurn)
          throw httpError(
            409,
            "This session does not support structured input. Use its terminal or text follow-up.",
          );
        const input = await resolvedInput(id, queued.input);
        return { ...target, input: { ...input, submissionId: submission.id } };
      });
      if (!reservation || !submission) return;
      const prepared = await options.beforeTurn?.(reservation.record, submission);
      if (prepared === "cancel") {
        await save({ ...submission, state: "cancelled", updatedAt: new Date().toISOString() });
        awaitingTurn.delete(id);
        drainRequested.add(id);
        return;
      }
      if (prepared === false) {
        await save({ ...submission, state: "queued", updatedAt: new Date().toISOString() });
        awaitingTurn.delete(id);
        if (
          options.preferHumanAdmission?.(id) &&
          listPendingConversationSubmissions(db, id).some(
            (s) => s.input.provenance?.kind !== "worker_event" && s.id !== submission!.id,
          )
        )
          drainRequested.add(id);
        return;
      }
      checkWrite(id);
      if (["stopped", "stopping", "failed"].includes(session(id).status))
        throw httpError(409, "Session stopped before this queued message was sent.");
      attempted = true;
      await reservation.provider.sendStructuredTurn!(
        reservation.binding,
        typeof prepared === "object"
          ? { ...reservation.input, text: prepared.text }
          : reservation.input,
      );
      await save({
        ...(getConversationSubmission(db, id, submission!.id) ?? submission),
        state: "sent",
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof ProviderTurnNotSentError) attempted = false;
      if (submission) {
        const latest = getConversationSubmission(db, id, submission!.id) ?? submission;
        const preservedBeforeStop =
          !attempted &&
          !latest.providerTurnId &&
          options.preserveQueuedOnInterrupt?.(id) &&
          ["stopped", "stopping"].includes(session(id).status);
        await save({
          ...latest,
          state: latest.providerTurnId
            ? "sent"
            : attempted
              ? "delivery_unknown"
              : preservedBeforeStop
                ? "queued"
                : "failed",
          error: error instanceof Error ? error.message : String(error),
          updatedAt: new Date().toISOString(),
        });
      }
      if (!attempted) awaitingTurn.delete(id);
    } finally {
      inFlight.delete(id);
      // A completion received during provider admission must not lose its drain.
      if (drainRequested.delete(id)) void dispatch(id);
    }
  }

  return {
    /** Profile continuation shares admission with dispatch, queue mutation and rewind. */
    drain(id: string) {
      void dispatch(id);
    },
    async withIdleSession<T>(id: string, action: () => Promise<T>): Promise<T> {
      checkWrite(id);
      return serial(id, async () => {
        checkWrite(id);
        if (
          conversationActiveTurn(db, id) ||
          conversationHasActiveChildWork(db, id) ||
          inFlight.has(id) ||
          awaitingTurn.has(id) ||
          interactionsPending(id) ||
          operationPending(id) ||
          listPendingConversationSubmissions(db, id).length > 0
        ) {
          throw httpError(
            409,
            "Resolve active work, pending messages, questions and uncertain operations before changing provider profiles.",
          );
        }
        const result = await action();
        catalogs.delete(id);
        return result;
      });
    },
    async state(id: string) {
      session(id);
      await reconcileRecoveredTurn(id);
      await serial(id, () => reconcileOperations(id)).catch(() => undefined);
      const currentCatalog = await catalog(id);
      return {
        interactionsPending: interactionsPending(id),
        recovery: recoveredTurns.get(id),
        operations: conversationOperations(db, id),
        activeTurnId: conversationActiveTurn(db, id),
        protocolVersion: CONVERSATION_PROTOCOL_VERSION,
        catalog: currentCatalog,
        submissions: listConversationSubmissions(db, id),
      };
    },
    submission(id: string, submissionId: string) {
      session(id);
      const submission = getConversationSubmission(db, id, submissionId);
      if (!submission) throw httpError(404, "Submission not found.");
      return { submission };
    },
    async history(id: string, before?: number, limit?: number) {
      session(id);
      return options.reader
        ? options.reader.call("read_conversation_history", {
            sessionId: id,
            beforeSequence: before,
            limit,
          })
        : conversationHistory(db, id, before, limit);
    },
    async toolOutput(id: string, outputId: string, version: number, afterChunk?: number) {
      session(id);
      const page = await (options.reader ?? client).call("read_tool_output", {
        sessionId: id,
        outputId,
        version,
        afterChunk,
      });
      if (!page)
        throw httpError(
          404,
          "Tool output is unavailable or has been replaced. Refresh the conversation.",
        );
      return page;
    },
    async submit(
      id: string,
      commandId: string,
      raw: unknown,
      delivery: "queue" | "steer" = "queue",
      assertAdmission?: () => void,
      provenance?: StructuredTurnInput["provenance"],
    ) {
      checkWrite(id);
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(commandId))
        throw httpError(400, "A stable submission id is required.");
      const original = inputFrom(raw);
      const input = {
        ...safeInput(original, await resolvedInput(id, original)),
        ...((provenance ?? options.defaultProvenance?.(id))
          ? { provenance: provenance ?? options.defaultProvenance?.(id) }
          : {}),
      };
      const submission = await serial(id, async () => {
        const previous = getConversationSubmission(db, id, commandId);
        if (previous) {
          if (JSON.stringify(previous.input) !== JSON.stringify(input))
            throw httpError(409, "Submission id was already used for another message.");
          return previous;
        }
        // A caller may cancel while input resolution or a prior conversation
        // operation is pending. Check its fence inside durable queue admission.
        assertAdmission?.();
        options.assertNewAdmission?.(id);
        const timestamp = new Date().toISOString();
        return save({
          id: commandId,
          sessionId: id,
          input,
          state: "queued",
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      });
      void dispatch(id, commandId, delivery === "steer");
      return { submission };
    },
    async send(id: string, commandId: string) {
      checkWrite(id);
      const previous = getConversationSubmission(db, id, commandId);
      if (!previous) throw httpError(404, "Queued message not found.");
      if (previous.state !== "queued")
        throw httpError(
          409,
          "Only a queued message can be sent. Uncertain deliveries must be reconciled before retrying.",
        );
      void dispatch(id, commandId, true);
      return { submission: previous };
    },
    async cancel(id: string, commandId: string) {
      checkWrite(id);
      return serial(id, async () => {
        const previous = getConversationSubmission(db, id, commandId);
        if (!previous) throw httpError(404, "Queued message not found.");
        if (
          previous.state === "dispatching" ||
          previous.state === "sent" ||
          previous.state === "delivery_unknown"
        )
          throw httpError(
            409,
            "This message may already be running and cannot be returned to the draft.",
          );
        return {
          submission: await save({
            ...previous,
            state: "cancelled",
            updatedAt: new Date().toISOString(),
          }),
        };
      });
    },
    async interrupt(id: string, expectedTurnId: string) {
      checkWrite(id);
      if (typeof expectedTurnId !== "string" || !expectedTurnId || expectedTurnId.length > 500)
        throw httpError(400, "An identified native turn is required to interrupt.");
      return serial(id, async () => {
        checkWrite(id);
        if (conversationActiveTurn(db, id) !== expectedTurnId)
          throw httpError(409, "The active turn changed. Refresh before interrupting.");
        const { provider, binding } = bound(id);
        if (!provider.capabilities().interrupt)
          throw httpError(409, "Native interruption is unavailable for this provider.");
        const cancelledSubmissions: ConversationSubmission[] = [];
        await options.beforeInterrupt?.(id);
        for (const queued of (options.preserveQueuedOnInterrupt?.(id)
          ? []
          : listPendingConversationSubmissions(db, id)
        ).filter((entry) => entry.state === "queued"))
          cancelledSubmissions.push(
            await save({ ...queued, state: "cancelled", updatedAt: new Date().toISOString() }),
          );
        if (conversationActiveTurn(db, id) !== expectedTurnId)
          throw httpError(
            409,
            "The turn completed before interruption; queued messages were cancelled.",
          );
        await provider.interruptTurn(binding, expectedTurnId);
        // Completion remains provider-owned; a new prompt cannot drain before its native finish event.
        return { ok: true as const, cancelledSubmissions };
      });
    },
    async rewind(id: string, turns: number, expectedTurnId?: string) {
      checkWrite(id);
      if (!Number.isSafeInteger(turns) || turns < 1 || turns > 1000)
        throw httpError(400, "Choose a valid number of turns to rewind.");
      return serial(id, async () => {
        checkWrite(id);
        await reconcileOperations(id);
        const { provider, binding } = bound(id);
        if (
          !provider.rewind ||
          !provider.readNativeTurnIds ||
          !(await catalog(id)).capabilities?.rewind
        )
          throw httpError(409, "Conversation rewind is unavailable for this provider.");
        const key = expectedTurnId ? `rewind:${expectedTurnId}:${turns}` : undefined;
        const existing = key
          ? conversationOperations(db, id).find((operation) => operation.id === key)
          : undefined;
        if (existing?.state === "confirmed") return { ok: true };
        if (operationPending(id))
          throw httpError(
            409,
            "The previous rewind has uncertain delivery. Reconnect to reconcile native history before retrying.",
          );
        if (
          conversationActiveTurn(db, id) ||
          conversationHasActiveChildWork(db, id) ||
          inFlight.has(id) ||
          awaitingTurn.has(id) ||
          interactionsPending(id) ||
          listPendingConversationSubmissions(db, id).length > 0
        )
          throw httpError(409, "Resolve active work and pending messages before rewinding.");
        const current = db
          .prepare(
            "SELECT event_json FROM conversation_items i WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_started' AND json_extract(event_json, '$.parentThreadId') IS NULL AND NOT EXISTS (SELECT 1 FROM conversation_hidden_turns h WHERE h.session_id = i.session_id AND h.thread_id = COALESCE(json_extract(i.event_json, '$.threadId'), '') AND h.turn_id = json_extract(i.event_json, '$.turnId')) ORDER BY first_sequence DESC LIMIT 1",
          )
          .get(id) as { event_json: string } | undefined;
        const last = current ? (JSON.parse(current.event_json) as RuntimeEvent) : undefined;
        if (expectedTurnId && last?.turnId !== expectedTurnId)
          throw httpError(409, "Conversation changed since the rewind was selected.");
        const beforeTurnIds = await provider.readNativeTurnIds(binding);
        if (expectedTurnId && beforeTurnIds.at(-1) !== expectedTurnId)
          throw httpError(409, "Native conversation changed since the rewind was selected.");
        if (turns > beforeTurnIds.length)
          throw httpError(409, "Native history contains fewer turns than requested.");
        const timestamp = new Date().toISOString();
        const operation: ConversationOperation = {
          id: key ?? `rewind:${beforeTurnIds.at(-1)}:${turns}`,
          sessionId: id,
          kind: "rewind",
          threadId: last?.threadId ?? binding.adapterSessionId ?? "",
          beforeTurnIds,
          retainedTurnIds: beforeTurnIds.slice(0, -turns),
          state: "dispatching",
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        await client.call("save_conversation_operation", operation);
        try {
          const result = await provider.rewind(binding, turns);
          await client.call("confirm_conversation_rewind", {
            ...operation,
            retainedTurnIds: result.retainedTurnIds,
          });
        } catch (error) {
          await client.call("save_conversation_operation", {
            ...operation,
            state: "delivery_unknown",
            error: error instanceof Error ? error.message : String(error),
            updatedAt: new Date().toISOString(),
          });
          throw httpError(
            409,
            "Rewind delivery is uncertain. Reconnect to reconcile native history before retrying.",
          );
        }
        return { ok: true };
      });
    },
    async feedback(
      id: string,
      input: { classification: string; reason?: string; includeLogs?: boolean },
    ) {
      checkWrite(id);
      const parsed = z
        .object({
          classification: z.string().min(1).max(100),
          reason: z.string().max(20000).optional(),
          includeLogs: z.boolean().optional(),
        })
        .strict()
        .safeParse(input);
      if (!parsed.success) throw httpError(400, "Invalid feedback.");
      const { provider, binding } = bound(id);
      if (!provider.feedback || !(await catalog(id)).capabilities?.feedback)
        throw httpError(409, "Feedback is unavailable for this provider.");
      await provider.feedback(binding, parsed.data);
      return { ok: true };
    },
    async limits(id: string) {
      const value = await catalog(id, true);
      const metadata = value.metadata;
      const reason =
        typeof metadata?.catalogUnavailable === "string"
          ? metadata.catalogUnavailable
          : typeof metadata?.accountUsageUnavailable === "string"
            ? metadata.accountUsageUnavailable
            : metadata?.rateLimits == null && metadata?.account == null
              ? "This provider does not report account usage."
              : undefined;
      return {
        limits: reason ? null : (metadata?.rateLimits ?? null),
        account: reason ? null : (metadata?.account ?? null),
        unavailable: !!reason,
        ...(reason ? { reason } : {}),
        observedAt:
          !reason && typeof metadata?.catalogObservedAt === "string"
            ? metadata.catalogObservedAt
            : null,
        providerInstanceId: options.providers().getBinding(id)?.providerInstanceId,
      };
    },
    async compact(id: string) {
      checkWrite(id);
      return serial(id, async () => {
        checkWrite(id);
        const { provider, binding } = bound(id);
        if (!provider.compact || !(await catalog(id)).capabilities?.compaction)
          throw httpError(409, "Compaction is unavailable for this provider.");
        if (
          conversationActiveTurn(db, id) ||
          conversationHasActiveChildWork(db, id) ||
          inFlight.has(id) ||
          awaitingTurn.has(id) ||
          operationPending(id) ||
          interactionsPending(id) ||
          listPendingConversationSubmissions(db, id).length > 0
        )
          throw httpError(409, "Resolve active work and pending messages before compacting.");
        await provider.compact(binding);
        return { ok: true };
      });
    },
    async dismissQuestion(id: string, requestId: string) {
      checkWrite(id);
      return serial(id, async () => {
        checkWrite(id);
        const question = questionFor(id, requestId);
        if (question?.type !== "user_input_request" || question.responseMode !== "message")
          throw httpError(409, "Only a pending asynchronous question can be dismissed.");
        const { provider, binding } = bound(id);
        if (!provider.dismissUserInput) throw httpError(409, "Question dismissal is unavailable.");
        await provider.dismissUserInput(binding, requestId);
        return { ok: true };
      });
    },
    answerReceipt(id: string, requestId: string) {
      const record = session(id);
      const response = conversationAnswer(db, id, requestId, {
        providerInstanceId: options.providers().getBinding(id)?.providerInstanceId,
        runtimeGenerationId: record.runtimeSummary?.runtimeGenerationId,
      });
      if (!response) throw httpError(404, "Answer receipt unavailable.");
      return { response };
    },
    async answers(
      id: string,
      requestId: string,
      answers: Record<string, string[]>,
      attachments?: Record<string, string[]>,
    ) {
      checkWrite(id);
      return serial(id, async () => {
        checkWrite(id);
        const question = questionFor(id, requestId);
        if (question?.type !== "user_input_request")
          throw httpError(409, "Question is no longer pending.");
        const { provider, binding } = bound(id);
        if (!provider.respondToStructuredUserInput)
          throw httpError(409, "Structured answers are unavailable for this provider.");
        const parsed = z
          .record(z.string().max(200), z.array(z.string().max(120_000)).max(30))
          .safeParse(answers);
        if (!parsed.success) throw httpError(400, "Invalid answers.");
        const safeAnswers = structuredClone(parsed.data);
        const safeAttachments: Record<
          string,
          NonNullable<RuntimeUserInputResponse["questions"][number]["attachments"]>
        > = {};
        if (attachments && Object.keys(attachments).length) {
          if (!(await catalog(id)).capabilities?.questionAttachments)
            throw httpError(409, "Answer attachments are unavailable for this provider.");
          const refs = z
            .record(
              z.string().max(200),
              z.array(z.string().uuid()).max(COMPOSER_LIMITS.attachments),
            )
            .safeParse(attachments);
          if (!refs.success || Object.values(refs.data).flat().length > COMPOSER_LIMITS.attachments)
            throw httpError(400, "Invalid answer attachments.");
          for (const [questionId, ids] of Object.entries(refs.data)) {
            const files = ids.map((attachmentId) => {
              const attachment = getConversationAttachment(db, id, attachmentId);
              if (!attachment?.path)
                throw httpError(400, "Answer attachment is unavailable in this session.");
              (safeAttachments[questionId] ??= []).push({
                id: attachmentId,
                type: attachment.type,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                url: `/api/sessions/${encodeURIComponent(id)}/conversation/attachments/${encodeURIComponent(attachmentId)}`,
              });
              return `Attached file: ${attachment.name ?? attachmentId}\n${attachment.path}`;
            });
            parsed.data[questionId] = [...(parsed.data[questionId] ?? []), ...files];
          }
        }
        const definitions: RuntimeUserInputQuestion[] = question.questions?.length
          ? question.questions
          : Object.keys(safeAnswers).map((questionId) => ({
              id: questionId,
              header: "Answer",
              question: question.prompt,
            }));
        const knownIds = new Set(definitions.map((item) => item.id));
        if (
          [...Object.keys(safeAnswers), ...Object.keys(safeAttachments)].some(
            (questionId) => !knownIds.has(questionId),
          )
        )
          throw httpError(400, "Answer refers to an unknown question.");
        let response: RuntimeUserInputResponse = {
          prompt: question.prompt,
          answeredAt: new Date().toISOString(),
          questions: definitions.map((item) => ({
            id: item.id,
            header: item.header,
            question: item.question,
            answers: item.isSecret ? [] : (safeAnswers[item.id] ?? []),
            ...(item.isSecret ? { isSecret: true } : {}),
            ...(!item.isSecret && safeAttachments[item.id]?.length
              ? { attachments: safeAttachments[item.id] }
              : {}),
          })),
        };
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify({
              answers: Object.entries(safeAnswers).sort(([a], [b]) => a.localeCompare(b)),
              attachments: Object.entries(attachments ?? {}).sort(([a], [b]) => a.localeCompare(b)),
            }),
          )
          .digest("hex");
        try {
          response = await client.call("save_conversation_answer", {
            sessionId: id,
            requestId,
            response,
            fingerprint,
            identity: {
              providerInstanceId: question.providerInstanceId,
              runtimeGenerationId: question.runtimeGenerationId,
              threadId: question.threadId,
              turnId: question.turnId,
              itemId: question.itemId,
              parentThreadId: question.parentThreadId,
              parentTurnId: question.parentTurnId,
            },
          });
        } catch (reason) {
          throw httpError(409, reason instanceof Error ? reason.message : String(reason));
        }
        await provider.respondToStructuredUserInput(binding, requestId, parsed.data);
        await options.emit({
          type: "user_input_resolved",
          sessionId: id,
          providerInstanceId: question.providerInstanceId,
          providerKind: question.providerKind,
          runtimeGenerationId: question.runtimeGenerationId,
          timestamp: response.answeredAt,
          threadId: question.threadId,
          turnId: question.turnId,
          itemId: question.itemId,
          parentThreadId: question.parentThreadId,
          parentTurnId: question.parentTurnId,
          requestId,
          response,
          eventId: `canvas-answer:${createHash("sha256")
            .update(
              JSON.stringify([
                id,
                question.runtimeGenerationId,
                question.threadId,
                question.parentThreadId,
                requestId,
              ]),
            )
            .digest("hex")}`,
        });
        return { ok: true };
      });
    },
    async paths(id: string, query: string) {
      return findPaths(session(id).contextId, query);
    },
    async workspacePaths(contextId: string, query: string) {
      return findPaths(contextId, query);
    },
    async workspaceContextPreview(contextId: string, path: string) {
      const context = options.getContext(contextId);
      if (!context) throw httpError(404, "Session workspace is unavailable.");
      return workspaceContextPreview(context.path, path);
    },
    async contextPreview(id: string, kind: string, path: string) {
      const context = options.getContext(session(id).contextId);
      if (!context) throw httpError(404, "Session workspace is unavailable.");
      if (kind === "file") return workspaceContextPreview(context.path, path);
      if (kind !== "skill") throw httpError(400, "Choose a file or skill to preview.");
      const skill = (await catalog(id)).skills.find(
        (item) => item.path === path && item.enabled !== false,
      );
      if (!skill)
        throw httpError(404, "This skill is no longer available from the selected provider.");
      return catalogSkillPreview(skill.path, context.path);
    },
    async pullRequests(id: string, query: string) {
      return { contexts: (await options.searchPullRequests?.(session(id), query)) ?? [] };
    },
    async upload(id: string, name: string, mimeType: string, bytes: Buffer) {
      checkWrite(id);
      return uploadToScope(
        id,
        name,
        mimeType,
        bytes,
        `/api/sessions/${encodeURIComponent(id)}/conversation/attachments`,
      );
    },
    async uploadDraft(draftId: string, name: string, mimeType: string, bytes: Buffer) {
      options.assertWritable("Conversation attachment");
      if (!z.string().uuid().safeParse(draftId).success)
        throw httpError(400, "A valid draft identifier is required.");
      return uploadToScope(
        `draft:${draftId}`,
        name,
        mimeType,
        bytes,
        `/api/conversation/drafts/${draftId}/attachments`,
      );
    },
    async draftAttachment(draftId: string, attachmentId: string) {
      const attachment = getConversationAttachment(db, `draft:${draftId}`, attachmentId);
      if (!attachment?.path) throw httpError(404, "Draft attachment unavailable.");
      return { attachment, bytes: await readFile(attachment.path) };
    },
    async copyAttachmentToSession(id: string, sourceScope: string, attachmentId: string) {
      checkWrite(id);
      return copyAttachmentToScope(
        id,
        `/api/sessions/${encodeURIComponent(id)}/conversation/attachments`,
        sourceScope,
        attachmentId,
      );
    },
    async copyAttachmentToDraft(draftId: string, sourceScope: string, attachmentId: string) {
      options.assertWritable("Conversation attachments");
      if (!z.string().uuid().safeParse(draftId).success)
        throw httpError(400, "Invalid attachment copy scope.");
      return copyAttachmentToScope(
        `draft:${draftId}`,
        `/api/conversation/drafts/${draftId}/attachments`,
        sourceScope,
        attachmentId,
      );
    },
    async prepareInitial(
      record: SessionRecord,
      request: import("@agent-canvas/shared").StartSessionRequest,
    ) {
      if (!request.initialInput) return;
      checkWrite(record.id);
      const input = inputFrom(request.initialInput);
      const ids = (input.attachments ?? []).map((attachment) => attachment.id!);
      if (ids.length) {
        if (!request.initialDraftId || !z.string().uuid().safeParse(request.initialDraftId).success)
          throw httpError(400, "Uploaded initial attachments require their draft identifier.");
        await client.call("claim_conversation_attachments", {
          draftScope: `draft:${request.initialDraftId}`,
          sessionId: record.id,
          ids,
        });
      }
      const resolved = await resolvedInput(record.id, {
        ...input,
        text: request.prompt || input.text,
      });
      const timestamp = new Date().toISOString();
      const submission = await save({
        id: `initial:${record.id}`,
        sessionId: record.id,
        input: safeInput(input, resolved),
        state: "dispatching",
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await options.beforeTurn?.(record, submission);
      awaitingTurn.add(record.id);
      request.initialInput = { ...resolved, submissionId: submission.id };
    },
    async attachment(id: string, attachmentId: string) {
      session(id);
      const attachment = getConversationAttachment(db, id, attachmentId);
      if (!attachment?.path) throw httpError(404, "Attachment unavailable.");
      return { attachment, bytes: await readFile(attachment.path) };
    },
    async observe(event: RuntimeEvent) {
      if (!event.parentThreadId && event.type === "turn_finished" && event.turnId)
        clearRecoveredTurn(event.sessionId, event.turnId, false);
      if (
        !event.parentThreadId &&
        event.type === "session_status" &&
        ["stopped", "failed"].includes(event.status)
      ) {
        const recovering = recoveredTurns.get(event.sessionId);
        if (recovering && !conversationActiveTurn(db, event.sessionId))
          clearRecoveredTurn(event.sessionId, recovering.turnId, false);
      }
      if (!event.parentThreadId && event.type === "session_status" && event.status === "running")
        void reconcileRecoveredTurn(event.sessionId);
      if (
        !event.parentThreadId &&
        (event.type === "turn_started" ||
          (event.type === "message_chunk" &&
            event.role === "user" &&
            event.submissionId &&
            event.turnId))
      ) {
        const found = event.submissionId
          ? getConversationSubmission(db, event.sessionId, event.submissionId)
          : findUnboundConversationSubmission(
              db,
              event.sessionId,
              awaitingTurn.has(event.sessionId),
            );
        const candidate =
          found &&
          !found.providerTurnId &&
          ["dispatching", "sent", "delivery_unknown"].includes(found.state)
            ? found
            : undefined;
        if (candidate) {
          const accepted = await save({
            ...candidate,
            state: "sent",
            providerTurnId: event.turnId,
            updatedAt: new Date().toISOString(),
          });
          const alreadyFinished = db
            .prepare(
              "SELECT 1 FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_finished' AND json_extract(event_json, '$.turnId') = ? AND COALESCE(json_extract(event_json, '$.threadId'), '') = ? LIMIT 1",
            )
            .get(event.sessionId, event.turnId ?? "", event.threadId ?? "");
          if (alreadyFinished) {
            awaitingTurn.delete(event.sessionId);
            await options.afterTurn?.(session(event.sessionId), accepted);
            if (inFlight.has(event.sessionId)) drainRequested.add(event.sessionId);
            else void dispatch(event.sessionId);
          }
        }
      }
      if (event.type === "turn_finished" && !event.parentThreadId && event.turnId) {
        const completed = getConversationSubmissionByTurn(db, event.sessionId, event.turnId);
        if (completed) await options.afterTurn?.(session(event.sessionId), completed);
      }
      if (event.type === "provider_catalog" && !event.parentThreadId)
        catalogs.set(event.sessionId, {
          value: event.catalog,
          expires: Date.now() + 15_000,
          instanceId: event.providerInstanceId,
        });
      if (
        (event.type === "turn_started" || event.type === "turn_finished") &&
        !event.parentThreadId &&
        event.turnId
      )
        awaitingTurn.delete(event.sessionId);
      if (
        (event.type === "turn_finished" && event.turnId && !event.parentThreadId) ||
        (event.type === "session_status" && !event.parentThreadId && event.status === "finished") ||
        event.type === "user_input_resolved" ||
        event.type === "approval_resolved"
      ) {
        if (inFlight.has(event.sessionId)) drainRequested.add(event.sessionId);
        else void dispatch(event.sessionId);
      }
      if (
        event.type === "session_status" &&
        !event.parentThreadId &&
        ["stopped", "failed"].includes(event.status)
      ) {
        awaitingTurn.delete(event.sessionId);
        drainRequested.delete(event.sessionId);
        for (const queued of (options.preserveQueuedOnInterrupt?.(event.sessionId)
          ? []
          : listPendingConversationSubmissions(db, event.sessionId)
        ).filter((s) => s.state === "queued"))
          await save({ ...queued, state: "cancelled", updatedAt: new Date().toISOString() });
      }
    },
    adoptRelocatedSession(id: string) {
      catalogs.delete(id);
      awaitingTurn.delete(id);
      drainRequested.delete(id);
      recoveredTurns.delete(id);
      const turnId = conversationActiveTurn(db, id);
      if (turnId)
        recoveredTurns.set(id, {
          turnId,
          state: "checking",
          message: "Checking the provider native turn after relocation.",
        });
    },
    async recover() {
      const active = db
        .prepare(
          "SELECT session_id, active_turn_id FROM conversation_state WHERE active_turn_id IS NOT NULL",
        )
        .all() as { session_id: string; active_turn_id: string }[];
      for (const row of active)
        recoveredTurns.set(row.session_id, {
          turnId: row.active_turn_id,
          state: "checking",
          message: "Checking the provider's native turn state after reconnecting.",
        });
      const operations = db
        .prepare(
          "SELECT record_json FROM conversation_operations WHERE json_extract(record_json, '$.state') = 'dispatching'",
        )
        .all() as { record_json: string }[];
      for (const row of operations) {
        const operation = JSON.parse(row.record_json) as ConversationOperation;
        await client.call("save_conversation_operation", {
          ...operation,
          state: "delivery_unknown",
          error: "Daemon restarted during rewind; native history must be reconciled.",
          updatedAt: new Date().toISOString(),
        });
      }
      const rows = db
        .prepare(
          "SELECT record_json FROM conversation_submissions WHERE json_extract(record_json, '$.state') = 'dispatching'",
        )
        .all() as { record_json: string }[];
      for (const row of rows) {
        const submission = JSON.parse(row.record_json) as ConversationSubmission;
        await save({
          ...submission,
          state: "delivery_unknown",
          error:
            "The daemon restarted before provider acceptance was confirmed. Inspect the conversation before retrying.",
          updatedAt: new Date().toISOString(),
        });
      }
    },
  };
}

export type ConversationService = ReturnType<typeof createConversationService>;
