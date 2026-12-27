import { MAESTRO_TOOLS, ProviderTurnNotSentError } from "@agent-canvas/shared";
import { maestroInstructions } from "../../../maestro/instructions";
import { CodexUserMessageIdentity } from "./codex-user-message-identity";
import { codexProcessIdentity, trackCodexProcess } from "../../../codex-runtime/processes";
import type { NativeTurnReconciliation } from "@agent-canvas/shared";
import { isKnownCodexNotification } from "./codex-known-notifications";
import { prepareCodexHome, providerEnvironment } from "./codex-home-layout";
import { mcpForm, mcpFormQuestions, mcpFormResponse, type McpForm } from "./codex-mcp-elicitation";
import { spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalAdapterResult, ApprovalOccurrence } from "@agent-canvas/shared";
import type { Readable, Writable } from "node:stream";
import type {
  FilesystemContextRecord,
  ProviderCatalog,
  StructuredTurnInput,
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
import { commandPath } from "../../../system/commands";
import type { SessionLibraryOverlayRuntime } from "../../session-library-overlay";
import {
  CODEX_RUNTIME_AUTH_ENV_KEYS,
  projectRuntimeEnvironment,
} from "../../agent-runtime-environment";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import {
  buildApprovalResult,
  classifyCodexServerRequest,
  mapCodexAppServerNotification,
  mapThreadItem,
  runtimeEventBase,
} from "./codex-notification-mappers";
import { JsonRpcStdioClient, type JsonRpcId } from "./json-rpc-stdio-client";
import type { ThreadItem } from "./protocol/v2/ThreadItem";
import type { ModelReroutedNotification } from "./protocol/v2/ModelReroutedNotification";
import { codexAppServerArgs } from "./codex-launch-args";
import { CodexStderrTail, capturePrivateCodexStderr } from "./codex-stderr-tail";
import { synthesizeSessionIdentityWithHarness } from "../../session-identity";
import { workflowAuthoringInstructions } from "../../../workflow/authoring-instructions";

/**
 * A spawned `codex app-server` process, reduced to the surface this provider
 * needs. Node's `ChildProcess` satisfies it, and tests can inject a fake.
 */
export type SpawnedAppServer = {
  stdin: Pick<Writable, "write">;
  stdout: Pick<Readable, "on">;
  stderr?: Pick<Readable, "on"> | null;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
  pid?: number;
};

export type CodexAppServerProviderDeps = {
  sessionAuthenticationMode?: (session: SessionRecord) => "host-login" | undefined;
  sessionAuthentication?: (
    session: SessionRecord,
  ) => Promise<import("../../../deployment/service").ChatGptRuntimeAuthorization | undefined>;
  sessionModels?: (session: SessionRecord) => Promise<ProviderCatalog["models"] | undefined>;
  onUsageLimit?: (sessionId: string) => void;
  instance: ProviderInstanceRecord;
  lookupSession: (sessionId: string) => SessionRecord | undefined;
  /** Override the spawned process (tests inject a fake; defaults to real codex). */
  spawnAppServer?: (cwd: string, env?: NodeJS.ProcessEnv, args?: string[]) => SpawnedAppServer;
  /** Optional path to the codex binary (defaults to resolving `codex` on PATH). */
  codexBinaryPath?: string;
  /** Persist the session's status field (event records flow via `onEvent`). */

  /** Persist the native thread id as the session's resume identity. */
  updateAdapterSessionId?: (sessionId: string, adapterSessionId: string) => void;
  updateRuntimeMetadata?: (
    sessionId: string,
    metadata: {
      reportedModel?: string;
      modelProvider?: string;
      maestroToolProfile?: MaestroToolProfile;
    },
  ) => void;
  libraryOverlayFor?: (session: SessionRecord) => SessionLibraryOverlayRuntime | undefined;
  /** Derived from daemon-owned Maestro conversations, never launch request fields. */
  maestroSessionProfile?: (session: SessionRecord) => { model: string } | undefined;
  now?: () => string;
  clientVersion?: string;
  /** Dependency injection for bounded transport-fault acceptance; production defaults to 60 seconds. */
  turnStartTimeoutMs?: number;
};

const CAPABILITIES: ProviderCapabilities = {
  interrupt: true,
  structuredApprovals: true,
  modelSelection: true,
  threadRead: true,
  threadRollback: true,
  nativeResume: true,
  terminalSurface: false,
};

const HANDSHAKE_TIMEOUT_MS = 20_000;
export const CHATGPT_PLAN_CODEX_SETTINGS = [
  'model_provider="openai_chatgpt_plan"',
  'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
  'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
  'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
  'model_providers.openai_chatgpt_plan.wire_api="responses"',
  "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
  "model_providers.openai_chatgpt_plan.supports_websockets=false",
  'shell_environment_policy.exclude=["ACCESS_TOKEN", "OPENAI_API_KEY", "CHATGPT_ACCESS_TOKEN"]',
  'web_search="disabled"',
  "features.tool_search=false",
];
const REQUEST_TIMEOUT_MS = 60_000;
const OBSERVED_EVENT_CAP = 500;
type MaestroToolProfile = {
  sandbox: string;
  approvalPolicy: string;
  disabledFeatures: string[];
  tools: string[];
};
export const MAESTRO_CODEX_RESTRICTIONS = [
  "features.shell_tool=false",
  "features.unified_exec=false",
  "features.multi_agent=false",
  "features.js_repl=false",
  "features.code_mode=false",
  "features.apply_patch_freeform=false",
  "features.enable_mcp_apps=false",
  "features.apps=false",
  "features.browser_use=false",
  "features.computer_use=false",
  "features.image_generation=false",
  "features.hooks=false",
  "features.multi_agent_v2=false",
  "features.plugins=false",
  "features.skill_mcp_dependency_install=false",
  "features.view_image=false",
  'web_search="disabled"',
  'sandbox_mode="read-only"',
  'approval_policy="never"',
] as const;

type RuntimeEventVariant = import("@agent-canvas/shared").BareRuntimeEvent;

type ConnectionOptions = {
  nativeHostLogin?: boolean;
  chatGptPlan?: boolean;
  forkSource?: { threadId: string; path: string };
  planModels?: () => Promise<ProviderCatalog["models"] | undefined>;
  onUsageLimit?: () => void;
  maestroSessionProfile?: { model: string };
  instanceConfig: Record<string, unknown>;
  workflowAuthoring?: boolean;
  clientVersion: string;
  turnStartTimeoutMs?: number;

  updateAdapterSessionId?: (sessionId: string, adapterSessionId: string) => void;
  updateRuntimeMetadata?: CodexAppServerProviderDeps["updateRuntimeMetadata"];
};

/**
 * A single Codex app-server session: one spawned process, one JSON-RPC stdio
 * client, and one native thread. Owns the initialize -> thread/start|resume
 * handshake, turn dispatch, structured approvals, and thread read/rollback.
 */
class CodexAppServerConnection {
  threadId?: string;
  currentTurnId?: string;
  readonly ready: Promise<void>;
  async assertRefreshable(): Promise<void> {
    await this.ready;
    const localBusy = () =>
      this.stopRequested ||
      this.settled ||
      this.dispatching ||
      this.currentTurnId ||
      this.compaction ||
      this.pendingApprovals.size ||
      this.pendingUserInputs.size ||
      this.asyncQuestions.size ||
      this.childActiveTurns.size;
    if (localBusy() || !this.threadId)
      throw new Error("Codex still has active or unresolved work.");
    const revision = this.statusRevision;
    for (const threadId of new Set([this.threadId, ...this.childOrigins.keys()])) {
      const status = (await this.client.request(
        "thread/read",
        { threadId, includeTurns: false },
        { timeoutMs: 5000 },
      )) as { thread?: { status?: { type?: string } } };
      const terminals = (await this.client.request(
        "thread/backgroundTerminals/list",
        { threadId },
        { timeoutMs: 5000 },
      )) as { data?: unknown[]; nextCursor?: string | null };
      if (
        status.thread?.status?.type !== "idle" ||
        !Array.isArray(terminals.data) ||
        terminals.data.length ||
        terminals.nextCursor
      )
        throw new Error(
          "Codex runtime has background work or its idle state could not be verified.",
        );
    }
    const diagnostics = this.client.diagnostics();
    if (
      this.statusRevision !== revision ||
      localBusy() ||
      diagnostics.pendingCount ||
      diagnostics.uncertain.length ||
      diagnostics.unknownEvents ||
      diagnostics.decodeFailures ||
      diagnostics.malformedFrames
    )
      throw new Error("Codex runtime changed or its activity could not be verified.");
  }
  runtimeIdentity() {
    return codexProcessIdentity(this.child);
  }

  private readonly client: JsonRpcStdioClient;
  private readonly stderrTail = new CodexStderrTail();
  private readonly approvalBindingId = crypto.randomUUID();
  private readonly pendingApprovals = new Map<
    string,
    {
      id: JsonRpcId;
      approvalMethod: string;
      approvalId: string;
      params: Record<string, unknown>;
      responding?: boolean;
    }
  >();
  private readonly pendingUserInputs = new Map<
    string,
    {
      id: JsonRpcId;
      questionIds: string[];
      mcpForm?: McpForm;
      responding?: boolean;
      scope: Pick<RuntimeEvent, "threadId" | "turnId" | "parentThreadId" | "parentTurnId">;
    }
  >();
  private readonly asyncQuestions = new Map<
    string,
    Extract<RuntimeEvent, { type: "user_input_request" }>
  >();
  private readonly resolvedAsyncQuestions = new Set<string>();
  private readonly answeringAsyncQuestions = new Set<string>();
  private readonly completedTurns = new Set<string>();
  private readonly childActiveTurns = new Map<string, string>();
  private dispatching = false;
  private compaction?: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    turnId?: string;
  };
  private readonly childOrigins = new Map<
    string,
    { parentThreadId: string; parentTurnId: string }
  >();
  private readonly turnSubmissions = new Map<string, string>();
  private readonly userMessageIdentity = new CodexUserMessageIdentity();
  private cwd?: string;
  private readonly observed: RuntimeEvent[] = [];
  private resolveReady!: () => void;
  private rejectReady!: (reason: unknown) => void;
  private stopRequested = false;
  private settled = false;
  private resolveExited!: () => void;
  private readonly exited: Promise<void>;
  private activeRuntimeMetadata: { reportedModel?: string; modelProvider?: string } = {};
  private historyMode: "legacy" | "paginated" = "legacy";
  private statusRevision = 0;
  private readonly threadStatusRevisions = new Map<string, number>();
  private readonly threadStatusFingerprints = new Map<string, string>();

  constructor(
    private readonly sessionId: string,
    private readonly child: SpawnedAppServer,
    private readonly emit: (event: RuntimeEvent) => void,
    private readonly envelope: () => RuntimeEventEnvelope,
    private readonly options: ConnectionOptions,
  ) {
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // `ready` is awaited internally but may never be awaited externally; a failed
    // handshake surfaces as an event, so swallow the rejection to avoid an
    // unhandled-rejection warning.
    this.ready.catch(() => undefined);

    this.client = new JsonRpcStdioClient({
      stdin: child.stdin,
      stdout: child.stdout,
      onExit: (handler) => child.on("exit", handler),
    });
    this.client.onNotification((method, params) => this.onNotification(method, params));
    this.client.onServerRequest((method, id, params) => this.onServerRequest(method, id, params));
    child.stderr?.on("data", (chunk: unknown) => this.stderrTail.push(chunk));
    child.stderr?.on("error", () => undefined);
    child.on("exit", (code) => this.onExit(code));
    // A spawn that never got off the ground reports on `error`, not `exit`, and
    // an unlistened `error` event is an uncaught exception that ends the daemon
    // rather than the session.
    child.on("error", (error) =>
      this.fail(`Failed to spawn the Codex app-server: ${errorMessage(error)}`),
    );
  }

  /** Run the handshake and, if a prompt is present, dispatch the first turn. */
  async start(input: StartSessionInput): Promise<void> {
    const cwd = input.context.path;
    this.cwd = cwd;
    try {
      await this.client.request(
        "initialize",
        {
          clientInfo: {
            name: "agent-canvas",
            title: "Agent Canvas",
            version: this.options.clientVersion,
          },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS },
      );
      // Documented handshake completion (ClientNotification "initialized").
      this.client.notify("initialized");

      if (this.options.nativeHostLogin) {
        let result: { account?: { type?: string } | null };
        try {
          result = (await this.client.request(
            "account/read",
            { refreshToken: true },
            { timeoutMs: HANDSHAKE_TIMEOUT_MS },
          )) as { account?: { type?: string } | null };
        } catch {
          throw new Error(
            "Codex host login could not be refreshed. Repair codex login on the Mac Mini, then retry this session.",
          );
        }
        if (result.account?.type !== "chatgpt")
          throw new Error(
            "Codex host login is unavailable. Run codex login on the Mac Mini, then retry this session.",
          );
      }

      const resumeId = input.session.adapterSessionId;
      const overrides: Record<string, unknown> = this.options.maestroSessionProfile
        ? {
            model: this.options.maestroSessionProfile.model,
            sandbox: "read-only",
            approvalPolicy: "never",
            approvalsReviewer: "user",
            developerInstructions: maestroInstructions(),
          }
        : threadConfigFrom(this.options.instanceConfig, input.request.launchOptions);
      if (this.options.chatGptPlan) overrides.modelProvider = "openai_chatgpt_plan";
      if (this.options.workflowAuthoring)
        Object.assign(overrides, {
          sandbox: "read-only",
          runtimeWorkspaceRoots: [cwd],
          environments: [],
          developerInstructions: workflowAuthoringInstructions(),
          config: {
            ...(overrides.config as Record<string, unknown>),
            web_search: "disabled",
            tools: {
              apply_patch: { enabled: false },
              exec_command: { enabled: false },
              shell: { enabled: false },
              view_image: { enabled: false },
              update_plan: { enabled: true },
            },
          },
        });
      const statusRevision = this.statusRevision;
      const result = this.options.forkSource
        ? await this.client.request(
            "thread/fork",
            { ...this.options.forkSource, cwd, ...overrides },
            { timeoutMs: HANDSHAKE_TIMEOUT_MS },
          )
        : resumeId
          ? await this.client.request(
              "thread/resume",
              { threadId: resumeId, ...overrides },
              { timeoutMs: HANDSHAKE_TIMEOUT_MS },
            )
          : await this.client.request(
              "thread/start",
              { cwd, ...overrides },
              { timeoutMs: HANDSHAKE_TIMEOUT_MS },
            );

      const returnedThreadId = threadIdFromResult(result);
      if (resumeId && returnedThreadId && returnedThreadId !== resumeId)
        throw new Error(
          "Codex resumed a different native thread; the saved binding was preserved.",
        );
      this.threadId = returnedThreadId ?? resumeId;
      this.historyMode =
        (result as { thread?: { historyMode?: string } }).thread?.historyMode === "paginated"
          ? "paginated"
          : "legacy";
      if (this.threadId) {
        for (const turn of (
          result as { thread?: { turns?: Array<{ id: string; items?: ThreadItem[] }> } }
        ).thread?.turns ?? [])
          this.userMessageIdentity.seedTurn(this.threadId, turn.id, turn.items ?? []);
        this.options.updateAdapterSessionId?.(this.sessionId, this.threadId);
      }
      this.activeRuntimeMetadata = runtimeMetadataFromThreadResult(result);
      this.options.updateRuntimeMetadata?.(this.sessionId, this.activeRuntimeMetadata);
      if (this.options.maestroSessionProfile) {
        const maestroToolProfile = await this.verifyMaestroToolProfile(result);
        this.options.updateRuntimeMetadata?.(this.sessionId, {
          ...this.activeRuntimeMetadata,
          maestroToolProfile,
        });
      }
      this.emitEvent({ type: "session_status", status: "running" });
      this.observeThreadResult(result, statusRevision);
      // Keep the provider-native thread title aligned with Agent Canvas. This
      // is best-effort so an older app-server cannot make session launch fail.
      // Finish before releasing queued renames so the initial title cannot
      // overwrite a user rename while the new rollout is being persisted.
      await this.renameThread(input.session.title).catch((error) => {
        this.emitEvent({ type: "error", message: errorMessage(error), fatal: false });
      });
      this.resolveReady();

      const prompt = input.request.prompt?.trim();
      if (input.request.initialInput) await this.dispatchTurn(input.request.initialInput);
      else if (prompt) await this.dispatchTurn({ text: prompt });
    } catch (error) {
      this.rejectReady(error);
      this.fail(errorMessage(error));
    }
  }

  async sendTurn(text: string): Promise<void> {
    try {
      await this.ready;
      await this.dispatchTurn({ text });
    } catch (error) {
      this.emitEvent({ type: "error", message: errorMessage(error), fatal: false });
    }
  }

  private async verifyMaestroToolProfile(threadResult: unknown): Promise<MaestroToolProfile> {
    const policy = threadResult as { sandbox?: { type?: string }; approvalPolicy?: string };
    if (policy.sandbox?.type !== "readOnly" || policy.approvalPolicy !== "never")
      throw new Error(
        "Codex did not enforce Maestro's read-only sandbox and denied approval policy.",
      );
    const result = (await this.client.request(
      "config/read",
      { includeLayers: false },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS },
    )) as { config?: { features?: Record<string, unknown>; web_search?: string } };
    const disabledFeatures = MAESTRO_CODEX_RESTRICTIONS.filter((setting) =>
      setting.startsWith("features."),
    ).map((setting) => setting.slice(9).split("=")[0]!);
    for (const feature of disabledFeatures) {
      if (result.config?.features?.[feature] !== false)
        throw new Error(`Codex did not disable the Maestro feature ${feature}.`);
    }
    if (result.config?.web_search !== "disabled")
      throw new Error("Codex did not disable Maestro web search.");
    const inventory = (await this.client.request(
      "mcpServerStatus/list",
      { threadId: this.threadId, limit: 100 },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS },
    )) as {
      data?: {
        name: string;
        tools: Record<string, unknown>;
        resources?: unknown[];
        resourceTemplates?: unknown[];
      }[];
      nextCursor?: string | null;
    };
    if (
      inventory.nextCursor ||
      inventory.data?.length !== 1 ||
      inventory.data[0]?.name !== "maestro"
    )
      throw new Error(
        `Codex exposed an unexpected Maestro MCP server inventory: ${JSON.stringify(inventory.data?.map((server) => server.name))}.`,
      );
    const server = inventory.data[0];
    const tools = Object.keys(server.tools)
      .map((name) => name.split("__").at(-1)!)
      .sort();
    if (
      JSON.stringify(tools) !== JSON.stringify([...MAESTRO_TOOLS].sort()) ||
      server.resources?.length ||
      server.resourceTemplates?.length
    )
      throw new Error("Codex exposed an unexpected Maestro MCP tool or resource inventory.");
    return { sandbox: "readOnly", approvalPolicy: "never", disabledFeatures, tools };
  }

  async sendStructuredTurn(input: StructuredTurnInput): Promise<void> {
    await this.ready;
    await this.dispatchTurn(input);
  }

  private async dispatchTurn(input: StructuredTurnInput): Promise<void> {
    if (!this.threadId) throw new Error("Codex thread is not ready.");
    if (this.dispatching || this.currentTurnId || this.compaction)
      throw new Error("A Codex turn is already active.");
    this.dispatching = true;
    const submittedThreadId = this.threadId;
    try {
      const admit = (result: unknown) => {
        const turnId = turnIdFromResult(result);
        const returnedThread =
          result && typeof result === "object"
            ? (result as { threadId?: unknown }).threadId
            : undefined;
        if (
          !turnId ||
          this.stopRequested ||
          this.settled ||
          this.threadId !== submittedThreadId ||
          (returnedThread !== undefined && returnedThread !== submittedThreadId)
        )
          return false;
        if (input.submissionId) {
          this.turnSubmissions.set(turnId, input.submissionId);
          if (this.turnSubmissions.size > 100)
            this.turnSubmissions.delete(this.turnSubmissions.keys().next().value!);
        }
        if (!this.completedTurns.has(turnId)) this.currentTurnId = turnId;
        this.emitEvent({
          type: "message_chunk",
          role: "user",
          text: input.text,
          submissionId: input.submissionId,
          contentMode: "snapshot",
          threadId: this.threadId,
          turnId,
          itemId: `user:${turnId}`,
          nativeItemId: this.userMessageIdentity.initialNativeItemId(submittedThreadId, turnId),
          streamId: `user:${turnId}:message`,
        });
        return true;
      };
      const result = await this.client.request(
        "turn/start",
        buildCodexTurnParams(this.threadId, input, this.activeRuntimeMetadata.reportedModel),
        { timeoutMs: this.options.turnStartTimeoutMs ?? REQUEST_TIMEOUT_MS, onLateResult: admit },
      );
      if (!admit(result))
        throw new Error("Codex turn admission did not provide a valid root turn identity.");
    } finally {
      this.dispatching = false;
    }
  }

  async discoverCatalog(): Promise<ProviderCatalog> {
    await this.ready;
    const catalog = await readCodexCatalog(
      this.client,
      this.cwd,
      this.activeRuntimeMetadata.reportedModel,
    );
    const planModels = await this.options.planModels?.();
    if (planModels) {
      catalog.models = planModels;
      catalog.currentModel = planModels.some((model) => model.id === catalog.currentModel)
        ? catalog.currentModel
        : planModels[0]?.id;
    }
    catalog.metadata = {
      ...catalog.metadata,
      protocolDiagnostics: this.client.diagnostics(),
      codexRuntime: this.runtimeIdentity(),
    };
    this.emitEvent({ type: "provider_catalog", catalog });
    return catalog;
  }

  async forkSource(): Promise<{ threadId: string; path: string }> {
    await this.assertRefreshable();
    const result = (await this.client.request(
      "thread/read",
      { threadId: this.threadId, includeTurns: false },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    )) as { thread?: { id?: string; path?: string } };
    if (!this.threadId || result.thread?.id !== this.threadId || !result.thread.path)
      throw new Error("The parent native thread has no saved rollout for forking.");
    return { threadId: this.threadId, path: result.thread.path };
  }

  async compact(): Promise<void> {
    await this.ready;
    if (this.currentTurnId || this.dispatching || this.compaction)
      throw new Error("Cannot compact during an active Codex turn.");
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Codex compaction completion is still unknown.")),
        180_000,
      );
      this.compaction = { resolve, reject, timer };
    });
    void completed.catch(() => undefined);
    // Register the terminal boundary before RPC admission; notifications can arrive first.
    try {
      await this.client.request(
        "thread/compact/start",
        { threadId: this.threadId },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      );
      await completed;
    } catch (error) {
      this.rejectCompaction(error);
      throw error;
    }
  }

  private rejectCompaction(error: unknown): void {
    if (this.compaction) {
      clearTimeout(this.compaction.timer);
      this.compaction.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async respondToUserInput(
    requestId: string,
    answers: Record<string, string[]> | string,
  ): Promise<void> {
    if (requestId.startsWith("codex-async:")) return this.answerAsyncQuestion(requestId, answers);
    const pending = this.pendingUserInputs.get(requestId);
    if (!pending) throw new Error("User input request is no longer pending.");
    if (pending.responding) throw new Error("User input response is already being sent.");
    let values: Record<string, string[]>;
    if (typeof answers !== "string") values = answers;
    else if (pending.questionIds.length === 1) values = { [pending.questionIds[0]!]: [answers] };
    else {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(answers);
      } catch {
        throw new Error("This request requires an answer for each question.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("This request requires an answer for each question.");
      values = Object.fromEntries(
        Object.entries(parsed).map(([id, value]) => [
          id,
          typeof value === "string" ? [value] : value,
        ]),
      ) as Record<string, string[]>;
    }
    if (
      Object.keys(values).length !== pending.questionIds.length ||
      pending.questionIds.some(
        (id) =>
          !Array.isArray(values[id]) ||
          !values[id]!.every((value) => typeof value === "string" && value.trim()),
      )
    )
      throw new Error("Missing question answers.");
    pending.responding = true;
    try {
      await this.client.respond(
        pending.id,
        pending.mcpForm
          ? mcpFormResponse(pending.mcpForm, values)
          : {
              answers: Object.fromEntries(
                pending.questionIds.map((id) => [id, { answers: values[id] }]),
              ),
            },
      );
      if (this.pendingUserInputs.get(requestId) === pending) {
        this.pendingUserInputs.delete(requestId);
        this.emitEvent({ type: "user_input_resolved", requestId, ...pending.scope });
      }
    } catch (error) {
      pending.responding = false;
      throw error;
    }
  }

  private async requireAsyncQuestion(requestId: string) {
    await this.ready;
    if (this.resolvedAsyncQuestions.has(requestId))
      throw new Error("Asynchronous question is already resolved.");
    if (!this.asyncQuestions.has(requestId)) {
      for (const event of await this.fetchThreadHistory())
        if (event.type === "user_input_request" && event.responseMode === "message")
          this.asyncQuestions.set(event.requestId, event);
    }
    let question = this.asyncQuestions.get(requestId);
    if (!question) {
      const target = /^codex-async:([^:]+):/.exec(requestId)?.[1];
      if (target && target !== this.threadId) {
        await this.requireDescendantThread(target);
        for (const event of await this.fetchThreadHistory(target))
          if (event.type === "user_input_request" && event.responseMode === "message")
            this.asyncQuestions.set(event.requestId, event);
        question = this.asyncQuestions.get(requestId);
      }
    }
    if (!question) throw new Error("Asynchronous question is not present in native history.");
    if (question.threadId !== this.threadId) await this.requireDescendantThread(question.threadId!);
    return question;
  }
  private async requireDescendantThread(target: string): Promise<void> {
    const visited = new Set<string>();
    let id: string | null | undefined = target;
    for (let depth = 0; id && depth < 32; depth++) {
      if (id === this.threadId) return;
      if (visited.has(id)) break;
      visited.add(id);
      const result = (await this.client.request(
        "thread/read",
        { threadId: id, includeTurns: true },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      )) as {
        thread?: { parentThreadId?: string | null; turns?: Array<{ id: string; status?: string }> };
      };
      const active = result.thread?.turns?.find((turn) => turn.status === "inProgress");
      if (active) this.childActiveTurns.set(id, active.id);
      else this.childActiveTurns.delete(id);
      id = result.thread?.parentThreadId;
    }
    throw new Error("Question does not belong to this native thread tree.");
  }

  private async answerAsyncQuestion(
    requestId: string,
    answers: Record<string, string[]> | string,
  ): Promise<void> {
    const question = await this.requireAsyncQuestion(requestId);
    if (this.answeringAsyncQuestions.has(requestId))
      throw new Error("Asynchronous answer is already being delivered.");
    const values =
      typeof answers === "string" && question.questions?.length === 1
        ? { [question.questions[0]!.id]: [answers] }
        : answers;
    if (typeof values === "string" || question.questions?.some((q) => !Array.isArray(values[q.id])))
      throw new Error("Answer every asynchronous question.");
    const text = (question.questions ?? [])
      .map((q) => `${q.question}\n${values[q.id]!.join("\n")}`)
      .join("\n\n");
    this.answeringAsyncQuestions.add(requestId);
    try {
      const child = question.threadId !== this.threadId;
      const targetTurnId = child
        ? this.childActiveTurns.get(question.threadId!)
        : this.currentTurnId;
      if (targetTurnId)
        await this.client.request(
          "turn/steer",
          {
            threadId: question.threadId,
            expectedTurnId: targetTurnId,
            input: [{ type: "text", text, text_elements: [] }],
          },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        );
      else if (child) {
        const result = (await this.client.request(
          "turn/start",
          { threadId: question.threadId, input: [{ type: "text", text, text_elements: [] }] },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        )) as { turn?: { id?: string } };
        if (!result.turn?.id) throw new Error("Codex did not acknowledge the child answer turn.");
        this.emitEvent({
          type: "message_chunk",
          role: "user",
          text,
          contentMode: "snapshot",
          threadId: question.threadId,
          parentThreadId:
            question.parentThreadId ?? this.childOrigins.get(question.threadId!)?.parentThreadId,
          parentTurnId:
            question.parentTurnId ?? this.childOrigins.get(question.threadId!)?.parentTurnId,
          turnId: result.turn.id,
          itemId: `user:${result.turn.id}`,
          nativeItemId: this.userMessageIdentity.initialNativeItemId(
            question.threadId!,
            result.turn.id,
          ),
          streamId: `user:${result.turn.id}:message`,
        });
      } else await this.sendStructuredTurn({ text });
      this.resolveAsyncQuestion(requestId);
    } finally {
      this.answeringAsyncQuestions.delete(requestId);
    }
  }
  async dismissUserInput(requestId: string): Promise<void> {
    await this.requireAsyncQuestion(requestId);
    if (this.answeringAsyncQuestions.has(requestId))
      throw new Error("Asynchronous answer is being delivered.");
    this.resolveAsyncQuestion(requestId);
  }
  private resolveAsyncQuestion(requestId: string) {
    const question = this.asyncQuestions.get(requestId);
    this.asyncQuestions.delete(requestId);
    this.resolvedAsyncQuestions.add(requestId);
    this.emitEvent({
      type: "user_input_resolved",
      requestId,
      ...(question ? this.requestScope(question) : {}),
    });
  }

  async interrupt(expectedTurnId?: string): Promise<void> {
    if (expectedTurnId && expectedTurnId !== this.currentTurnId) return;
    if (!this.threadId || !this.currentTurnId) return;
    try {
      await this.client.request("turn/interrupt", {
        threadId: this.threadId,
        turnId: expectedTurnId ?? this.currentTurnId,
      });
    } catch (error) {
      this.emitEvent({ type: "error", message: errorMessage(error), fatal: false });
    }
  }

  async rename(title: string): Promise<void> {
    await this.ready;
    await this.renameThread(title);
  }

  private async renameThread(title: string): Promise<void> {
    if (!this.threadId) return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.client.request(
          "thread/name/set",
          { threadId: this.threadId, name: title },
          { timeoutMs: HANDSHAKE_TIMEOUT_MS },
        );
        return;
      } catch (error) {
        // Codex 0.153 can acknowledge thread/start before flushing its rollout.
        // Retry only that persistence race; other rename failures remain visible.
        if (
          this.stopRequested ||
          attempt >= 4 ||
          !/rollout at .+ is empty/u.test(errorMessage(error))
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }

  async respondToApproval(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): Promise<ApprovalAdapterResult> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return { status: "not_found" };
    if (pending.responding) return { status: "stale" };
    if (
      occurrence &&
      (occurrence.bindingId !== this.approvalBindingId ||
        occurrence.approvalId !== pending.approvalId)
    )
      return { status: "stale" };
    const response = buildApprovalResult(
      pending.approvalMethod,
      decision,
      pending.params,
      choiceId,
    );
    pending.responding = true;
    await this.client.respond(pending.id, response);
    if (this.pendingApprovals.get(requestId) === pending) this.pendingApprovals.delete(requestId);
    const suffix = note?.trim() ? `: ${note.trim()}` : "";
    this.emitEvent({
      type: "notice",
      text: `Approval ${decision === "allow" ? "allowed" : "denied"}${suffix}.`,
    });
    return { status: "accepted" };
  }

  hasPendingRequest(requestId: string): boolean {
    return (
      !this.settled &&
      !this.stopRequested &&
      (this.pendingApprovals.has(requestId) || this.pendingUserInputs.has(requestId))
    );
  }

  /** The observed canonical event log for this session (bounded). */
  observedEvents(): RuntimeEvent[] {
    return [...this.observed];
  }

  /** Real `thread/read` RPC mapped to canonical events (async by nature). */
  async fetchThreadHistory(targetThreadId = this.threadId): Promise<RuntimeEvent[]> {
    if (!targetThreadId) return [];
    const statusRevision = this.statusRevision;
    const result = await this.client.request("thread/read", {
      threadId: targetThreadId,
      includeTurns: true,
    });
    this.observeThreadResult(result, statusRevision);
    const thread = (result as { thread?: { turns?: Array<{ id?: string; items?: ThreadItem[] }> } })
      .thread;
    const b = runtimeEventBase(this.envelope());
    const events: RuntimeEvent[] = [];
    for (const turn of thread?.turns ?? []) {
      if (turn.id) this.userMessageIdentity.seedTurn(targetThreadId, turn.id, turn.items ?? []);
      for (const item of turn.items ?? []) {
        events.push(
          ...mapThreadItem(item, "completed", b, { threadId: targetThreadId, turnId: turn.id }).map(
            (event) => this.userMessageIdentity.project(event),
          ),
        );
      }
    }
    return events;
  }

  async rollback(numTurns: number): Promise<{ retainedTurnIds: string[] }> {
    await this.ready;
    if (!this.threadId) throw new Error("Codex thread is not ready.");
    if (!Number.isSafeInteger(numTurns) || numTurns < 1)
      throw new Error("Rewind requires a positive number of turns.");
    if (this.currentTurnId || this.dispatching || this.compaction)
      throw new Error("Cannot rewind during an active Codex turn.");
    if (this.historyMode === "paginated") {
      // Codex 0.153 replaces numTurns rollback with an exclusive turn boundary.
      let cursor: string | null = null;
      let remaining = numTurns;
      let beforeTurnId: string | undefined;
      do {
        const page = (await this.client.request(
          "thread/turns/list",
          {
            threadId: this.threadId,
            sortDirection: "desc",
            limit: Math.min(remaining, 100),
            cursor,
          },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        )) as { data: Array<{ id: string }>; nextCursor: string | null };
        for (const turn of page.data) {
          beforeTurnId = turn.id;
          if (--remaining === 0) break;
        }
        cursor = page.nextCursor;
      } while (remaining > 0 && cursor);
      if (!beforeTurnId) throw new Error("Codex thread has no turns to roll back.");
      await this.client.request(
        "thread/revert",
        { threadId: this.threadId, beforeTurnId },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      );
    } else {
      await this.client.request(
        "thread/rollback",
        { threadId: this.threadId, numTurns },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      );
    }
    const retainedTurnIds = await this.readNativeTurnIds();
    const retained = new Set(retainedTurnIds);
    this.observed.splice(
      0,
      this.observed.length,
      ...this.observed.filter(
        (event) => !event.turnId || event.parentThreadId || retained.has(event.turnId),
      ),
    );
    this.emitEvent({ type: "notice", text: `Rolled back ${numTurns} turn(s).` });
    return { retainedTurnIds };
  }

  async reconcileNativeTurn(turnId: string): Promise<NativeTurnReconciliation> {
    await this.ready;
    if (!this.threadId) return { state: "unknown", reason: "Codex thread is unavailable." };
    type NativeTurn = { id: string; status?: string; items?: ThreadItem[]; itemsView?: string };
    let turn: NativeTurn | undefined;
    // Never accept a partial recovery as terminal: exceptionally large native
    // histories remain fenced for explicit recovery rather than monopolizing ingress.
    const maxPages = 1_000,
      maxItems = 100_000;
    if (this.historyMode === "paginated") {
      let cursor: string | null = null,
        pages = 0;
      const seenCursors = new Set<string>();
      do {
        if (++pages > maxPages)
          return {
            state: "unknown",
            reason: "Codex turn history exceeds the bounded recovery page limit.",
          };
        const page = (await this.client.request(
          "thread/turns/list",
          { threadId: this.threadId, sortDirection: "desc", limit: 100, cursor },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        )) as { data: NativeTurn[]; nextCursor?: string | null };
        if (!Array.isArray(page.data) || page.data.length > 100)
          return {
            state: "unknown",
            reason: "Codex turn history returned an invalid or oversized page.",
          };
        turn = page.data.find((candidate) => candidate.id === turnId);
        if (!turn && page.nextCursor != null && typeof page.nextCursor !== "string")
          return { state: "unknown", reason: "Codex turn history returned an invalid cursor." };
        cursor = page.nextCursor ?? null;
        if (!turn && cursor && seenCursors.has(cursor))
          return { state: "unknown", reason: "Codex turn history pagination did not advance." };
        if (cursor) seenCursors.add(cursor);
      } while (!turn && cursor);
    } else {
      const statusRevision = this.statusRevision;
      const result = (await this.client.request(
        "thread/read",
        { threadId: this.threadId, includeTurns: true },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      )) as { thread?: { turns?: NativeTurn[] } };
      this.observeThreadResult(result, statusRevision);
      turn = result.thread?.turns?.find((candidate) => candidate.id === turnId);
    }
    if (!turn)
      return {
        state: "unknown",
        reason: "The exact turn is absent from native Codex history; its outcome is not inferred.",
      };
    this.userMessageIdentity.seedTurn(this.threadId, turnId, turn.items ?? []);
    if (turn.status === "inProgress") {
      if (!this.currentTurnId || this.currentTurnId === turnId) this.currentTurnId = turnId;
      return { state: "active" };
    }
    if (turn.status !== "completed" && turn.status !== "failed" && turn.status !== "interrupted")
      return {
        state: "unknown",
        reason: "Codex did not provide a recognized exact-turn lifecycle state.",
      };
    if (
      this.historyMode === "paginated" &&
      (turn.itemsView === "summary" || turn.itemsView === "notLoaded")
    ) {
      const items: ThreadItem[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null,
        pages = 0;
      do {
        if (++pages > maxPages)
          return {
            state: "unknown",
            reason: "Codex exact-turn items exceed the bounded recovery page limit.",
          };
        const page = (await this.client.request(
          "thread/items/list",
          {
            threadId: this.threadId,
            turnId,
            sortDirection: "asc",
            limit: 100,
            cursor,
          },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        )) as { data?: Array<{ turnId?: string; item?: ThreadItem }>; nextCursor?: string | null };
        if (
          !Array.isArray(page.data) ||
          page.data.some(
            (entry) =>
              entry.turnId !== turnId ||
              !entry.item ||
              typeof entry.item.id !== "string" ||
              typeof entry.item.type !== "string",
          )
        )
          return {
            state: "unknown",
            reason: "Codex exact-turn item history was incomplete or belonged to another turn.",
          };
        if (page.data.length > 100 || items.length + page.data.length > maxItems)
          return {
            state: "unknown",
            reason: "Codex exact-turn items exceed the bounded recovery item limit.",
          };
        items.push(...page.data.map((entry) => entry.item!));
        if (page.nextCursor != null && typeof page.nextCursor !== "string")
          return {
            state: "unknown",
            reason: "Codex exact-turn item pagination returned an invalid cursor.",
          };
        cursor = page.nextCursor ?? null;
        if (cursor && seenCursors.has(cursor))
          return { state: "unknown", reason: "Codex exact-turn item pagination did not advance." };
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
      turn.items = items;
      turn.itemsView = "full";
      this.userMessageIdentity.seedTurn(this.threadId, turnId, items);
    }
    if (
      (this.historyMode === "paginated" || turn.itemsView !== undefined) &&
      turn.itemsView !== "full"
    )
      return { state: "unknown", reason: "Codex did not provide authoritative full turn items." };
    if (!Array.isArray(turn.items))
      return {
        state: "unknown",
        reason: "Native terminal turn did not include authoritative items.",
      };
    const base = runtimeEventBase(this.envelope());
    const events = turn.items.flatMap((item) =>
      mapThreadItem(item, "completed", base, { threadId: this.threadId, turnId }).map((event) =>
        this.userMessageIdentity.project(event),
      ),
    );
    const assistantTextSnapshot = events
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "message_chunk" }> =>
          event.type === "message_chunk" && event.role === "assistant",
      )
      .map((event) => event.text)
      .join("\n");
    if (this.currentTurnId === turnId) this.currentTurnId = undefined;
    return { state: turn.status, threadId: this.threadId, turnId, assistantTextSnapshot, events };
  }

  async readNativeTurnIds(): Promise<string[]> {
    await this.ready;
    if (!this.threadId) throw new Error("Codex thread is not ready.");
    const retainedTurnIds: string[] = [];
    if (this.historyMode === "paginated") {
      let cursor: string | null = null;
      do {
        const page = (await this.client.request(
          "thread/turns/list",
          {
            threadId: this.threadId,
            sortDirection: "asc",
            limit: 100,
            cursor,
          },
          { timeoutMs: REQUEST_TIMEOUT_MS },
        )) as { data: Array<{ id: string }>; nextCursor?: string | null };
        retainedTurnIds.push(...page.data.map((turn) => turn.id));
        cursor = page.nextCursor ?? null;
      } while (cursor);
    } else {
      const result = (await this.client.request(
        "thread/read",
        {
          threadId: this.threadId,
          includeTurns: true,
        },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      )) as { thread?: { turns?: Array<{ id: string }> } };
      if (!Array.isArray(result.thread?.turns))
        throw new Error("Codex did not return retained turn history after rewind.");
      retainedTurnIds.push(...result.thread.turns.map((turn) => turn.id));
    }
    return retainedTurnIds;
  }

  async feedback(input: {
    classification: string;
    reason?: string;
    includeLogs?: boolean;
  }): Promise<void> {
    await this.ready;
    if (!this.threadId) throw new Error("Codex thread is not ready.");
    await this.client.request(
      "feedback/upload",
      { ...input, includeLogs: input.includeLogs ?? false, threadId: this.threadId },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    );
  }

  stop(): void {
    if (!this.stopRequested)
      this.emitEvent({
        type: "runtime_observation",
        source: "codex-app-server",
        ...(this.threadId ? { threadId: this.threadId } : {}),
        activity: "unavailable",
        reason: "The owning Codex app-server connection stopped.",
      });
    this.stopRequested = true;
    if (this.compaction) {
      clearTimeout(this.compaction.timer);
      this.compaction.reject(new Error("Codex connection stopped during compaction."));
      this.compaction = undefined;
    }
    this.currentTurnId = undefined;
    this.pendingApprovals.clear();
    this.pendingUserInputs.clear();
    this.client.dispose();
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Process may already be gone; nothing to do.
    }
  }

  async waitStopped(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.exited,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Codex app-server has not acknowledged cleanup.")),
            10000,
          );
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === "error" || method === "turn/completed") {
      const payload = params as {
        error?: { codexErrorInfo?: unknown; message?: string; additionalDetails?: string };
        turn?: {
          error?: { codexErrorInfo?: unknown; message?: string; additionalDetails?: string };
        };
      };
      const error = payload?.error ?? payload?.turn?.error;
      if (
        error?.codexErrorInfo === "usageLimitExceeded" ||
        /subscription_sharing_usage_limit_exceeded/.test(
          `${error?.message ?? ""} ${error?.additionalDetails ?? ""}`,
        )
      )
        this.options.onUsageLimit?.();
    }
    if (!isKnownCodexNotification(method)) this.client.recordUnknownEvent(method);
    const p = (params ?? {}) as {
      threadId?: string;
      status?: unknown;
      turn?: { id?: string; status?: string; error?: { message?: string } };
      requestId?: string | number;
      turnId?: string;
      item?: {
        id?: string;
        type?: string;
        tool?: string;
        kind?: string;
        agentThreadId?: string;
        agentPath?: string;
        senderThreadId?: string;
        receiverThreadIds?: string[];
      };
    };
    if (method === "thread/status/changed" && p.threadId) {
      this.threadStatusRevisions.set(p.threadId, ++this.statusRevision);
      const fingerprint = JSON.stringify(p.status);
      if (this.threadStatusFingerprints.get(p.threadId) === fingerprint) return;
      if (fingerprint !== undefined) this.threadStatusFingerprints.set(p.threadId, fingerprint);
    }
    if (method === "turn/started" && p.threadId) this.threadStatusFingerprints.delete(p.threadId);
    if (
      p.item?.type === "collabAgentToolCall" &&
      p.item.tool === "spawnAgent" &&
      p.item.senderThreadId &&
      p.turnId
    ) {
      for (const child of p.item.receiverThreadIds ?? [])
        if (child !== this.threadId && !this.childOrigins.has(child))
          this.childOrigins.set(child, {
            parentThreadId: p.item.senderThreadId,
            parentTurnId: p.turnId,
          });
    }
    // The current native protocol announces spawns with subAgentActivity. Only
    // the actual spawn establishes provenance; later waits/interactions must
    // never attach an existing child to a different parent turn.
    if (
      p.item?.type === "subAgentActivity" &&
      p.item.kind === "started" &&
      p.item.agentThreadId &&
      p.item.agentThreadId !== this.threadId &&
      p.item.agentPath !== "/root" &&
      p.item.agentPath !== "/" &&
      p.threadId &&
      p.turnId &&
      !this.childOrigins.has(p.item.agentThreadId)
    )
      this.childOrigins.set(p.item.agentThreadId, {
        parentThreadId: p.threadId,
        parentTurnId: p.turnId,
      });
    if (method === "turn/started" && p.threadId && p.turn?.id)
      this.userMessageIdentity.beginTurn(p.threadId, p.turn.id);
    if (
      method === "item/started" &&
      p.item?.type === "userMessage" &&
      p.item.id &&
      p.threadId &&
      p.turnId
    )
      this.userMessageIdentity.observeStartedUser(p.threadId, p.turnId, p.item.id);
    const isRoot = !p.threadId || p.threadId === this.threadId;
    if (!isRoot && p.threadId && p.turn?.id) {
      if (method === "turn/started") this.childActiveTurns.set(p.threadId, p.turn.id);
      if (method === "turn/completed" && this.childActiveTurns.get(p.threadId) === p.turn.id)
        this.childActiveTurns.delete(p.threadId);
    }
    if (isRoot && method === "turn/started" && p.turn?.id) {
      this.currentTurnId = p.turn.id;
      if (this.compaction) this.compaction.turnId = p.turn.id;
    }
    if (
      isRoot &&
      this.compaction &&
      (method === "thread/compacted" ||
        (method === "item/completed" && p.item?.type === "contextCompaction") ||
        (method === "turn/completed" && p.turn?.id === this.compaction.turnId))
    ) {
      clearTimeout(this.compaction.timer);
      const failure =
        method === "turn/completed" &&
        (p.turn?.error || ["failed", "interrupted", "cancelled"].includes(p.turn?.status ?? ""));
      if (failure)
        this.compaction.reject(
          new Error(p.turn?.error?.message ?? "Codex context compaction did not complete."),
        );
      else this.compaction.resolve();
      this.compaction = undefined;
      if (!failure) this.emitEvent({ type: "notice", text: "Codex context compaction completed." });
    }
    if (isRoot && method === "turn/completed" && p.turn?.id) {
      this.completedTurns.add(p.turn.id);
      if (this.completedTurns.size > 100)
        this.completedTurns.delete(this.completedTurns.values().next().value!);
      if (this.currentTurnId === p.turn.id) this.currentTurnId = undefined;
    }
    if (method === "serverRequest/resolved" && p.requestId !== undefined) {
      const nativeId = String(p.requestId);
      const requestId = `${this.approvalBindingId}:${nativeId}`;
      this.pendingApprovals.delete(nativeId);
      this.emitEvent({
        type: "notice",
        text: `Provider resolved request ${nativeId}.`,
        resolvedProviderRequestId: nativeId,
      });
      const pending = this.pendingUserInputs.get(requestId);
      if (this.pendingUserInputs.delete(requestId))
        this.emitEvent({ type: "user_input_resolved", requestId, ...pending?.scope });
    }
    if (isRoot && method === "thread/settings/updated") {
      const settings = runtimeMetadataFromThreadResult(
        (params as { threadSettings?: unknown } | null)?.threadSettings,
      );
      // Native settings acknowledge per-turn model changes. Keep usage and the
      // active picker on the accepted model, rather than the thread's first model.
      if (settings.reportedModel || settings.modelProvider) {
        this.activeRuntimeMetadata = {
          reportedModel: settings.reportedModel ?? this.activeRuntimeMetadata.reportedModel,
          modelProvider: settings.modelProvider ?? this.activeRuntimeMetadata.modelProvider,
        };
        this.options.updateRuntimeMetadata?.(this.sessionId, this.activeRuntimeMetadata);
      }
    }
    if (isRoot && method === "model/rerouted") {
      const reroutedModel = runtimeModelFromRerouteNotification(params);
      if (reroutedModel) {
        this.activeRuntimeMetadata = {
          ...this.activeRuntimeMetadata,
          reportedModel: reroutedModel,
        };
        this.options.updateRuntimeMetadata?.(this.sessionId, this.activeRuntimeMetadata);
      }
    }
    for (const nativeEvent of mapCodexAppServerNotification(method, params, this.envelope(), {
      model: this.activeRuntimeMetadata.reportedModel,
      modelProvider: this.activeRuntimeMetadata.modelProvider,
    })) {
      const event = this.userMessageIdentity.project(nativeEvent);
      if (event.type === "user_input_request" && event.responseMode === "message") {
        if (this.resolvedAsyncQuestions.has(event.requestId)) continue;
        this.asyncQuestions.set(event.requestId, event);
      }
      this.emit(
        this.track(
          !isRoot && this.threadId
            ? {
                ...event,
                parentThreadId: this.threadId,
                ...(event.threadId ? this.childOrigins.get(event.threadId) : {}),
              }
            : event.turnId &&
                this.turnSubmissions.has(event.turnId) &&
                !(
                  event.type === "message_chunk" &&
                  event.role === "user" &&
                  event.itemId !== `user:${event.turnId}`
                )
              ? { ...event, submissionId: this.turnSubmissions.get(event.turnId) }
              : event,
        ),
      );
    }
  }

  private requestScope(payload: { threadId?: unknown; turnId?: unknown }) {
    const threadId = typeof payload.threadId === "string" ? payload.threadId : this.threadId;
    return {
      ...(threadId ? { threadId } : {}),
      ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
      ...(threadId && threadId !== this.threadId
        ? { parentThreadId: this.threadId, ...this.childOrigins.get(threadId) }
        : {}),
    };
  }

  private onServerRequest(method: string, id: JsonRpcId, params: unknown): void {
    const scope = this.requestScope((params ?? {}) as Record<string, unknown>);
    if (method === "mcpServer/elicitation/request") {
      const payload = (params ?? {}) as Record<string, unknown>;
      const form = mcpForm(payload);
      const isToolApproval =
        (payload._meta as { codex_approval_kind?: string } | undefined)?.codex_approval_kind ===
        "mcp_tool_call";
      if (form && Object.keys(form.properties).length && !isToolApproval) {
        const questions = mcpFormQuestions(form);
        this.pendingUserInputs.set(`${this.approvalBindingId}:${id}`, {
          id,
          questionIds: questions.map((question) => question.id),
          mcpForm: form,
          scope,
        });
        this.emitEvent({
          type: "user_input_request",
          requestId: `${this.approvalBindingId}:${id}`,
          prompt: typeof payload.message === "string" ? payload.message : "MCP input required",
          questions,
          ...scope,
        });
        return;
      }
      if (
        !form &&
        !(
          payload._meta &&
          typeof payload._meta === "object" &&
          (payload._meta as Record<string, unknown>).codex_approval_kind === "mcp_tool_call"
        )
      ) {
        void this.client.respond(id, { action: "decline", content: null, _meta: null });
        this.emitEvent({
          type: "notice",
          text: `Unsupported MCP ${String(payload.mode ?? "unknown")} elicitation declined.`,
        });
        return;
      }
    }
    const classification = classifyCodexServerRequest(method, id, params, this.envelope());
    if (classification.kind === "approval") {
      if (classification.event.type !== "approval_request")
        throw new Error("Invalid approval classification");
      const approvalId = crypto.randomUUID();
      this.pendingApprovals.set(String(id), {
        id,
        approvalMethod: classification.approvalMethod,
        approvalId,
        params: (params ?? {}) as Record<string, unknown>,
      });
      this.emit(
        this.track({
          ...classification.event,
          ...scope,
          approvalId,
          bindingId: this.approvalBindingId,
        }),
      );
      return;
    }
    if (classification.kind === "user_input") {
      if (classification.event.type !== "user_input_request")
        throw new Error("Invalid user input classification");
      this.pendingUserInputs.set(`${this.approvalBindingId}:${id}`, {
        id,
        questionIds: classification.questionIds,
        scope,
      });
      this.emit(
        this.track({
          ...classification.event,
          ...scope,
          requestId: `${this.approvalBindingId}:${id}`,
        }),
      );
      return;
    }
    // Unsupported server request: answer with an error so the run never hangs,
    // and surface the attempt for visibility.
    this.client.respondError(id, {
      code: -32601,
      message: `Client does not support "${method}".`,
    });
    this.emit(this.track(classification.event));
  }

  private onExit(code: number | null): void {
    this.resolveExited();
    this.client.dispose();
    if (this.stopRequested || this.settled) return;
    this.settled = true;
    const finished = code === 0;
    const status: SessionStatus = finished ? "finished" : "failed";
    this.emitEvent({
      type: "runtime_observation",
      source: "codex-app-server",
      ...(this.threadId ? { threadId: this.threadId } : {}),
      activity: "unavailable",
      reason: "The owning Codex app-server connection closed.",
    });
    if (!finished) {
      capturePrivateCodexStderr(this.sessionId, this.stderrTail);
      this.emitEvent({
        type: "error",
        message: `codex app-server exited with code ${code}.`,
        fatal: true,
      });
    }
    this.emitEvent({
      type: "session_status",
      status,
      termination: { reason: code === null ? "signal" : "exit", exitCode: code },
    });
  }

  /** Only the connection that owns the thread can attest its live state. A read
   * of another app-server's stored thread must never imply that it is idle.
   * Ignore a response snapshot if a newer push arrived while its RPC was pending.
   */
  private observeThreadResult(result: unknown, requestRevision: number): void {
    const thread = (result as { thread?: { id?: string; status?: unknown } } | null)?.thread;
    if (!thread?.id || thread.id !== this.threadId || !thread.status) return;
    if ((this.threadStatusRevisions.get(thread.id) ?? 0) > requestRevision) return;
    this.onNotification("thread/status/changed", { threadId: thread.id, status: thread.status });
  }

  private fail(message: string): void {
    if (this.settled) return;
    this.settled = true;
    if (
      this.options.nativeHostLogin &&
      /auth|login|unauthorized|\b401\b|expired.*token/i.test(message) &&
      !message.includes("Mac Mini")
    )
      message += " Repair codex login on the Mac Mini, then continue this saved session.";
    capturePrivateCodexStderr(this.sessionId, this.stderrTail);
    this.emitEvent({ type: "error", message, fatal: true });
    this.emitEvent({ type: "session_status", status: "failed" });
    this.stop();
  }

  private emitEvent(variant: RuntimeEventVariant): void {
    const b = runtimeEventBase(this.envelope());
    this.emit(this.track({ ...b, ...variant } as RuntimeEvent));
  }

  private track(event: RuntimeEvent): RuntimeEvent {
    event = { ...event, eventId: event.eventId ?? crypto.randomUUID() };
    this.observed.push(event);
    if (this.observed.length > OBSERVED_EVENT_CAP) this.observed.shift();
    return event;
  }
}

/**
 * `ProviderRuntime` over the structured `codex app-server` JSON-RPC transport, a
 * peer to the PTY/JSON Codex paths. Selected for a `codex-cli` session only when
 * its provider instance declares transport `"codex-app-server"`; the PTY/JSON
 * `CliRuntimeProvider` stays the default. Emits canonical `RuntimeEvent`s stamped
 * with providerKind `"codex-cli"`, and answers exec/patch approvals with real
 * structured decisions (`structuredApprovals: true`).
 */
export class CodexAppServerProvider implements ProviderRuntime {
  readonly instance: ProviderInstanceRecord;
  private readonly deps: CodexAppServerProviderDeps;
  private readonly now: () => string;
  private readonly connections = new Map<string, CodexAppServerConnection>();
  private readonly subscribers = new Set<(event: RuntimeEvent) => void>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly startInputs = new Map<string, StartSessionInput>();
  private readonly authorizations = new Map<
    string,
    import("../../../deployment/service").ChatGptRuntimeAuthorization
  >();
  private readonly renewing = new Map<string, Promise<CodexAppServerConnection>>();

  constructor(deps: CodexAppServerProviderDeps) {
    this.instance = deps.instance;
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async discoverWorkspaceCatalog(context: FilesystemContextRecord): Promise<ProviderCatalog> {
    const layout = prepareCodexHome(this.instance.config);
    const env = projectRuntimeEnvironment({
      cwd: context.path,
      explicitOverrides: {
        ...providerEnvironment(this.instance.config),
        CODEX_HOME: layout.effectiveHomePath,
        CODEX_SQLITE_HOME: layout.sqliteHomePath,
      },
      allowedAmbientSecretKeys: CODEX_RUNTIME_AUTH_ENV_KEYS,
    });
    const binary =
      this.deps.codexBinaryPath ??
      (typeof this.instance.config.command === "string"
        ? this.instance.config.command
        : typeof this.instance.config.binPath === "string"
          ? this.instance.config.binPath
          : commandPath("codex"));
    if (!binary && !this.deps.spawnAppServer) throw new Error("Codex is not available on PATH.");
    const child =
      this.deps.spawnAppServer?.(context.path, env, codexAppServerArgs(this.instance.config)) ??
      spawnCodexAppServer(binary!, context.path, env, codexAppServerArgs(this.instance.config));
    const client = new JsonRpcStdioClient({
      stdin: child.stdin,
      stdout: child.stdout,
      onExit: (handler) => child.on("exit", handler),
    });
    child.on("error", (error) => client.dispose(error));
    try {
      await client.request(
        "initialize",
        {
          clientInfo: { name: "agent-canvas-catalog", version: this.deps.clientVersion ?? "0.0.0" },
          capabilities: { experimentalApi: true },
        },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS },
      );
      client.notify("initialized");
      return await readCodexCatalog(
        client,
        context.path,
        typeof this.instance.config.model === "string" ? this.instance.config.model : undefined,
      );
    } finally {
      client.dispose();
      child.kill("SIGTERM");
    }
  }

  capabilities(): ProviderCapabilities {
    return { ...CAPABILITIES };
  }

  startSession(input: StartSessionInput): ProviderSessionBinding {
    if (
      this.starting.has(input.session.id) ||
      this.connections.has(input.session.id) ||
      this.renewing.has(input.session.id)
    )
      throw new Error("Session already has an owned native connection.");
    this.startInputs.set(input.session.id, input);
    if (!this.deps.sessionAuthentication) {
      try {
        return this.startAuthorizedSession(input);
      } catch (error) {
        this.releaseSession(input.session.id);
        throw error;
      }
    }
    const pending = Promise.resolve()
      .then(() => this.deps.sessionAuthentication!(input.session))
      .then((auth) => {
        if (auth) this.authorizations.set(input.session.id, auth);
        this.startAuthorizedSession(input, auth);
      })
      .catch((error) => {
        this.releaseSession(input.session.id);
        this.emit({
          ...this.baseFor(input.session.id),
          type: "error",
          message: errorMessage(error),
          fatal: true,
        });
        this.emit({
          ...this.baseFor(input.session.id),
          type: "session_status",
          status: "failed",
          termination: { reason: "startup_failure" },
        });
        throw error;
      })
      .finally(() => this.starting.delete(input.session.id));
    this.starting.set(input.session.id, pending);
    void pending.catch(() => {});
    return this.bindingFor(input.session, "starting");
  }

  private startAuthorizedSession(
    input: StartSessionInput,
    auth?: import("../../../deployment/service").ChatGptRuntimeAuthorization,
    forkSource?: { threadId: string; path: string },
  ): ProviderSessionBinding {
    if (this.connections.has(input.session.id))
      throw new Error(
        "Session already has an owned native connection; submit a turn through the conversation queue.",
      );
    const session = input.session;
    const runtimeGenerationId = crypto.randomUUID();
    this.emit({
      ...this.baseFor(session.id),
      runtimeGenerationId,
      type: "session_status",
      status: "starting",
    });
    const child = this.trySpawn(input.context.path, session, auth);
    if (!child) {
      this.releaseSession(session.id);
      // No binary / spawn failure: record the failure on the canonical stream.
      this.emit({
        ...this.baseFor(session.id),
        runtimeGenerationId,
        type: "error",
        message: "codex app-server is not available on PATH.",
        fatal: true,
      });
      this.emit({
        ...this.baseFor(session.id),
        runtimeGenerationId,
        type: "session_status",
        status: "failed",
        termination: { reason: "startup_failure" },
      });
      return this.bindingFor(session, "failed");
    }

    const connection = new CodexAppServerConnection(
      session.id,
      child,
      (event) => {
        if (this.connections.get(session.id) === connection)
          this.onConnectionEvent(session.id, event);
      },
      () => ({ ...this.envelopeFor(session.id), runtimeGenerationId }),
      {
        instanceConfig: this.instance.config,
        chatGptPlan: Boolean(auth),
        nativeHostLogin: this.deps.sessionAuthenticationMode?.(session) === "host-login",
        forkSource,
        planModels:
          auth && this.deps.sessionModels ? () => this.deps.sessionModels!(session) : undefined,
        onUsageLimit: auth ? () => this.deps.onUsageLimit?.(session.id) : undefined,
        maestroSessionProfile: this.deps.maestroSessionProfile?.(session),
        workflowAuthoring: Boolean(
          input.request.workflowAuthoring ||
          this.deps.libraryOverlayFor?.(session)?.workflowAuthoring,
        ),
        clientVersion: this.deps.clientVersion ?? "0.0.0",
        turnStartTimeoutMs: this.deps.turnStartTimeoutMs,
        updateAdapterSessionId: this.deps.updateAdapterSessionId,
        updateRuntimeMetadata: this.deps.updateRuntimeMetadata,
      },
    );
    this.connections.set(session.id, connection);
    void connection.start(input);

    return this.bindingFor(session, "starting");
  }

  resumeSession(input: ResumeSessionInput): ProviderSessionBinding {
    const existing = this.connections.get(input.session.id);
    if (existing) {
      if (
        existing.threadId &&
        input.session.adapterSessionId &&
        existing.threadId !== input.session.adapterSessionId
      )
        throw new Error("Native resume identity differs from the owned connection.");
      return {
        ...this.bindingFor(input.session, input.session.status),
        adapterSessionId: existing.threadId ?? input.session.adapterSessionId,
        resumeCursor: existing.threadId ?? input.session.adapterSessionId,
      };
    }
    return this.startSession({
      ...input,
      request: {
        runtimeAdapter: input.session.runtimeAdapter,
        prompt: "",
        mode: "real",
        launchOptions: input.session.launchOptions,
      },
    });
  }

  fork(parent: ProviderSessionBinding, child: StartSessionInput): ProviderSessionBinding {
    if (
      this.starting.has(child.session.id) ||
      this.connections.has(child.session.id) ||
      this.renewing.has(child.session.id)
    )
      throw new Error("Session already has an owned native connection.");
    const operation = (async () => {
      const source = await (await this.connectionReady(parent)).forkSource();
      const auth = await this.deps.sessionAuthentication?.(child.session);
      if (auth) this.authorizations.set(child.session.id, auth);
      this.startInputs.set(child.session.id, child);
      this.startAuthorizedSession(child, auth, source);
    })()
      .catch((error) => {
        this.releaseSession(child.session.id);
        this.emit({
          ...this.baseFor(child.session.id),
          type: "error",
          message: errorMessage(error),
          fatal: true,
        });
        this.emit({ ...this.baseFor(child.session.id), type: "session_status", status: "failed" });
        throw error;
      })
      .finally(() => this.starting.delete(child.session.id));
    this.starting.set(child.session.id, operation);
    void operation.catch(() => {});
    return this.bindingFor(child.session, "starting");
  }

  sendTurn(binding: ProviderSessionBinding, text: string): void {
    if (this.deps.sessionAuthentication) {
      void this.authenticatedConnection(binding)
        .then((connection) => connection.sendTurn(text))
        .catch((error) =>
          this.emit({
            ...this.baseFor(binding.sessionId),
            type: "error",
            message: errorMessage(error),
            fatal: false,
          }),
        );
      return;
    }
    const connection = this.connections.get(binding.sessionId);
    if (!connection) {
      this.emit({
        ...this.baseFor(binding.sessionId),
        type: "error",
        message: `Cannot deliver turn: no live Codex app-server session for ${binding.sessionId}.`,
        fatal: false,
      });
      return;
    }
    void connection.sendTurn(text);
  }

  interruptTurn(binding: ProviderSessionBinding, expectedTurnId?: string): void {
    void this.connections.get(binding.sessionId)?.interrupt(expectedTurnId);
  }

  async respondToApproval(
    binding: ProviderSessionBinding,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): Promise<ApprovalAdapterResult> {
    return (
      this.connections
        .get(binding.sessionId)
        ?.respondToApproval(requestId, decision, note, occurrence, choiceId) ?? {
        status: "not_found",
      }
    );
  }

  async respondToUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    text: string,
  ): Promise<void> {
    const connection = this.connections.get(binding.sessionId);
    if (!connection) throw new Error("Codex input is no longer pending.");
    await connection.respondToUserInput(requestId, text);
  }

  async respondToStructuredUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    answers: Record<string, string[]>,
  ): Promise<void> {
    await this.requireConnection(binding).respondToUserInput(requestId, answers);
  }

  async dismissUserInput(binding: ProviderSessionBinding, requestId: string): Promise<void> {
    await this.requireConnection(binding).dismissUserInput(requestId);
  }

  async sendStructuredTurn(
    binding: ProviderSessionBinding,
    input: StructuredTurnInput,
  ): Promise<void> {
    let connection: CodexAppServerConnection;
    try {
      connection = await this.authenticatedConnection(binding);
      await connection.ready;
    } catch (error) {
      // No turn/start has been attempted: a failed handshake is safe to retry.
      throw new ProviderTurnNotSentError(error);
    }
    await connection.sendStructuredTurn(input);
  }

  async discoverCatalog(binding: ProviderSessionBinding): Promise<ProviderCatalog> {
    return (await this.connectionReady(binding)).discoverCatalog();
  }

  async compact(binding: ProviderSessionBinding): Promise<void> {
    await (await this.authenticatedConnection(binding)).compact();
  }

  async rewind(
    binding: ProviderSessionBinding,
    turns: number,
  ): Promise<{ retainedTurnIds: string[] }> {
    return (await this.connectionReady(binding)).rollback(turns);
  }

  async feedback(
    binding: ProviderSessionBinding,
    input: { classification: string; reason?: string; includeLogs?: boolean },
  ): Promise<void> {
    await (await this.connectionReady(binding)).feedback(input);
  }

  reconcileNativeTurn(
    binding: ProviderSessionBinding,
    turnId: string,
  ): Promise<NativeTurnReconciliation> {
    return this.requireConnection(binding).reconcileNativeTurn(turnId);
  }

  async readNativeTurnIds(binding: ProviderSessionBinding): Promise<string[]> {
    return this.requireConnection(binding).readNativeTurnIds();
  }

  private requireConnection(binding: ProviderSessionBinding): CodexAppServerConnection {
    const connection = this.connections.get(binding.sessionId);
    if (!connection) throw new Error("No live Codex app-server connection.");
    return connection;
  }

  private async connectionReady(binding: ProviderSessionBinding) {
    await this.starting.get(binding.sessionId);
    return this.requireConnection(binding);
  }

  private async authenticatedConnection(
    binding: ProviderSessionBinding,
  ): Promise<CodexAppServerConnection> {
    const active = this.renewing.get(binding.sessionId);
    if (active) return active;
    const operation = this.renewConnection(binding);
    this.renewing.set(binding.sessionId, operation);
    try {
      return await operation;
    } finally {
      this.renewing.delete(binding.sessionId);
    }
  }
  private async renewConnection(binding: ProviderSessionBinding) {
    const current = await this.connectionReady(binding);
    const input = this.startInputs.get(binding.sessionId);
    if (!input || !this.deps.sessionAuthentication) return current;
    const session = this.deps.lookupSession(binding.sessionId) ?? input.session;
    const auth = await this.deps.sessionAuthentication(session);
    const previous = this.authorizations.get(binding.sessionId);
    if (!auth || auth.accessToken === previous?.accessToken) return current;
    // No interrupted/failed turn is replayed. Renewal is admitted only at an
    // idle native thread, with no pending approval or background terminal.
    await current.assertRefreshable();
    const threadId = current.threadId ?? session.adapterSessionId;
    if (!threadId) throw new Error("ChatGPT renewal requires a saved native thread identity.");
    this.connections.delete(binding.sessionId);
    try {
      // Retain the start configuration across the internal stop/resume handoff.
      current.stop();
      await current.waitStopped();
      this.authorizations.set(binding.sessionId, auth);
      const resumed = this.startAuthorizedSession(
        {
          ...input,
          session: { ...session, adapterSessionId: threadId },
          request: { ...input.request, prompt: "", initialInput: undefined },
        },
        auth,
      );
      const replacement = this.requireConnection(resumed);
      await replacement.discoverCatalog();
      return replacement;
    } catch (error) {
      if (!this.connections.has(binding.sessionId)) this.releaseSession(binding.sessionId);
      throw error;
    }
  }

  hasPendingRequest(binding: ProviderSessionBinding, requestId: string): boolean {
    return this.connections.get(binding.sessionId)?.hasPendingRequest(requestId) ?? false;
  }

  stopSession(binding: ProviderSessionBinding): Promise<void> | void {
    if (this.renewing.has(binding.sessionId))
      return this.renewing
        .get(binding.sessionId)!
        .catch(() => {})
        .then(() => this.stopSession(binding));
    if (this.starting.has(binding.sessionId))
      return this.starting
        .get(binding.sessionId)!
        .catch(() => {})
        .then(() => this.stopSession(binding));
    const connection = this.connections.get(binding.sessionId);
    if (!connection) {
      this.releaseSession(binding.sessionId);
      return;
    }
    connection.stop();
    this.releaseSession(binding.sessionId);
    const stopped = connection.waitStopped();
    void stopped.catch(() => {});
    return stopped;
  }

  async assertRuntimeRefreshable(binding: ProviderSessionBinding) {
    await (await this.connectionReady(binding)).assertRefreshable();
  }

  synthesizeSessionIdentity(
    input: SynthesizeSessionIdentityInput,
  ): Promise<SessionIdentity | undefined> {
    return synthesizeSessionIdentityWithHarness(input, this.instance.config);
  }

  async renameSession(binding: ProviderSessionBinding, title: string): Promise<void> {
    await this.connections.get(binding.sessionId)?.rename(title);
  }

  readThread(binding: ProviderSessionBinding): RuntimeEvent[] {
    return this.connections.get(binding.sessionId)?.observedEvents() ?? [];
  }

  rollbackThread(binding: ProviderSessionBinding, cursor: string): void {
    const numTurns = Math.max(1, Number.parseInt(cursor, 10) || 1);
    void this.connections
      .get(binding.sessionId)
      ?.rollback(numTurns)
      .catch(() => undefined);
  }

  onEvent(cb: (event: RuntimeEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  /** Real `thread/read` RPC -> canonical events (async; not on the sync facade). */
  fetchThreadHistory(binding: ProviderSessionBinding): Promise<RuntimeEvent[]> {
    return this.connections.get(binding.sessionId)?.fetchThreadHistory() ?? Promise.resolve([]);
  }

  private trySpawn(
    cwd: string,
    session: SessionRecord,
    auth?: import("../../../deployment/service").ChatGptRuntimeAuthorization,
  ): SpawnedAppServer | undefined {
    try {
      const overlay = this.deps.libraryOverlayFor?.(session);
      if (auth && overlay?.harness === "codex" && overlay.processEnv?.CODEX_HOME) {
        // Copy only app-owned tool configuration and skills. Native auth,
        // journals, sqlite stores, and refresh locks stay out of this home.
        const source = overlay.processEnv.CODEX_HOME;
        const configPath = join(source, "config.toml");
        if (existsSync(configPath))
          writeFileSync(join(auth.homePath, "config.toml"), readFileSync(configPath), {
            mode: 0o600,
          });
        if (existsSync(join(source, "skills")))
          cpSync(join(source, "skills"), join(auth.homePath, "skills"), {
            recursive: true,
            force: true,
            dereference: true,
          });
      }
      const layout = prepareCodexHome(
        auth
          ? { homePath: auth.homePath, env: { CODEX_SQLITE_HOME: auth.homePath } }
          : this.instance.config,
      );
      const env = projectRuntimeEnvironment({
        cwd,
        explicitOverrides: {
          ...providerEnvironment(this.instance.config),
          ...(auth ? { ACCESS_TOKEN: auth.accessToken } : {}),
          CODEX_HOME: layout.effectiveHomePath,
          CODEX_SQLITE_HOME: layout.sqliteHomePath,
          ...overlay?.processEnv,
          ...(auth
            ? {
                ACCESS_TOKEN: auth.accessToken,
                CODEX_HOME: layout.effectiveHomePath,
                CODEX_SQLITE_HOME: layout.sqliteHomePath,
              }
            : {}),
          TERM: process.env.TERM ?? "xterm-256color",
        },
        allowedAmbientSecretKeys: auth ? [] : CODEX_RUNTIME_AUTH_ENV_KEYS,
        onWarning: (warning) =>
          this.emit({
            ...this.baseFor(session.id),
            type: "notice",
            text: warning,
            level: "warning",
            summary: "Project mise environment unavailable.",
          }),
      });
      const args = this.deps.maestroSessionProfile?.(session)
        ? [
            "app-server",
            "--strict-config",
            ...MAESTRO_CODEX_RESTRICTIONS.flatMap((setting) => ["-c", setting]),
            "-c",
            'mcp_servers.maestro.default_tools_approval_mode="approve"',
            "-c",
            "mcp_servers.maestro.tool_timeout_sec=310",
          ]
        : codexAppServerArgs(this.instance.config);
      if (auth) args.push(...CHATGPT_PLAN_CODEX_SETTINGS.flatMap((setting) => ["-c", setting]));
      if (this.deps.spawnAppServer) return this.deps.spawnAppServer(cwd, env, args);
      const binary =
        this.deps.codexBinaryPath ??
        (typeof this.instance.config.command === "string"
          ? this.instance.config.command
          : typeof this.instance.config.binPath === "string"
            ? this.instance.config.binPath
            : commandPath("codex"));
      if (!binary) return undefined;
      return spawnCodexAppServer(binary, cwd, env, args, session.id);
    } catch {
      return undefined;
    }
  }

  private bindingFor(session: SessionRecord, status: SessionStatus): ProviderSessionBinding {
    return {
      sessionId: session.id,
      providerInstanceId: this.instance.id,
      adapterSessionId: session.adapterSessionId,
      resumeCursor: session.adapterSessionId,
      runtimePayload: {
        transport: "codex-app-server",
        ...(this.connections.get(session.id)?.runtimeIdentity()
          ? { codexRuntime: this.connections.get(session.id)!.runtimeIdentity() }
          : {}),
      },
      status,
    };
  }

  private envelopeFor(sessionId: string): RuntimeEventEnvelope {
    // Stamp the live session's kind (fallback to the instance kind), mirroring
    // CliRuntimeProvider so events attribute correctly even if a session's kind
    // ever diverges from the instance's.
    const providerKind = this.deps.lookupSession(sessionId)?.runtimeAdapter ?? this.instance.kind;
    return {
      sessionId,
      providerInstanceId: this.instance.id,
      providerKind,
      timestamp: this.now(),
    };
  }

  private baseFor(sessionId: string): RuntimeEventBase {
    return runtimeEventBase(this.envelopeFor(sessionId));
  }

  private releaseSession(sessionId: string): void {
    this.connections.delete(sessionId);
    this.startInputs.delete(sessionId);
    this.authorizations.delete(sessionId);
  }

  // Fan an event out to subscribers, then drop the connection once it reaches a
  // terminal status so a failed handshake or exited process never lingers in the
  // map. `stopSession` handles the explicit-stop path; this covers the rest.
  private onConnectionEvent(sessionId: string, event: RuntimeEvent): void {
    this.emit(event);
    if (
      event.type === "session_status" &&
      (event.status === "finished" || event.status === "failed")
    ) {
      this.releaseSession(sessionId);
    }
  }

  private emit(event: RuntimeEvent): void {
    event = { ...event, eventId: event.eventId ?? crypto.randomUUID() };
    for (const cb of this.subscribers) cb(event);
  }
}

export function createCodexAppServerProvider(
  deps: CodexAppServerProviderDeps,
): CodexAppServerProvider {
  return new CodexAppServerProvider(deps);
}

function spawnCodexAppServer(
  binaryPath: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  args: string[] = ["app-server"],
  sessionId?: string,
): SpawnedAppServer {
  const child = spawn(binaryPath, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  trackCodexProcess(child, binaryPath, sessionId);
  if (!child.stdin || !child.stdout) {
    throw new Error("codex app-server did not expose stdio pipes.");
  }
  return child as SpawnedAppServer;
}

/** Map a provider-instance config into thread/start|resume overrides. */
export function threadConfigFrom(
  config: Record<string, unknown>,
  launchOptions?: StartSessionInput["request"]["launchOptions"],
): Record<string, unknown> {
  // Recent Codex versions disable update_plan by default. Canvas consumes
  // its native turn/plan/updated events, so explicitly enable the tool.
  const threadConfig: Record<string, unknown> = {
    tools: { update_plan: { enabled: true } },
    features: { default_mode_request_user_input: true },
  };
  const overrides: Record<string, unknown> = { config: threadConfig };
  if (typeof config.model === "string") overrides.model = config.model;
  if (launchOptions?.model?.trim()) overrides.model = launchOptions.model.trim();
  if (typeof config.approvalPolicy === "string") overrides.approvalPolicy = config.approvalPolicy;
  if (typeof config.sandbox === "string") overrides.sandbox = config.sandbox;
  const explicitMode = launchOptions?.runtimeMode
    ? sessionRuntimeMode(launchOptions)
    : launchOptions?.bypassPermissions
      ? "full-access"
      : launchOptions?.networkAccess
        ? "auto-accept-edits"
        : undefined;
  if (explicitMode) {
    Object.assign(overrides, codexThreadPolicy(explicitMode));
  }
  if (
    typeof launchOptions?.networkAccess === "boolean" &&
    overrides.sandbox === "workspace-write"
  ) {
    threadConfig.sandbox_workspace_write = { network_access: launchOptions.networkAccess };
  }
  return overrides;
}

export function codexThreadPolicy(mode: SessionRuntimeMode): Record<string, unknown> {
  switch (mode) {
    case "approval-required":
      return { approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only" };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "workspace-write",
      };
    case "full-access":
      return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" };
  }
}

function threadIdFromResult(result: unknown): string | undefined {
  const thread = (result as { thread?: { id?: unknown } }).thread;
  return typeof thread?.id === "string" ? thread.id : undefined;
}

function turnIdFromResult(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return;
  const turn = (result as { turn?: { id?: unknown } }).turn;
  return typeof turn?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(turn.id)
    ? turn.id
    : undefined;
}

export function runtimeMetadataFromThreadResult(result: unknown): {
  reportedModel?: string;
  modelProvider?: string;
} {
  if (!result || typeof result !== "object") return {};
  const value = result as Record<string, unknown>;
  const thread =
    value.thread && typeof value.thread === "object"
      ? (value.thread as Record<string, unknown>)
      : undefined;
  const model = typeof value.model === "string" ? value.model : thread?.model;
  const modelProvider =
    typeof value.modelProvider === "string" ? value.modelProvider : thread?.modelProvider;
  return {
    reportedModel: typeof model === "string" && model.trim() ? model.trim() : undefined,
    modelProvider:
      typeof modelProvider === "string" && modelProvider.trim() ? modelProvider.trim() : undefined,
  };
}

export function runtimeModelFromRerouteNotification(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const toModel = (params as Partial<ModelReroutedNotification>).toModel;
  return typeof toModel === "string" && toModel.trim() ? toModel.trim() : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Translate rich client input without flattening native skills or images. */
export function buildCodexTurnParams(
  threadId: string,
  turn: StructuredTurnInput,
  defaultModel?: string,
): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [
    { type: "text", text: turn.text, text_elements: [] },
  ];
  for (const attachment of turn.attachments ?? []) {
    if (attachment.type === "image" && attachment.url)
      input.push({ type: "image", url: attachment.url });
    else if (attachment.type === "local_image" && attachment.path)
      input.push({ type: "localImage", path: attachment.path });
    else if (attachment.type === "resource" && (attachment.path || attachment.uri))
      input.push({
        type: "text",
        text: `Attached file ${JSON.stringify(attachment.name ?? attachment.path ?? attachment.uri)}: ${JSON.stringify(attachment.path ?? attachment.uri)}. Read this local attachment from disk using your file tools.`,
        text_elements: [],
      });
    else throw new Error("Invalid Codex attachment.");
  }
  for (const skill of turn.skills ?? [])
    input.push({ type: "skill", name: skill.name, path: skill.path });
  const model = turn.model ?? defaultModel;
  if (turn.mode && !model)
    throw new Error("A model is required when choosing a Codex collaboration mode.");
  return {
    threadId,
    input,
    ...(turn.model ? { model: turn.model } : {}),
    ...(turn.reasoningEffort ? { effort: turn.reasoningEffort } : {}),
    ...(turn.serviceTier ? { serviceTier: turn.serviceTier } : {}),
    ...(turn.mode
      ? {
          collaborationMode: {
            mode: turn.mode,
            settings: {
              model,
              reasoning_effort: turn.reasoningEffort ?? null,
              developer_instructions: null,
            },
          },
        }
      : {}),
  };
}

async function readCodexCatalog(
  client: JsonRpcStdioClient,
  cwd?: string,
  currentModel?: string,
): Promise<ProviderCatalog> {
  const models: ProviderCatalog["models"] = [];
  let cursor: string | undefined;
  do {
    const page = (await client.request(
      "model/list",
      { cursor, limit: 100 },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    )) as {
      data?: Array<{
        id: string;
        model?: string;
        displayName?: string;
        description?: string;
        supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
        serviceTiers?: Array<{ id: string }>;
      }>;
      nextCursor?: string;
    };
    models.push(
      ...(page.data ?? []).map((model) => ({
        id: model.model ?? model.id,
        name: model.displayName ?? model.id,
        description: model.description,
        reasoningEfforts: model.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
        serviceTiers: model.serviceTiers?.map((tier) => tier.id),
      })),
    );
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  const response = (await client.request(
    "skills/list",
    {
      cwds: cwd ? [cwd] : [],
      forceReload: true,
    },
    { timeoutMs: REQUEST_TIMEOUT_MS },
  )) as { data?: Array<{ skills?: ProviderCatalog["skills"] }> };
  const enrichment = await Promise.allSettled([
    client.request("account/read", {}, { timeoutMs: 3_000 }),
    client.request("account/rateLimits/read", {}, { timeoutMs: 3_000 }),
  ]);
  const catalog: ProviderCatalog = {
    models,
    skills: (response.data ?? []).flatMap((entry) => entry.skills ?? []),
    commands: [],
    configOptions: [],
    currentModel: currentModel,
    metadata: {
      setup: {
        installed: true,
        status: "ready",
        auth: {
          status:
            enrichment[0].status === "fulfilled"
              ? (enrichment[0].value as { account?: unknown }).account
                ? "authenticated"
                : "unknown"
              : "unknown",
        },
      },
      ...(enrichment[0].status === "fulfilled" ? { account: enrichment[0].value } : {}),
      ...(enrichment[1].status === "fulfilled" ? { rateLimits: enrichment[1].value } : {}),
      ...(enrichment.some((result) => result.status === "rejected")
        ? {
            accountUsageUnavailable: enrichment
              .flatMap((result, index) =>
                result.status === "rejected"
                  ? [`${index === 0 ? "Account" : "Usage limits"}: ${errorMessage(result.reason)}`]
                  : [],
              )
              .join("; "),
          }
        : {}),
    },
    capabilities: {
      structuredInput: true,
      attachments: true,
      skills: true,
      compaction: true,
      planMode: true,
      modelSelection: true,
      rewind: true,
      feedback: true,
      questionAttachments: true,
    },
  };
  return catalog;
}
