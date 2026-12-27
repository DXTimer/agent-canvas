import type { FilesystemContextRecord } from "./projects";
import type { RuntimeAdapter } from "./runtime";
import type {
  ProviderCatalog,
  RuntimeUserInputQuestion,
  RuntimeUserInputResponse,
  StructuredTurnInput,
} from "./conversation";
import type {
  EventLevel,
  SessionRecord,
  SessionRuntimeMode,
  SessionStatus,
  SessionUsageRecord,
  StartSessionRequest,
} from "./sessions";

/** Only for failures before a provider's message acceptance boundary. */
export class ProviderTurnNotSentError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ProviderTurnNotSentError";
  }
}

// Canonical ProviderRuntime facade types (Phase 0 of the ProviderRuntime plan).
// These are additive: nothing here replaces `RuntimeAdapter`, `SessionRecord`,
// or `NormalizedEventRecord`. Existing types are imported, never duplicated.

export type ProviderTransport =
  | "claude-pty"
  | "claude-sdk"
  | "codex-pty"
  | "codex-app-server"
  | "opencode-sdk";

export type ProviderCapabilities = {
  interrupt: boolean;
  structuredApprovals: boolean;
  modelSelection: boolean;
  threadRead: boolean;
  threadRollback: boolean;
  nativeResume: boolean;
  terminalSurface: boolean;
};

const ALL_RUNTIME_MODES: readonly SessionRuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

/** Runtime policies that each native transport can actually enforce. */
export const RUNTIME_MODES_BY_TRANSPORT: Record<ProviderTransport, readonly SessionRuntimeMode[]> =
  {
    "claude-pty": ALL_RUNTIME_MODES,
    "claude-sdk": ALL_RUNTIME_MODES,
    "codex-pty": ALL_RUNTIME_MODES,
    "codex-app-server": ALL_RUNTIME_MODES,
    "opencode-sdk": ["approval-required", "full-access"],
  };

export function runtimeModesForTransport(
  transport: ProviderTransport,
): readonly SessionRuntimeMode[] {
  return RUNTIME_MODES_BY_TRANSPORT[transport];
}

/** Human-readable daemon-confirmed policy detail shown in session chrome. */
export function runtimePolicySummary(
  transport: ProviderTransport,
  mode: SessionRuntimeMode,
): string {
  if (transport === "claude-pty") {
    return mode === "full-access"
      ? "--dangerously-skip-permissions"
      : `--permission-mode ${mode === "auto-accept-edits" ? "acceptEdits" : mode === "approval-required" ? "default" : "auto"}`;
  }
  if (transport === "claude-sdk") {
    return `permissionMode=${mode === "full-access" ? "bypassPermissions" : mode === "auto-accept-edits" ? "acceptEdits" : mode === "approval-required" ? "default" : "auto"}`;
  }
  if (transport === "codex-app-server") {
    if (mode === "full-access") return "never · danger-full-access";
    if (mode === "approval-required") return "untrusted · read-only · user review";
    return `on-request · workspace-write · ${mode === "auto" ? "AI review" : "user review"}`;
  }
  if (transport === "codex-pty") {
    if (mode === "full-access") return "--dangerously-bypass-approvals-and-sandbox";
    const base =
      mode === "approval-required"
        ? "-a on-request -s read-only"
        : "-a on-request -s workspace-write";
    return mode === "auto" ? `${base} · AI review` : base;
  }
  if (transport === "opencode-sdk")
    return mode === "full-access" ? "OpenCode allow permissions" : "OpenCode ask permissions";
  throw new Error(`Unsupported provider transport: ${String(transport)}`);
}

/**
 * The capabilities each transport exposes, constant per transport. This is the
 * single source of truth the CLIENT uses to gate provider-specific UI (the
 * structured-approval composer on `structuredApprovals`, the terminal tab on
 * `terminalSurface`) WITHOUT a per-provider RPC: the daemon stamps each
 * serialized session with its bound `transport` (see `SessionRecord.transport`)
 * and the client resolves the capabilities here. It mirrors each provider's own
 * `capabilities()` constant, made precise per transport. Structured harnesses
 * report `terminalSurface: false` where the coarse
 * CLI constant was optimistically `true`.
 */
export const CAPABILITIES_BY_TRANSPORT: Record<ProviderTransport, ProviderCapabilities> = {
  "claude-pty": {
    interrupt: true,
    structuredApprovals: false,
    modelSelection: false,
    threadRead: false,
    threadRollback: false,
    nativeResume: true,
    terminalSurface: true,
  },
  "claude-sdk": {
    interrupt: true,
    structuredApprovals: true,
    modelSelection: true,
    threadRead: false,
    threadRollback: false,
    nativeResume: true,
    terminalSurface: false,
  },
  "codex-pty": {
    interrupt: true,
    structuredApprovals: false,
    modelSelection: false,
    threadRead: false,
    threadRollback: false,
    nativeResume: true,
    terminalSurface: true,
  },
  "codex-app-server": {
    interrupt: true,
    structuredApprovals: true,
    modelSelection: true,
    threadRead: true,
    threadRollback: true,
    nativeResume: true,
    terminalSurface: false,
  },
  "opencode-sdk": {
    interrupt: true,
    structuredApprovals: true,
    modelSelection: true,
    threadRead: true,
    threadRollback: true,
    nativeResume: true,
    terminalSurface: false,
  },
};

/** Resolve a transport's constant capability set. */
export function capabilitiesForTransport(transport: ProviderTransport): ProviderCapabilities {
  return CAPABILITIES_BY_TRANSPORT[transport];
}

/** Catalog identity is host + slug, including in fleet snapshots and UI caches. */
export function uniqueProviderInstances<T extends { hostId: string; id: string }>(
  instances: T[],
): T[] {
  return [
    ...new Map(
      instances.map((instance) => [JSON.stringify([instance.hostId, instance.id]), instance]),
    ).values(),
  ];
}

export type ProviderInstanceRecord = {
  id: string;
  kind: RuntimeAdapter;
  hostId: string;
  label: string;
  transport: ProviderTransport;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProviderSessionBinding = {
  sessionId: string;
  providerInstanceId: string;
  adapterSessionId?: string;
  resumeCursor?: string;
  runtimePayload?: Record<string, unknown> & {
    codexRuntime?: import("./codex-runtime").CodexRuntimeIdentity;
    claudeRuntime?: import("./claude-runtime").ClaudeRuntimeIdentity;
  };
  status: SessionStatus;
};

/**
 * Built-in instances use the driver kind as their default instance id.
 * Sessions with no explicit binding fall back to this id when routing.
 */
export function defaultInstanceIdForDriver(kind: RuntimeAdapter): string {
  return kind;
}

/**
 * The provider instance a NEW session should bind to by default when the user
 * has not explicitly picked one in the composer. This is SDK-first for Claude:
 * `claude-code` steers to the `claude-sdk` instance (the primary structured
 * experience — real approvals via `canUseTool`, same-id resume, no keystroke
 * hacks); every other kind falls back to its kind-slug default instance.
 *
 * Deliberately DISTINCT from `defaultInstanceIdForDriver`, which is the daemon's
 * ROUTING fallback for a session with no persisted binding. That stays the kind
 * slug (`claude-pty` for Claude) so pre-existing/legacy unbound sessions keep
 * their transport on restart. This helper only steers the compose UI's default
 * selection for brand-new sessions.
 */
export function defaultNewSessionInstanceIdForKind(kind: RuntimeAdapter): string {
  if (kind === "claude-code") return "claude-sdk";
  if (kind === "codex-cli") return "codex-app-server";
  return defaultInstanceIdForDriver(kind);
}

/**
 * The transports each driver kind can actually run, in display order. This is
 * the single source of truth for both the add-instance wizard (kind -> valid
 * transports) and the daemon's CRUD validation (a transport must be legal for
 * its kind), so the two never drift.
 *
 *   claude-code -> claude-sdk | claude-pty
 *   codex-cli   -> codex-app-server | codex-pty
 *
 * `claude-sdk` is listed FIRST for `claude-code`: it is the primary structured
 * Claude transport (first-party SDK), with `claude-pty` the explicit "live
 * terminal" choice. This order drives the picker display
 * order; the new-session default instance is chosen separately (see the compose
 * request / picker fallback), which lets the default flip to SDK-first without
 * changing the daemon's `defaultInstanceIdForDriver` routing fallback.
 */
export const TRANSPORTS_BY_KIND: Record<RuntimeAdapter, ProviderTransport[]> = {
  "claude-code": ["claude-sdk", "claude-pty"],
  "codex-cli": ["codex-app-server", "codex-pty"],
  cursor: [],
  grok: [],
  antigravity: [],
  opencode: ["opencode-sdk"],
  acp: [],
};

export function validTransportsForKind(kind: RuntimeAdapter): ProviderTransport[] {
  return TRANSPORTS_BY_KIND[kind] ?? [];
}

export function isValidTransportForKind(
  kind: RuntimeAdapter,
  transport: ProviderTransport,
): boolean {
  return validTransportsForKind(kind).includes(transport);
}

/**
 * The provider-instance ids the daemon always (idempotently) seeds on startup:
 * the kind-slug defaults plus the two structured-transport instances.
 * Deleting one is futile — it re-seeds on the next restart — so the CRUD delete
 * route denies it with a 4xx. Editing a default IS allowed (the seed is
 * INSERT OR IGNORE, so an edit survives restart).
 */
export const SEEDED_PROVIDER_INSTANCE_IDS: readonly string[] = [
  "claude-code",
  "claude-sdk",
  "codex-cli",
  "codex-app-server",
  "opencode",
];

export function isSeededProviderInstanceId(id: string): boolean {
  return SEEDED_PROVIDER_INSTANCE_IDS.includes(id);
}

// Instance-id slug rule: lowercase letters / digits / dashes, starting with a
// letter, max 64 chars.
export const PROVIDER_INSTANCE_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export function isValidProviderInstanceId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && PROVIDER_INSTANCE_ID_PATTERN.test(id);
}

/**
 * Normalize a free-text label into a kebab-case slug suffix (lowercase, dashes,
 * trimmed to 48 chars so a `${kind}-${slug}` id stays under the 64-char cap).
 */
export function slugifyProviderInstanceLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * Derive a full instance id from a driver kind + label, prefixing the kind slug
 * so custom instances never collide with another kind's default
 * (e.g. kind `claude-code`, label "Work" -> `claude-code-work`). Returns "" when
 * the label slugs to nothing, so callers can treat that as "no id yet".
 */
export function deriveProviderInstanceId(kind: RuntimeAdapter, label: string): string {
  const slug = slugifyProviderInstanceLabel(label);
  return slug ? `${kind}-${slug}` : "";
}

/** Accept a `#rrggbb` hex accent, else undefined (empty / malformed input). */
export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

// Every RuntimeEvent variant carries this shared envelope.
export type RuntimeEventBase = {
  /** Activation identity; old persisted records may omit it. */
  runtimeGenerationId?: string;
  /** Constituent identities of a coalesced text delta, in concatenation order. */
  textBatch?: { eventId: string; timestamp: string; bytes: number }[];
  /** Optional on legacy observations; native adapters preserve these identities. */
  eventId?: string;
  /** Exact daemon submission correlation, only when proven by the adapter. */
  submissionId?: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  /** Native identity when itemId is a stable projection alias (for example an acknowledged prompt). */
  nativeItemId?: string;
  /** Native transcript ancestry, when reported independently of thread ancestry. */
  nativeParentItemId?: string;
  streamId?: string;
  parentThreadId?: string;
  /** Native spawn provenance; absent when the provider did not report it. */
  parentTurnId?: string;
  sessionId: string;
  providerInstanceId: string;
  // The RuntimeAdapter kind that produced the event. Stamped by the provider on
  // every event so downstream consumers can attribute/branch by provider
  // without re-deriving it. Distinct from `providerInstanceId`, which identifies
  // the *configured* instance (kind slug for default instances).
  providerKind: RuntimeAdapter;
  timestamp: string;
  rawRef?: string;
  // Optional severity hint for sources whose level is NOT derivable from the
  // variant alone (today: the PTY text heuristics, whose level depends on
  // whether the raw chunk literally contains "error"). When present, the
  // NormalizedEventRecord projection uses it verbatim; when absent, the
  // projection derives the level from the variant. This preserves per-source
  // level parity now that the projection is the sole producer of the record.
  level?: EventLevel;
  // Optional summary override for sources whose NormalizedEventRecord summary is
  // REAL content, not a variant-derived label (today: Claude transcript entries,
  // whose summary is the "Claude: …"/"User: …" preface + summarized message
  // text). When present, the projection uses it verbatim in place of the
  // variant's canonical summary; when absent, the projection derives the summary
  // from the variant. Sibling of `level` above — a per-source parity
  // carry-through now that the projection is the sole producer of the record.
  summary?: string;
  // Marks an event whose projected record may ALREADY exist from another source
  // (today: Claude transcript entries, which can describe the same substance a
  // hook already reported). The recorder asks the database to skip the insert if
  // a row with the same dedupe hash is present, so the check and the insert
  // happen together and a duplicate cannot slip between them.
  //
  // Opt-in, and deliberately narrow: applied to every event it would silently
  // swallow legitimate repeats — the same tool run twice with identical
  // arguments, a warning that recurs — which every other source relies on
  // landing. Third sibling of `level` and `summary`: a per-source carry-through
  // that exists because the projection is the sole producer of the record.
  dedupeOnRecord?: boolean;
};

/**
 * Harness-owned output payloads. These deliberately preserve the vocabulary of
 * the transport that emitted them instead of pretending every provider exposes
 * one interchangeable "plan" or "artifact" concept.
 *
 * The surrounding RuntimeEvent envelope is shared infrastructure (session
 * identity, provider instance, timestamps). The payload and lifecycle remain
 * harness-specific and are rendered by schema-specific canvas readers.
 */
export type ClaudeTodoItem = {
  content: string;
  status: string;
  activeForm?: string;
};

export type CodexTurnPlanStep = {
  step: string;
  status: string;
};

export type AcpSessionPlanEntry = {
  content: string;
  status: string;
  priority?: string;
};

export type ClaudeArtifactInput = {
  filePath: string;
  favicon: string;
  description?: string;
  label?: string;
  url?: string;
  force?: boolean;
};

export type ClaudeArtifactOutput = {
  url?: string;
  path?: string;
  title?: string;
  version?: string;
  capabilities?: unknown;
  stored?: unknown;
  warnings?: string[];
  contract?: string;
  raw?: unknown;
};

export type ClaudeTaskSnapshot = {
  taskId: string;
  subject?: string;
  description?: string;
  activeForm?: string;
  status?: string;
  owner?: string;
  blocks?: string[];
  blockedBy?: string[];
  metadata?: Record<string, unknown>;
};

export type RuntimeEvent = RuntimeEventBase &
  (
    | { type: "turn_started"; turnId: string }
    | ({ type: "runtime_observation" } & import("./runtime-observation").RuntimeObservation)
    | {
        /** Observed provider hook lifecycle; never includes command text or output. */
        type: "hook_activity";
        hookId: string;
        eventName: string;
        status: "running" | "completed" | "failed" | "cancelled";
        exitCode?: number;
      }
    | {
        type: "message_chunk";
        role: "assistant" | "user" | "thought";
        text: string;
        contentMode?: "delta" | "snapshot";
        /** Native classification when the provider explicitly labels its message. */
        messagePhase?: "commentary" | "final_answer";
        /** Native child provenance. Child text is display content, never a parent result. */
        parentToolUseId?: string;
      }
    | {
        type: "tool_call";
        toolCallId: string;
        name: string;
        status: "pending" | "in_progress" | "completed" | "failed";
        input?: unknown;
        output?: unknown;
        outputMode?: "delta" | "snapshot";
        outputRef?: ToolOutputReference;
      }
    | {
        type: "claude_todo_list";
        toolUseId?: string;
        todos: ClaudeTodoItem[];
      }
    | {
        type: "claude_plan_document";
        toolUseId?: string;
        planPath?: string;
        plan: string;
      }
    | {
        type: "claude_artifact";
        toolUseId: string;
        phase: "requested" | "completed" | "failed";
        input: ClaudeArtifactInput;
        output?: ClaudeArtifactOutput;
      }
    | {
        type: "claude_task";
        toolUseId: string;
        operation: "create" | "get" | "update" | "list";
        task: ClaudeTaskSnapshot;
        result?: Record<string, unknown>;
      }
    | {
        type: "codex_turn_plan";
        threadId: string;
        turnId: string;
        explanation?: string;
        plan: CodexTurnPlanStep[];
      }
    | {
        type: "codex_plan_item";
        itemId: string;
        threadId?: string;
        turnId?: string;
        text: string;
      }
    | {
        type: "acp_session_plan";
        entries: AcpSessionPlanEntry[];
      }
    /**
     * Compatibility-only shape for persisted events created before harness
     * outputs became distinct. New provider adapters must emit one of the
     * harness-specific variants above.
     */
    | { type: "plan"; entries: { text: string; status: string }[] }
    | ({
        type: "approval_request";
        choices?: ApprovalChoice[];
        requestId: string;
        tool: string;
        detail?: unknown;
      } & Partial<ApprovalOccurrence>)
    | { type: "approval_resolved"; approval: ApprovalLifecycleRecord }
    | { type: "approval_updated"; approval: ApprovalLifecycleRecord }
    | {
        type: "user_input_request";
        requestId: string;
        responseMode?: "rpc" | "message";
        prompt: string;
        questions?: RuntimeUserInputQuestion[];
      }
    | { type: "user_input_resolved"; requestId: string; response?: RuntimeUserInputResponse }
    | { type: "provider_catalog"; catalog: ProviderCatalog }
    | { type: "turn_diff"; diff: string }
    | { type: "usage"; usage: SessionUsageRecord; replaceExisting?: boolean }
    | {
        type: "file_changed";
        path: string;
        changeKind: "created" | "modified" | "deleted";
        diff?: string;
      }
    | {
        /**
         * Provider-owned work that can outlive the parent assistant turn.
         * `workId` is stable for the native child/workflow lifecycle so replay
         * consumers can reduce start/finish updates without polling.
         */
        type: "child_work_status";
        workId: string;
        workKind: "subagent" | "workflow" | "background";
        status: "in_progress" | "completed" | "failed" | "cancelled" | "paused" | "inactive";
        /** An async handoff repeats a launch; it cannot start a new execution after completion. */
        startOrigin?: "handoff";
        label?: string;
      }
    // A provider-neutral progress/log line with no richer canonical shape (e.g.
    // session-lifecycle hooks, thread boot notices, generic attention-worthy PTY
    // output). Projects to the coarse `progress` NormalizedEventType.
    | {
        type: "notice";
        text: string;
        maestroSpeech?: import("./maestro").MaestroUtterance;
        providerResponse?: import("./sessions").ProviderResponseReceipt;
        resolvedProviderRequestId?: string;
      }
    | {
        type: "turn_finished";
        stopReason: string;
        /** Provider-authored final root assistant text; replaces provisional chunks for this turn only. Empty forbids fallback. */
        assistantTextSnapshot?: string;
      }
    | {
        type: "session_status";
        status: SessionStatus;
        termination?: {
          reason: "exit" | "signal" | "startup_failure" | "stop";
          exitCode?: number | null;
          signal?: string;
        };
      }
    | {
        type: "error";
        message: string;
        fatal: boolean;
        code?: import("./claude-runtime").ClaudeConfigurationErrorCode;
      }
  );

// Distributive `Omit` so each variant's discriminant + payload survive; a plain
// `Omit` over the union would collapse to only the shared `RuntimeEventBase`
// keys.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * A `RuntimeEvent` variant WITHOUT the shared `RuntimeEventBase` envelope — i.e.
 * just `{ type, ...payload }`. A caller with no provider-native record to parse
 * hands these to a provider ingest tap, which stamps the base
 * (sessionId/providerInstanceId/providerKind/timestamp) and emits the full
 * event. This keeps callers from having to know the envelope fields.
 */
export type BareRuntimeEvent = DistributiveOmit<
  RuntimeEvent,
  Exclude<
    keyof RuntimeEventBase,
    | "eventId"
    | "level"
    | "submissionId"
    | "threadId"
    | "turnId"
    | "itemId"
    | "nativeItemId"
    | "streamId"
    | "parentThreadId"
    | "parentTurnId"
  >
>;

export type StartSessionInput = {
  session: SessionRecord;
  context: FilesystemContextRecord;
  request: StartSessionRequest;
};

export type ResumeSessionInput = {
  session: SessionRecord;
  context: FilesystemContextRecord;
  /** Admitted destination binding for an explicit compatible profile transition. */
  binding?: ProviderSessionBinding;
};

/**
 * A short, provider-synthesized identity for a session before its runtime and
 * optional worktree are created. `worktreeSlug` is intentionally separate from
 * the display title: it is a compact filesystem/branch component, not UI copy.
 */
export type SessionIdentity = {
  title: string;
  worktreeSlug: string;
};

export type SynthesizeSessionIdentityInput = {
  prompt: string;
  context: FilesystemContextRecord;
  runtimeAdapter: RuntimeAdapter;
  signal?: AbortSignal;
};

export type ApprovalOccurrence = { approvalId: string; bindingId: string };
export type ApprovalAdapterResult = { status: "accepted" | "stale" | "not_found" };
export type ApprovalChoice = {
  id: string;
  label: string;
  decision: "allow" | "deny";
  scope: "once" | "session" | "always";
};

export type ApprovalLifecycleRecord = ApprovalOccurrence & {
  runtimeGenerationId?: string;
  choices?: ApprovalChoice[];
  choiceId?: string;
  sessionId: string;
  providerInstanceId: string;
  providerKind: RuntimeEvent["providerKind"];
  requestId: string;
  tool: string;
  detail?: unknown;
  requestedAt: string;
  sequence: number;
  state: "pending" | "resolved" | "delivery_unknown" | "unavailable";
  actionId?: string;
  decision?: "allow" | "deny";
  note?: string;
  resolvedAt?: string;
  reason?: string;
};

export type NativeTurnReconciliation =
  | { state: "active"; reason?: string }
  | { state: "unknown"; reason?: string }
  | {
      state: "completed" | "failed" | "interrupted";
      threadId: string;
      turnId: string;
      assistantTextSnapshot: string;
      events: RuntimeEvent[];
    };

export interface ProviderRuntime {
  readonly instance: ProviderInstanceRecord;
  capabilities(): ProviderCapabilities;

  startSession(input: StartSessionInput): ProviderSessionBinding;
  resumeSession(input: ResumeSessionInput): ProviderSessionBinding;
  confirmNativeResume?(
    binding: ProviderSessionBinding,
  ): Promise<import("./provider-continuation").NativeResumeReceipt>;
  sendTurn(binding: ProviderSessionBinding, text: string): void;
  sendStructuredTurn?(binding: ProviderSessionBinding, input: StructuredTurnInput): Promise<void>;
  discoverWorkspaceCatalog?(context: FilesystemContextRecord): Promise<ProviderCatalog>;
  discoverCatalog?(binding: ProviderSessionBinding): Promise<ProviderCatalog>;
  rewind?(binding: ProviderSessionBinding, turns: number): Promise<{ retainedTurnIds: string[] }>;
  readNativeTurnIds?(binding: ProviderSessionBinding): Promise<string[]>;
  reconcileNativeTurn?(
    binding: ProviderSessionBinding,
    turnId: string,
  ): Promise<NativeTurnReconciliation>;
  feedback?(
    binding: ProviderSessionBinding,
    input: { classification: string; reason?: string; includeLogs?: boolean },
  ): Promise<void>;
  compact?(binding: ProviderSessionBinding): Promise<void>;
  dismissUserInput?(binding: ProviderSessionBinding, requestId: string): Promise<void>;
  respondToStructuredUserInput?(
    binding: ProviderSessionBinding,
    requestId: string,
    answers: Record<string, string[]>,
  ): Promise<void>;
  interruptTurn(binding: ProviderSessionBinding, expectedTurnId?: string): void;
  respondToApproval(
    binding: ProviderSessionBinding,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): ApprovalAdapterResult | Promise<ApprovalAdapterResult>;
  respondToUserInput(
    binding: ProviderSessionBinding,
    requestId: string,
    text: string,
  ): void | Promise<void>;
  hasPendingRequest?(binding: ProviderSessionBinding, requestId: string): boolean;
  stopSession(binding: ProviderSessionBinding): void | Promise<void>;

  /** Optional one-shot/programmatic provider call used before session launch. */
  synthesizeSessionIdentity?(
    input: SynthesizeSessionIdentityInput,
  ): Promise<SessionIdentity | undefined>;

  /** Optional native provider-thread naming (for example Codex app-server). */
  renameSession?(binding: ProviderSessionBinding, title: string): void | Promise<void>;

  // Optional, gated by capabilities().
  fork?(parent: ProviderSessionBinding, child: StartSessionInput): ProviderSessionBinding;
  readThread?(binding: ProviderSessionBinding): RuntimeEvent[];
  rollbackThread?(binding: ProviderSessionBinding, cursor: string): void;

  onEvent(cb: (event: RuntimeEvent) => void): () => void;
}

/** Bulk tool output is retained separately from the timeline preview. */
export type ToolOutputReference = {
  id: string;
  version: number;
  byteLength: number;
  format: "text" | "json";
  chunkCount: number;
  headBytes: number;
  tailBytes: number;
};
export type ToolOutputPage = {
  text: string;
  byteLength: number;
  format: "text" | "json";
  afterChunk?: number;
};
