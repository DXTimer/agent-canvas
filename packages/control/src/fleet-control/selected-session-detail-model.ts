import { RUNTIME_MODE_COPY } from "./runtime-mode-copy";
import type {
  LibraryAssetRef,
  LibraryManagedSkill,
  LibraryMcp,
  ProviderCapabilities,
  RuntimeEvent,
  SessionRecord,
  HostRecord,
  SessionRelocationOperation,
  SnapshotResponse,
  WorkspaceCleanupOperation,
} from "@agent-canvas/shared";
import {
  capabilitiesForTransport,
  planSessionWorkspaceLineageCleanup,
  runtimePolicySummary,
  sessionRuntimeMode,
} from "@agent-canvas/shared";
import { selectSessionTimeline } from "../data/session-timeline-selector";
import type { Session, State, Status } from "./types";
import { buildBulkSessionCleanupPlan } from "./bulk-session-cleanup-plan";
import { buildSessionRelocationViewModel } from "./session-relocation-model";
import { providerBrandForKind } from "./provider-instance-picker";
import { buildComposerLibraryOptions, composerLibraryItemLabels } from "./composer-library-model";

type StatusMeta = Record<Status, { glyph: string; color: string; short: string }>;

export function buildSelectedSessionDetailModel({
  sessionsForSelectedHost,
  selectedId,
  sessionRecords,
  contexts,
  workspaceCleanups = [],
  hosts = [],
  sessionRelocations = [],
  runtimeEvents,
  runtimeEventEntries = {},
  conversationReplayVersions = {},
  resolvedRequestIds,
  approvalLifecycles = {},
  approvalRecovery = {},
  refreshApprovals = async () => {},
  storeLoaded,
  state,
  statusMeta,
  glyphStyleFor,
  markReviewReviewed,
  sendFollowUp,
  renameSession,
  respondToApproval,
  respondToUserInput,
  revealSessionWorktree,
  restartSession,
  libraryMcps = [],
  libraryManagedSkills = [],
  updateSessionLibraryOverlay = () => {},
  ensureLibraryLoaded = () => {},
  openForkDialog,
  stopSelectedSession,
  setSessionDisposition = () => undefined,
  cleanupWorkspaceContext,
  cancelWorkspaceCleanup = () => undefined,
  retryWorkspaceCleanup = () => undefined,
  openSessionRelocation = () => undefined,
  retrySessionRelocation = () => undefined,
}: {
  sessionsForSelectedHost: Session[];
  selectedId: string;
  sessionRecords: SessionRecord[];
  contexts: SnapshotResponse["contexts"];
  workspaceCleanups?: WorkspaceCleanupOperation[];
  hosts?: HostRecord[];
  sessionRelocations?: SessionRelocationOperation[];
  runtimeEvents: Record<string, RuntimeEvent[]>;
  runtimeEventEntries?: Record<string, import("@agent-canvas/shared").SequencedRuntimeEvent[]>;
  conversationReplayVersions?: Record<string, number>;
  resolvedRequestIds: Record<string, string[]>;
  approvalLifecycles?: Record<string, import("@agent-canvas/shared").ApprovalLifecycleRecord[]>;
  approvalRecovery?: Record<string, import("../data/store").ApprovalRecoveryState>;
  refreshApprovals?: (sessionId: string) => Promise<unknown>;
  storeLoaded: boolean;
  state: State;
  statusMeta: StatusMeta;
  glyphStyleFor: (meta: StatusMeta[Status], size: number) => string;
  markReviewReviewed: (sessionId: string, itemId?: string) => void;
  sendFollowUp: (sessionId: string, text: string) => Promise<unknown>;
  renameSession: (sessionId: string, title: string) => Promise<unknown>;
  respondToApproval: (
    sessionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    identity?: import("@agent-canvas/shared").ApprovalOccurrence & {
      actionId: string;
      choiceId?: string;
    },
  ) => Promise<unknown>;
  respondToUserInput: (sessionId: string, requestId: string, text: string) => void;
  revealSessionWorktree: (sessionId: string) => void;
  restartSession: (sessionId: string) => void;
  libraryMcps?: LibraryMcp[];
  libraryManagedSkills?: LibraryManagedSkill[];
  updateSessionLibraryOverlay?: (
    sessionId: string,
    items: LibraryAssetRef[],
    apply: "restart" | "next-start",
  ) => void;
  ensureLibraryLoaded?: () => void;
  openForkDialog: (sessionId: string) => void;
  stopSelectedSession: (sessionId: string) => Promise<unknown>;
  setSessionDisposition?: (sessionId: string, disposition: "done" | "discarded") => void;
  cleanupWorkspaceContext: (sessionId: string, contextId: string) => void;
  cancelWorkspaceCleanup?: (operationId: string) => void;
  retryWorkspaceCleanup?: (operationId: string) => void;
  openSessionRelocation?: (sessionId: string) => void;
  retrySessionRelocation?: (operationId: string) => void;
}) {
  const session =
    sessionsForSelectedHost.find((candidate) => candidate.id === selectedId) ??
    sessionsForSelectedHost[0];
  const selectedRecord = sessionRecords.find((record) => record.id === session?.id);
  const relocation = buildSessionRelocationViewModel({
    session: selectedRecord,
    hosts,
    operations: sessionRelocations,
  });
  const relocationActive = relocation.active;
  const selectedContext = contexts.find((context) => context.id === selectedRecord?.contextId);
  const rawWorkspaceLineage = selectedRecord
    ? planSessionWorkspaceLineageCleanup({ session: selectedRecord, contexts })
    : { copies: [], targets: [], protectedCopies: [] };
  const fleetCleanupPlan = selectedRecord
    ? buildBulkSessionCleanupPlan({
        selectedSessionIds: [selectedRecord.id],
        sessions: sessionRecords,
        contexts,
        workspaceCleanups,
      })
    : { cleanupTargets: [] };
  const removedWorkspaceContextIds = new Set(
    workspaceCleanups
      .filter((operation) => operation.phase === "cleaned")
      .map((operation) => operation.contextId),
  );
  const workspaceLineage = {
    ...rawWorkspaceLineage,
    targets: fleetCleanupPlan.cleanupTargets.filter(
      (target) => !removedWorkspaceContextIds.has(target.contextId),
    ),
  };
  const retainedWorkspaceCopyCount = workspaceLineage.copies.filter(
    (copy) => !copy.removedAt && !removedWorkspaceContextIds.has(copy.contextId),
  ).length;
  const stopDisabledStatuses = new Set(["finished", "failed", "stopped", "archived"]);
  const disposition = selectedRecord?.disposition ?? "open";
  const canSetDisposition = Boolean(
    session &&
    storeLoaded &&
    !relocationActive &&
    stopDisabledStatuses.has(selectedRecord?.status ?? ""),
  );
  const stopDisabled =
    !session ||
    !storeLoaded ||
    relocationActive ||
    stopDisabledStatuses.has(selectedRecord?.status ?? "");
  const cleanupBaseDisabled =
    workspaceLineage.targets.length === 0 ||
    !storeLoaded ||
    relocationActive ||
    !stopDisabledStatuses.has(selectedRecord?.status ?? "") ||
    disposition === "open";
  const workspaceCopyContextIds = new Set(rawWorkspaceLineage.copies.map((copy) => copy.contextId));
  const currentCleanupIntent =
    disposition === "done" || disposition === "discarded" ? disposition : undefined;
  const currentCleanupIntentId = selectedRecord?.dispositionAt;
  const cleanupOperations = selectedRecord
    ? workspaceCleanups
        .filter((operation) => {
          const belongsToSession = operation.ownerSessionId
            ? operation.ownerSessionId === selectedRecord.id
            : workspaceCopyContextIds.has(operation.contextId);
          return belongsToSession;
        })
        .sort(
          (left, right) =>
            Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
            right.id.localeCompare(left.id),
        )
    : [];
  const latestCleanupByContext = new Map<string, WorkspaceCleanupOperation>();
  for (const operation of cleanupOperations) {
    if (!latestCleanupByContext.has(operation.contextId)) {
      latestCleanupByContext.set(operation.contextId, operation);
    }
  }
  const latestCleanupOperations = [...latestCleanupByContext.values()];
  const isActiveCleanup = (operation: WorkspaceCleanupOperation) =>
    !["cleaned", "failed", "canceled"].includes(operation.phase);
  const matchesCurrentCleanupIntent = (operation: WorkspaceCleanupOperation) =>
    operation.cleanupIntent === currentCleanupIntent &&
    (!currentCleanupIntentId || operation.cleanupIntentId === currentCleanupIntentId);
  const staleIntentActiveCleanupOperations = latestCleanupOperations.filter(
    (operation) => isActiveCleanup(operation) && !matchesCurrentCleanupIntent(operation),
  );
  const currentCleanupOperations = latestCleanupOperations.filter(matchesCurrentCleanupIntent);
  const activeCurrentCleanupOperations = currentCleanupOperations.filter(isActiveCleanup);
  const activeCleanupOperations = [
    ...staleIntentActiveCleanupOperations,
    ...activeCurrentCleanupOperations,
  ];
  const retryableCleanupOperations = currentCleanupOperations.filter((operation) =>
    ["failed", "canceled"].includes(operation.phase),
  );
  const cleanedCleanupOperations = currentCleanupOperations.filter(
    (operation) => operation.phase === "cleaned",
  );
  const cleanupOperation =
    staleIntentActiveCleanupOperations[0] ??
    activeCurrentCleanupOperations[0] ??
    retryableCleanupOperations[0] ??
    cleanedCleanupOperations[0];
  const cleanupActive = activeCleanupOperations.length > 0;
  const cleanupRetryable = !cleanupActive && retryableCleanupOperations.length > 0;
  const cleanupScopeCount = Math.max(
    rawWorkspaceLineage.targets.length,
    latestCleanupOperations.length,
  );
  const cleanupStatusMessage = staleIntentActiveCleanupOperations.length
    ? `${staleIntentActiveCleanupOperations.length} stale-intent workspace ${staleIntentActiveCleanupOperations.length === 1 ? "removal blocks" : "removals block"} ${currentCleanupIntent ?? "the current"} cleanup. ${staleIntentActiveCleanupOperations.every((operation) => operation.phase === "queued") ? "Supersede the queued removal to continue." : "Cancel the active removal, then retry."}`
    : cleanupActive
      ? `${activeCleanupOperations.length} of ${cleanupScopeCount} workspace ${cleanupScopeCount === 1 ? "removal is" : "removals are"} active${retryableCleanupOperations.length ? `; ${retryableCleanupOperations.length} need retry` : ""}.`
      : retryableCleanupOperations.length
        ? `${retryableCleanupOperations.length} of ${cleanupScopeCount} workspace ${cleanupScopeCount === 1 ? "removal needs" : "removals need"} retry.`
        : cleanedCleanupOperations.length
          ? `${cleanedCleanupOperations.length} of ${cleanupScopeCount} managed workspace ${cleanupScopeCount === 1 ? "copy has" : "copies have"} been removed.`
          : "";
  const cleanupErrors = [
    ...new Set(
      retryableCleanupOperations
        .map((operation) => operation.error)
        .filter((error): error is string => Boolean(error)),
    ),
  ];
  const canSupersedeQueuedCleanup =
    staleIntentActiveCleanupOperations.length > 0 &&
    activeCurrentCleanupOperations.length === 0 &&
    staleIntentActiveCleanupOperations.every((operation) => operation.phase === "queued");
  const cleanupDisabled = relocationActive
    ? true
    : cleanupOperation?.phase === "canceling"
      ? true
      : cleanupActive || cleanupRetryable
        ? false
        : cleanupBaseDisabled;
  const meta = statusMeta[session?.status ?? "unknown"];
  // Provider capabilities are derived from the session's bound transport (stamped
  // by the daemon on every serialized session). They gate provider-specific UI:
  // the structured-approval composer (`structuredApprovals`) and the terminal tab
  // (`terminalSurface`). When the transport is not yet known (a stale payload or
  // the brief gap before the first session_status delta), fall back to the legacy
  // tool-based terminal heuristic so a live PTY session's terminal never flickers
  // off; approvals default to hidden (safe — no phantom composer).
  const capabilities: ProviderCapabilities | undefined = selectedRecord?.transport
    ? capabilitiesForTransport(selectedRecord.transport)
    : undefined;
  const selectedHasTerminal = capabilities
    ? capabilities.terminalSurface
    : session?.tool === "claude" || session?.tool === "codex";
  const selectedAttachment = session?.runtimeAttachment;
  const selectedTerminalLive =
    !!session &&
    selectedHasTerminal &&
    storeLoaded &&
    !relocationActive &&
    selectedAttachment?.state === "attached";
  const selectedAttachmentLabel =
    selectedAttachment?.state === "attached"
      ? "attached"
      : selectedAttachment?.state === "detached" && selectedAttachment.recoverable
        ? "detached - send message to resume"
        : selectedAttachment?.state === "detached"
          ? "not resumable"
          : selectedHasTerminal
            ? "not attached"
            : "";
  const effectiveRuntimeMode = selectedRecord
    ? sessionRuntimeMode(selectedRecord.launchOptions)
    : undefined;
  const runtimeModeLabel = effectiveRuntimeMode
    ? RUNTIME_MODE_COPY[effectiveRuntimeMode].label
    : "";
  const tint = {
    input: "rgba(227,160,8,.12)",
    review: "rgba(63,185,80,.12)",
    progress: "rgba(68,147,248,.12)",
    idle: "rgba(122,167,224,.09)",
    stopped: "var(--color-background-gray)",
    done: "var(--color-background-green)",
    down: "rgba(248,81,73,.12)",
    unknown: "rgba(139,139,149,.12)",
  }[session?.status ?? "unknown"];

  // Keep transcript identity stable across unrelated fleet updates. Approval
  // state and optimistic user-input resolutions are independent invalidations.
  const resolvedForSession = resolvedRequestIds[session?.id ?? ""];
  const timeline = selectSessionTimeline(
    runtimeEvents[session?.id ?? ""],
    resolvedForSession,
    approvalLifecycles[session?.id ?? ""],
    selectedRecord?.status,
  );
  return {
    id: session?.id || "",
    approvalRecovery: approvalRecovery[session?.id ?? ""],
    refreshApprovals: () => refreshApprovals(session?.id ?? ""),
    live: selectedTerminalLive,
    hostId: selectedRecord?.hostId,
    profileHost: hosts.find((host) => host.id === selectedRecord?.hostId),
    providerProfile: selectedRecord?.providerProfile,
    // The session's filesystem context. Needed by the right panel's env tab,
    // which looks up the preview environment by context rather than by session
    // — several sessions on one worktree share a single environment.
    contextId: selectedRecord?.contextId,
    // Provider capabilities for the selected session's bound transport. Consumed
    // by ComposerApprovalPanel (structuredApprovals) and the right-panel terminal
    // tab (terminalSurface). Undefined until the transport is known.
    capabilities,
    reviewAvailable:
      hosts
        .find((host) => host.id === selectedRecord?.hostId)
        ?.capabilities.some(
          (capability) => capability.id === "coding.review.v1" && capability.available,
        ) === true,
    lifecycleStatus: selectedRecord?.status,
    timeline,
    runtimeEventEntries: runtimeEventEntries[session?.id ?? ""],
    conversationReplayVersion: conversationReplayVersions[session?.id ?? ""] ?? 0,
    name: session?.name || "No sessions",
    onRename: (title: string) => renameSession(session?.id || "", title),
    forked: Boolean(selectedRecord?.parentSessionId),
    // Which harness this session is actually running on. Never spelled out in
    // the header before — the chrome named the machine, project and branch but
    // not the agent — and it costs nothing now that the brand is a mark.
    providerKind: selectedRecord?.runtimeAdapter,
    providerTransport: selectedRecord?.transport,
    providerLabel: selectedRecord
      ? `${selectedRecord.providerProfile?.label ?? providerBrandForKind(selectedRecord.runtimeAdapter)}${selectedRecord.providerProfile?.enabled === false ? " (disabled)" : ""}${
          selectedRecord.transport ? ` · ${selectedRecord.transport}` : ""
        }`
      : "",
    adapterSessionId: selectedRecord?.adapterSessionId ?? "",
    parentSessionId: selectedRecord?.parentSessionId ?? "",
    attachmentLabel: selectedAttachmentLabel,
    runtimePolicyLabel:
      selectedRecord?.transport && runtimeModeLabel ? `confirmed: ${runtimeModeLabel}` : "",
    runtimePolicyTitle:
      selectedRecord?.transport && effectiveRuntimeMode
        ? `Daemon-confirmed ${effectiveRuntimeMode}: ${runtimePolicySummary(
            selectedRecord.transport,
            effectiveRuntimeMode,
          )}`
        : "",
    runtimePolicyTone:
      effectiveRuntimeMode === "full-access"
        ? "danger"
        : effectiveRuntimeMode === "auto"
          ? "automatic"
          : "standard",
    glyph: meta.glyph,
    glyphStyle: glyphStyleFor(meta, 14),
    color: meta.color,
    tint,
    statusShort: meta.short,
    disposition,
    dispositionLabel:
      disposition === "discarded" ? "Discarded" : disposition === "done" ? "Done" : "",
    contextRemoved: Boolean(selectedRecord?.contextSnapshot?.removedAt),
    contextRemovedAt: selectedRecord?.contextSnapshot?.removedAt ?? "",
    host: session?.host || "",
    project: session?.project || "",
    branch: session?.branch || "",
    hasTerminal: selectedHasTerminal,
    lines: (session?.lines || []).map((line) => ({
      text: line.t,
      color: line.c,
      extra: line.extra || "",
    })),
    pullRequests: session?.pullRequests ?? [],
    pullRequestSummary: session?.pullRequestSummary ?? {
      total: 0,
      draft: 0,
      open: 0,
      merged: 0,
      closed: 0,
    },
    showReview: !!session && session.status === "review",
    review:
      state.reviewSessionId === session?.id
        ? {
            loading: state.reviewLoading,
            error: state.reviewError,
            reviewAttentionId: state.review?.reviewAttentionId ?? "",
            summary: state.review?.summary ?? "",
            lastMessage: state.review?.lastMessage ?? "",
            changedPaths: state.review?.changedPaths ?? [],
            artifacts: state.review?.artifacts ?? [],
            branch: state.review?.branch ?? "",
            worktree: state.review?.worktree ?? "",
            warningCount: state.review?.warnings.length ?? 0,
            errorCount: state.review?.errors.length ?? 0,
            reviewed: state.review?.reviewed ?? false,
            onMarkReviewed: () =>
              markReviewReviewed(session?.id || "", state.review?.reviewAttentionId),
          }
        : null,
    working: !relocationActive && session?.status === "progress",
    workingLabel: session?.workingLabel || "working…",
    inputHint:
      selectedAttachment?.state === "detached" && selectedAttachment.recoverable
        ? "Send a message to resume…"
        : session?.status === "input"
          ? "Reply to the agent…"
          : session?.status === "down"
            ? "Session detached — reconnect to resume"
            : "Send a message…",
    inputBg:
      session?.status === "input" || selectedAttachment?.state === "detached"
        ? "rgba(227,160,8,.05)"
        : "#0b0b0d",
    sendFollowUp: (text: string) => sendFollowUp(session?.id || "", text),
    // Structured provider-level approval / user-input responses, bound to the
    // selected session. The composer approval panels call these; the controller
    // marks the requestId optimistically resolved and POSTs the answer.
    respondToApproval: (
      requestId: string,
      decision: "allow" | "deny",
      note?: string,
      identity?: import("@agent-canvas/shared").ApprovalOccurrence & {
        actionId: string;
        choiceId?: string;
      },
    ) => respondToApproval(session?.id || "", requestId, decision, note, identity),
    respondToUserInput: (requestId: string, text: string) =>
      respondToUserInput(session?.id || "", requestId, text),
    openWorktreeDisabled: !session || !selectedContext || !storeLoaded || relocationActive,
    openWorktreeCursor:
      session && selectedContext && storeLoaded && !relocationActive ? "pointer" : "not-allowed",
    openWorktreeOpacity:
      session && selectedContext && storeLoaded && !relocationActive ? "1" : ".5",
    onOpenWorktree: () => revealSessionWorktree(session?.id || ""),
    cleanupWorkspaceDisabled: cleanupDisabled,
    cleanupWorkspaceCursor: !cleanupDisabled ? "pointer" : "not-allowed",
    cleanupWorkspaceOpacity: !cleanupDisabled ? "1" : ".5",
    cleanupWorkspaceTitle: relocationActive
      ? `Unavailable while moving ${relocation.routeLabel}`
      : cleanupStatusMessage
        ? `${cleanupStatusMessage}${cleanupErrors.length ? ` ${cleanupErrors.join(" ")}` : ""}`
        : workspaceLineage.targets.length
          ? disposition === "open"
            ? "Mark this session done or discarded before removing its managed workspace copies"
            : `Remove ${workspaceLineage.targets.length} managed workspace ${workspaceLineage.targets.length === 1 ? "copy" : "copies"} across the fleet; session history will be retained`
          : "No Agent Canvas managed workspace copies can be removed",
    cleanupWorkspaceLabel: cleanupActive
      ? canSupersedeQueuedCleanup
        ? `supersede queued ${staleIntentActiveCleanupOperations.length === 1 ? "removal" : `${staleIntentActiveCleanupOperations.length} removals`}`
        : staleIntentActiveCleanupOperations.length
          ? `cancel stale ${staleIntentActiveCleanupOperations.length === 1 ? "removal" : `${staleIntentActiveCleanupOperations.length} removals`}`
          : `${activeCleanupOperations.every((operation) => operation.phase === "queued") ? "cancel queued" : "cancel"} ${activeCleanupOperations.length === 1 ? "removal" : `${activeCleanupOperations.length} removals`}`
      : cleanupRetryable
        ? `retry ${retryableCleanupOperations.length === 1 ? "removal" : `${retryableCleanupOperations.length} removals`}`
        : cleanupOperation?.phase === "cleaned" && workspaceLineage.targets.length === 0
          ? "workspaces removed"
          : workspaceLineage.targets.length > 1
            ? `remove ${workspaceLineage.targets.length} workspaces`
            : "remove workspace",
    workspaceCopiesLabel:
      retainedWorkspaceCopyCount > 0
        ? `${retainedWorkspaceCopyCount} workspace ${retainedWorkspaceCopyCount === 1 ? "copy" : "copies"} · ${workspaceLineage.targets.length} managed${activeCleanupOperations.length ? ` · ${activeCleanupOperations.length} cleanup pending` : retryableCleanupOperations.length ? ` · ${retryableCleanupOperations.length} cleanup failed` : ""}`
        : cleanedCleanupOperations.length
          ? `${cleanedCleanupOperations.length} workspace ${cleanedCleanupOperations.length === 1 ? "copy" : "copies"} removed`
          : "",
    cleanupWorkspaceStatus: cleanupOperation
      ? {
          message: cleanupStatusMessage || cleanupOperation.message,
          phase: cleanupOperation.phase,
          queuePosition: activeCleanupOperations
            .map((operation) => operation.queuePosition)
            .filter((position): position is number => position !== undefined)
            .sort((left, right) => left - right)[0],
          error: staleIntentActiveCleanupOperations.length
            ? "Cleanup intent changed while an earlier removal was active."
            : cleanupErrors.length
              ? cleanupErrors.join(" ")
              : undefined,
          activeCount: activeCleanupOperations.length,
          retryableCount: retryableCleanupOperations.length,
          cleanedCount: cleanedCleanupOperations.length,
          totalCount: cleanupScopeCount,
        }
      : null,
    onCleanupWorkspace: () => {
      if (canSupersedeQueuedCleanup) {
        return cleanupWorkspaceContext(session?.id || "", selectedContext?.id || "");
      }
      if (staleIntentActiveCleanupOperations.length) {
        for (const operation of staleIntentActiveCleanupOperations) {
          cancelWorkspaceCleanup(operation.id);
        }
        return;
      }
      if (cleanupActive) {
        for (const operation of activeCurrentCleanupOperations) {
          cancelWorkspaceCleanup(operation.id);
        }
        return;
      }
      if (cleanupRetryable) {
        for (const operation of retryableCleanupOperations) retryWorkspaceCleanup(operation.id);
        return;
      }
      return cleanupWorkspaceContext(session?.id || "", selectedContext?.id || "");
    },
    canMarkDone: canSetDisposition && disposition !== "done",
    canDiscard: canSetDisposition && disposition !== "discarded",
    onMarkDone: () => setSessionDisposition(session?.id || "", "done"),
    onDiscard: () => setSessionDisposition(session?.id || "", "discarded"),
    restartDisabled:
      !session ||
      !storeLoaded ||
      relocationActive ||
      selectedAttachment?.state !== "detached" ||
      !selectedAttachment.recoverable,
    restartCursor:
      session &&
      storeLoaded &&
      !relocationActive &&
      selectedAttachment?.state === "detached" &&
      selectedAttachment.recoverable
        ? "pointer"
        : "not-allowed",
    restartOpacity:
      session &&
      storeLoaded &&
      !relocationActive &&
      selectedAttachment?.state === "detached" &&
      selectedAttachment.recoverable
        ? "1"
        : ".5",
    restartTitle: relocationActive
      ? `Unavailable while moving ${relocation.routeLabel}`
      : selectedAttachment?.state === "detached" && selectedAttachment.recoverable
        ? "Resume this session in place without sending another prompt"
        : "Only recoverable detached sessions can be resumed",
    onRestart: () => restartSession(session?.id || ""),
    // Library MCP servers attached to THIS session. A harness reads its MCP
    // config once at startup, so the dialog this feeds offers two ways to land
    // a change: defer it to the next start, or relaunch the agent against the
    // same conversation right now.
    libraryOverlay: {
      supported: Boolean(
        selectedRecord &&
        (selectedRecord.runtimeAdapter === "claude-code" ||
          selectedRecord.runtimeAdapter === "codex-cli"),
      ),
      // Only a live Claude PTY can be relaunched in place today; everything
      // else has to wait for its next start, and the dialog says so rather
      // than offering a button that quietly does nothing.
      restartable:
        selectedRecord?.runtimeAdapter === "claude-code" &&
        selectedRecord.transport === "claude-pty" &&
        ["starting", "running", "needs_attention"].includes(selectedRecord.status),
      attached: selectedRecord?.launchOptions?.libraryOverlay?.items ?? [],
      options: selectedRecord
        ? buildComposerLibraryOptions({
            mcps: libraryMcps,
            hostId: selectedRecord.hostId,
            runtimeAdapter: selectedRecord.runtimeAdapter,
          })
        : [],
      labelFor: composerLibraryItemLabels({
        mcps: libraryMcps,
        managedSkills: libraryManagedSkills,
      }),
      disabledReason: relocationActive ? `Unavailable while moving ${relocation.routeLabel}` : "",
      apply: (items: LibraryAssetRef[], apply: "restart" | "next-start") =>
        updateSessionLibraryOverlay(session?.id || "", items, apply),
      ensureLoaded: ensureLibraryLoaded,
    },
    forkDisabled: !session || !storeLoaded || relocationActive || !selectedRecord?.adapterSessionId,
    forkCursor:
      session && storeLoaded && !relocationActive && selectedRecord?.adapterSessionId
        ? "pointer"
        : "not-allowed",
    forkOpacity:
      session && storeLoaded && !relocationActive && selectedRecord?.adapterSessionId ? "1" : ".5",
    forkTitle: relocationActive
      ? `Unavailable while moving ${relocation.routeLabel}`
      : selectedRecord?.adapterSessionId
        ? "Fork session"
        : "Waiting for native session id",
    forkHint: session && !selectedRecord?.adapterSessionId ? "waiting for native session id" : "",
    onFork: () => openForkDialog(session?.id || ""),
    relocation: {
      ...relocation,
      onOpen: () => openSessionRelocation(session?.id || ""),
      onRetry: () => relocation.operation && retrySessionRelocation(relocation.operation.id),
    },
    ownerOnlyDisabled: selectedRecord?.access !== undefined && selectedRecord.access !== "owner",
    mutationsDisabled: relocationActive || selectedRecord?.access === "read",
    mutationsDisabledReason: relocationActive
      ? `Moving ${relocation.routeLabel} · ${relocation.phaseLabel}`
      : selectedRecord?.access === "read"
        ? "This session is shared read only."
        : "",
    stopDisabled,
    stopCursor: !stopDisabled ? "pointer" : "not-allowed",
    stopOpacity: !stopDisabled ? "1" : ".5",
    onStop: () => stopSelectedSession(session?.id || ""),
  };
}
