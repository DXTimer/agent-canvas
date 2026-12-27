import { stableId } from "../../system/ids";
import { mapCodexRolloutEntry } from "./codex-rollout-events";
import type {
  ApprovalAdapterResult,
  FilesystemContextRecord,
  ForkSessionRequest,
  ProviderCapabilities,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  ResumeSessionInput,
  RuntimeAdapter,
  RuntimeEvent,
  SessionRecord,
  SessionIdentity,
  SessionStatus,
  StartSessionInput,
  StartSessionRequest,
  SynthesizeSessionIdentityInput,
} from "@agent-canvas/shared";
import { encodeTerminalInput } from "../../terminal/input";
import type { ClaudeHookRecord } from "../../terminal/claude-hook-events";
import { synthesizeSessionIdentityWithHarness } from "../session-identity";
import {
  createClaudeHookRecordMapper,
  mapClaudeTranscriptEntry,
  mapCodexJsonEvent,
  mapPtyText,
  type RuntimeEventEnvelope,
} from "./runtime-event-mappers";

/**
 * Structural subset of the object returned by `createRuntimeAdapterDispatch`.
 * The real dispatch satisfies this, so `CliRuntimeProvider` can drive today's
 * PTY/rmux handlers without importing the daemon-internal dispatch type.
 */
export type CliRuntimeDispatch = {
  start: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: StartSessionRequest,
  ) => void;
  resume: (session: SessionRecord, context: FilesystemContextRecord) => void;
  followUp: (session: SessionRecord, text: string) => void;
  cleanup: (session: SessionRecord) => void | Promise<void>;
  fork: (
    parentSession: SessionRecord,
    childSession: SessionRecord,
    context: FilesystemContextRecord,
    request: ForkSessionRequest,
  ) => void;
};

/**
 * Writes raw bytes to the session's live terminal backend (the keystroke path
 * shared with the terminal subsystem). Returns true when a live terminal was
 * present.
 */
export type CliTerminalInput = (sessionId: string, bytes: string) => boolean;

export type CliRuntimeProviderDeps = {
  instance: ProviderInstanceRecord;
  dispatch: CliRuntimeDispatch;
  lookupSession: (sessionId: string) => SessionRecord | undefined;
  rootTurnHistory?: (
    sessionId: string,
    runtimeGenerationId?: string,
  ) => { turnId: string; timestamp: string; runtimeGenerationId?: string }[];
  writeTerminalInput?: CliTerminalInput;
  now?: () => string;
};

// This provider serves only Claude and Codex PTYs. Both have the same capabilities.
const CLI_CAPABILITIES: ProviderCapabilities = {
  interrupt: true,
  structuredApprovals: false,
  modelSelection: false,
  threadRead: false,
  threadRollback: false,
  nativeResume: true,
  terminalSurface: true,
};

/**
 * The real CLI/PTY-backed provider. It implements the `ProviderRuntime` facade
 * over `RuntimeAdapterHandler` dispatch for Claude and Codex PTYs
 * plus the rmux terminal surface. This is
 * THE provider for those transports, not a shim: all agent-lifecycle ops flow
 * through it. It does not reimplement the PTY/rmux/hook internals — those remain
 * the differentiating substrate — it wraps them behind the canonical contract
 * and carries the canonical `RuntimeEvent` stream.
 *
 * Because these transports have no structured approval/input RPC, the provider
 * reports `structuredApprovals: false` and answers approvals/input as
 * keystrokes; interrupts go out as `Ctrl-C`.
 */
export class CliRuntimeProvider implements ProviderRuntime {
  readonly instance: ProviderInstanceRecord;
  private readonly dispatch: CliRuntimeDispatch;
  private readonly lookupSession: (sessionId: string) => SessionRecord | undefined;
  private readonly writeTerminalInput?: CliTerminalInput;
  private readonly now: () => string;
  private readonly lookupRootTurns?: CliRuntimeProviderDeps["rootTurnHistory"];
  private readonly turnStarts = new Map<
    string,
    { runtimeGenerationId?: string; turns: { turnId: string; timestamp: string }[] }
  >();
  private readonly subscribers = new Set<(event: RuntimeEvent) => void>();
  private readonly ptyOutputWindows = new Map<string, string>();
  private readonly emittedPtyApprovalRequestIds = new Map<string, Set<string>>();
  private readonly mapClaudeHookRecord = createClaudeHookRecordMapper();

  constructor(deps: CliRuntimeProviderDeps) {
    if (!["claude-pty", "codex-pty"].includes(deps.instance.transport))
      throw new Error(`CLI runtime requires a PTY transport: ${deps.instance.transport}`);
    this.instance = deps.instance;
    this.dispatch = deps.dispatch;
    this.lookupSession = deps.lookupSession;
    this.writeTerminalInput = deps.writeTerminalInput;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.lookupRootTurns = deps.rootTurnHistory;
  }

  capabilities(): ProviderCapabilities {
    return { ...CLI_CAPABILITIES };
  }

  runtimeGenerationId(sessionId: string): string | undefined {
    return this.generations.get(sessionId);
  }

  startSession(input: StartSessionInput): ProviderSessionBinding {
    const { session, context, request } = input;
    this.generations.set(session.id, crypto.randomUUID());
    this.rootTurns.delete(session.id);
    this.turnStarts.delete(session.id);
    this.ingestRuntimeEvent(session.id, { type: "session_status", status: "starting" });
    this.dispatch.start(session, context, request);
    const binding = this.bindingForSession(session);
    return binding;
  }

  resumeSession(input: ResumeSessionInput): ProviderSessionBinding {
    this.generations.set(input.session.id, crypto.randomUUID());
    this.rootTurns.delete(input.session.id);
    this.turnStarts.delete(input.session.id);
    this.ingestRuntimeEvent(input.session.id, { type: "session_status", status: "starting" });
    this.dispatch.resume(input.session, input.context);
    const binding = this.bindingForSession(input.session);
    return binding;
  }

  sendTurn(binding: ProviderSessionBinding, text: string): void {
    const session = this.resolveSession(binding);
    if (!session) {
      // Session-lookup miss: never silently drop the turn. Surface it on the
      // canonical stream instead (mirrors the dispatch's onMissingFollowUp
      // intent of recording an attention/error signal rather than swallowing).
      this.emit({
        type: "error",
        message: `Cannot deliver follow-up: no live session for ${binding.sessionId}.`,
        fatal: false,
        sessionId: binding.sessionId,
        providerInstanceId: this.instanceIdFor(binding.sessionId),
        providerKind: this.kindFor(binding.sessionId),
        timestamp: this.now(),
      });
      return;
    }
    this.dispatch.followUp(session, text);
  }

  interruptTurn(binding: ProviderSessionBinding): void {
    this.writeTerminalInput?.(binding.sessionId, encodeTerminalInput({ key: "ctrl_c" }));
  }

  respondToApproval(
    _binding: ProviderSessionBinding,
    _requestId: string,
    _decision: "allow" | "deny",
    _note?: string,
  ): ApprovalAdapterResult {
    // PTY keystrokes have no correlated acceptance receipt. Never advertise them
    // as an authoritative structured approval response.
    return { status: "not_found" };
  }

  respondToUserInput(binding: ProviderSessionBinding, requestId: string, text: string): void {
    // The answer is typed straight into the session; thread `requestId` so the
    // response correlates back to its originating user_input_request.
    this.writeTerminalInput?.(binding.sessionId, `${text}\r`);
  }

  async stopSession(binding: ProviderSessionBinding): Promise<void> {
    const session = this.resolveSession(binding);
    // Only run cleanup when the session is still live. The recorded
    // `session_stopped` NormalizedEventRecord is owned by the dedicated stop /
    // delete actions (the single producer for that lifecycle event), so the
    // provider does NOT emit a synthetic status here — doing so would
    // double-record the stop once the projection consumer is wired.
    if (!session) return;
    await this.dispatch.cleanup(session);
    this.clearPtyIngestionState(binding.sessionId);
  }

  synthesizeSessionIdentity(
    input: SynthesizeSessionIdentityInput,
  ): Promise<SessionIdentity | undefined> {
    return synthesizeSessionIdentityWithHarness(input, this.instance.config, this.instance);
  }

  fork(parent: ProviderSessionBinding, child: StartSessionInput): ProviderSessionBinding {
    const parentSession = this.resolveSession(parent);
    if (!parentSession) {
      throw new Error(`CliRuntimeProvider.fork: unknown parent session ${parent.sessionId}`);
    }
    const childSession = child.session;
    this.generations.set(childSession.id, crypto.randomUUID());
    this.rootTurns.delete(childSession.id);
    this.turnStarts.delete(childSession.id);
    this.ingestRuntimeEvent(childSession.id, { type: "session_status", status: "starting" });
    const forkRequest: ForkSessionRequest = {
      prompt: child.request.prompt,
      title: child.request.title,
      worktree: child.request.worktree,
    };
    this.dispatch.fork(parentSession, childSession, child.context, forkRequest);
    const binding = this.bindingForSession(childSession);
    return binding;
  }

  onEvent(cb: (event: RuntimeEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  /** Native hook occurrence identity comes from its durable source cursor. */
  ingestClaudeHookRecord(sessionId: string, hookRecord: ClaudeHookRecord, sourceId?: string): void {
    const events = this.mapClaudeHookRecord(
      hookRecord,
      this.envelope(sessionId, hookRecord.timestamp),
    );
    const nativeTurnId =
      typeof hookRecord.input?.prompt_id === "string" ? hookRecord.input.prompt_id : undefined;
    for (const [index, mapped] of events.entries()) {
      const event = nativeTurnId
        ? { ...mapped, turnId: nativeTurnId }
        : mapped.type === "turn_started" && sourceId
          ? { ...mapped, turnId: stableId(`claude-turn:${sourceId}`) }
          : mapped;
      if (event.type === "turn_started" && !event.parentThreadId) {
        this.rootTurns.set(sessionId, event.turnId);
        const starts = this.claudeTurnStarts(sessionId, event.runtimeGenerationId);
        this.turnStarts.set(sessionId, {
          runtimeGenerationId: event.runtimeGenerationId,
          turns: [
            ...starts.filter((turn) => turn.turnId !== event.turnId),
            { turnId: event.turnId, timestamp: event.timestamp },
          ].slice(-64),
        });
      }
      this.emit({
        ...event,
        eventId: sourceId ? stableId(`${sourceId}:${index}`) : undefined,
        threadId: event.threadId ?? this.lookupSession(sessionId)?.adapterSessionId ?? sessionId,
        ...((event.turnId ?? this.rootTurns.get(sessionId))
          ? { turnId: event.turnId ?? this.rootTurns.get(sessionId)! }
          : {}),
      });
    }
  }

  /** Native transcript timestamps correlate late output with its originating root turn. */
  ingestClaudeTranscriptEntry(
    sessionId: string,
    entry: Record<string, unknown>,
    sourceId?: string,
    options?: {
      runtimeStatusOnly?: boolean;
      rootWaitsMayResolve?: boolean;
      nativeTurnOrigin?: "user" | "system";
      /** The managed hook/discovery source established this transcript's session owner. */
      ownedTranscript?: boolean;
    },
  ): void {
    const events = mapClaudeTranscriptEntry(entry, {
      ...this.envelope(
        sessionId,
        typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      ),
      rootWaitsMayResolve: options?.rootWaitsMayResolve,
      nativeTurnOrigin: options?.nativeTurnOrigin,
    });
    if (!events.length) return;
    const starts = this.claudeTurnStarts(sessionId, events[0]!.runtimeGenerationId);
    const occurredAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    // Claude writes the user entry immediately before UserPromptSubmit. Both
    // sources retain their own occurrence IDs; this only correlates a turn.
    const following =
      entry.type === "user"
        ? starts.find((turn) => {
            const gap = Date.parse(turn.timestamp) - occurredAt;
            return gap >= 0 && gap <= 1000;
          })
        : undefined;
    const turnId =
      (typeof entry.promptId === "string" ? entry.promptId : undefined) ??
      following?.turnId ??
      (Number.isFinite(occurredAt)
        ? [...starts].reverse().find((turn) => Date.parse(turn.timestamp) <= occurredAt)?.turnId
        : this.rootTurns.get(sessionId));
    const session = this.lookupSession(sessionId);
    for (const [index, event] of events.entries()) {
      if (options?.runtimeStatusOnly && event.type === "message_chunk") continue;
      const threadId =
        (event.type === "runtime_observation" && event.rootWaitsResolved
          ? options?.ownedTranscript
            ? (session?.adapterSessionId ?? sessionId)
            : undefined
          : undefined) ??
        event.threadId ??
        (typeof entry.sessionId === "string"
          ? entry.sessionId
          : (session?.adapterSessionId ?? sessionId));
      if (
        event.type === "runtime_observation" &&
        event.rootWaitsResolved &&
        session?.adapterSessionId &&
        threadId !== session.adapterSessionId
      )
        continue;
      // Native transcript completion is a repair path, not a duplicate write for
      // every successful hook. Keep occurrence indices stable when skipping facts.
      if (
        event.type === "runtime_observation" &&
        event.attention?.state === "resolved" &&
        !Object.values(session?.runtimeState?.attention ?? {}).some(
          (wait) =>
            wait.state === "waiting" &&
            wait.source === event.source &&
            wait.id === event.attention!.id &&
            (!wait.threadId || wait.threadId === threadId),
        )
      )
        continue;
      if (event.type === "tool_call" && event.name === "" && session?.runtimeSummary) {
        const tools = session.runtimeSummary.activeTools;
        const key = stableId(JSON.stringify([threadId, event.toolCallId]));
        const legacyKey = stableId(JSON.stringify([threadId, turnId, event.toolCallId]));
        if (!tools[key] && !tools[legacyKey]) continue;
      }
      this.emit({
        ...event,
        eventId: event.eventId ?? (sourceId ? stableId(`${sourceId}:${index}`) : undefined),
        threadId,
        ...(turnId ? { turnId } : {}),
      });
    }
  }

  /** Historical decoder only; retired JSON execution is not a retained transport. */
  ingestCodexJsonEvent(sessionId: string, event: Record<string, unknown>, rawLine?: string): void {
    this.emitAll(mapCodexJsonEvent(event, this.envelope(sessionId, undefined, rawLine)));
  }

  ingestCodexRolloutEntry(
    sessionId: string,
    entry: Record<string, unknown>,
    sourceId: string,
  ): void {
    const session = this.lookupSession(sessionId);
    if (!session?.adapterSessionId) return;
    const envelope = this.envelope(
      sessionId,
      typeof entry.timestamp === "string" ? entry.timestamp : undefined,
    );
    const events = mapCodexRolloutEntry(
      entry,
      { ...envelope, rawRef: sourceId },
      session.adapterSessionId,
      this.rootTurns.get(sessionId),
    );
    for (const [index, event] of events.entries()) {
      if (event.type === "turn_started") this.rootTurns.set(sessionId, event.turnId);
      this.emit({ ...event, eventId: stableId(`${sourceId}:${index}`) });
    }
  }

  /** PTY heuristics supply observation evidence, never guessed tool approvals. */
  ingestPtyChunk(sessionId: string, chunk: string): void {
    const envelope = this.envelope(sessionId);
    this.emitPtyEvents(sessionId, mapPtyText(chunk, envelope));

    // Real TUIs frequently split a selectable prompt across multiple onData
    // chunks (Claude's "Quick saf" / "ety check" is one observed case). Keep a
    // bounded active-terminal window solely to recover those structured startup
    // prompts. Normal notices still map from the current chunk, while the window
    // contributes approval_request events only. Stable prompt-kind request ids
    // suppress redraw duplicates without retaining unbounded terminal history.
    const window = `${this.ptyOutputWindows.get(sessionId) ?? ""}${chunk}`.slice(-16_384);
    this.ptyOutputWindows.set(sessionId, window);
    this.emitPtyEvents(
      sessionId,
      mapPtyText(window, envelope).filter((event) => event.type === "approval_request"),
    );
  }

  /** Confirmed managed-process exits own lifecycle; attachment loss is unavailable evidence. */
  ingestTerminalExit(
    sessionId: string,
    exitCode: number | null | undefined,
    outcome?: { attachmentLost?: boolean; signal?: string | number | null },
  ): void {
    this.clearPtyIngestionState(sessionId);
    if (this.lookupSession(sessionId)?.externalClaudeBackground || outcome?.attachmentLost) {
      // `claude attach` is only a terminal client. Its exit (including failure)
      // says nothing about the independent worker's lifecycle or pending input.
      this.emit({
        ...this.envelope(sessionId),
        type: "runtime_observation",
        source: this.kindFor(sessionId) === "claude-code" ? "claude-agents" : "codex-pty",
        activity: "unavailable",
        reason: "Terminal attachment lost; awaiting evidence of the managed worker outcome.",
      });
      return;
    }
    if (
      this.lookupSession(sessionId)?.status === "stopping" ||
      this.lookupSession(sessionId)?.status === "stopped"
    )
      return;
    const finished = exitCode === 0 && !outcome?.signal;
    this.emit({
      type: "session_status",
      status: finished ? "finished" : "failed",
      termination: {
        reason: outcome?.signal ? "signal" : "exit",
        exitCode: exitCode ?? null,
        ...(outcome?.signal ? { signal: String(outcome.signal) } : {}),
      },
      sessionId,
      providerInstanceId: this.instanceIdFor(sessionId),
      providerKind: this.kindFor(sessionId),
      timestamp: this.now(),
    });
  }

  private resolveSession(binding: ProviderSessionBinding): SessionRecord | undefined {
    return this.lookupSession(binding.sessionId);
  }

  private emitPtyEvents(sessionId: string, events: RuntimeEvent[]): void {
    let emitted = this.emittedPtyApprovalRequestIds.get(sessionId);
    for (const event of events) {
      if (event.type === "approval_request") {
        emitted ??= new Set<string>();
        if (emitted.has(event.requestId)) continue;
        emitted.add(event.requestId);
        this.emittedPtyApprovalRequestIds.set(sessionId, emitted);
      }
      this.emit(event);
    }
  }

  private clearPtyIngestionState(sessionId: string): void {
    this.mapClaudeHookRecord.forget(sessionId);
    this.ptyOutputWindows.delete(sessionId);
    this.emittedPtyApprovalRequestIds.delete(sessionId);
  }

  /** The RuntimeAdapter kind of the session, falling back to the instance kind. */
  private kindFor(sessionId: string): RuntimeAdapter {
    return this.lookupSession(sessionId)?.runtimeAdapter ?? this.instance.kind;
  }

  /** Every PTY profile owns its binding, configuration, and event envelope. */
  private instanceIdFor(_sessionId: string): string {
    return this.instance.id;
  }

  private bindingForSession(session: SessionRecord): ProviderSessionBinding {
    // Re-read the live session so the binding reflects the current status and
    // adapter-native id rather than a snapshot captured before the op ran.
    const live = this.lookupSession(session.id) ?? session;
    return {
      sessionId: live.id,
      providerInstanceId: this.instanceIdFor(live.id),
      adapterSessionId: live.adapterSessionId,
      status: live.status,
    };
  }

  private currentStatus(binding: ProviderSessionBinding): SessionStatus {
    return this.lookupSession(binding.sessionId)?.status ?? binding.status;
  }

  private emitCurrentStatus(binding: ProviderSessionBinding): void {
    // Mirror the stopSession reasoning: lifecycle records on the start/fork path
    // are owned by the runners and dedicated stop/delete actions, NOT the
    // provider. A synchronous start failure (CLI not on PATH, terminal backend
    // spawn throw) has already set status 'failed' and recorded `session_failed`
    // directly by the time this runs, so projecting a session_status here would
    // double-record the lifecycle event once the projection consumer is wired.
    // Skip any status whose projection is a lifecycle record; only non-terminal
    // starting/running-style transitions (which project to no record) emit.
    const status = this.currentStatus(binding);
    if (
      status === "failed" ||
      status === "finished" ||
      status === "stopping" ||
      status === "stopped"
    ) {
      return;
    }
    this.emitStatus(binding, status);
  }

  private emitStatus(binding: ProviderSessionBinding, status: SessionStatus): void {
    this.emit({
      type: "session_status",
      status,
      sessionId: binding.sessionId,
      providerInstanceId: this.instanceIdFor(binding.sessionId),
      providerKind: this.kindFor(binding.sessionId),
      timestamp: this.now(),
    });
  }

  private rootTurns = new Map<string, string>();
  private generations = new Map<string, string>();

  private claudeTurnStarts(sessionId: string, runtimeGenerationId?: string) {
    const cached = this.turnStarts.get(sessionId);
    if (cached && cached.runtimeGenerationId === runtimeGenerationId) return cached.turns;
    const turns =
      this.lookupRootTurns?.(sessionId, runtimeGenerationId).filter(
        (turn) => turn.runtimeGenerationId === runtimeGenerationId,
      ) ?? [];
    // Cache empty histories too: restart transcript replay can precede the
    // first native turn-start hook and contain thousands of entries.
    this.turnStarts.set(sessionId, { runtimeGenerationId, turns });
    return turns;
  }

  ingestRuntimeEvent(
    sessionId: string,
    event: import("@agent-canvas/shared").BareRuntimeEvent,
  ): void {
    this.emit({ ...this.envelope(sessionId), ...event } as RuntimeEvent);
  }

  private emit(event: RuntimeEvent): void {
    event = {
      ...event,
      eventId: event.eventId ?? crypto.randomUUID(),
      runtimeGenerationId:
        event.runtimeGenerationId ?? this.envelope(event.sessionId).runtimeGenerationId,
    };
    for (const cb of this.subscribers) cb(event);
  }

  private emitAll(events: RuntimeEvent[]): void {
    for (const event of events) this.emit(event);
  }

  private envelope(sessionId: string, timestamp?: string, rawLine?: string): RuntimeEventEnvelope {
    let runtimeGenerationId =
      this.generations.get(sessionId) ??
      this.lookupSession(sessionId)?.runtimeSummary?.runtimeGenerationId;
    if (!runtimeGenerationId) {
      runtimeGenerationId = crypto.randomUUID();
      this.generations.set(sessionId, runtimeGenerationId);
    }
    return {
      runtimeGenerationId,
      sessionId,
      providerInstanceId: this.instanceIdFor(sessionId),
      providerKind: this.kindFor(sessionId),
      timestamp: timestamp ?? this.now(),
      rawLine,
    };
  }
}

export function createCliRuntimeProvider(deps: CliRuntimeProviderDeps): CliRuntimeProvider {
  return new CliRuntimeProvider(deps);
}
