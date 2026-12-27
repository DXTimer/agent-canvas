import type { CanvasNodeRecord } from "./canvas";
import type { FleetFailure } from "./host";
import type { LibraryAssetRef, SessionLibraryOverlay } from "./library-compositions";
import type { ProviderTransport } from "./provider-runtime";
import type { RuntimeAdapter } from "./runtime";
import type { ContextWorkContextMode, LiveContextCapabilityRequest } from "./context-enabled-work";

export {
  classifySessionBucket,
  deriveSessionBucket,
  STALE_MS,
  summarizeSessionForBucket,
  type SessionBucket,
  type SessionBucketSummary,
} from "./session-buckets";

export type SessionStatus =
  | "created"
  | "queued"
  | "starting"
  | "running"
  | "needs_attention"
  | "finished"
  | "failed"
  | "stopping"
  | "stopped"
  | "archived";

export type SessionDisposition = "open" | "done" | "discarded";

export type RuntimeSessionSummary = {
  /** Portable restore is historical evidence until a new runtime activation. */
  historyOnly?: boolean;
  sequence: number;
  runtimeGenerationId?: string;
  lastActivityAt: string;
  lastRootTurnStartedAt?: string;
  lastRootTurnFinishedAt?: string;
  lastRootTurnId?: string;
  lastRootStopReason?: string;
  lastRootMessage?: string;
  lastError?: { message: string; timestamp: string; fatal: boolean };
  terminalStatus?: "finished" | "failed" | "stopped";
  terminalAt?: string;
  activeTools: Record<string, string>;
  activeChildren: Record<string, string>;
  /** Small scalar projection; native task inventories stay in the indexed daemon store. */
  activeAgentCount?: number;
  activeBackgroundCommandCount?: number;
  pendingAttentionIds?: string[];
  pendingInteractionCount?: number;
};

/**
 * Fencing metadata for the daemon that may actively control a session.
 *
 * `epoch` is monotonically increased by a relocation commit. Fleet readers
 * must prefer the greatest epoch instead of whichever host response arrived
 * last. `conflictingOwnerHostIds` is a read-model projection used when two
 * records claim different owners at the same epoch; conflicted placement must
 * not be used for mutation routing.
 */
export type SessionPlacement = {
  ownerHostId: string;
  epoch: number;
  conflictingOwnerHostIds?: string[];
};

/**
 * Durable identity for a session's filesystem context. Context records may be
 * removed when an ephemeral workspace is reclaimed, but session history must
 * keep enough information to remain grouped with its original project and to
 * explain what was removed.
 */
export type SessionContextSnapshot = {
  contextId: string;
  label: string;
  path: string;
  type: import("./projects").FilesystemContextType;
  projectId?: string;
  projectName?: string;
  repoRoot?: string;
  repoRemote?: string;
  branch?: string;
  removedAt?: string;
  /** Every known filesystem copy produced while relocating this logical session. */
  workspaceCopies?: import("./projects").SessionWorkspaceCopy[];
};

export const SESSION_TITLE_MAX_LENGTH = 80;

/**
 * Produce the default user-facing session title from the first meaningful part
 * of a prompt. Keep natural words, casing, and punctuation instead of turning
 * the title into an implementation-oriented slug.
 */
export function deriveSessionTitle(prompt: string) {
  const lines = String(prompt ?? "")
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (/^```/u.test(trimmed)) return "";
      return trimmed
        .replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s+/u, "")
        .replace(/\[([^\]]+)\]\([^\s)]+\)/gu, "$1")
        .replace(/[*_`~]+/gu, "")
        .trim();
    })
    .filter((line) => line.length > 0);

  let title = lines[0] ?? "";
  title = title
    .replace(
      /^(?:please\s+|can you\s+|could you\s+|would you\s+|i (?:want|need) you to\s+|let['’]?s\s+)/iu,
      "",
    )
    .trim();

  const sentenceEnd = title.search(/[.!?](?:\s|$)/u);
  if (sentenceEnd >= 8) title = title.slice(0, sentenceEnd);

  title = title
    .replace(/\s+/gu, " ")
    .replace(/[\s:;,.!?-]+$/gu, "")
    .trim();
  if (!title) return "Untitled session";

  // Sentence-case ordinary lowercase openings while preserving product names
  // such as iOS and eBPF whose second character is intentionally uppercase.
  if (/^\p{Ll}\p{Ll}/u.test(title)) {
    title = title[0].toLocaleUpperCase() + title.slice(1);
  }

  if (title.length <= SESSION_TITLE_MAX_LENGTH) return title;
  const clipped = title.slice(0, SESSION_TITLE_MAX_LENGTH - 1);
  const wordBoundary = clipped.lastIndexOf(" ");
  const prefix = wordBoundary >= 40 ? clipped.slice(0, wordBoundary) : clipped;
  return `${prefix.trimEnd()}…`;
}

export type RuntimeAttachment = {
  state: "attached" | "detached" | "none";
  backend?: string;
  recoverable: boolean;
  reason?: string;
};

export type NormalizedEventType =
  | "session_started"
  | "session_forked"
  | "progress"
  | "message"
  | "tool_activity"
  | "question"
  | "approval_needed"
  | "follow_up_added"
  | "file_changed"
  | "artifact_produced"
  | "turn_finished"
  | "session_finished"
  | "session_failed"
  | "session_stopped";

export type EventLevel = "debug" | "info" | "warning" | "error";

export type SessionRecord = {
  /** Daemon-owned role; never accepted by ordinary session creation. */
  role?: "maestro";
  /** Deployment authorization projected by the controller on reads. */
  ownerMemberId?: string;
  access?: import("./deployment").ResourceAccess;
  chatGptConnectionId?: string;
  id: string;
  hostId: string;
  /** Durable active-owner fencing metadata. Optional only for legacy payloads. */
  placement?: SessionPlacement;
  contextId: string;
  runtimeAdapter: RuntimeAdapter;
  status: SessionStatus;
  title: string;
  prompt: string;
  contextMode?: ContextWorkContextMode;
  contextPackageId?: string;
  // The provider transport this session is bound to (derived from its provider
  // instance binding, falling back to the adapter's default instance). Stamped
  // by the daemon when serializing a session so the client can gate provider-
  // specific UI on `CAPABILITIES_BY_TRANSPORT[transport]` (structured-approval
  // composer, terminal tab) without a per-provider RPC. Optional so older
  // payloads / pre-binding rows deserialize; the client falls back gracefully.
  transport?: ProviderTransport;
  /** Safe catalog identity remains visible even when a bound profile is disabled. */
  providerProfile?: { id: string; label: string; enabled: boolean };
  launchOptions?: SessionLaunchOptions;
  adapterSessionId?: string;
  parentSessionId?: string;
  adapterParentSessionId?: string;
  forkedAt?: string;
  runtimeAttachment?: RuntimeAttachment;
  /** Durable provider observations, independent of workflow disposition and timeline retention. */
  runtimeState?: import("./runtime-observation").SessionRuntimeState;
  /** Committed canonical projection; independent of the bounded replay tail. */
  runtimeSummary?: RuntimeSessionSummary;
  /** Native background attachment adopted from host-local Claude discovery. */
  externalClaudeBackground?: { backgroundId: string; configDir: string };
  disposition?: SessionDisposition;
  dispositionAt?: string;
  contextSnapshot?: SessionContextSnapshot;
  createdAt: string;
  updatedAt: string;
  stoppedAt?: string;
};

export function sessionPlacement(session: SessionRecord): SessionPlacement {
  const epoch = session.placement?.epoch;
  return {
    ownerHostId: session.placement?.ownerHostId || session.hostId,
    epoch: Number.isSafeInteger(epoch) && Number(epoch) >= 0 ? Number(epoch) : 0,
    conflictingOwnerHostIds: session.placement?.conflictingOwnerHostIds,
  };
}

export function sessionHasAuthoritativePlacement(session: SessionRecord) {
  const placement = sessionPlacement(session);
  return (
    placement.ownerHostId === session.hostId &&
    (placement.conflictingOwnerHostIds?.length ?? 0) === 0
  );
}

/**
 * Collapse duplicate fleet records by fencing epoch, never response order.
 * Equal-epoch/different-owner claims are surfaced as a single conflicted row
 * so callers cannot accidentally treat both records as active owners.
 */
export function reconcileSessionPlacements(sessions: SessionRecord[]): SessionRecord[] {
  const grouped = new Map<string, SessionRecord[]>();
  for (const session of sessions) {
    const group = grouped.get(session.id) ?? [];
    group.push(session);
    grouped.set(session.id, group);
  }

  return Array.from(grouped.values(), (group) => {
    const maxEpoch = Math.max(...group.map((session) => sessionPlacement(session).epoch));
    const current = group.filter((session) => sessionPlacement(session).epoch === maxEpoch);
    const ownerHostIds = Array.from(
      new Set(current.map((session) => sessionPlacement(session).ownerHostId)),
    ).sort();
    const winner = current.slice().sort((left, right) => {
      const leftConsistent = sessionPlacement(left).ownerHostId === left.hostId ? 1 : 0;
      const rightConsistent = sessionPlacement(right).ownerHostId === right.hostId ? 1 : 0;
      if (leftConsistent !== rightConsistent) return rightConsistent - leftConsistent;
      const ownerDelta = sessionPlacement(left).ownerHostId.localeCompare(
        sessionPlacement(right).ownerHostId,
      );
      if (ownerDelta !== 0) return ownerDelta;
      return (
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
        (right.runtimeSummary?.sequence ?? 0) - (left.runtimeSummary?.sequence ?? 0)
      );
    })[0]!;
    const placement = sessionPlacement(winner);
    const conflictingOwnerHostIds = ownerHostIds.length > 1 ? ownerHostIds : undefined;
    // Return the record itself when its placement is already canonical, rather
    // than a copy that only differs by identity.
    //
    // Reconciliation runs over the WHOLE session list on every status delta, so
    // copying unconditionally handed every session a fresh object because one of
    // them changed. Downstream that is indistinguishable from real change: the
    // control plane's view-model caches key on record identity, so a single
    // delta invalidated every session's derivation and rebuilt the entire list.
    //
    // The comparison is against the STORED placement, not the normalized one, so
    // a record whose stored placement is absent, malformed, or stale still gets
    // the canonical copy — `sessionPlacement` coerces a bad epoch to 0 and an
    // empty owner to `hostId`, and those must be written through.
    if (
      winner.placement &&
      winner.placement.ownerHostId === placement.ownerHostId &&
      winner.placement.epoch === placement.epoch &&
      sameOwnerHostIds(winner.placement.conflictingOwnerHostIds, conflictingOwnerHostIds)
    ) {
      return winner;
    }
    return {
      ...winner,
      placement: {
        ownerHostId: placement.ownerHostId,
        epoch: placement.epoch,
        conflictingOwnerHostIds,
      },
    };
  });
}

/**
 * Element-wise, and deliberately strict about absence: `undefined` (no conflict
 * was ever recorded) is NOT the same as `[]` (a conflict list that is empty).
 * Collapsing them would let a record keep a stored `[]` while the canonical form
 * says `undefined`, and `sessionHasAuthoritativePlacement` reads that field.
 */
function sameOwnerHostIds(a: string[] | undefined, b: string[] | undefined) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

export type SetSessionDispositionRequest = {
  disposition: Exclude<SessionDisposition, "open">;
};

export type SetSessionDispositionResponse = {
  session: SessionRecord;
};

export type SessionLaunchOptions = {
  /** Per-session model override, retained for structured-provider resumes. */
  model?: string;
  /** Explicit provider-neutral permission policy for this session. */
  runtimeMode?: SessionRuntimeMode;
  /** @deprecated Compatibility for persisted/API callers; normalized to full-access. */
  bypassPermissions?: boolean;
  networkAccess?: boolean;
  claudeChrome?: boolean;
  libraryOverlay?: SessionLibraryOverlay;
  /** Read-time diagnostic for corrupted persisted overlay configuration; blocks runtime input. */
  libraryOverlayError?: string;
};

export type SessionRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export const SESSION_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies readonly SessionRuntimeMode[];

export function sessionRuntimeMode(options?: SessionLaunchOptions): SessionRuntimeMode {
  if (options?.runtimeMode && SESSION_RUNTIME_MODES.includes(options.runtimeMode)) {
    return options.runtimeMode;
  }
  if (options?.bypassPermissions) return "full-access";
  if (options?.networkAccess) return "auto-accept-edits";
  return "approval-required";
}

export type SessionPageQuery = {
  cursor?: string;
  limit?: number;
  hostId?: string;
  status?: SessionStatus;
  /** Bounded identity lookup, independent of history pagination. */
  sessionIds?: readonly string[];
};

export function validateSessionPageIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 200 ||
    value.some((id) => typeof id !== "string" || !id)
  ) {
    throw new Error("sessionIds must be an array of one to 200 nonempty strings.");
  }
  return [...new Set(value)] as string[];
}

export type SessionPage = {
  sessions: SessionRecord[];
  nextCursor?: string;
  partial: boolean;
  failures: FleetFailure[];
};

export type SessionSearchMatch = {
  sessionId: string;
  hostId: string;
  field: "title" | "prompt" | "conversation";
  snippet: string;
};

export type SessionSearchResponse = {
  sessions: SessionRecord[];
  matches: SessionSearchMatch[];
  partial: boolean;
  failures: FleetFailure[];
};

export type NormalizedEventRecord = {
  id: string;
  sessionId: string;
  type: NormalizedEventType;
  level: EventLevel;
  summary: string;
  body?: string;
  timestamp: string;
  rawRef?: string;
};

export type UsageScope = "turn" | "run" | "session";

export type SessionUsageRecord = {
  id: string;
  sessionId: string;
  hostId?: string;
  runtimeAdapter?: RuntimeAdapter;
  sessionTitle?: string;
  sessionStatus?: SessionStatus;
  source:
    | "codex-cli-json"
    | "claude-code-transcript"
    | "claude-code-result"
    | "opencode-sdk"
    | "manual";
  scope: UsageScope;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  totalCostUsd?: number;
  durationMs?: number;
  numTurns?: number;
  serviceTier?: string;
  model?: string;
  rawRef?: string;
  metadata?: Record<string, unknown>;
  timestamp: string;
};

export type SessionUsageQuery = {
  /** Controller-authorized session scope, applied before pagination and totals. */
  sessionIds?: string[];
  sessionId?: string;
  hostId?: string;
  adapter?: RuntimeAdapter;
  model?: string;
  status?: SessionStatus;
  from?: string;
  to?: string;
};

export type SessionUsagePageQuery = SessionUsageQuery & {
  cursor?: string;
  limit?: number;
};

export type SessionUsagePage = {
  records: SessionUsageRecord[];
  nextCursor?: string;
  partial: boolean;
  failures: FleetFailure[];
};

export type UsageTotals = {
  records: number;
  costRecords: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
};

export type UsageBreakdownRow = UsageTotals & {
  id: string;
};

export type UsageSessionSummaryRow = UsageTotals & {
  id: string;
  title: string;
  hostId: string;
  adapter: string;
  status: SessionStatus;
  updatedAt: string;
  directTokens: number;
  childTokens: number;
};

export type UsageSummaryOptions = {
  adapters: string[];
  models: string[];
  hostIds: string[];
  statuses: SessionStatus[];
};

export type UsageSummaryResponse = {
  generatedAt: string;
  partial: boolean;
  failures: FleetFailure[];
  totals: UsageTotals;
  directTotals: UsageTotals;
  childTotals: UsageTotals;
  adapters: UsageBreakdownRow[];
  models: UsageBreakdownRow[];
  hosts: UsageBreakdownRow[];
  sessions: UsageSessionSummaryRow[];
  sessionsTruncated: boolean;
  options: UsageSummaryOptions;
};

export type AttentionType = "question" | "approval_needed" | "blocked" | "failed" | "review_ready";

export type AttentionItemRecord = {
  id: string;
  hostId: string;
  sessionId?: string;
  nodeId?: string;
  type: AttentionType;
  severity: "critical" | "high" | "normal";
  title: string;
  body?: string;
  suggestedActions?: string[];
  createdAt: string;
  resolvedAt?: string;
  state: "open" | "resolved" | "superseded";
};

export type SessionReviewResponse = {
  sessionId: string;
  reviewAttentionId?: string;
  summary: string;
  lastMessage?: string;
  changedPaths: string[];
  artifacts: string[];
  branch?: string;
  worktree?: string;
  errors: NormalizedEventRecord[];
  warnings: NormalizedEventRecord[];
  suggestedActions: string[];
  reviewed: boolean;
  /**
   * True when older matching events were left unread.
   *
   * The review reads the newest N of a session's matching events rather than
   * all of them — a session's audit log is never pruned and can hold tens of
   * thousands. `summary`, `lastMessage` and the final event are unaffected
   * because they come from the newest end; the lists below may be partial, and
   * this says so instead of presenting them as complete.
   */
  eventsTruncated?: boolean;
};

// --- Session file diff (GET /api/sessions/:id/diff) -------------------------
//
// Structured per-file unified diff for a session's worktree/context. Computed by
// the daemon against a resolved base ref (see `SessionDiffBaseKind`) and returned
// as parsed hunks so the client renders it without shelling out or re-parsing raw
// patch text. Untracked (agent-created) files are folded in as `created` entries.

export type DiffLineKind = "add" | "del" | "context" | "meta";

export type DiffLine = {
  kind: DiffLineKind;
  /** Line content WITHOUT the leading diff marker (+/-/space); `meta` keeps it. */
  text: string;
};

export type DiffHunk = {
  /** The raw `@@ -a,b +c,d @@` header (with any trailing section context). */
  header: string;
  lines: DiffLine[];
};

export type DiffChangeKind = "created" | "modified" | "deleted" | "renamed";

export type SessionDiffFile = {
  /** Current path (new path for renames, the created/deleted path otherwise). */
  path: string;
  /** Previous path — only present when `changeKind === "renamed"`. */
  oldPath?: string;
  changeKind: DiffChangeKind;
  /** True when the file is binary; `hunks` is then empty (no line content). */
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** True when this file's diff was capped (per-file byte bound); lines dropped. */
  truncated?: boolean;
};

export type SessionDiffStats = {
  filesChanged: number;
  additions: number;
  deletions: number;
};

// Which base ref the diff was computed against:
// - 'fork'           — the fork point (merge-base of HEAD with the branch of the
//                      context named by `createdFromContextId`).
// - 'default-branch' — merge-base of HEAD with the repo's default branch
//                      (origin/main | origin/master | main | master).
// - 'head'           — HEAD itself; only uncommitted changes are shown.
export type SessionDiffBaseKind = "fork" | "default-branch" | "head";

export type SessionDiffResponse = {
  files: SessionDiffFile[];
  stats: SessionDiffStats;
  /** True when the context has no repo / is not a git worktree; `files` is []. */
  notGit?: boolean;
  /** The ref (sha or `HEAD`) the diff was computed against; absent when notGit. */
  baseRef?: string;
  baseKind?: SessionDiffBaseKind;
  /** True when the overall result was capped (file-count or total-byte bound). */
  truncated?: boolean;
};

export type StartSessionRequest = {
  deploymentExecutionProfileId?: string;
  initialInput?: import("./conversation").StructuredTurnInput;
  initialDraftId?: string;
  hostId?: string;
  contextId?: string;
  projectId?: string;
  runtimeAdapter: RuntimeAdapter;
  title?: string;
  prompt: string;
  mode?: "real" | "batch";
  launchOptions?: SessionLaunchOptions;
  worktree?: { create: boolean; branch?: string; baseRef?: string };
  sourceCanvas?: { canvasId: string; sourceNodeId: string; composedNodeIds: string[] };
  // Optional explicit provider-instance selection. When set, the session binds
  // to this instance on first start (routing every later op to the matching
  // provider); when omitted, routing falls back to the adapter's default
  // instance (`defaultInstanceIdForDriver(runtimeAdapter)`). This is how a
  // non-default transport (e.g. `codex-app-server`, `claude-sdk`) is picked
  // per session over the same UI `runtimeAdapter` grouping.
  providerInstanceId?: string;
  /** Account selection is checked against the authenticated deployment member. */
  chatGptConnectionId?: string;
  /** Controller-owned launch identity; HTTP callers cannot select it. */
  deploymentJobId?: string;
  /** Exact external-data package to preflight and materialize before launch. */
  contextPackageId?: string;
  /** Explicitly distinguishes immutable, provider-live, and combined inputs. */
  contextMode?: ContextWorkContextMode;
  /** Read-only live capabilities resolved into private, session-bound grants. */
  liveCapabilities?: LiveContextCapabilityRequest[];
  /** Daemon-populated delivery receipt; callers must not invent this value. */
  externalContext?: {
    materializationId: string;
    rootPath: string;
    manifestHash: string;
  };
  /** Daemon-reserved id used by the durable launch queue. External callers must not set it. */
  reservedSessionId?: string;
  /** Daemon-owned purpose receipt for a workflow-extraction authoring launch. */
  workflowExtraction?: {
    extractionId: string;
    targetWorkflowId: string;
    reservationGeneration: 0;
  };
  /** Daemon-owned binding to a staged workflow proposal. */
  workflowAuthoring?: { proposalId: string; ownerHostId: string };
};

export type SessionLaunchPhase =
  | "queued"
  | "resolving_context"
  | "naming_session"
  | "provisioning_worktree"
  | "starting_runtime"
  | "ready"
  | "failed"
  | "canceling"
  | "canceled";

export type SessionLaunchOperation = {
  deploymentJobId?: string;
  id: string;
  idempotencyKey: string;
  hostId: string;
  /** Immutable routing metadata retained so durable queue rows survive a client reload. */
  projectId?: string;
  contextId?: string;
  /** The accepted prompt, used to identify a recovered launch before its session exists. */
  prompt?: string;
  repositoryKey: string;
  reservedSessionId: string;
  phase: SessionLaunchPhase;
  message: string;
  queuePosition?: number;
  sessionId?: string;
  /** Mode normalized and persisted by the daemon that actually launched it. */
  effectiveRuntimeMode?: SessionRuntimeMode;
  error?: string;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type EnqueueSessionLaunchRequest = {
  idempotencyKey: string;
  request: StartSessionRequest;
};

export type SessionLaunchResponse = {
  operation: SessionLaunchOperation;
};

export type SessionRelocationPhase =
  | "preflight"
  | "quiescing"
  | "snapshotting"
  | "transferring"
  | "importing"
  | "validating"
  | "committing"
  | "completed"
  | "rolling_back"
  | "failed";

/**
 * `exact` preserves the provider-native resume identity and transcript/state
 * through a provider-supported portable import. `replay` creates a new native
 * session seeded from normalized history plus a handoff summary.
 */
export type SessionContinuityMode = "exact" | "replay";

export type SessionRelocationOperation = {
  id: string;
  idempotencyKey: string;
  sessionId: string;
  sourceHostId: string;
  targetHostId: string;
  /** Absolute target-host workspace path, when it differs from the source context path. */
  targetWorkspacePath?: string;
  basePlacementEpoch: number;
  targetPlacementEpoch: number;
  phase: SessionRelocationPhase;
  message: string;
  attempt: number;
  /** Native identity created on the target (different from the source for replay). */
  targetAdapterSessionId?: string;
  /** Opaque, non-secret handles persisted for idempotent adapter retries. */
  quiesceRef?: string;
  checkpointRef?: string;
  workspaceTransferRef?: string;
  importRef?: string;
  validationRef?: string;
  /** Whether provider identity/history is continued exactly or reconstructed by replay. */
  continuityMode?: SessionContinuityMode;
  /** Credential-free provider evidence accumulated by checkpoint/import/validation. */
  providerMetadata?: Record<string, unknown>;
  error?: string;
  rollbackError?: string;
  failurePhase?: Exclude<SessionRelocationPhase, "completed" | "failed" | "rolling_back">;
  createdAt: string;
  updatedAt: string;
  committedAt?: string;
  completedAt?: string;
  rolledBackAt?: string;
};

export type StartSessionRelocationRequest = {
  idempotencyKey: string;
  sessionId: string;
  targetHostId: string;
  /** Optional absolute destination; the target daemon enforces its approved roots. */
  targetWorkspacePath?: string;
  /** Optional caller fence; a mismatch is rejected before work is staged. */
  expectedPlacementEpoch?: number;
};

export type SessionRelocationResponse = {
  operation: SessionRelocationOperation;
};

export type StartSessionResponse = {
  session: SessionRecord;
  node: CanvasNodeRecord;
};

/**
 * Preflight for a reserved session id on the host that would own the session.
 *
 * The launch queue reuses one `reservedSessionId` across every attempt, so a
 * retry has to know whether the target already holds that id before it spends
 * the expensive part of a launch (context resolution, provider naming, and a
 * full `wt` provisioning run) only to collide on insert.
 */
export type SessionAllocationRequest = {
  reservedSessionId: string;
  runtimeAdapter: RuntimeAdapter;
};

/** What a host reports about a create it is running right now. */
export type SessionLaunchProgressReport = {
  phase: string;
  message: string;
  startedAt: string;
  updatedAt: string;
};

export type SessionAllocationResponse = {
  /**
   * `available`   — the id is free and the host accepts this runtime.
   * `occupied`    — the host already owns a session under this id (`session` is set).
   * `in_progress` — a create for this id is executing on the host right now
   *                 (`progress` is set). This is the liveness answer: a caller
   *                 waiting on a slow launch keeps waiting while it holds, and
   *                 stops the moment it does not.
   * `refused`     — the host will not allocate; `reason` says why.
   */
  verdict: "available" | "occupied" | "in_progress" | "refused";
  session?: SessionRecord;
  progress?: SessionLaunchProgressReport;
  /** Human-readable cause, set for every verdict except `available`. */
  reason?: string;
};

export type RenameSessionRequest = {
  title: string;
};

export type RenameSessionResponse = {
  session: SessionRecord;
};

export type FollowUpRequest = {
  text: string;
};

export type FollowUpResponse = {
  session: SessionRecord;
  event: NormalizedEventRecord;
};

export type StopSessionResponse = {
  session: SessionRecord;
  event?: NormalizedEventRecord;
};

export type ResumeSessionResponse = {
  session: SessionRecord;
};

/**
 * Rebuild the workspace of a session whose directory was removed while the
 * session record lived on. The worktree is recreated at the SAME path, which is
 * what makes the session resumable rather than merely restartable: a context id
 * is derived from its path, and Claude Code keys its transcript by cwd, so the
 * rebuilt directory inherits both identities and `--resume` still finds the
 * conversation.
 */
export type ReprovisionSessionWorkspaceResponse = {
  session: SessionRecord;
  workspace: {
    path: string;
    branch: string;
    /** True when the session's own branch still existed and was reattached. */
    reattached: boolean;
    /** Where the branch was recreated from when it had not survived. */
    branchedFrom?: string;
    /** Project setup that did not complete. The worktree exists regardless. */
    setupWarnings?: string[];
  };
};

/**
 * Amend the Library overlay of a session that already exists.
 *
 * A harness reads its MCP configuration once, at process start — there is no
 * mid-session reload, and Claude Code's `/mcp` command only reconnects servers
 * it already knows. So an amendment always needs the agent process to come back
 * up, and `apply` says how:
 *
 *   "restart"    stop the running agent and relaunch it against the same
 *                conversation (`--resume`), which is the only way to add a
 *                server to THIS session rather than a copy of it.
 *   "next-start" persist and materialize now, take effect whenever the session
 *                is next started or resumed. Nothing is interrupted.
 *
 * `items` is the complete new set, not a delta — the caller sends what the
 * session should end up carrying, so a removal is expressible and two racing
 * amendments cannot silently merge into a union neither client asked for.
 */
export type UpdateSessionLibraryOverlayRequest = {
  items: LibraryAssetRef[];
  apply?: "restart" | "next-start";
};

export type UpdateSessionLibraryOverlayResponse = {
  session: SessionRecord;
  /** True when the agent process was relaunched and the change is live now. */
  restarted: boolean;
};

export type ForkSessionRequest = {
  chatGptConnectionId?: string;
  deploymentJobId?: string;
  prompt?: string;
  title?: string;
  worktree?: { create: boolean; branch?: string };
  /**
   * Assets the CHILD should carry, replacing what it would inherit. Forking is
   * the non-disruptive way to add an MCP server to work already in progress:
   * the parent keeps running untouched and the child resumes its conversation
   * (`--fork-session`) with the new server attached.
   */
  libraryOverlay?: SessionLibraryOverlay;
};

export type ForkSessionResponse = {
  parentSession: SessionRecord;
  session: SessionRecord;
  node: CanvasNodeRecord;
};

export type TerminalInputKey =
  | "enter"
  | "escape"
  | "arrow_up"
  | "arrow_down"
  | "arrow_left"
  | "arrow_right"
  | "ctrl_c";

export type TerminalInputRequest = {
  input?: string;
  key?: TerminalInputKey;
  label?: string;
};

export type TerminalInputResponse = {
  session: SessionRecord;
  event: NormalizedEventRecord;
};

// Structured provider-level approval response. Distinct from the raw
// terminal-input path (TerminalInputRequest): this answers an `approval_request`
// RuntimeEvent through ProviderService.respondToApproval rather than sending
// keystrokes. `note` is an optional human comment recorded alongside the
// decision — never the typed answer.
export type RespondToApprovalRequest = {
  choiceId?: string;
  requestId: string;
  decision: "allow" | "deny";
  note?: string;
  /** Optional on the wire for old clients; missing identity is rejected safely. */
  approvalId?: string;
  bindingId?: string;
  actionId?: string;
  expectedTarget?: ProviderRequestTarget;
};

export type ProviderRequestTarget = {
  hostId: string;
  sessionId: string;
  providerInstanceId: string;
  token: string;
};

export type PendingProviderRequest = {
  target: ProviderRequestTarget;
  transport?: import("./provider-runtime").ProviderTransport;
  event: Extract<
    import("./provider-runtime").RuntimeEvent,
    { type: "approval_request" | "user_input_request" }
  >;
};

export type ProviderRequestsResponse = {
  requests: PendingProviderRequest[];
  responses: ProviderResponseReceipt[];
};

export type ProviderResponseReceipt = {
  target: ProviderRequestTarget;
  requestId: string;
  answer: string;
  approval?: {
    decision: string;
    scope: "request" | "persistent" | "provider-defined" | "cancelled";
    optionId?: string;
  };
  timestamp: string;
  delivery: "submitted" | "acknowledged";
};

export type RespondToApprovalResponse = {
  session: SessionRecord;
  approval?: import("./provider-runtime").ApprovalLifecycleRecord;
};

// Structured provider-level user-input response, answering a
// `user_input_request` RuntimeEvent through ProviderService.respondToUserInput.
export type RespondToUserInputRequest = {
  requestId: string;
  text: string;
  expectedTarget?: ProviderRequestTarget;
};

export type RespondToUserInputResponse = {
  session: SessionRecord;
};

export type RmuxDiagnosticsResponse = {
  backend: "rmux";
  available: boolean;
  version?: string;
  sdkVersion: string;
  generatedAt: string;
  activeBackends: {
    agentCanvasSessionId: string;
    socketName: string;
    sessionName: string;
    sessions: {
      id?: string;
      name?: string;
      windows?: number;
      attached?: boolean;
    }[];
    panes: {
      id?: string;
      sessionName?: string;
      windowIndex?: number;
      paneIndex?: number;
      currentCommand?: string;
      dead?: boolean;
      deadStatus?: number;
    }[];
    error?: string;
  }[];
};
