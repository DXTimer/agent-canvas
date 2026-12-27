import type { NativeTurnReconciliation } from "@agent-canvas/shared";
import { ProtocolDiagnostics } from "../protocol-diagnostics";
import type { SessionLibraryOverlayRuntime } from "../../session-library-overlay";
import { openCodeLibraryEnvironment } from "../generic-library-overlay";
import {
  createOpencodeClient,
  type OpencodeClient,
  type Event,
  type Part,
  type QuestionRequest,
} from "@opencode-ai/sdk/v2";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { commandPath } from "../../../system/commands";
import { projectRuntimeEnvironment } from "../../agent-runtime-environment";
import type {
  FilesystemContextRecord,
  ApprovalAdapterResult,
  ApprovalOccurrence,
  BareRuntimeEvent,
  ProviderCatalog,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  ResumeSessionInput,
  RuntimeEvent,
  SessionRecord,
  SessionStatus,
  StartSessionInput,
  StructuredTurnInput,
} from "@agent-canvas/shared";
import { capabilitiesForTransport, sessionRuntimeMode } from "@agent-canvas/shared";

export type OpenCodeProviderDeps = {
  instance: ProviderInstanceRecord;
  lookupSession: (sessionId: string) => SessionRecord | undefined;
  libraryOverlayFor?: (session: SessionRecord) => SessionLibraryOverlayRuntime | undefined;

  updateAdapterSessionId?: (sessionId: string, id: string) => void;
  now?: () => string;
};

type Connection = {
  diagnostics: ProtocolDiagnostics;
  ready: Promise<void>;
  client?: OpencodeClient;
  nativeId?: string;
  turnId?: string;
  model?: string;
  agent?: string;
  variant?: string;
  close: () => void | Promise<void>;
  abort: AbortController;
  events: RuntimeEvent[];
  roles: Map<string, "assistant" | "user">;
  parents: Map<string, string>;
  messageTurns: Map<string, string>;
  parts: Map<string, Part>;
  requests: Map<string, { approvalId: string; responding?: boolean }>;
  questions: Map<string, QuestionRequest>;
  bindingId: string;
};

/** Native OpenCode SDK transport. Each Canvas session owns its connection and event pump. */
export class OpenCodeProvider implements ProviderRuntime {
  readonly instance: ProviderInstanceRecord;
  private readonly connections = new Map<string, Connection>();
  private readonly subscribers = new Set<(event: RuntimeEvent) => void>();
  constructor(private readonly deps: OpenCodeProviderDeps) {
    this.instance = deps.instance;
  }
  async discoverWorkspaceCatalog(context: FilesystemContextRecord): Promise<ProviderCatalog> {
    const controller = new AbortController();
    let close: () => void | Promise<void> = () => undefined;
    try {
      let baseUrl =
        typeof this.instance.config.baseUrl === "string" ? this.instance.config.baseUrl : undefined;
      if (!baseUrl) {
        const server = await startOwnedOpenCodeServer(
          this.instance,
          context.path,
          controller.signal,
        );
        baseUrl = server.url;
        close = server.close;
      }
      return await readOpenCodeCatalog(
        createOpencodeClient({ baseUrl, directory: context.path, throwOnError: true }),
        typeof this.instance.config.model === "string" ? this.instance.config.model : undefined,
      );
    } finally {
      controller.abort();
      await close();
    }
  }

  capabilities() {
    return capabilitiesForTransport("opencode-sdk");
  }

  startSession(input: StartSessionInput): ProviderSessionBinding {
    if (this.connections.has(input.session.id))
      throw new Error(
        "Session already has an owned native connection; submit a turn through the conversation queue.",
      );
    const connection: Connection = {
      diagnostics: new ProtocolDiagnostics(),
      ready: Promise.resolve(),
      close: () => undefined,
      abort: new AbortController(),
      events: [],
      roles: new Map(),
      parents: new Map(),
      messageTurns: new Map(),
      parts: new Map(),
      requests: new Map(),
      questions: new Map(),
      bindingId: crypto.randomUUID(),
    };
    this.connections.set(input.session.id, connection);
    connection.ready = this.start(input, connection);
    void connection.ready.catch((error) => {
      if (connection.abort.signal.aborted) return;
      this.emit(input.session.id, { type: "error", message: errorMessage(error), fatal: true });
      this.status(input.session.id, "failed");
      void this.stopSession({ sessionId: input.session.id } as ProviderSessionBinding);
    });
    return {
      sessionId: input.session.id,
      providerInstanceId: this.instance.id,
      status: "starting",
      runtimePayload: { transport: "opencode-sdk" },
    };
  }

  private async start(input: StartSessionInput, connection: Connection): Promise<void> {
    const sessionId = input.session.id;
    this.status(sessionId, "starting");
    const libraryOverlay = this.deps.libraryOverlayFor?.(input.session);
    const configured = this.instance.config.baseUrl;
    let baseUrl: string;
    if (typeof configured === "string" && configured) {
      if (libraryOverlay)
        throw new Error(
          "Session Library credentials require an owned OpenCode server; remove the shared baseUrl from this provider instance.",
        );
      const url = new URL(configured);
      if (!["http:", "https:"].includes(url.protocol))
        throw new Error("OpenCode baseUrl must use HTTP or HTTPS.");
      baseUrl = url.href;
    } else {
      const server = await startOwnedOpenCodeServer(
        this.instance,
        input.context.path,
        connection.abort.signal,
        libraryOverlay,
      );
      baseUrl = server.url;
      connection.close = server.close;
    }
    if (connection.abort.signal.aborted) {
      await connection.close();
      return;
    }
    const client = createOpencodeClient({
      baseUrl,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        return connection.diagnostics.operation(
          `HTTP ${request.method} ${new URL(request.url).pathname.replace(/\/(?:ses_|msg_|prt_|que_|per_)[^/]+/g, "/:id")}`,
          () => fetch(request),
        );
      }) as typeof fetch,
      directory: input.context.path,
      throwOnError: true,
    });
    await verifyOpenCodeVersion(client);
    connection.client = client;
    const native = input.session.adapterSessionId
      ? await client.session.get({ sessionID: input.session.adapterSessionId })
      : await client.session.create({
          title: input.session.title,
          permission: [
            {
              permission: "*",
              pattern: "*",
              action:
                sessionRuntimeMode(input.request.launchOptions) === "full-access" ? "allow" : "ask",
            },
          ],
        });
    if (!native.data?.id) throw new Error("OpenCode did not return a native session id.");
    connection.nativeId = native.data.id;
    connection.model =
      typeof this.instance.config.model === "string" ? this.instance.config.model : undefined;
    this.deps.updateAdapterSessionId?.(sessionId, native.data.id);
    const stream = await client.event.subscribe(undefined, {
      signal: connection.abort.signal,
      onSseError: (error) => connection.diagnostics.failure(error),
    });
    void this.pump(sessionId, connection, stream.stream);
    this.status(sessionId, "running");
    if (input.request.initialInput)
      await this.dispatch(sessionId, connection, input.request.initialInput);
    else if (input.request.prompt?.trim())
      await this.dispatch(sessionId, connection, { text: input.request.prompt });
  }

  resumeSession(input: ResumeSessionInput): ProviderSessionBinding {
    const existing = this.connections.get(input.session.id);
    if (existing) {
      if (
        existing.nativeId &&
        input.session.adapterSessionId &&
        existing.nativeId !== input.session.adapterSessionId
      )
        throw new Error("Native resume identity differs from the owned connection.");
      return {
        sessionId: input.session.id,
        providerInstanceId: this.instance.id,
        status: input.session.status,
        adapterSessionId: existing.nativeId ?? input.session.adapterSessionId,
        resumeCursor: existing.nativeId ?? input.session.adapterSessionId,
        runtimePayload: { transport: "opencode-sdk" },
      };
    }
    if (!input.session.adapterSessionId)
      throw new Error("OpenCode resume requires a native session id.");
    return this.startSession({
      ...input,
      request: {
        runtimeAdapter: input.session.runtimeAdapter,
        prompt: "",
        launchOptions: input.session.launchOptions,
      },
    });
  }

  private async connection(
    binding: ProviderSessionBinding,
  ): Promise<Connection & { client: OpencodeClient; nativeId: string }> {
    const connection = this.connections.get(binding.sessionId);
    if (!connection) throw new Error("No live OpenCode connection.");
    await connection.ready;
    if (!connection.client || !connection.nativeId || connection.abort.signal.aborted)
      throw new Error("OpenCode connection is closed.");
    return connection as Connection & { client: OpencodeClient; nativeId: string };
  }

  sendTurn(binding: ProviderSessionBinding, text: string): void {
    void this.sendStructuredTurn(binding, { text }).catch((error) =>
      this.emit(binding.sessionId, { type: "error", message: errorMessage(error), fatal: false }),
    );
  }
  async sendStructuredTurn(
    binding: ProviderSessionBinding,
    input: StructuredTurnInput,
  ): Promise<void> {
    await this.dispatch(binding.sessionId, await this.connection(binding), input);
  }
  private async dispatch(
    sessionId: string,
    connection: Connection,
    input: StructuredTurnInput,
  ): Promise<void> {
    if (!connection.client || !connection.nativeId) throw new Error("OpenCode is not ready.");
    if (connection.turnId) throw new Error("An OpenCode turn is already active.");
    if (
      input.serviceTier ||
      input.skills?.length ||
      Object.keys(input.config ?? {}).some((key) => !["agent", "variant"].includes(key))
    )
      throw new Error(
        "OpenCode does not support these turn options; use native commands or model variants.",
      );
    const agent =
      input.config?.agent ??
      (input.mode === "plan" ? "plan" : input.mode === "default" ? "build" : connection.agent);
    const variant = input.reasoningEffort ?? input.config?.variant ?? connection.variant;
    if (
      (agent !== undefined && (typeof agent !== "string" || !agent.trim())) ||
      (variant !== undefined && (typeof variant !== "string" || !variant.trim()))
    )
      throw new Error("OpenCode agent and variant must be nonempty native option IDs.");
    if (input.config?.agent) {
      const agents = await connection.client.app.agents(undefined, {
        signal: AbortSignal.timeout(20_000),
      });
      if (
        !agents.data?.some(
          (entry) =>
            entry.name === agent && !entry.hidden && ["primary", "all"].includes(entry.mode),
        )
      )
        throw new Error("The selected OpenCode agent is not an available primary agent.");
    }
    const model = parseOpenCodeModel(input.model ?? connection.model);
    const messageID = `msg_${Date.now().toString(16)}${crypto.randomUUID().replaceAll("-", "")}`;
    connection.turnId = messageID;
    this.emit(sessionId, {
      type: "turn_started",
      turnId: messageID,
      submissionId: input.submissionId,
    });
    try {
      await connection.client.session.promptAsync(
        {
          sessionID: connection.nativeId,
          messageID,
          model,
          agent,
          variant,
          parts: [
            { type: "text", text: input.text },
            ...(input.attachments ?? []).map((attachment) => ({
              type: "file" as const,
              mime:
                attachment.mimeType ??
                (attachment.type === "resource" ? "text/plain" : "image/png"),
              filename: attachment.name,
              url:
                attachment.url ??
                attachment.uri ??
                (attachment.path
                  ? pathToFileURL(attachment.path).href
                  : (() => {
                      throw new Error("OpenCode attachment requires a URL or path.");
                    })()),
            })),
          ],
        },
        { signal: AbortSignal.timeout(30_000) },
      );
      connection.model = input.model ?? connection.model;
      connection.agent = agent;
      connection.variant = variant;
      this.emit(sessionId, {
        type: "message_chunk",
        role: "user",
        text: input.text,
        contentMode: "snapshot",
        turnId: messageID,
        itemId: `user:${messageID}`,
        streamId: `user:${messageID}:message`,
      });
    } catch (error) {
      // A failed admission frees the local gate; native abort remains available for ambiguous timeouts.
      connection.turnId = undefined;
      this.emit(sessionId, { type: "turn_finished", turnId: messageID, stopReason: "failed" });
      throw error;
    }
  }

  interruptTurn(binding: ProviderSessionBinding, expectedTurnId?: string): void {
    void this.connection(binding)
      .then((connection) => {
        if (expectedTurnId && expectedTurnId !== connection.turnId) return;
        return connection.client.session.abort({ sessionID: connection.nativeId });
      })
      .catch((error) =>
        this.emit(binding.sessionId, { type: "error", message: errorMessage(error), fatal: false }),
      );
  }
  async respondToApproval(
    binding: ProviderSessionBinding,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): Promise<ApprovalAdapterResult> {
    const connection = await this.connection(binding);
    const request = connection.requests.get(requestId);
    if (!request) return { status: "not_found" };
    if (
      request.responding ||
      (occurrence &&
        (occurrence.approvalId !== request.approvalId ||
          occurrence.bindingId !== connection.bindingId))
    )
      return { status: "stale" };
    if (
      choiceId &&
      !(
        (decision === "allow" && ["once", "always"].includes(choiceId)) ||
        (decision === "deny" && choiceId === "reject")
      )
    )
      throw new Error("OpenCode permission choice is not available.");
    request.responding = true;
    try {
      await connection.client.permission.reply({
        requestID: requestId,
        reply: decision === "allow" ? (choiceId === "always" ? "always" : "once") : "reject",
        message: note,
      });
    } catch (error) {
      request.responding = false;
      throw error;
    }
    connection.requests.delete(requestId);
    return { status: "accepted" };
  }
  respondToUserInput(binding: ProviderSessionBinding, requestId: string, text: string): void {
    void this.respondToStructuredUserInput(binding, requestId, { "0": [text] }).catch((error) =>
      this.emit(binding.sessionId, { type: "error", message: errorMessage(error), fatal: false }),
    );
  }
  async respondToStructuredUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    answers: Record<string, string[]>,
  ): Promise<void> {
    const connection = await this.connection(binding);
    const request = connection.questions.get(requestId);
    if (!request) throw new Error("OpenCode question is no longer pending.");
    const values = request.questions.map((_, index) => answers[String(index)]);
    if (values.some((value) => !Array.isArray(value)))
      throw new Error("Every OpenCode question requires an answer.");
    await connection.client.question.reply({
      requestID: request.id,
      answers: values as string[][],
    });
    connection.questions.delete(requestId);
    this.emit(binding.sessionId, { type: "user_input_resolved", requestId });
  }
  async discoverCatalog(binding: ProviderSessionBinding): Promise<ProviderCatalog> {
    const connection = await this.connection(binding);
    const catalog = await readOpenCodeCatalog(
      connection.client,
      connection.model,
      connection.agent,
      connection.variant,
    );
    catalog.metadata = {
      ...catalog.metadata,
      protocolDiagnostics: connection.diagnostics.snapshot(),
    };
    this.emit(binding.sessionId, { type: "provider_catalog", catalog });
    return catalog;
  }
  async compact(binding: ProviderSessionBinding): Promise<void> {
    const connection = await this.connection(binding);
    if (connection.turnId) throw new Error("Cannot compact an active OpenCode turn.");
    await connection.client.session.summarize({
      sessionID: connection.nativeId,
      ...parseOpenCodeModel(connection.model),
    });
  }
  async renameSession(binding: ProviderSessionBinding, title: string): Promise<void> {
    const connection = await this.connection(binding);
    await connection.client.session.update({ sessionID: connection.nativeId, title });
  }
  readThread(binding: ProviderSessionBinding): RuntimeEvent[] {
    return [...(this.connections.get(binding.sessionId)?.events ?? [])];
  }
  async fetchThreadHistory(binding: ProviderSessionBinding): Promise<RuntimeEvent[]> {
    const messages = await this.visibleMessages(binding);
    return messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        mapOpenCodePart(part, message.info.role).map((event) =>
          this.base(binding.sessionId, {
            ...event,
            turnId: message.info.role === "user" ? message.info.id : message.info.parentID,
          }),
        ),
      ),
    );
  }
  private async visibleMessages(binding: ProviderSessionBinding) {
    const connection = await this.connection(binding);
    const [history, session] = await Promise.all([
      connection.client.session.messages({ sessionID: connection.nativeId }),
      connection.client.session.get({ sessionID: connection.nativeId }),
    ]);
    const messages = history.data ?? [],
      boundary = session.data?.revert?.messageID;
    if (!boundary) return messages;
    const index = messages.findIndex((message) => message.info.id === boundary);
    if (index < 0)
      throw new Error("OpenCode reverted history boundary is absent from native messages.");
    return messages.slice(0, index);
  }
  async reconcileNativeTurn(
    binding: ProviderSessionBinding,
    turnId: string,
  ): Promise<NativeTurnReconciliation> {
    const connection = await this.connection(binding);
    const messages = await this.visibleMessages(binding);
    const user = messages.find(
      (message) => message.info.id === turnId && message.info.role === "user",
    );
    if (!user)
      return {
        state: "unknown",
        reason: "The exact user turn is absent from native OpenCode history.",
      };
    const owned = messages.filter(
      (message) =>
        message.info.id === turnId ||
        (message.info.role === "assistant" && message.info.parentID === turnId),
    );
    const last = [...owned].reverse().find((message) => message.info.role === "assistant")?.info;
    const status = (await connection.client.session.status()).data?.[connection.nativeId];
    if (
      (status?.type === "busy" || status?.type === "retry") &&
      [...messages].reverse().find((message) => message.info.role === "user")?.info.id === turnId
    ) {
      if (!connection.turnId || connection.turnId === turnId) connection.turnId = turnId;
      return { state: "active" };
    }
    if (
      last?.role !== "assistant" ||
      !last.time.completed ||
      (!last.error && !["stop", "length", "content-filter"].includes(last.finish ?? ""))
    )
      return {
        state: "unknown",
        reason: "OpenCode has no authoritative terminal assistant record for this exact turn.",
      };
    const events = owned.flatMap((message) =>
      message.parts.flatMap((part) =>
        mapOpenCodePart(part, message.info.role).map((event) =>
          this.base(binding.sessionId, { ...event, turnId }),
        ),
      ),
    );
    const assistantTextSnapshot = events
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "message_chunk" }> =>
          event.type === "message_chunk" && event.role === "assistant",
      )
      .map((event) => event.text)
      .join("\n");
    if (connection.turnId === turnId) connection.turnId = undefined;
    return {
      state:
        last.error?.name === "MessageAbortedError"
          ? "interrupted"
          : last.error
            ? "failed"
            : "completed",
      threadId: connection.nativeId,
      turnId,
      assistantTextSnapshot,
      events,
    };
  }

  async readNativeTurnIds(binding: ProviderSessionBinding): Promise<string[]> {
    return (await this.visibleMessages(binding))
      .filter((message) => message.info.role === "user")
      .map((message) => message.info.id);
  }
  async rewind(
    binding: ProviderSessionBinding,
    turns: number,
  ): Promise<{ retainedTurnIds: string[] }> {
    const connection = await this.connection(binding);
    if (connection.turnId) throw new Error("Cannot rewind an active OpenCode turn.");
    if (!Number.isInteger(turns) || turns < 1)
      throw new Error("Rewind turns must be a positive integer.");
    const ids = await this.readNativeTurnIds(binding);
    if (turns > ids.length) throw new Error("Cannot rewind beyond native OpenCode history.");
    await connection.client.session.revert({
      sessionID: connection.nativeId,
      messageID: ids[ids.length - turns]!,
    });
    return { retainedTurnIds: await this.readNativeTurnIds(binding) };
  }
  rollbackThread(binding: ProviderSessionBinding, cursor: string): void {
    void this.connection(binding)
      .then((connection) =>
        connection.client.session.revert({ sessionID: connection.nativeId, messageID: cursor }),
      )
      .catch((error) =>
        this.emit(binding.sessionId, { type: "error", message: errorMessage(error), fatal: false }),
      );
  }
  stopSession(binding: ProviderSessionBinding): Promise<void> {
    const connection = this.connections.get(binding.sessionId);
    if (!connection) return Promise.resolve();
    const stopping = (async () => {
      if (connection.client && connection.nativeId) {
        const result = await connection.client.session.abort({ sessionID: connection.nativeId });
        if (result.data !== true)
          throw new Error("OpenCode did not acknowledge session interruption.");
      }
      connection.abort.abort();
      await connection.ready.catch(() => undefined);
      await connection.close();
      this.connections.delete(binding.sessionId);
    })();
    void stopping.catch(() => undefined);
    return stopping;
  }
  onEvent(callback: (event: RuntimeEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  /** Reconnect may omit session.created; reconstruct only native parent links, never time proximity. */
  private async isRelatedSession(connection: Connection, candidate: string): Promise<boolean> {
    let id: string | undefined = candidate;
    const seen = new Set<string>();
    for (let depth = 0; id && depth < 32; depth += 1) {
      if (id === connection.nativeId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const known = connection.parents.get(id);
      if (known) {
        id = known;
        continue;
      }
      try {
        const response: { data?: { parentID?: string } } = await connection.client!.session.get(
          { sessionID: id },
          { signal: AbortSignal.any([connection.abort.signal, AbortSignal.timeout(10_000)]) },
        );
        if (!response.data?.parentID) return false;
        connection.parents.set(id, response.data.parentID);
        id = response.data.parentID;
      } catch (error) {
        // Unrelated/deleted sessions are normal on the global event stream. Other failures must not invent a relation.
        if (connection.abort.signal.aborted) throw error;
        return false;
      }
    }
    return false;
  }

  private async pump(
    sessionId: string,
    connection: Connection,
    stream: AsyncIterable<Event>,
  ): Promise<void> {
    try {
      for await (const event of stream) {
        const properties = event.properties as {
          sessionID?: string;
          info?: { id?: string; sessionID?: string; parentID?: string };
          part?: { sessionID?: string };
        };
        if (
          (event.type === "session.created" || event.type === "session.updated") &&
          properties.info?.id &&
          properties.info.parentID
        )
          connection.parents.set(properties.info.id, properties.info.parentID);
        const nativeSessionId =
          properties.sessionID ??
          properties.part?.sessionID ??
          properties.info?.sessionID ??
          (event.type === "session.created" || event.type === "session.updated"
            ? properties.info?.id
            : undefined);
        if (!nativeSessionId) {
          if (
            ![
              "server.connected",
              "server.heartbeat",
              "server.instance.disposed",
              "global.disposed",
              "installation.updated",
              "installation.update-available",
              "lsp.client.diagnostics",
              "lsp.updated",
              "mcp.tools.changed",
              "mcp.browser.open.failed",
              "pty.created",
              "pty.updated",
              "pty.exited",
              "pty.deleted",
              "file.watcher.updated",
              "vcs.branch.updated",
              "command.executed",
              "tui.prompt.append",
              "tui.command.execute",
              "tui.toast.show",
              "tui.session.select",
            ].includes(event.type)
          )
            connection.diagnostics.unknown(event.type);
          continue;
        }
        if (!(await this.isRelatedSession(connection, nativeSessionId))) continue;
        const child = nativeSessionId !== connection.nativeId;
        const emit = (variant: BareRuntimeEvent) =>
          this.emit(sessionId, {
            ...variant,
            threadId: nativeSessionId,
            ...(child
              ? {
                  parentThreadId: connection.parents.get(nativeSessionId) ?? connection.nativeId,
                  turnId: variant.turnId ?? `child:${nativeSessionId}`,
                }
              : {}),
          });
        switch (event.type) {
          case "message.updated": {
            const info = event.properties.info;
            connection.roles.set(info.id, info.role);
            connection.messageTurns.set(info.id, info.role === "user" ? info.id : info.parentID);
            if (info.role === "assistant" && info.time?.completed && info.tokens) {
              const tokens = info.tokens;
              emit({
                type: "usage",
                usage: {
                  id: `opencode:${info.id}`,
                  sessionId,
                  timestamp: new Date(info.time.completed).toISOString(),
                  source: "opencode-sdk",
                  scope: "turn",
                  inputTokens: tokens.input,
                  cachedInputTokens: tokens.cache.read,
                  cacheCreationInputTokens: tokens.cache.write,
                  cacheReadInputTokens: tokens.cache.read,
                  cacheWriteInputTokens: tokens.cache.write,
                  outputTokens: tokens.output,
                  reasoningOutputTokens: tokens.reasoning,
                  totalTokens:
                    tokens.total ??
                    tokens.input +
                      tokens.output +
                      tokens.reasoning +
                      tokens.cache.read +
                      tokens.cache.write,
                  totalCostUsd: info.cost,
                  model: `${info.providerID}/${info.modelID}`,
                  metadata: { messageId: info.id, parentId: info.parentID },
                },
              });
            }
            break;
          }
          case "message.part.updated": {
            const part = event.properties.part;
            connection.parts.set(part.id, part);
            for (const mapped of mapOpenCodePart(
              part,
              connection.roles.get(part.messageID) ?? "assistant",
            ))
              emit({
                ...mapped,
                ...(connection.messageTurns.has(part.messageID)
                  ? { turnId: connection.messageTurns.get(part.messageID)! }
                  : {}),
              });
            break;
          }
          case "message.part.delta": {
            const delta = event.properties;
            const part = connection.parts.get(delta.partID);
            if (delta.field !== "text" || connection.roles.get(delta.messageID) === "user") break;
            emit({
              type: "message_chunk",
              role: part?.type === "reasoning" ? "thought" : "assistant",
              text: delta.delta,
              contentMode: "delta",
              itemId: delta.partID,
              streamId: `${delta.partID}:text`,
              turnId: connection.messageTurns.get(delta.messageID),
            });
            break;
          }
          case "permission.asked": {
            const request = event.properties;
            const approvalId = crypto.randomUUID();
            connection.requests.set(request.id, { approvalId });
            emit({
              type: "approval_request",
              requestId: request.id,
              approvalId,
              bindingId: connection.bindingId,
              tool: request.permission,
              detail: request,
              choices: [
                { id: "once", label: "Allow once", decision: "allow", scope: "once" },
                {
                  id: "always",
                  label: "Allow matching requests for workspace",
                  decision: "allow",
                  scope: "session",
                },
                { id: "reject", label: "Deny", decision: "deny", scope: "once" },
              ],
            });
            break;
          }
          case "permission.replied":
            connection.requests.delete(event.properties.requestID);
            break;
          case "question.asked": {
            const request = event.properties;
            const requestId = `${connection.bindingId}:${request.id}`;
            connection.questions.set(requestId, request);
            emit({
              type: "user_input_request",
              requestId,
              prompt: request.questions.map((question) => question.question).join("\n"),
              questions: request.questions.map((question, index) => ({
                ...question,
                id: String(index),
                isOther: question.custom !== false,
              })),
            });
            break;
          }
          case "question.replied":
          case "question.rejected":
            connection.questions.delete(`${connection.bindingId}:${event.properties.requestID}`);
            emit({
              type: "user_input_resolved",
              requestId: `${connection.bindingId}:${event.properties.requestID}`,
            });
            break;
          case "session.status":
          case "session.idle":
            if (event.type === "session.status" && event.properties.status.type !== "idle") break;
            if (!child && connection.turnId) {
              emit({ type: "turn_finished", stopReason: "completed" });
              connection.turnId = undefined;
            }
            break;
          case "session.error": {
            const error = event.properties.error;
            emit({
              type: "error",
              message:
                error && "data" in error && "message" in error.data
                  ? String(error.data.message)
                  : "OpenCode session failed.",
              fatal: false,
            });
            if (!child && connection.turnId) {
              emit({ type: "turn_finished", stopReason: "failed" });
              connection.turnId = undefined;
            }
            break;
          }
          case "session.compacted":
            emit({ type: "notice", text: "OpenCode context compacted." });
            break;
          default:
            if (
              ![
                "session.created",
                "session.updated",
                "session.deleted",
                "session.diff",
                "message.removed",
                "message.part.removed",
                "todo.updated",
                "file.edited",
              ].includes(event.type)
            )
              connection.diagnostics.unknown(event.type);
            break;
        }
      }
      if (!connection.abort.signal.aborted) throw new Error("OpenCode event stream closed.");
    } catch (error) {
      if (!connection.abort.signal.aborted) {
        this.emit(sessionId, { type: "error", message: errorMessage(error), fatal: true });
        this.status(sessionId, "failed");
        await this.stopSession({ sessionId } as ProviderSessionBinding);
      }
    }
  }
  private base(sessionId: string, variant: BareRuntimeEvent): RuntimeEvent {
    const connection = this.connections.get(sessionId);
    return {
      sessionId,
      providerInstanceId: this.instance.id,
      providerKind: this.instance.kind,
      timestamp: this.deps.now?.() ?? new Date().toISOString(),
      eventId: crypto.randomUUID(),
      runtimeGenerationId: connection?.bindingId,
      threadId: connection?.nativeId,
      turnId: connection?.turnId,
      ...variant,
    } as RuntimeEvent;
  }
  private emit(sessionId: string, variant: BareRuntimeEvent): void {
    const event = this.base(sessionId, variant);
    const events = this.connections.get(sessionId)?.events;
    events?.push(event);
    if (events && events.length > 500) events.shift();
    for (const callback of this.subscribers) callback(event);
  }
  private status(sessionId: string, status: SessionStatus): void {
    this.emit(sessionId, { type: "session_status", status });
  }
}

export function mapOpenCodePart(part: Part, role: "assistant" | "user"): BareRuntimeEvent[] {
  const base = { threadId: part.sessionID, itemId: part.id };
  if (part.type === "text" || part.type === "reasoning") {
    const user = role === "user";
    return [
      {
        ...base,
        ...(user ? { turnId: part.messageID, itemId: `user:${part.messageID}` } : {}),
        type: "message_chunk",
        role: part.type === "reasoning" ? "thought" : role,
        text: part.text,
        contentMode: "snapshot",
        streamId: user ? `user:${part.messageID}:message` : `${part.id}:text`,
      },
    ];
  }
  if (part.type === "tool")
    return [
      {
        ...base,
        type: "tool_call",
        toolCallId: part.callID,
        name: part.tool,
        status:
          part.state.status === "running"
            ? "in_progress"
            : part.state.status === "error"
              ? "failed"
              : part.state.status,
        input: part.state.input,
        output:
          part.state.status === "completed"
            ? part.state.output
            : part.state.status === "error"
              ? part.state.error
              : undefined,
        outputMode: "snapshot",
      },
    ];
  return [];
}

export function parseOpenCodeModel(
  value: string | undefined,
): { providerID: string; modelID: string } | undefined {
  if (!value) return undefined;
  const split = value.indexOf("/");
  if (split < 1 || split === value.length - 1)
    throw new Error("OpenCode model must be provider/model.");
  return { providerID: value.slice(0, split), modelID: value.slice(split + 1) };
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function createOpenCodeProvider(deps: OpenCodeProviderDeps): OpenCodeProvider {
  return new OpenCodeProvider(deps);
}

export const MINIMUM_OPENCODE_VERSION = "1.14.19";
export async function verifyOpenCodeVersion(client: OpencodeClient): Promise<string> {
  const response = await client.global.health({ signal: AbortSignal.timeout(5000) });
  const version = response.data?.version;
  const match =
    typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version) : null;
  if (!response.data?.healthy || !match)
    throw new Error(
      `OpenCode server returned an invalid health response. Version ${MINIMUM_OPENCODE_VERSION} or newer is required.`,
    );
  const current = match.slice(1).map(Number),
    minimum = MINIMUM_OPENCODE_VERSION.split(".").map(Number);
  const differing = current.findIndex((value, index) => value !== minimum[index]);
  if (differing >= 0 && current[differing]! < minimum[differing]!)
    throw new Error(
      `OpenCode ${version} is too old. Upgrade to ${MINIMUM_OPENCODE_VERSION} or newer.`,
    );
  return version!;
}

async function readOpenCodeCatalog(
  client: OpencodeClient,
  currentModel?: string,
  currentAgent?: string,
  currentVariant?: string,
): Promise<ProviderCatalog> {
  await verifyOpenCodeVersion(client);
  const [providers, commands, skills, agents] = await Promise.all([
    client.provider.list(undefined, { signal: AbortSignal.timeout(20_000) }),
    client.command.list(undefined, { signal: AbortSignal.timeout(20_000) }),
    client.app.skills(undefined, { signal: AbortSignal.timeout(20_000) }),
    client.app.agents(undefined, { signal: AbortSignal.timeout(20_000) }),
  ]);
  const connected = providers.data?.connected ?? [];
  const models = (providers.data?.all ?? [])
    .filter((provider) => connected.includes(provider.id))
    .flatMap((provider) =>
      Object.values(provider.models).map((model) => ({
        id: `${provider.id}/${model.id}`,
        name: model.name,
        reasoningEfforts: Object.keys(model.variants ?? {}).length
          ? Object.keys(model.variants!)
          : ["low", "medium", "high", "xhigh"],
      })),
    );
  const primaryAgents = (agents.data ?? []).filter(
    (agent) => !agent.hidden && ["primary", "all"].includes(agent.mode),
  );
  const activeModel = models.find((model) => model.id === currentModel) ?? models[0];
  const variants = activeModel?.reasoningEfforts ?? [];
  const provider = activeModel?.id.split("/")[0];
  const defaultVariant =
    variants.length === 1
      ? variants[0]
      : provider === "anthropic" || provider?.startsWith("google")
        ? variants.includes("high")
          ? "high"
          : undefined
        : ["openai", "opencode"].includes(provider ?? "")
          ? variants.includes("medium")
            ? "medium"
            : variants.includes("high")
              ? "high"
              : undefined
          : undefined;
  const catalog: ProviderCatalog = {
    models,
    skills: (skills.data ?? []).map((skill) => ({
      name: skill.name,
      path: skill.location,
      description: skill.description,
    })),
    commands: (commands.data ?? []).map((command) => ({
      name: command.name,
      description: command.description,
    })),
    configOptions: [
      ...(variants.length
        ? [
            {
              id: "variant",
              name: "Reasoning",
              currentValue: currentVariant ?? defaultVariant ?? variants[0]!,
              options: variants.map((value) => ({ value, name: value })),
            },
          ]
        : []),
      ...(primaryAgents.length
        ? [
            {
              id: "agent",
              name: "Agent",
              currentValue:
                currentAgent ??
                primaryAgents.find((agent) => agent.name === "build")?.name ??
                primaryAgents[0]!.name,
              options: primaryAgents.map((agent) => ({ value: agent.name, name: agent.name })),
            },
          ]
        : []),
    ],
    currentModel: currentModel,
    metadata: {
      setup: {
        installed: true,
        status: connected.length ? "ready" : "warning",
        auth: { status: connected.length ? "authenticated" : "unknown", type: "opencode" },
      },
      connectedProviders: connected,
      variantFallbackPolicy:
        "Standard reasoning levels are offered when the native model advertises no variants.",
    },
    capabilities: {
      structuredInput: true,
      attachments: true,
      compaction: true,
      modelSelection: true,
      planMode: true,
      rewind: true,
      questionAttachments: true,
    },
  };
  return catalog;
}

/** Own only this child, and use the same credential projection as the other transports. */
async function startOwnedOpenCodeServer(
  instance: ProviderInstanceRecord,
  cwd: string,
  signal: AbortSignal,
  libraryOverlay?: SessionLibraryOverlayRuntime,
): Promise<{ url: string; close: () => void }> {
  if (signal.aborted) throw new Error("OpenCode startup cancelled.");
  const explicitEnv = Object.fromEntries(
    Object.entries(
      instance.config.env && typeof instance.config.env === "object" ? instance.config.env : {},
    ).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const child = spawn(
    typeof instance.config.binaryPath === "string"
      ? instance.config.binaryPath
      : (commandPath("opencode") ?? "opencode"),
    ["serve", "--hostname=127.0.0.1", "--port=0"],
    {
      cwd,
      env: projectRuntimeEnvironment({
        cwd,
        explicitOverrides: { ...explicitEnv, ...openCodeLibraryEnvironment(libraryOverlay) },
        allowedAmbientSecretKeys: [
          "OPENAI_API_KEY",
          "ANTHROPIC_API_KEY",
          "GEMINI_API_KEY",
          "GOOGLE_API_KEY",
          "XAI_API_KEY",
          "OPENROUTER_API_KEY",
          "OPENCODE_API_KEY",
        ],
      }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    signal.removeEventListener("abort", onAbort);
    closing ??= (async () => {
      child.kill("SIGTERM");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("OpenCode server exit was not acknowledged.")),
              10_000,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    void closing.catch(() => undefined);
    return closing;
  };
  const onAbort = () => {
    void close();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error("OpenCode server startup timed out.")),
        20_000,
      );
      const finish = (error?: Error, url?: string) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(url!);
      };
      child.once("error", (error) => finish(error));
      child.once("exit", () => finish(new Error("OpenCode server exited during startup.")));
      child.stdout.on("data", (chunk) => {
        output = (output + String(chunk)).slice(-8192);
        const match = output.match(/opencode server listening on (https?:\/\/[^\s]+)/i);
        if (match) finish(undefined, match[1]);
      });
      // Drain diagnostics without copying potentially sensitive child output into public events.
      child.stderr.on("data", () => undefined);
    });
    if (signal.aborted) throw new Error("OpenCode startup cancelled.");
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
