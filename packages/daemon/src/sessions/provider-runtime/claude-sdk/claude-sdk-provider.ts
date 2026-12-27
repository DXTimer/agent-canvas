import { MAESTRO_TOOLS } from "@agent-canvas/shared";
import { maestroInstructions } from "../../../maestro/instructions";
import { claudeResultCorrelation, type ClaudeResultCorrelation } from "./claude-result-correlation";
import { workflowAuthoringInstructions } from "../../../workflow/authoring-instructions";
import type { NativeTurnReconciliation } from "@agent-canvas/shared";
import { isKnownClaudeMessage } from "./claude-known-messages";
import { ProtocolDiagnostics } from "../protocol-diagnostics";
import { claudeHistoryCommand, claudeHumanTurn, mapClaudeFork } from "./claude-history";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { discoverClaudeSkills, claudeSkillDispatch } from "./claude-skills";
import { join } from "node:path";
import type { ClaudeRuntimeIdentity, NativeResumeReceipt } from "@agent-canvas/shared";
import {
  assertClaudeRuntimeIdentity,
  claudeBindingIdentity,
} from "../claude/claude-profile-config";
import { prepareClaudeRuntime } from "../claude/claude-runtime-context";
import { claudeRuntimeAuthEnvKeys } from "../../agent-runtime-environment";
import { readFile } from "node:fs/promises";
import type { ApprovalAdapterResult, ApprovalOccurrence } from "@agent-canvas/shared";
import {
  query as sdkQuery,
  type McpServerConfig as SdkMcpServerConfig,
  type Options as SdkOptions,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionStore,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderCatalog,
  StructuredTurnInput,
  RuntimeUserInputQuestion,
  ProviderCapabilities,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  ResumeSessionInput,
  RuntimeEvent,
  RuntimeEventBase,
  SessionIdentity,
  SessionRecord,
  SessionStatus,
  StartSessionInput,
  SynthesizeSessionIdentityInput,
} from "@agent-canvas/shared";
import { sessionRuntimeMode, type SessionRuntimeMode } from "@agent-canvas/shared";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import {
  createClaudeSdkMapperState,
  mapClaudeSdkMessage,
  sdkEventBase,
} from "./claude-sdk-mappers";
import type { SessionLibraryOverlayRuntime } from "../../session-library-overlay";
import {
  normalizeSessionIdentity,
  claudeSessionNamingModel,
  SESSION_IDENTITY_SCHEMA,
  sessionIdentityPrompt,
} from "../../session-identity";
import { claudeSdkLaunchErrorMessage, runOneShotSdkQuery, type SdkQueryFn } from "./one-shot-query";

/**
 * The first-party structured Claude transport: it drives the
 * `@anthropic-ai/claude-agent-sdk` `query()` async generator (streaming-input
 * mode) through the `ProviderRuntime` contract and canonical `RuntimeEvent`
 * stream. It answers structured permissions via the SDK `canUseTool`
 * callback and resumes a dead
 * session in-process via the SDK `resume:` option (so `nativeResume` is honest).
 *
 * No terminal surface (`terminalSurface: false`): the SDK owns the agent loop; a
 * session bound to this transport shows the rich timeline + structured composer,
 * not a live PTY.
 */

// structuredApprovals: real `canUseTool` allow/deny + AskUserQuestion answers.
// terminalSurface OFF (no PTY). modelSelection true (query supports `model`).
const CAPABILITIES: ProviderCapabilities = {
  interrupt: true,
  structuredApprovals: true,
  modelSelection: true,
  threadRead: false,
  threadRollback: false,
  nativeResume: true,
  terminalSurface: false,
};

// The discriminated payload of a RuntimeEvent minus the envelope/base fields.
type RuntimeEventVariant = import("@agent-canvas/shared").BareRuntimeEvent;

/** Injected so tests drive a fake generator without spawning the real CLI. */
export type { SdkQueryFn } from "./one-shot-query";

export type ClaudeSdkProviderDeps = {
  instance: ProviderInstanceRecord;
  lookupSession: (sessionId: string) => SessionRecord | undefined;
  lookupBinding?: (sessionId: string) => ProviderSessionBinding | undefined;
  localHostId?: string;

  updateAdapterSessionId?: (sessionId: string, adapterSessionId: string) => void;
  persistBinding?: (
    binding: ProviderSessionBinding,
    expected?: import("@agent-canvas/shared").ProviderRuntimeGenerationExpectation,
  ) => Promise<void> | void;
  /** Override the SDK `query` (tests inject a fake; defaults to the real SDK). */
  runQuery?: SdkQueryFn;
  libraryOverlayFor?: (session: SessionRecord) => SessionLibraryOverlayRuntime | undefined;
  /** Refresh the daemon-owned authoring credential at an explicit continuation boundary. */
  refreshAuthoringOverlay?: (session: SessionRecord) => Promise<SessionLibraryOverlayRuntime>;
  /** Portable transcript materialized by session relocation on this host. */
  sessionStoreFor?: (session: SessionRecord) => SessionStore | undefined;
  now?: () => string;
};

type PendingPermission = {
  approvalId: string;
  resolve: (result: PermissionResult) => void;
  input: Record<string, unknown>;
  toolName: string;
  signal?: AbortSignal;
  suggestions?: PermissionUpdate[];
};

/**
 * A minimal async push-queue used as the SDK streaming-input `prompt`. Follow-up
 * turns are `push`ed into the same open iterable, so one `query()` drives an
 * entire multi-turn session; `end()` closes it (on stop).
 */
class AsyncPushQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: undefined as never, done: true });
      waiter = this.waiters.shift();
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: (): Promise<IteratorResult<T>> => {
        this.end();
        return Promise.resolve({ value: undefined as never, done: true });
      },
    };
  }
}

type ConnectionOptions = {
  config: Record<string, unknown>;
  instance: ProviderInstanceRecord;
  localHostId?: string;
  expectedIdentity?: ClaudeRuntimeIdentity;
  allowCredentialRecovery?: boolean;
  canRewind: boolean;
  runQuery: SdkQueryFn;

  updateAdapterSessionId?: (sessionId: string, adapterSessionId: string) => void;
  libraryOverlayFor?: (session: SessionRecord) => SessionLibraryOverlayRuntime | undefined;
  sessionStoreFor?: (session: SessionRecord) => SessionStore | undefined;
};

/**
 * One SDK session: one `query()` generator, one streaming-input queue, and the
 * pending-permission map. Owns turn dispatch (push a user message), interrupt,
 * structured permission/question responses, and — post-restart — a lazy resume
 * via the SDK `resume:` option keyed by the persisted `adapterSessionId`.
 */
class ClaudeSdkSessionConnection {
  sdkSessionId?: string;
  runtimeIdentity?: ClaudeRuntimeIdentity;

  private readonly input = new AsyncPushQueue<SDKUserMessage>();
  private readonly mapperState = createClaudeSdkMapperState();
  private readonly approvalBindingId = crypto.randomUUID();
  private readonly diagnostics = new ProtocolDiagnostics();
  private readonly rootToolTurns = new Map<string, string>();
  private readonly toolParents = new Map<string, string>();
  private readonly activeNativeTasks = new Set<string>();
  private readonly nativeTasks = new Map<
    string,
    {
      toolUseId?: string;
      turnId?: string;
      kind: "subagent" | "workflow" | "background";
      label?: string;
      ambient?: boolean;
      background?: boolean;
      status?: Extract<RuntimeEvent, { type: "child_work_status" }>["status"];
    }
  >();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private localCatalogDiscovery = false;
  private readonly abort = new AbortController();
  private query?: Query;
  private consumption?: Promise<void>;
  private sessionStore?: SessionStore;
  private turnCounter = 0;
  private currentTurnId?: string;
  private configuring = false;
  private rewinding = false;
  private currentModel?: string;
  private cwd = process.cwd();
  private environment: NodeJS.ProcessEnv = {};
  private compaction?: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  private defaultPermissionMode: SdkOptions["permissionMode"] = "default";
  private workflowAuthoringProposal = false;
  private maestro = false;
  private unscopedResults = 0;
  private lastResultCorrelation?: ClaudeResultCorrelation & {
    observedAt: string;
    nativeResultId?: string;
  };
  private lastUnscopedResult?: { observedAt: string; subtype: string; nativeResultId?: string };
  private stopped = false;
  private authenticationFailed = false;
  private settled = false;
  private expectedResumeId?: string;
  private resumeReadiness?: {
    promise: Promise<NativeResumeReceipt>;
    resolve: (receipt: NativeResumeReceipt) => void;
    reject: (error: Error) => void;
    observedId?: string;
  };

  constructor(
    private readonly sessionId: string,
    private readonly emit: (event: RuntimeEvent) => void,
    private readonly envelope: () => RuntimeEventEnvelope,
    private readonly options: ConnectionOptions,
  ) {}

  /** Fresh start: spawn the query, then dispatch the initial prompt (if any). */
  start(input: StartSessionInput, instanceModel?: string): void {
    this.workflowAuthoringProposal = Boolean(input.request.workflowAuthoring);
    this.maestro = input.session.role === "maestro";
    const cwd = input.context.path;
    const runtimeMode = sessionRuntimeMode(input.session.launchOptions);
    const model = configModel(input) ?? instanceModel;
    this.currentModel = model;
    const resume = input.session.adapterSessionId;
    const overlay = this.options.libraryOverlayFor?.(input.session);
    const sessionStore = this.options.sessionStoreFor?.(input.session);
    this.launch({
      cwd,
      runtimeMode,
      model,
      resume,
      pluginDir: overlay?.claudePluginDir,
      mcpServers: overlay?.claudeMcpServers,
      processEnv: overlay?.processEnv,
      sessionStore,
    });
    const prompt = input.request.prompt?.trim();
    if (input.request.initialInput)
      void this.sendStructuredTurn(input.request.initialInput).catch((error) =>
        this.fail(errorMessage(error)),
      );
    else if (prompt) this.dispatchTurn(prompt);
  }

  /** Post-restart resume: spawn the query with `resume:`, no initial prompt. */
  startResume(args: {
    cwd: string;
    runtimeMode: SessionRuntimeMode;
    model?: string;
    resume?: string;
    sessionId?: string;
    pluginDir?: string;
    mcpServers?: SessionLibraryOverlayRuntime["claudeMcpServers"];
    processEnv?: NodeJS.ProcessEnv;
    sessionStore?: SessionStore;
  }): void {
    this.launch(args);
  }

  private launch(args: {
    cwd: string;
    runtimeMode: SessionRuntimeMode;
    model?: string;
    resume?: string;
    sessionId?: string;
    pluginDir?: string;
    mcpServers?: SessionLibraryOverlayRuntime["claudeMcpServers"];
    processEnv?: NodeJS.ProcessEnv;
    sessionStore?: SessionStore;
  }): void {
    const catalogServer = args.mcpServers?.["agent-canvas"];
    const daemonUrl = args.processEnv?.AGENT_CANVAS_DAEMON_URL;
    const capability = args.processEnv?.AGENT_CANVAS_SESSION_CAPABILITY;
    this.localCatalogDiscovery =
      !!daemonUrl &&
      !!capability &&
      catalogServer?.url === `${daemonUrl}/mcp/agent-canvas` &&
      catalogServer.headers?.authorization === `Bearer ${capability}`;
    this.maestro ||= Object.keys(args.mcpServers ?? {}).includes("maestro");
    if (
      this.maestro &&
      JSON.stringify(Object.keys(args.mcpServers ?? {}).sort()) !== JSON.stringify(["maestro"])
    )
      throw new Error("Maestro requires only its daemon MCP server.");
    this.workflowAuthoringProposal ||= Object.values(args.mcpServers ?? {}).some(
      (server) =>
        "url" in server &&
        typeof server.url === "string" &&
        server.url.endsWith("/mcp/workflow-authoring"),
    );
    // The SDK spawns the Claude CLI. The shared runtime boundary strips both
    // daemon credentials and CLAUDECODE (which blocks nested Claude launches).
    const runtime = prepareClaudeRuntime({
      instance: this.options.instance,
      localHostId: this.options.localHostId,
      cwd: args.cwd,
      overlay: args.processEnv,
      onWarning: (warning) =>
        this.emit({
          ...this.envelope(),
          type: "notice",
          text: warning,
          level: "warning",
          summary: "Project mise environment unavailable.",
        }),
    });
    assertClaudeRuntimeIdentity(
      this.options.expectedIdentity,
      runtime.identity,
      this.options.allowCredentialRecovery,
    );
    this.runtimeIdentity = Object.freeze({
      ...runtime.identity,
      runtimeGenerationId: this.envelope().runtimeGenerationId,
    });
    const env = { ...runtime.environment };
    this.sdkSessionId = args.resume ?? args.sessionId;
    this.expectedResumeId = args.resume;
    // Current Claude models omit the native task tools unless opted in. Keep
    // the task boundary available, while respecting an explicit user override.
    if (!this.workflowAuthoringProposal && !this.maestro) env.CLAUDE_CODE_ENABLE_TODO_TOOLS ??= "1";
    this.cwd = args.cwd;
    this.sessionStore = args.sessionStore;
    this.environment = env;
    this.mapperState.planDirectory = join(runtime.identity.configDirectory, "plans");
    this.defaultPermissionMode = claudePermissionMode(args.runtimeMode);
    this.currentModel = args.model;
    const options: SdkOptions = {
      cwd: args.cwd,
      settingSources:
        this.workflowAuthoringProposal || this.maestro ? [] : ["user", "project", "local"],
      // The SDK default is a minimal tool-calling prompt. This provider replaces
      // Claude Code sessions, so retain its native coding and skill guidance.
      systemPrompt: this.maestro
        ? maestroInstructions()
        : {
            type: "preset",
            preset: "claude_code",
            ...(this.workflowAuthoringProposal ? { append: workflowAuthoringInstructions() } : {}),
          },
      ...(this.maestro ? { tools: [], strictMcpConfig: true } : {}),
      ...(this.workflowAuthoringProposal
        ? {
            tools: ["AskUserQuestion"],
            strictMcpConfig: true,
          }
        : {}),
      ...(!this.maestro &&
      !this.workflowAuthoringProposal &&
      this.options.config.settings &&
      typeof this.options.config.settings === "object"
        ? {
            settings: { ...this.options.config.settings, env: undefined } as SdkOptions["settings"],
          }
        : {}),
      canUseTool: this.canUseTool,
      // canUseTool remains installed in every mode so provider-native questions
      // and explicit approval requests still reach the composer.
      permissionMode: claudePermissionMode(args.runtimeMode),
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,
      env,
      abortController: this.abort,
      // Native task messages own child lifecycle. Subagent hooks overlap those
      // messages, and a Stop hook can run before the task actually terminates.
      ...(runtime.identity.executable
        ? { pathToClaudeCodeExecutable: runtime.identity.executable }
        : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.resume
        ? { resume: args.resume }
        : args.sessionId
          ? { sessionId: args.sessionId }
          : {}),
      ...(args.sessionStore ? { sessionStore: args.sessionStore } : {}),
      ...(args.pluginDir
        ? { plugins: [{ type: "local", path: args.pluginDir, skipMcpDiscovery: true }] }
        : {}),
      ...(args.mcpServers ? { mcpServers: sdkMcpServers(args.mcpServers) } : {}),
    };
    try {
      this.emitEvent({ type: "session_status", status: "starting" });
      this.query = this.options.runQuery({ prompt: this.input, options });
    } catch (error) {
      this.fail(claudeSdkLaunchErrorMessage(error, args.cwd));
      return;
    }
    this.consumption = this.consume();
  }

  private async consume(): Promise<void> {
    if (!this.query) return;
    try {
      for await (const message of this.query) {
        this.onSdkMessage(message);
      }
      if (!this.stopped && this.currentTurnId)
        this.fail("Claude SDK query ended before native turn completion.");
      else this.stop();
    } catch (error) {
      if (this.stopped) return;
      this.diagnostics.failure(error);
      this.fail(claudeSdkLaunchErrorMessage(error, this.cwd));
    }
  }

  private onSdkMessage(message: SDKMessage): void {
    if (this.stopped) return;
    if (
      message.type === "system" &&
      message.subtype === "init" &&
      this.expectedResumeId &&
      message.session_id !== this.expectedResumeId
    ) {
      this.fail("Claude returned a different native session identity during resume.");
      return;
    }
    if (this.resumeReadiness) {
      const readiness = this.resumeReadiness;
      if (message.type === "system" && message.subtype === "init")
        readiness.observedId = message.session_id;
      if (message.type === "result") {
        const usage = message.usage;
        const zeroInference =
          usage &&
          [
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_creation_input_tokens,
            usage.cache_read_input_tokens,
          ].every((value) => value === 0);
        // modelUsage can include cumulative usage restored from earlier turns.
        // The result's usage measures this local command's inference.
        if (
          message.subtype !== "success" ||
          message.is_error ||
          (message.queued_turn_count ?? 0) !== 0 ||
          !zeroInference ||
          readiness.observedId !== this.expectedResumeId ||
          message.session_id !== this.expectedResumeId ||
          !this.runtimeIdentity?.runtimeGenerationId
        ) {
          this.fail("Claude could not confirm a read-only native resume.");
          return;
        }
        this.resumeReadiness = undefined;
        readiness.resolve({
          providerInstanceId: this.options.instance.id,
          adapterSessionId: message.session_id,
          runtimeGenerationId: this.runtimeIdentity.runtimeGenerationId,
        });
        return;
      }
      // The SDK initializes native history only after its first input. /status
      // is a native local command (zero inference); its frames are readiness
      // evidence, never conversation turns, transcript output, or user input replay.
      if (
        message.type === "assistant" ||
        message.type === "user" ||
        message.type === "stream_event"
      )
        return;
    }
    // A native root tool id proves the child launch turn even when child output arrives after that turn ended.
    const parentTool =
      "parent_tool_use_id" in message && typeof message.parent_tool_use_id === "string"
        ? message.parent_tool_use_id
        : undefined;
    const launchTurn = parentTool ? this.rootToolTurns.get(parentTool) : this.currentTurnId;
    if (launchTurn) {
      const content =
        message.type === "assistant"
          ? message.message.content
          : message.type === "stream_event" && message.event.type === "content_block_start"
            ? [message.event.content_block]
            : [];
      for (const block of content)
        if (block.type === "tool_use") {
          this.rootToolTurns.set(block.id, launchTurn);
          if (parentTool) this.toolParents.set(block.id, parentTool);
        }
      while (this.rootToolTurns.size > 2000)
        this.rootToolTurns.delete(this.rootToolTurns.keys().next().value!);
    }
    if (message.type === "system") this.trackNativeTask(message);
    if (!isKnownClaudeMessage(message))
      this.diagnostics.unknown(
        message.type === "system" ? `system:${message.subtype}` : message.type,
      );
    if (message.type === "system" && message.subtype === "init") {
      const sessionId = typeof message.session_id === "string" ? message.session_id : "";
      if (sessionId && sessionId !== this.sdkSessionId) {
        this.sdkSessionId = sessionId;
        this.options.updateAdapterSessionId?.(this.sessionId, sessionId);
      }
      this.emitEvent({ type: "session_status", status: "running" });
    }
    const ownedTurnId = this.currentTurnId;
    const correlation =
      message.type === "result" && !parentTool
        ? claudeResultCorrelation(message, ownedTurnId)
        : undefined;
    if (correlation && message.type === "result")
      this.lastResultCorrelation = {
        ...correlation,
        observedAt: this.envelope().timestamp,
        ...(typeof message.uuid === "string" ? { nativeResultId: message.uuid.slice(0, 256) } : {}),
      };
    const unscopedResult =
      message.type === "result" &&
      !parentTool &&
      (!ownedTurnId || correlation?.status === "mismatched" || correlation?.status === "malformed");
    // Only provider-owned failures are authentication evidence. Conversation
    // prose, child failures and late results must not retire the root process.
    if (!parentTool && !unscopedResult && claudeSdkAuthenticationFailed(message))
      this.authenticationFailed = true;
    if (unscopedResult) {
      this.unscopedResults++;
      this.lastUnscopedResult = {
        observedAt: this.envelope().timestamp,
        subtype: message.subtype,
        ...(typeof message.uuid === "string" ? { nativeResultId: message.uuid.slice(0, 256) } : {}),
      };
      if (this.unscopedResults === 1)
        this.emitEvent({
          type: "notice",
          text: "Claude reported a result without a matching identified local turn. Previously interrupted work remains unconfirmed.",
        });
    }
    // A late old result must not clear the current turn's streaming snapshot state.
    const resultState = unscopedResult ? createClaudeSdkMapperState() : this.mapperState;
    for (const event of mapClaudeSdkMessage(message, this.envelope(), resultState)) {
      // SDK resume can emit a result without identifying which user turn it ends.
      // Do not release durable recovery/queued work using that unproven result.
      if (unscopedResult) {
        // Only unscoped diagnostic/content events are safe here; no lifecycle authority.
        if (event.type !== "error" && event.type !== "usage") continue;
        this.emit({
          ...event,
          eventId: crypto.randomUUID(),
          threadId: this.sdkSessionId ?? this.sessionId,
          turnId: undefined,
        });
        continue;
      }
      if (this.authenticationFailed && !parentTool) {
        if (event.type === "error") event.message = this.authenticationGuidance();
        if (event.type === "turn_finished" && /error|fail/.test(event.stopReason ?? "")) {
          // Keep the native session id and durable conversation available. The
          // next explicit send lazily resumes with freshly loaded credentials.
          // Retire before emitting completion, which can dispatch queued input.
          this.stop();
        }
      }
      const parent =
        "parent_tool_use_id" in message && typeof message.parent_tool_use_id === "string"
          ? message.parent_tool_use_id
          : undefined;
      this.emit({
        ...event,
        eventId:
          event.type === "hook_activity" && "uuid" in message ? message.uuid : crypto.randomUUID(),
        threadId: parent
          ? `${this.sdkSessionId ?? this.sessionId}:${parent}`
          : event.type === "hook_activity" && "session_id" in message && message.session_id
            ? message.session_id
            : (this.sdkSessionId ?? this.sessionId),
        turnId:
          event.turnId ??
          (parent ? this.rootToolTurns.get(parent) : undefined) ??
          ownedTurnId ??
          "",
        ...(parent
          ? {
              parentThreadId: this.toolParents.has(parent)
                ? `${this.sdkSessionId ?? this.sessionId}:${this.toolParents.get(parent)}`
                : (this.sdkSessionId ?? this.sessionId),
              ...(this.rootToolTurns.has(parent)
                ? { parentTurnId: this.rootToolTurns.get(parent)! }
                : {}),
            }
          : {}),
      });
      if (event.type === "turn_finished" && !parent) {
        this.currentTurnId = undefined;
        if (!this.stopped) this.authenticationFailed = false;
        if (this.compaction) {
          clearTimeout(this.compaction.timer);
          if (event.stopReason && /error|fail|interrupt|cancel/.test(event.stopReason))
            this.compaction.reject(
              new Error(`Claude context compaction failed: ${event.stopReason}`),
            );
          else this.compaction.resolve();
          this.compaction = undefined;
        }
      }
    }
  }

  private trackNativeTask(message: Extract<SDKMessage, { type: "system" }>): void {
    const kind = (type?: string) =>
      type === "local_agent"
        ? ("subagent" as const)
        : type === "local_workflow"
          ? ("workflow" as const)
          : ("background" as const);
    const emitTask = (
      id: string,
      status: Extract<RuntimeEvent, { type: "child_work_status" }>["status"],
      label?: string,
    ) => {
      const task = this.nativeTasks.get(id);
      if (!task) return;
      if (task.ambient) {
        this.activeNativeTasks.delete(id);
        return;
      }
      if (label !== undefined) task.label = label;
      if (status === "in_progress" || status === "paused") this.activeNativeTasks.add(id);
      else this.activeNativeTasks.delete(id);
      // Progress and terminal notifications can repeat the same native state.
      // Native progress and summaries still pass through the mapper as notices.
      if (task.status === status) return;
      task.status = status;
      const parentTool = task.toolUseId ? this.toolParents.get(task.toolUseId) : undefined;
      this.emitEvent({
        type: "child_work_status",
        workId: id,
        workKind: task.kind,
        status,
        label: label ?? task.label,
        turnId: task.turnId,
        threadId: `${this.sdkSessionId ?? this.sessionId}:task:${id}`,
        parentThreadId: parentTool
          ? `${this.sdkSessionId ?? this.sessionId}:${parentTool}`
          : this.sdkSessionId,
        ...(task.turnId ? { parentTurnId: task.turnId } : {}),
      });
    };
    if (message.subtype === "task_started") {
      this.nativeTasks.set(message.task_id, {
        toolUseId: message.tool_use_id,
        turnId: message.tool_use_id ? this.rootToolTurns.get(message.tool_use_id) : undefined,
        kind: kind(message.task_type),
        label: message.description,
        ambient: message.ambient || message.skip_transcript,
        background: message.is_backgrounded === true,
      });
      emitTask(message.task_id, "in_progress");
    } else if (message.subtype === "task_progress") {
      const status = this.nativeTasks.get(message.task_id)?.status;
      if (status !== "completed" && status !== "failed" && status !== "cancelled")
        emitTask(message.task_id, "in_progress", message.summary ?? message.description);
    } else if (message.subtype === "task_updated") {
      const known = this.nativeTasks.get(message.task_id);
      if (known && message.patch.is_backgrounded !== undefined)
        known.background = message.patch.is_backgrounded;
      const status = message.patch.status;
      if (["completed", "failed", "killed"].includes(status ?? ""))
        emitTask(
          message.task_id,
          status === "failed" ? "failed" : status === "killed" ? "cancelled" : "completed",
          message.patch.error ?? message.patch.description,
        );
      else if (status === "paused") emitTask(message.task_id, "paused", message.patch.description);
      else if (status === "running" || status === "pending")
        emitTask(message.task_id, "in_progress", message.patch.description);
    } else if (message.subtype === "task_notification") {
      if (!this.nativeTasks.has(message.task_id))
        this.nativeTasks.set(message.task_id, {
          toolUseId: message.tool_use_id,
          turnId: message.tool_use_id ? this.rootToolTurns.get(message.tool_use_id) : undefined,
          kind: "background",
          label: message.summary,
          ambient: message.skip_transcript,
        });
      emitTask(
        message.task_id,
        message.status === "failed"
          ? "failed"
          : message.status === "stopped"
            ? "cancelled"
            : "completed",
        message.status === "stopped" ? `Stopped: ${message.summary}` : message.summary,
      );
    } else if (message.subtype === "background_tasks_changed") {
      const present = new Set(message.tasks.map((task) => task.task_id));
      for (const id of this.activeNativeTasks)
        if (this.nativeTasks.get(id)?.background && !present.has(id)) emitTask(id, "inactive");
      for (const task of message.tasks) {
        const prior = this.nativeTasks.get(task.task_id);
        this.nativeTasks.set(task.task_id, {
          ...prior,
          kind: kind(task.task_type),
          label: task.description,
          ambient: task.ambient,
          background: true,
        });
        emitTask(task.task_id, "in_progress");
      }
    }
  }

  sendTurn(text: string): void {
    this.dispatchTurn(text);
  }

  private dispatchTurn(text: string): void {
    // A new root turn cannot inherit final-text authority from an interrupted
    // turn whose result message never arrived.
    this.mapperState.assistantTextSnapshot = undefined;
    const turnId = crypto.randomUUID();
    this.currentTurnId = turnId;
    this.emitEvent({ type: "turn_started", turnId });
    // Surface the user's own prompt (the SDK does not echo streamed input as an
    // assistant/user message we map). Mirrors the CLI user message_chunk.
    this.emitEvent({
      type: "message_chunk",
      role: "user",
      text,
      itemId: `user:${turnId}`,
      streamId: `user:${turnId}:message`,
      contentMode: "snapshot",
    });
    this.input.push({
      type: "user",
      uuid: turnId,
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      ...(this.sdkSessionId ? { session_id: this.sdkSessionId } : {}),
    } as SDKUserMessage);
  }

  async discoverCatalog(): Promise<ProviderCatalog> {
    if (!this.query || this.stopped) throw new Error("Claude SDK session is not available.");
    const [models, commands] = await Promise.all([
      this.diagnostics.operation("supportedModels", () => this.query!.supportedModels()),
      this.diagnostics.operation("supportedCommands", () => this.query!.supportedCommands()),
    ]);
    const account =
      typeof this.query.accountInfo === "function"
        ? await this.diagnostics
            .operation("accountInfo", () => this.query!.accountInfo())
            .catch(() => undefined)
        : undefined;
    const catalog: ProviderCatalog = {
      models: models.map((model) => ({
        id: model.value,
        name: model.displayName,
        description: model.description,
        reasoningEfforts: model.supportedEffortLevels,
        serviceTiers: model.supportsFastMode ? ["standard", "fast"] : ["standard"],
      })),
      commands: commands.map((command) => ({
        name: command.name,
        description: command.description,
        inputHint: command.argumentHint,
      })),
      skills: await discoverClaudeSkills(this.cwd, this.environment),
      configOptions: [],
      currentModel: this.currentModel,
      metadata: {
        protocolDiagnostics: {
          ...this.diagnostics.snapshot(),
          unscopedResults: this.unscopedResults,
          lastUnscopedResult: this.lastUnscopedResult,
          lastResultCorrelation: this.lastResultCorrelation,
        },
        account,
        setup: {
          installed: true,
          status: "ready",
          auth: {
            status:
              account?.email || account?.tokenSource || account?.apiKeySource
                ? "authenticated"
                : "unknown",
            ...(account?.apiProvider ? { type: account.apiProvider } : {}),
          },
        },
      },
      capabilities: {
        structuredInput: true,
        attachments: true,
        compaction: true,
        modelSelection: true,
        planMode: true,
        skills: true,
        questionAttachments: true,
        rewind: this.options.canRewind,
      },
    };
    this.emitEvent({ type: "provider_catalog", catalog });
    return catalog;
  }

  async confirmNativeResume(expectedId: string): Promise<NativeResumeReceipt> {
    if (!this.query || this.stopped || this.expectedResumeId !== expectedId)
      throw new Error("Claude native resume is unavailable.");
    if (this.resumeReadiness) return this.resumeReadiness.promise;
    let resolve!: (receipt: NativeResumeReceipt) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<NativeResumeReceipt>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void promise.catch(() => {});
    this.resumeReadiness = { promise, resolve, reject };
    try {
      await this.query.initializationResult();
      if (this.stopped) throw new Error("Claude stopped before native readiness.");
      this.input.push({
        type: "user",
        message: { role: "user", content: "/status" },
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        session_id: expectedId,
      });
    } catch (error) {
      this.resumeReadiness?.reject(
        error instanceof Error ? error : new Error("Claude initialization failed."),
      );
      this.resumeReadiness = undefined;
    }
    return promise;
  }

  async sendStructuredTurn(input: StructuredTurnInput): Promise<void> {
    if (!this.query || this.stopped) throw new Error("Claude SDK session is not available.");
    if (this.currentTurnId || this.configuring || this.rewinding)
      throw new Error("A Claude turn is already active.");
    this.configuring = true;
    try {
      if (Object.keys(input.config ?? {}).length)
        throw new Error("Claude SDK does not expose arbitrary provider config options.");
      if (input.model) {
        await this.query.setModel(input.model);
        this.currentModel = input.model;
      }
      if (input.mode)
        await this.query.setPermissionMode(
          input.mode === "plan" ? "plan" : (this.defaultPermissionMode ?? "default"),
        );
      if (input.reasoningEffort || input.serviceTier) {
        if (
          input.reasoningEffort &&
          !["low", "medium", "high", "xhigh", "max"].includes(input.reasoningEffort)
        )
          throw new Error(
            "This Claude SDK supports per-turn effort low, medium, high, xhigh, or max.",
          );
        if (input.serviceTier && !["standard", "fast"].includes(input.serviceTier))
          throw new Error("Claude service tier must be standard or fast.");
        await this.query.applyFlagSettings({
          ...(input.reasoningEffort
            ? { effortLevel: input.reasoningEffort as "low" | "medium" | "high" | "xhigh" | "max" }
            : {}),
          ...(input.serviceTier ? { fastMode: input.serviceTier === "fast" } : {}),
        });
      }
      const skills = await discoverClaudeSkills(this.cwd, this.environment);
      const dispatch = claudeSkillDispatch(input, skills);
      const content = await claudeStructuredContent(
        dispatch ? { ...input, text: dispatch.leadingText ?? "" } : input,
      );
      // Native slash expansion only examines the final text block.
      if (dispatch && Array.isArray(content))
        content.push({ type: "text", text: dispatch.commandText });
      this.mapperState.assistantTextSnapshot = undefined;
      const turnId = crypto.randomUUID();
      this.currentTurnId = turnId;
      this.emitEvent({ type: "turn_started", turnId, submissionId: input.submissionId });
      this.emitEvent({
        type: "message_chunk",
        role: "user",
        text: input.text,
        contentMode: "snapshot",
        itemId: `user:${turnId}`,
        streamId: `user:${turnId}:message`,
      });
      this.input.push({
        type: "user",
        uuid: turnId,
        message: { role: "user", content },
        parent_tool_use_id: null,
        ...(this.sdkSessionId ? { session_id: this.sdkSessionId } : {}),
      } as SDKUserMessage);
    } finally {
      this.configuring = false;
    }
  }

  beginRewind(): void {
    if (this.currentTurnId || this.configuring || this.rewinding || this.pendingPermissions.size)
      throw new Error("Cannot rewind an active Claude session.");
    this.rewinding = true;
  }
  endRewind(): void {
    this.rewinding = false;
  }
  async nativeHistory(nativeId = this.sdkSessionId): Promise<SessionMessage[]> {
    if (!nativeId) throw new Error("Claude native session identity is unavailable.");
    if (this.sessionStore) {
      const { getSessionMessages } = await import("@anthropic-ai/claude-agent-sdk");
      return getSessionMessages(nativeId, {
        dir: this.cwd,
        includeSystemMessages: true,
        sessionStore: this.sessionStore,
      });
    }
    return claudeHistoryCommand<SessionMessage[]>(
      "getSessionMessages",
      nativeId,
      { dir: this.cwd, includeSystemMessages: true },
      this.environment,
    );
  }
  async forkNative(upToMessageId: string): Promise<string> {
    if (!this.sdkSessionId) throw new Error("Claude native session identity is unavailable.");
    if (this.sessionStore) {
      const { forkSession } = await import("@anthropic-ai/claude-agent-sdk");
      return (
        await forkSession(this.sdkSessionId, {
          dir: this.cwd,
          upToMessageId,
          sessionStore: this.sessionStore,
        })
      ).sessionId;
    }
    return (
      await claudeHistoryCommand<{ sessionId: string }>(
        "forkSession",
        this.sdkSessionId,
        { dir: this.cwd, upToMessageId },
        this.environment,
      )
    ).sessionId;
  }

  async compact(): Promise<void> {
    if (this.currentTurnId || this.compaction)
      throw new Error("Cannot compact an active Claude turn.");
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              "Claude compaction completion is unknown; await native completion before another turn.",
            ),
          ),
        180_000,
      );
      timer.unref?.();
      this.compaction = { resolve, reject, timer };
    });
    void completed.catch(() => undefined);
    try {
      await this.sendStructuredTurn({ text: "/compact" });
      await completed;
    } catch (error) {
      this.rejectCompaction(error);
      throw error;
    }
  }

  reconcileNativeTurn(turnId: string): NativeTurnReconciliation {
    if (this.currentTurnId === turnId) return { state: "active" };
    return {
      state: "unknown",
      reason:
        "Claude historical messages do not include the SDK result boundary. Reconnect cannot infer completed hooks or turn success from assistant text; inspect the native session or stop this session before resuming.",
    };
  }

  interrupt(expectedTurnId?: string): void {
    if (expectedTurnId && expectedTurnId !== this.currentTurnId) return;
    // Only valid in streaming-input mode; ignore the rejection if none is running.
    void this.query?.interrupt().catch(() => undefined);
  }

  private rejectCompaction(error: unknown): void {
    if (this.compaction) {
      clearTimeout(this.compaction.timer);
      this.compaction.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  respondToApproval(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): ApprovalAdapterResult {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { status: "not_found" };
    if (
      pending.toolName === "AskUserQuestion" ||
      (occurrence &&
        (occurrence.bindingId !== this.approvalBindingId ||
          occurrence.approvalId !== pending.approvalId))
    )
      return { status: "stale" };
    if (
      choiceId &&
      !(
        (decision === "allow" &&
          (choiceId === "once" ||
            choiceId === "session" ||
            (choiceId === "suggestions" && pending.suggestions?.length))) ||
        (decision === "deny" && choiceId === "deny")
      )
    )
      throw new Error("Claude permission choice is not available.");
    if (decision === "allow") {
      pending.resolve({
        behavior: "allow",
        updatedInput: pending.input,
        ...(choiceId === "suggestions"
          ? { updatedPermissions: pending.suggestions }
          : choiceId === "session"
            ? {
                updatedPermissions: pending.suggestions?.length
                  ? pending.suggestions.map((suggestion) => ({
                      ...suggestion,
                      destination: "session" as const,
                    }))
                  : [
                      {
                        type: "addRules" as const,
                        rules: [{ toolName: pending.toolName }],
                        behavior: "allow" as const,
                        destination: "session" as const,
                      },
                    ],
              }
            : {}),
      });
    } else {
      pending.resolve({ behavior: "deny", message: note?.trim() || "Denied by user." });
    }
    this.pendingPermissions.delete(requestId);
    const suffix = note?.trim() ? `: ${note.trim()}` : "";
    this.emitEvent({
      type: "notice",
      text: `Approval ${decision === "allow" ? "allowed" : "denied"}${suffix}.`,
    });
    return { status: "accepted" };
  }

  hasPendingRequest(requestId: string): boolean {
    const pending = this.pendingPermissions.get(requestId);
    return !this.stopped && !!pending && !pending.signal?.aborted;
  }

  respondToUserInput(requestId: string, text: string): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || !this.hasPendingRequest(requestId) || pending.toolName !== "AskUserQuestion")
      throw new Error("Provider request is no longer pending.");
    const questions = claudeQuestions(pending.input);
    if (questions.length !== 1)
      throw new Error("This request requires a separate answer for each question.");
    this.respondToStructuredUserInput(requestId, { [questions[0]!.id]: [text] });
  }

  respondToStructuredUserInput(requestId: string, answers: Record<string, string[]>): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || !this.hasPendingRequest(requestId) || pending.toolName !== "AskUserQuestion")
      throw new Error("Claude question is no longer pending.");
    const questions = claudeQuestions(pending.input);
    if (questions.some((question) => !Array.isArray(answers[question.id])))
      throw new Error("Every question requires an answer.");
    this.pendingPermissions.delete(requestId);
    pending.resolve({
      behavior: "allow",
      updatedInput: {
        ...pending.input,
        answers: Object.fromEntries(
          questions.map((question) => [question.question, answers[question.id]!.join(", ")]),
        ),
      },
    });
    this.emitEvent({ type: "user_input_resolved", requestId });
  }

  isAvailable(): boolean {
    return !this.stopped && !this.settled;
  }

  needsAuthenticationRecovery(): boolean {
    return this.stopped && this.authenticationFailed;
  }

  isWorkflowAuthoring(): boolean {
    return this.workflowAuthoringProposal;
  }

  async refreshAuthoringTools(overlay: SessionLibraryOverlayRuntime): Promise<void> {
    if (!this.query || this.stopped) throw new Error("Claude SDK session is not available.");
    const servers = overlay.claudeMcpServers;
    if (
      !servers ||
      !Object.values(servers).some(
        (server) => "url" in server && server.url?.endsWith("/mcp/workflow-authoring"),
      )
    )
      throw new Error("Workflow authoring tool configuration is unavailable.");
    const result = await this.query.setMcpServers(sdkMcpServers(servers));
    if (Object.keys(result.errors).length)
      throw new Error(
        "Workflow authoring tools could not reconnect. Your input has not been delivered.",
      );
    const status = (await this.query.mcpServerStatus()).find(
      (server) => server.name === "agent-canvas",
    );
    const names = new Set(status?.tools?.map((tool) => tool.name));
    if (
      this.stopped ||
      status?.status !== "connected" ||
      ![
        "discover_workflow_primitives",
        "prepare_workflow_primitive",
        "get_workflow_proposal",
        "update_workflow_proposal",
        "inspect_workflow_project",
      ].every((name) => names.has(name))
    )
      throw new Error(
        "The complete workflow authoring tool set is unavailable. Your input has not been delivered.",
      );
  }

  stop(): void {
    this.resumeReadiness?.reject(new Error("Claude stopped before native readiness."));
    this.resumeReadiness = undefined;
    if (this.compaction) {
      clearTimeout(this.compaction.timer);
      this.compaction.reject(new Error("Claude session stopped during compaction."));
      this.compaction = undefined;
    }
    if (this.stopped) return;
    this.stopped = true;
    // Reject any outstanding permission so the SDK does not hang, then abort the
    // query and close the input queue.
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: "deny", message: "Session stopped." });
    }
    this.pendingPermissions.clear();
    this.input.end();
    try {
      this.abort.abort();
    } catch {
      // Already aborted / nothing to abort.
    }
  }

  async waitStopped(): Promise<void> {
    if (!this.consumption) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.consumption,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Claude SDK has not acknowledged cleanup.")),
            10000,
          );
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  // The SDK permission gate. Returns a promise the composer resolves via
  // respondToApproval / respondToUserInput. AskUserQuestion becomes a
  // user_input_request (answerable free-text); every other tool an
  // approval_request (allow/deny).
  private canUseTool = (
    toolName: string,
    input: Record<string, unknown>,
    options: {
      toolUseID: string;
      requestId: string;
      title?: string;
      signal?: AbortSignal;
      suggestions?: PermissionUpdate[];
    },
  ): Promise<PermissionResult> => {
    if (this.stopped || options.signal?.aborted)
      return Promise.resolve({
        behavior: "deny",
        message: "Permission request is no longer active.",
      });
    if (this.maestro)
      return Promise.resolve(
        MAESTRO_TOOLS.some((name) => toolName === `mcp__maestro__${name}`)
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "Maestro only permits its daemon coordination tools." },
      );
    // Only metadata from the daemon-injected, credential-fenced local server.
    // Other MCPs and integration authorization tools retain native approvals.
    if (this.localCatalogDiscovery && toolName === "mcp__agent-canvas__list_integration_catalog")
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    // These exact tools are already restricted by a session-bound, proposal-only
    // capability. Their writes affect an unsaved proposal or immutable authoring
    // assets, never activation, live state, or a running workflow.
    if (
      this.workflowAuthoringProposal &&
      [
        "mcp__agent-canvas__get_workflow_proposal",
        "mcp__agent-canvas__update_workflow_proposal",
        "mcp__agent-canvas__discover_workflow_primitives",
        "mcp__agent-canvas__prepare_workflow_primitive",
        "mcp__agent-canvas__inspect_workflow_project",
      ].includes(toolName)
    ) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    if (this.stopped || options.signal?.aborted)
      return Promise.resolve({
        behavior: "deny",
        message: "Permission request is no longer active.",
      });
    const nativeRequestId = options.toolUseID || options.requestId;
    const requestId =
      toolName === "AskUserQuestion"
        ? `${this.approvalBindingId}:${nativeRequestId}`
        : nativeRequestId;
    return new Promise<PermissionResult>((resolve) => {
      const approvalId = crypto.randomUUID();
      const settle = (result: PermissionResult) => {
        options.signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      const cancel = () => {
        if (this.pendingPermissions.get(requestId)?.approvalId === approvalId)
          this.pendingPermissions.delete(requestId);
        settle({ behavior: "deny", message: "Permission request was cancelled." });
        if (toolName === "AskUserQuestion")
          this.emitEvent({ type: "user_input_resolved", requestId });
      };
      this.pendingPermissions.set(requestId, {
        resolve: settle,
        input,
        toolName,
        approvalId,
        signal: options.signal,
        suggestions: options.suggestions,
      });
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (toolName === "AskUserQuestion") {
        this.emitEvent({
          type: "user_input_request",
          requestId,
          prompt: askUserQuestionPrompt(input),
          questions: claudeQuestions(input),
        });
        return;
      }
      this.emitEvent({
        type: "approval_request",
        approvalId,
        bindingId: this.approvalBindingId,
        requestId,
        tool: toolName,
        detail: options.title ? { title: options.title, input } : input,
        choices: [
          { id: "once", label: "Allow once", decision: "allow", scope: "once" },
          { id: "session", label: "Allow for this session", decision: "allow", scope: "session" },
          ...(options.suggestions?.length
            ? [
                {
                  id: "suggestions",
                  label: "Allow suggested permissions",
                  decision: "allow" as const,
                  scope: options.suggestions.every((s) => s.destination === "session")
                    ? ("session" as const)
                    : ("always" as const),
                },
              ]
            : []),
          { id: "deny", label: "Deny", decision: "deny", scope: "once" },
        ],
      });
    });
  };

  private fail(message: string): void {
    if (this.settled) return;
    this.settled = true;
    if (this.authenticationFailed || claudeAuthenticationErrorText(message)) {
      this.authenticationFailed = true;
      const turnId = this.currentTurnId;
      this.currentTurnId = undefined;
      this.stop();
      this.emitEvent({
        type: "error",
        turnId,
        message: this.authenticationGuidance(),
        fatal: false,
      });
      if (turnId) this.emitEvent({ type: "turn_finished", turnId, stopReason: "error_provider" });
      return;
    }
    this.emitEvent({ type: "error", message, fatal: true });
    this.emitEvent({ type: "session_status", status: "failed" });
    this.stop();
  }

  private authenticationGuidance(): string {
    const configDir = this.environment.CLAUDE_CONFIG_DIR;
    const configuration = configDir
      ? ` from ${JSON.stringify(this.cwd)}, with CLAUDE_CONFIG_DIR set to ${JSON.stringify(configDir)}`
      : "";
    const explicitCredential = claudeRuntimeAuthEnvKeys({}).some((key) => this.environment[key]);
    return `Claude could not authenticate. Run \`claude auth login\` on this session's host${configuration}, then send your message again in this conversation.${explicitCredential ? " If this provider uses an explicit API key or OAuth token, update that configured credential before retrying." : ""}`;
  }

  eventBase(): RuntimeEventBase {
    return sdkEventBase(this.envelope());
  }

  private emitEvent(variant: RuntimeEventVariant): void {
    const base = sdkEventBase(this.envelope());
    this.emit({
      ...base,
      eventId: crypto.randomUUID(),
      threadId: this.sdkSessionId,
      turnId: this.currentTurnId,
      ...variant,
    } as RuntimeEvent);
  }
}

export class ClaudeSdkProvider implements ProviderRuntime {
  readonly instance: ProviderInstanceRecord;
  private readonly deps: ClaudeSdkProviderDeps;
  private readonly now: () => string;
  private readonly runQuery: SdkQueryFn;
  private readonly connections = new Map<string, ClaudeSdkSessionConnection>();
  private readonly authenticationRecoverySessions = new Set<string>();
  private readonly subscribers = new Set<(event: RuntimeEvent) => void>();

  constructor(deps: ClaudeSdkProviderDeps) {
    this.instance = deps.instance;
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.runQuery = deps.runQuery ?? (sdkQuery as SdkQueryFn);
  }

  capabilities(): ProviderCapabilities {
    return { ...CAPABILITIES };
  }

  startSession(input: StartSessionInput): ProviderSessionBinding {
    return this.launchSession(input, this.deps.lookupBinding?.(input.session.id));
  }

  private launchSession(
    input: StartSessionInput,
    binding?: ProviderSessionBinding,
  ): ProviderSessionBinding {
    if (this.liveConnection(input.session.id))
      throw new Error(
        "Session already has an owned native connection; submit a turn through the conversation queue.",
      );
    const session = input.session;
    const recoveringCredentials = this.authenticationRecoverySessions.has(session.id);
    this.authenticationRecoverySessions.delete(session.id);
    const connection = this.createConnection(session.id, binding, recoveringCredentials);
    this.connections.set(session.id, connection);
    try {
      connection.start(
        input,
        typeof this.instance.config.model === "string"
          ? this.instance.config.model.trim() || undefined
          : undefined,
      );
    } catch (error) {
      this.connections.delete(session.id);
      connection.stop();
      throw error;
    }
    return this.bindingFor(session, "starting", input.context.path);
  }

  resumeSession(input: ResumeSessionInput): ProviderSessionBinding {
    if (
      input.binding &&
      (input.binding.sessionId !== input.session.id ||
        input.binding.providerInstanceId !== this.instance.id ||
        input.binding.adapterSessionId !== input.session.adapterSessionId)
    )
      throw new Error("The admitted Claude continuation binding has a different identity.");
    const existing = this.liveConnection(input.session.id);
    if (existing) {
      if (input.binding)
        throw new Error("The destination already owns a Claude process for this session.");
      if (
        existing.sdkSessionId &&
        input.session.adapterSessionId &&
        existing.sdkSessionId !== input.session.adapterSessionId
      )
        throw new Error("Native resume identity differs from the owned connection.");
      return {
        ...this.bindingFor(
          input.session,
          ["stopped", "failed", "finished"].includes(input.session.status)
            ? "starting"
            : input.session.status,
          input.context.path,
        ),
        adapterSessionId: existing.sdkSessionId ?? input.session.adapterSessionId,
        resumeCursor: existing.sdkSessionId ?? input.session.adapterSessionId,
      };
    }
    return this.launchSession(
      {
        ...input,
        request: {
          runtimeAdapter: input.session.runtimeAdapter,
          prompt: "",
          mode: "real",
          launchOptions: input.session.launchOptions,
        },
      },
      input.binding ?? this.deps.lookupBinding?.(input.session.id),
    );
  }

  async confirmNativeResume(binding: ProviderSessionBinding): Promise<NativeResumeReceipt> {
    const connection = this.liveConnection(binding.sessionId);
    if (!connection || !binding.adapterSessionId)
      throw new Error("Claude native resume is unavailable.");
    return connection.confirmNativeResume(binding.adapterSessionId);
  }

  sendTurn(binding: ProviderSessionBinding, text: string): void {
    let connection = this.liveConnection(binding.sessionId);
    if (!connection) {
      // Post-restart: no live query. Lazily resume the SDK session by its
      // persisted adapterSessionId — the SDK provider's real advantage over the
      // other transport templates.
      connection = this.resumeConnection(binding, "input");
      if (!connection) return;
    }
    if (connection.isWorkflowAuthoring() && this.deps.refreshAuthoringOverlay) {
      const base = connection.eventBase();
      void this.sendStructuredTurn(binding, { text }).catch((error) =>
        this.emit({
          ...base,
          type: "error",
          fatal: false,
          message: errorMessage(error),
        }),
      );
    } else connection.sendTurn(text);
  }

  async sendStructuredTurn(
    binding: ProviderSessionBinding,
    input: StructuredTurnInput,
  ): Promise<void> {
    const connection =
      this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding, "input");
    if (!connection) throw new Error("No Claude SDK connection.");
    await this.refreshAuthoringTools(binding, connection);
    await connection.sendStructuredTurn(input);
    if (binding.runtimePayload?.claudeFreshSession === true) {
      const current = this.deps.lookupBinding?.(binding.sessionId) ?? binding;
      await this.deps.persistBinding?.({
        ...current,
        runtimePayload: { ...current.runtimePayload, claudeFreshSession: false },
      });
    }
  }

  async discoverCatalog(binding: ProviderSessionBinding): Promise<ProviderCatalog> {
    const connection = this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding);
    if (!connection) throw new Error("No Claude SDK connection.");
    return connection.discoverCatalog();
  }

  async reconcileNativeTurn(
    binding: ProviderSessionBinding,
    turnId: string,
  ): Promise<NativeTurnReconciliation> {
    const connection = this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding);
    if (!connection) return { state: "unknown", reason: "Claude native session is unavailable." };
    return connection.reconcileNativeTurn(turnId);
  }

  async readNativeTurnIds(binding: ProviderSessionBinding): Promise<string[]> {
    const connection = this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding);
    if (!connection) throw new Error("Claude session is unavailable.");
    const aliases = claudeMessageAliases(binding);
    return (await connection.nativeHistory())
      .filter(claudeHumanTurn)
      .map((message) => aliases[message.uuid] ?? message.uuid);
  }
  async fetchThreadHistory(binding: ProviderSessionBinding): Promise<RuntimeEvent[]> {
    const connection = this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding);
    if (!connection) throw new Error("Claude session is unavailable.");
    const aliases = claudeMessageAliases(binding),
      state = createClaudeSdkMapperState(),
      events: RuntimeEvent[] = [];
    let turnId: string | undefined;
    for (const native of await connection.nativeHistory()) {
      const message = { ...native, uuid: aliases[native.uuid] ?? native.uuid };
      if (claudeHumanTurn(native)) turnId = message.uuid;
      if (!turnId) continue;
      const threads = binding.runtimePayload?.claudeTurnThreads as
        | Record<string, string>
        | undefined;
      const threadId = threads?.[turnId] ?? connection.sdkSessionId ?? binding.sessionId;
      const mapped = mapClaudeSdkMessage(
        message as unknown as SDKMessage,
        this.envelopeFor(binding.sessionId),
        state,
      );
      if (claudeHumanTurn(native)) {
        const content = (native.message as { content?: unknown }).content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part) => part?.type === "text")
                  .map((part) => part.text)
                  .join("\n")
              : "";
        events.push({
          ...this.envelopeFor(binding.sessionId),
          type: "message_chunk",
          role: "user",
          text,
          contentMode: "snapshot",
          threadId,
          turnId,
          itemId: `user:${turnId}`,
          streamId: `user:${turnId}:message`,
          eventId: `claude-history:${message.uuid}`,
        });
      } else
        for (const event of mapped)
          events.push({
            ...event,
            threadId,
            turnId,
            eventId: `claude-history:${message.uuid}:${event.type}:${event.itemId ?? event.streamId ?? ""}`,
          });
    }
    return events;
  }
  async rewind(
    binding: ProviderSessionBinding,
    turns: number,
  ): Promise<{ retainedTurnIds: string[] }> {
    if (!this.deps.persistBinding)
      throw new Error("Claude rewind requires durable binding persistence.");
    if (!Number.isSafeInteger(turns) || turns < 1)
      throw new Error("Rewind turns must be a positive integer.");
    const connection = this.liveConnection(binding.sessionId) ?? this.resumeConnection(binding);
    if (!connection) throw new Error("Claude session is unavailable.");
    connection.beginRewind();
    try {
      const history = await connection.nativeHistory(),
        starts = history.flatMap((message, index) => (claudeHumanTurn(message) ? [index] : [])),
        aliases = claudeMessageAliases(binding);
      if (turns > starts.length) throw new Error("Cannot rewind beyond native Claude history.");
      const firstRemoved = starts[starts.length - turns]!,
        retained = history.slice(0, firstRemoved);
      const retainedTurnIds = retained
        .filter(claudeHumanTurn)
        .map((message) => aliases[message.uuid] ?? message.uuid);
      const nativeId =
        firstRemoved > 0 ? await connection.forkNative(retained.at(-1)!.uuid) : crypto.randomUUID();
      const nextAliases =
        firstRemoved > 0
          ? mapClaudeFork(retained, await connection.nativeHistory(nativeId), aliases)
          : {};
      const threads = {
        ...(binding.runtimePayload?.claudeTurnThreads as Record<string, string> | undefined),
      };
      for (const id of retainedTurnIds) threads[id] ??= connection.sdkSessionId!;
      const nextBinding = {
        ...binding,
        adapterSessionId: nativeId,
        resumeCursor: nativeId,
        runtimePayload: {
          ...binding.runtimePayload,
          claudeMessageAliases: nextAliases,
          claudeTurnThreads: threads,
          claudeFreshSession: firstRemoved === 0,
        },
      };
      await this.deps.persistBinding(nextBinding);
      Object.assign(binding, nextBinding);
      this.deps.updateAdapterSessionId?.(binding.sessionId, nativeId);
      connection.stop();
      this.connections.delete(binding.sessionId);
      const resumed = this.resumeConnection(binding);
      if (!resumed) throw new Error("Claude rewound session could not resume.");
      await resumed.discoverCatalog();
      return { retainedTurnIds };
    } finally {
      connection.endRewind();
    }
  }

  async compact(binding: ProviderSessionBinding): Promise<void> {
    const connection = this.liveConnection(binding.sessionId);
    if (!connection) throw new Error("No Claude SDK connection.");
    await connection.compact();
  }

  async respondToStructuredUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    answers: Record<string, string[]>,
  ): Promise<void> {
    const connection = this.liveConnection(binding.sessionId);
    if (!connection) throw new Error("No Claude SDK connection.");
    await this.refreshAuthoringTools(binding, connection);
    connection.respondToStructuredUserInput(requestId, answers);
  }

  interruptTurn(binding: ProviderSessionBinding, expectedTurnId?: string): void {
    this.liveConnection(binding.sessionId)?.interrupt(expectedTurnId);
  }

  respondToApproval(
    binding: ProviderSessionBinding,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): ApprovalAdapterResult {
    return (
      this.connections
        .get(binding.sessionId)
        ?.respondToApproval(requestId, decision, note, occurrence, choiceId) ?? {
        status: "not_found",
      }
    );
  }

  respondToUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    text: string,
  ): void | Promise<void> {
    const connection = this.liveConnection(binding.sessionId);
    if (!connection) throw new Error("No Claude SDK connection.");
    if (connection.isWorkflowAuthoring() && this.deps.refreshAuthoringOverlay)
      return this.refreshAuthoringTools(binding, connection).then(() =>
        connection.respondToUserInput(requestId, text),
      );
    connection.respondToUserInput(requestId, text);
  }

  hasPendingRequest(binding: ProviderSessionBinding, requestId: string): boolean {
    return this.connections.get(binding.sessionId)?.hasPendingRequest(requestId) ?? false;
  }

  stopSession(binding: ProviderSessionBinding): Promise<void> | void {
    const connection = this.liveConnection(binding.sessionId);
    if (!connection) return;
    connection.stop();
    this.connections.delete(binding.sessionId);
    const stopped = connection.waitStopped();
    void stopped.catch(() => {});
    return stopped;
  }

  /**
   * Naming, as one bounded read-only turn. The mechanics — sanitized project
   * environment, compiled-binary override, abort on the caller's signal or the
   * timeout — now live in `runOneShotSdkQuery`, which the spoken-rendition
   * rewriter shares. What stays here is the part that is about naming: the
   * prompt, and validating untrusted output against a deterministic fallback.
   */
  async synthesizeSessionIdentity(
    input: SynthesizeSessionIdentityInput,
  ): Promise<SessionIdentity | undefined> {
    const { output } = await runOneShotSdkQuery({
      providerInstance: this.instance,
      localHostId: this.deps.localHostId ?? input.context.hostId,
      prompt: sessionIdentityPrompt(input.prompt),
      cwd: input.context.path,
      maxTurns: 1,
      tools: [],
      permissionMode: "plan",
      schema: SESSION_IDENTITY_SCHEMA as unknown as Record<string, unknown>,
      timeoutMs: 45_000,
      model: claudeSessionNamingModel(this.instance.config),
      ...(input.signal ? { signal: input.signal } : {}),
      runQuery: this.runQuery,
    });
    return normalizeSessionIdentity(identityObject(output), input.prompt);
  }

  onEvent(cb: (event: RuntimeEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  private resumeConnection(
    binding: ProviderSessionBinding,
    purpose: "passive" | "input" = "passive",
  ): ClaudeSdkSessionConnection | undefined {
    // Background catalog/history reads must not open another credential-stale
    // process before the user has logged in and explicitly retried.
    if (purpose === "passive" && this.authenticationRecoverySessions.has(binding.sessionId))
      return undefined;
    const session = this.deps.lookupSession(binding.sessionId);
    if (
      session &&
      (["stopping", "stopped", "failed", "archived"].includes(session.status) ||
        (session.status === "finished" && purpose !== "input"))
    )
      return undefined;
    const resume = binding.adapterSessionId ?? session?.adapterSessionId;
    const cwd = runtimePayloadCwd(binding);
    if (!session || !resume || !cwd) {
      this.emit({
        ...this.baseFor(binding.sessionId),
        type: "error",
        message: `Cannot resume Claude SDK session ${binding.sessionId}: missing ${
          !resume ? "adapterSessionId" : "cwd"
        }.`,
        fatal: false,
      });
      return undefined;
    }
    const connection = this.createConnection(
      session.id,
      binding,
      this.authenticationRecoverySessions.has(session.id),
    );
    this.authenticationRecoverySessions.delete(session.id);
    this.connections.set(session.id, connection);
    const overlay = this.deps.libraryOverlayFor?.(session);
    const sessionStore = this.deps.sessionStoreFor?.(session);
    try {
      connection.startResume({
        cwd,
        runtimeMode: sessionRuntimeMode(session.launchOptions),
        model:
          session.launchOptions?.model?.trim() ||
          (typeof this.instance.config.model === "string"
            ? this.instance.config.model.trim() || undefined
            : undefined),
        ...(binding.runtimePayload?.claudeFreshSession === true
          ? { sessionId: resume }
          : { resume }),
        pluginDir: overlay?.claudePluginDir,
        mcpServers: overlay?.claudeMcpServers,
        processEnv: overlay?.processEnv,
        sessionStore,
      });
    } catch (error) {
      this.connections.delete(session.id);
      connection.stop();
      throw error;
    }
    let persisted: Promise<void> | void;
    try {
      persisted = this.deps.persistBinding?.(
        {
          ...binding,
          runtimePayload: { ...binding.runtimePayload, claudeRuntime: connection.runtimeIdentity },
        },
        { runtimeGenerationId: binding.runtimePayload?.claudeRuntime?.runtimeGenerationId },
      );
    } catch (error) {
      connection.stop();
      if (this.connections.get(session.id) === connection) this.connections.delete(session.id);
      throw error;
    }
    if (persisted)
      void persisted.catch(() => {
        connection.stop();
        this.emit({
          ...this.baseFor(session.id),
          type: "error",
          message: "Could not persist Claude runtime identity.",
          fatal: true,
        });
      });
    return connection;
  }

  private async refreshAuthoringTools(
    binding: ProviderSessionBinding,
    connection: ClaudeSdkSessionConnection,
  ) {
    if (!connection.isWorkflowAuthoring() || !this.deps.refreshAuthoringOverlay) return;
    const session = this.deps.lookupSession(binding.sessionId);
    if (!session || ["stopped", "stopping", "failed", "archived"].includes(session.status))
      throw new Error("Workflow authoring session is not available.");
    const overlay = await this.deps.refreshAuthoringOverlay(session);
    await connection.refreshAuthoringTools(overlay);
  }

  private liveConnection(sessionId: string): ClaudeSdkSessionConnection | undefined {
    const connection = this.connections.get(sessionId);
    if (!connection || connection.isAvailable()) return connection;
    if (connection.needsAuthenticationRecovery())
      this.authenticationRecoverySessions.add(sessionId);
    this.connections.delete(sessionId);
    connection.stop();
    return undefined;
  }

  private createConnection(
    sessionId: string,
    binding?: ProviderSessionBinding,
    allowCredentialRecovery = false,
  ): ClaudeSdkSessionConnection {
    const runtimeGenerationId = crypto.randomUUID();
    const connection = new ClaudeSdkSessionConnection(
      sessionId,
      (event) => {
        if (this.connections.get(sessionId) === connection)
          this.onConnectionEvent(sessionId, event);
      },
      () => ({ ...this.envelopeFor(sessionId), runtimeGenerationId }),
      {
        config: this.instance.config,
        instance: this.instance,
        localHostId: this.deps.localHostId,
        expectedIdentity: claudeBindingIdentity(binding?.runtimePayload?.claudeRuntime),
        allowCredentialRecovery,
        canRewind: Boolean(this.deps.persistBinding),
        runQuery: this.runQuery,
        updateAdapterSessionId: (id, nativeId) => {
          if (this.connections.get(id) === connection)
            this.deps.updateAdapterSessionId?.(id, nativeId);
        },
        libraryOverlayFor: this.deps.libraryOverlayFor,
        sessionStoreFor: this.deps.sessionStoreFor,
      },
    );
    return connection;
  }

  private bindingFor(
    session: SessionRecord,
    status: SessionStatus,
    cwd: string,
  ): ProviderSessionBinding {
    return {
      sessionId: session.id,
      providerInstanceId: this.instance.id,
      adapterSessionId: session.adapterSessionId,
      resumeCursor: session.adapterSessionId,
      // Persist cwd so a post-restart lazy resume (sendTurn with no live query)
      // can relaunch query() with the right working directory.
      runtimePayload: {
        transport: "claude-sdk",
        cwd,
        claudeRuntime: this.connections.get(session.id)?.runtimeIdentity,
      },
      status,
    };
  }

  private envelopeFor(sessionId: string): RuntimeEventEnvelope {
    const providerKind = this.deps.lookupSession(sessionId)?.runtimeAdapter ?? this.instance.kind;
    return {
      sessionId,
      providerInstanceId: this.instance.id,
      providerKind,
      timestamp: this.now(),
    };
  }

  private baseFor(sessionId: string): RuntimeEventBase {
    return (
      this.connections.get(sessionId)?.eventBase() ?? sdkEventBase(this.envelopeFor(sessionId))
    );
  }

  private onConnectionEvent(sessionId: string, event: RuntimeEvent): void {
    this.emit(event);
    if (
      event.type === "session_status" &&
      (event.status === "finished" || event.status === "failed")
    ) {
      this.connections.delete(sessionId);
    }
  }

  private emit(event: RuntimeEvent): void {
    event = { ...event, eventId: event.eventId ?? crypto.randomUUID() };
    for (const cb of this.subscribers) cb(event);
  }
}

function claudeAuthenticationErrorText(text: string): boolean {
  return /failed to authenticate|oauth session expired|not logged in|please run \/login/i.test(
    text,
  );
}

function claudeSdkAuthenticationFailed(message: SDKMessage): boolean {
  if (message.type === "assistant") {
    if (message.error === "authentication_failed") return true;
    // Synthetic auth failures can be marked as API errors without an error code.
    const value = message as typeof message & {
      isApiErrorMessage?: boolean;
      apiErrorStatus?: number;
    };
    return (
      !!(message.error || value.isApiErrorMessage || (value.apiErrorStatus ?? 0) >= 400) &&
      Array.isArray(message.message.content) &&
      message.message.content.some(
        (block) => block.type === "text" && claudeAuthenticationErrorText(block.text),
      )
    );
  }
  if (message.type === "auth_status")
    return !!message.error && claudeAuthenticationErrorText(message.error);
  if (message.type !== "result") return false;
  return message.subtype === "success"
    ? message.is_error === true && claudeAuthenticationErrorText(message.result)
    : Array.isArray(message.errors) && message.errors.some(claudeAuthenticationErrorText);
}

function identityObject(value: unknown): { title?: unknown; worktreeSlug?: unknown } | undefined {
  if (typeof value === "string") {
    try {
      return identityObject(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as { title?: unknown; worktreeSlug?: unknown };
}

export function claudePermissionMode(
  mode: SessionRuntimeMode,
): NonNullable<SdkOptions["permissionMode"]> {
  switch (mode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
  }
}

export function createClaudeSdkProvider(deps: ClaudeSdkProviderDeps): ClaudeSdkProvider {
  return new ClaudeSdkProvider(deps);
}

// --- helpers ----------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sdkMcpServers(
  servers: NonNullable<SessionLibraryOverlayRuntime["claudeMcpServers"]>,
): Record<string, SdkMcpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, config]) => {
      const value = { ...config };
      delete value.enabled;
      delete value.transport;
      value.alwaysLoad = true;
      if (value.url) {
        value.type = value.type === "sse" ? "sse" : "http";
        delete value.command;
        delete value.args;
        delete value.env;
      }
      return [name, value as SdkMcpServerConfig];
    }),
  );
}

/** Prefer the persisted session override; retain legacy direct request support. */
function configModel(input: StartSessionInput): string | undefined {
  const configured =
    input.session.launchOptions?.model?.trim() || input.request.launchOptions?.model?.trim();
  if (configured) return configured;
  const model = (input.request as { model?: unknown }).model;
  return typeof model === "string" && model ? model : undefined;
}

function runtimePayloadCwd(binding: ProviderSessionBinding): string | undefined {
  const cwd = binding.runtimePayload?.cwd;
  return typeof cwd === "string" && cwd ? cwd : undefined;
}

/** Render an AskUserQuestion `input` into a single prompt for the composer. */
function askUserQuestionPrompt(input: Record<string, unknown>): string {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const lines = questions.filter(isRecord).map((question) => {
    const text = typeof question.question === "string" ? question.question : "";
    const options = Array.isArray(question.options)
      ? question.options
          .filter(isRecord)
          .map((option) => (typeof option.label === "string" ? option.label : ""))
          .filter((label) => label.length > 0)
      : [];
    return options.length > 0 ? `${text} (${options.join(" / ")})` : text;
  });
  const prompt = lines.filter((line) => line.length > 0).join("\n");
  return prompt || "The agent is asking for input.";
}

function claudeQuestions(input: Record<string, unknown>): RuntimeUserInputQuestion[] {
  return (Array.isArray(input.questions) ? input.questions : [])
    .filter(
      (question): question is Record<string, unknown> => !!question && typeof question === "object",
    )
    .map((question, index) => ({
      id: String(index),
      header: typeof question.header === "string" ? question.header : `Question ${index + 1}`,
      question: typeof question.question === "string" ? question.question : "",
      isOther: true,
      options: Array.isArray(question.options)
        ? question.options
            .filter(
              (option): option is { label: string; description: string } =>
                !!option && typeof option === "object" && typeof option.label === "string",
            )
            .map((option) => ({ label: option.label, description: option.description ?? "" }))
        : [],
    }));
}

export async function claudeStructuredContent(
  input: StructuredTurnInput,
): Promise<SDKUserMessage["message"]["content"]> {
  const content: Exclude<SDKUserMessage["message"]["content"], string> = [
    { type: "text", text: input.text },
  ];
  for (const attachment of input.attachments ?? []) {
    const match = attachment.url?.match(/^data:([^;,]+);base64,(.+)$/s);
    const mime = attachment.mimeType ?? match?.[1] ?? "image/png";
    if (attachment.type === "image" || attachment.type === "local_image") {
      if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime))
        throw new Error("Unsupported Claude image type.");
      const data = attachment.path
        ? (await readFile(attachment.path)).toString("base64")
        : match?.[2];
      if (!data) throw new Error("Claude images require local files or base64 data URLs.");
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: mime as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
          data,
        },
      });
    } else if (attachment.path && mime === "application/pdf") {
      content.push({
        type: "document",
        source: {
          type: "base64",
          media_type: mime,
          data: (await readFile(attachment.path)).toString("base64"),
        },
      });
    } else if (attachment.path && (mime.startsWith("text/") || mime === "application/json")) {
      content.push({
        type: "text",
        text: `File: ${attachment.name ?? attachment.path}\n${await readFile(attachment.path, "utf8")}`,
      });
    } else throw new Error("Unsupported Claude attachment.");
  }
  return content;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function claudeMessageAliases(binding: ProviderSessionBinding): Record<string, string> {
  const value = binding.runtimePayload?.claudeMessageAliases;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
