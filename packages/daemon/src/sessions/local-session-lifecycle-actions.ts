import { randomUUID } from "node:crypto";
import type {
  CanvasNodeRecord,
  FilesystemContextRecord,
  ForkSessionRequest,
  ForkSessionResponse,
  HostRecord,
  NormalizedEventType,
  RuntimeAdapter,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import {
  createSessionCanvasForkLink,
  createSessionCanvasNode,
  findSessionCanvasNode,
} from "../canvas/session-nodes";
import { httpError } from "../http";
import { createLocalSessionStartAction } from "./local-session-start-action";
import type {
  RuntimeAdapterDispatch,
  SessionLifecycleDatabase,
} from "./local-session-lifecycle-types";
import type { ProviderService } from "./provider-runtime/provider-service";
export type {
  RuntimeAdapterDispatch,
  SessionLifecycleDatabase,
  SessionStartRuntimeOptions,
} from "./local-session-lifecycle-types";

export function createLocalSessionLifecycleActions({
  db,
  localHostId,
  defaultCanvasId,
  now,
  runtimeAdapters,
  providerService,
  assertLocalWritable,
  assertRuntimeAllowed,
  upsertHost,
  listContexts,
  getSession,
  insertSession,
  listCanvasNodes,
  emitCanvasDelta,
  recordEvent,
  updateSessionAdapterParentSessionId,
  createWorktreeContext,
  resolveLocalSessionContext,
  cleanupCreatedContext,
  resolveLibraryOverlay,
  prepareLibraryOverlay,
  beforeProviderStart,
  prepareForkLibraryOverlay,
}: {
  db: SessionLifecycleDatabase;
  localHostId: string;
  defaultCanvasId: string;
  now: () => string;
  runtimeAdapters: () => RuntimeAdapterDispatch;
  providerService: () => ProviderService;
  assertLocalWritable: (action: string) => void;
  assertRuntimeAllowed: (host: HostRecord, adapter: RuntimeAdapter) => void;
  upsertHost: () => HostRecord;
  listContexts: () => FilesystemContextRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  insertSession: (session: SessionRecord) => void;
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
  recordEvent: (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    options?: { level?: "info" | "warning" | "error"; body?: string; raw?: unknown },
  ) => unknown;
  updateSessionAdapterParentSessionId: (sessionId: string, adapterParentSessionId: string) => void;
  createWorktreeContext: (
    baseContext: FilesystemContextRecord,
    request: StartSessionRequest,
    sessionId: string,
    title: string,
    signal?: AbortSignal,
  ) => Promise<FilesystemContextRecord>;
  resolveLocalSessionContext: (request: StartSessionRequest) => Promise<FilesystemContextRecord>;
  cleanupCreatedContext?: (context: FilesystemContextRecord) => Promise<void>;
  resolveLibraryOverlay?: NonNullable<
    Parameters<typeof createLocalSessionStartAction>[0]["resolveLibraryOverlay"]
  >;
  prepareLibraryOverlay?: NonNullable<
    Parameters<typeof createLocalSessionStartAction>[0]["prepareLibraryOverlay"]
  >;
  beforeProviderStart?: NonNullable<
    Parameters<typeof createLocalSessionStartAction>[0]["beforeProviderStart"]
  >;
  prepareForkLibraryOverlay?: (
    child: SessionRecord,
    parent: SessionRecord,
  ) => void | (() => void) | Promise<void | (() => void)>;
}) {
  const createLocalSession = createLocalSessionStartAction({
    db,
    localHostId,
    defaultCanvasId,
    now,
    runtimeAdapters,
    providerService,
    assertLocalWritable,
    assertRuntimeAllowed,
    upsertHost,
    insertSession,
    listCanvasNodes,
    emitCanvasDelta,
    createWorktreeContext,
    resolveLocalSessionContext,
    cleanupCreatedContext,
    resolveLibraryOverlay,
    prepareLibraryOverlay,
    beforeProviderStart,
  });

  const localContextForSession = (session: SessionRecord) => {
    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    if (!context) throw httpError(400, `Session context is not available: ${session.contextId}`);
    return context;
  };

  const forkTitle = (parent: SessionRecord, request: ForkSessionRequest) => {
    const explicit = request.title?.trim();
    if (explicit) return explicit;
    return `${parent.title || "Untitled session"} fork`;
  };

  const forkPrompt = (parent: SessionRecord, request: ForkSessionRequest) =>
    request.prompt?.trim() || parent.prompt;

  /**
   * The child's launch options: the parent's, deep-copied, with an optional
   * Library overlay override.
   *
   * Overriding here is what makes "add an MCP server to work already running"
   * possible without touching the running session — the parent keeps its
   * process and its servers, and the child resumes the same conversation
   * (`--fork-session`) with the amended set attached.
   */
  const forkLaunchOptions = (parent: SessionRecord, request: ForkSessionRequest) => {
    const inherited = parent.launchOptions
      ? (structuredClone(parent.launchOptions) as NonNullable<SessionRecord["launchOptions"]>)
      : undefined;
    if (!request.libraryOverlay) return inherited;
    const overlay = resolveLibraryOverlay
      ? resolveLibraryOverlay(request.libraryOverlay)
      : request.libraryOverlay;
    return { ...inherited, ...(overlay ? { libraryOverlay: overlay } : {}) };
  };

  const createLocalSessionFork = async (
    parentSessionId: string,
    request: ForkSessionRequest,
  ): Promise<ForkSessionResponse> => {
    assertLocalWritable("Session fork");
    const parent = getSession(parentSessionId);
    if (!parent) throw httpError(404, `Unknown session: ${parentSessionId}`);
    const handler = runtimeAdapters().handler(parent.runtimeAdapter);
    if (!handler.fork)
      throw httpError(400, `Runtime adapter cannot fork: ${parent.runtimeAdapter}`);
    assertRuntimeAllowed(upsertHost(), parent.runtimeAdapter);

    const adapterParentSessionId = runtimeAdapters().resolveAdapterSessionId(parent);
    if (!adapterParentSessionId) {
      throw httpError(
        409,
        "This session cannot be forked until its adapter-native session id is known.",
      );
    }

    const baseContext = localContextForSession(parent);
    const createdAt = now();
    const sessionId = randomUUID();
    const title = forkTitle(parent, request);
    const prompt = forkPrompt(parent, request);
    const sessionContext = request.worktree?.create
      ? await createWorktreeContext(
          baseContext,
          {
            contextId: baseContext.id,
            runtimeAdapter: parent.runtimeAdapter,
            title,
            prompt,
            worktree: request.worktree,
          },
          sessionId,
          title,
        )
      : baseContext;
    const child: SessionRecord = {
      id: sessionId,
      hostId: localHostId,
      contextId: sessionContext.id,
      runtimeAdapter: parent.runtimeAdapter,
      status: "created",
      title,
      prompt,
      // A COPY, never the parent's own object. `prepareForkLibraryOverlay`
      // writes through `child.launchOptions.libraryOverlay ??= { items: [] }`,
      // so sharing the reference let a fork quietly stamp an empty overlay onto
      // the still-running parent. The copy is also what makes the per-fork
      // overlay override below safe.
      launchOptions: forkLaunchOptions(parent, request),
      parentSessionId: parent.id,
      adapterParentSessionId,
      forkedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    };

    const rollbackOverlay = await prepareForkLibraryOverlay?.(child, parent);
    try {
      insertSession(child);
      const parentNode = findSessionCanvasNode(listCanvasNodes(), parent.id);
      const node = createSessionCanvasNode({
        db,
        defaultCanvasId,
        session: child,
        sourceCanvas: parentNode
          ? {
              canvasId: parentNode.canvasId,
              sourceNodeId: parentNode.id,
              composedNodeIds: [parentNode.id],
            }
          : undefined,
        listCanvasNodes,
        emitCanvasDelta,
      });
      createSessionCanvasForkLink({
        db,
        parentSessionId: parent.id,
        childNode: node,
        listCanvasNodes,
        emitCanvasDelta,
      });
      recordEvent(child.id, "session_forked", `Forked from ${parent.title || parent.id}.`, {
        body: `Parent session: ${parent.id}\nAdapter parent session: ${adapterParentSessionId}`,
      });
      updateSessionAdapterParentSessionId(child.id, adapterParentSessionId);
      await beforeProviderStart?.({
        session: child,
        request: {
          ...request,
          runtimeAdapter: child.runtimeAdapter,
          contextId: child.contextId,
          prompt: child.prompt,
        },
      });
      // Route the fork through the single provider path. The pre-checks above
      // (handler.fork existence + adapter-native session id) already validated
      // the fork is possible for this adapter.
      providerService().fork(parent, child, sessionContext, request);

      return {
        parentSession: getSession(parent.id) ?? parent,
        session: getSession(child.id) ?? { ...child, status: "starting" },
        node,
      };
    } catch (error) {
      rollbackOverlay?.();
      throw error;
    }
  };

  return {
    createLocalSession,
    createLocalSessionFork,
  };
}
