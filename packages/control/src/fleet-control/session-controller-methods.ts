import { platform } from "../platform";
import type { FleetSnapshot, FleetStore } from "../data/store";
import type { Session, SetFleetState, State } from "./types";
import * as api from "../data/client";
import { closeForkDialogState, openForkDialogState } from "./fork-dialog-state";
import {
  closeSessionRelocation,
  openSessionRelocation,
  retrySessionRelocation,
  submitSessionRelocation,
} from "./session-relocation-actions";
import { loadSessionReviewAction, markReviewReviewedAction } from "./session-review-actions";
import {
  respondToApprovalAction,
  respondToUserInputAction,
  renameSessionAction,
  restartSessionAction,
  updateSessionLibraryOverlayAction,
  revealSessionWorktreeAction,
  sendFollowUpAction,
  setSessionDispositionAction,
  stopSelectedSessionAction,
  submitForkSessionAction,
} from "./session-actions";
import {
  runBulkSessionAction,
  runDeleteAndCleanup,
  type DeleteAndCleanupResult,
} from "./bulk-session-actions";
import { buildBulkSessionCleanupPlan, type BulkCleanupTarget } from "./bulk-session-cleanup-plan";
import {
  planSessionWorkspaceLineageCleanup,
  type LibraryAssetRef,
  type WorkspaceCleanupOperation,
} from "@agent-canvas/shared";
import { orderedVisibleSessionIds, selectionAfterSessionClick } from "./session-selection";

export {
  canSetupProjectOn,
  deriveName,
  machineCandidatesForTool,
  newSession,
  newSessionForProject,
  runtimeAdapter,
  selectedContextId,
  selectedHostId,
  selectedProjectForCompose,
  selectedSessionHostId,
  startSession,
  startWtProvisioningSession,
  cancelSessionLaunch,
  retrySessionLaunch,
  toolAvailability,
} from "./session-compose-controller-methods";

type FleetSessionController = {
  store: Pick<
    FleetStore,
    | "snapshot"
    | "load"
    | "applyDelta"
    | "loaded"
    | "removeSessions"
    | "markRequestResolved"
    | "seedRuntimeEvents"
    | "approvalRecovery"
    | "fenceApproval"
  >;
  setState: SetFleetState;
  state: State;
  loadReviewIfNeeded(sessionId: string): void;
  currentSessions(): Session[];
  onIntentionalSessionOpen?(sessionId: string): void;
  reviewRequestId: number;
  loadSessionReview(sessionId: string): Promise<unknown>;
  sendFollowUp(sessionId: string, text: string): Promise<unknown>;
  stopSelectedSession(sessionId: string): Promise<unknown>;
};

// Narrower than `FleetSessionController`: `orderedIds` only ever reads these
// fields, so the bare-object test fixture in
// session-controller-methods.navigation.test.ts (which stubs just these, with
// no cast) keeps typechecking.
type OrderedIdsController = {
  currentSessions(): Session[];
  state: Pick<State, "query" | "sessionHostFilter" | "sessionExpandedGroups" | "selectedId"> & {
    // Optional here (unlike on `State` itself): the navigation test's fixture
    // omits them, and `new Set(undefined)` is an empty set — the same as an
    // empty `sessionSearchMatchIds`/`pinnedProjects` would produce.
    sessionSearchMatchIds?: string[];
    pinnedProjects?: string[];
    frequentSessionIds?: string[];
  };
  store?: { snapshot: Pick<FleetSnapshot, "sessionRelocations"> };
};

export function orderedIds(controller: OrderedIdsController) {
  return orderedVisibleSessionIds({
    sessions: controller.currentSessions(),
    query: controller.state.query,
    hostId: controller.state.sessionHostFilter || undefined,
    expandedGroups: controller.state.sessionExpandedGroups,
    selectedId: controller.state.selectedId,
    contentMatchIds: new Set(controller.state.sessionSearchMatchIds),
    // Keyboard order has to match the rendered order, so pinning applies here too.
    pinnedProjects: new Set(controller.state.pinnedProjects),
    frequentSessionIds: controller.state.frequentSessionIds,
    sessionRelocations: controller.store?.snapshot.sessionRelocations,
  });
}

export function moveSel(controller: FleetSessionController, delta: number) {
  const ids = orderedIds(controller);
  if (!ids.length) return;
  let index = ids.indexOf(controller.state.selectedId);
  index = index < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, index + delta));
  if (ids[index] !== controller.state.selectedId) controller.onIntentionalSessionOpen?.(ids[index]);
  controller.setState({
    selectedId: ids[index],
    selectedSessionIds: [ids[index]],
    sessionSelectionAnchorId: ids[index],
    sessionKeyboardRegion: "list",
    detailMode: "session",
  });
  controller.loadReviewIfNeeded(ids[index]);
}

export function selectSession(controller: FleetSessionController, id: string, shiftKey = false) {
  if (
    !shiftKey &&
    (id !== controller.state.selectedId ||
      controller.state.view !== "sessions" ||
      controller.state.detailMode !== "session")
  )
    controller.onIntentionalSessionOpen?.(id);
  const selection = selectionAfterSessionClick({
    orderedIds: orderedIds(controller),
    selectedId: controller.state.selectedId,
    selectedIds: controller.state.selectedSessionIds,
    anchorId: controller.state.sessionSelectionAnchorId,
    clickedId: id,
    shiftKey,
  });
  controller.setState({
    view: "sessions",
    selectedId: selection.selectedId,
    selectedSessionIds: selection.selectedIds,
    sessionSelectionAnchorId: selection.anchorId,
    sessionKeyboardRegion: "list",
    detailMode: "session",
    paletteOpen: false,
  });
  if (selection.selectedIds.length === 1) controller.loadReviewIfNeeded(id);
}

export function clearMultiSelection(controller: FleetSessionController) {
  const selectedId = controller.state.selectedId || controller.state.selectedSessionIds[0] || "";
  controller.setState({
    selectedId,
    selectedSessionIds: selectedId ? [selectedId] : [],
    sessionSelectionAnchorId: selectedId,
    detailMode: "session",
  });
  if (selectedId) controller.loadReviewIfNeeded(selectedId);
}

export function loadReviewIfNeeded(controller: FleetSessionController, sessionId: string) {
  const session = controller.currentSessions().find((candidate) => candidate.id === sessionId);
  if (session?.status === "review") void controller.loadSessionReview(sessionId);
}

export async function loadSessionReview(controller: FleetSessionController, sessionId: string) {
  return loadSessionReviewAction({
    sessionId,
    storeLoaded: controller.store.loaded,
    state: controller.state,
    nextRequestId: () => ++controller.reviewRequestId,
    currentRequestId: () => controller.reviewRequestId,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
  });
}

export async function markReviewReviewed(
  controller: FleetSessionController,
  sessionId: string,
  _itemId?: string,
) {
  return markReviewReviewedAction({
    sessionId,
    sessionStatus: controller.store.snapshot.sessions.find(
      (session: { id: string }) => session.id === sessionId,
    )?.status,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
  });
}

export async function setSessionDisposition(
  controller: FleetSessionController,
  sessionId: string,
  disposition: "done" | "discarded",
) {
  return setSessionDispositionAction({
    sessionId,
    disposition,
    storeLoaded: controller.store.loaded,
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
  });
}

export function openSessionsForHost(controller: FleetSessionController, hostId: string) {
  const firstSessionId =
    controller.store.snapshot.sessions.find((session) => session.hostId === hostId)?.id ?? "";
  controller.setState(
    {
      view: "sessions",
      cHost: hostId,
      sessionHostFilter: hostId,
      selectedId: firstSessionId || controller.state.selectedId,
      selectedSessionIds: firstSessionId ? [firstSessionId] : controller.state.selectedSessionIds,
      sessionSelectionAnchorId: firstSessionId
        ? firstSessionId
        : controller.state.sessionSelectionAnchorId,
      detailMode: firstSessionId ? "session" : controller.state.detailMode,
      paletteOpen: false,
    },
    () => {
      if (firstSessionId) controller.loadReviewIfNeeded(firstSessionId);
    },
  );
}

export async function sendFollowUp(
  controller: FleetSessionController,
  sessionId: string,
  text: string,
) {
  return sendFollowUpAction({
    sessionId,
    text,
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    applyEvent: (event) => controller.store.applyDelta({ kind: "event", event }),
    reloadStore: () => controller.store.load(),
  });
}

export async function renameSession(
  controller: FleetSessionController,
  sessionId: string,
  title: string,
) {
  return renameSessionAction({
    sessionId,
    title,
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
  });
}

export async function sendBulkFollowUp(
  controller: FleetSessionController,
  sessionIds: string[],
  text: string,
) {
  return runBulkSessionAction(sessionIds, (sessionId) => controller.sendFollowUp(sessionId, text));
}

export async function stopBulkSessions(controller: FleetSessionController, sessionIds: string[]) {
  if (!sessionIds.length) return { succeeded: [], failed: [] };
  if (
    !(await platform.confirm(
      `Stop ${sessionIds.length} selected session${sessionIds.length === 1 ? "" : "s"}?`,
    ))
  ) {
    return null;
  }
  return runBulkSessionAction(sessionIds, (sessionId) => controller.stopSelectedSession(sessionId));
}

export async function cleanupBulkSessionWorkspaces(
  controller: FleetSessionController,
  cleanupTargets: BulkCleanupTarget[],
  disposition: "done" | "discarded",
) {
  if (!cleanupTargets.length) return { succeeded: [], failed: [] };
  const sessionIds = Array.from(
    new Set(cleanupTargets.flatMap((target) => target.referencingSessionIds)),
  );
  const verb = disposition === "discarded" ? "discard" : "mark done";
  if (
    !(await platform.confirm(
      `${verb === "discard" ? "Discard" : "Mark done"} ${sessionIds.length} session${sessionIds.length === 1 ? "" : "s"} and remove ${cleanupTargets.length} managed workspace${cleanupTargets.length === 1 ? "" : "s"} from disk? Session history and project identity will be retained.`,
    ))
  ) {
    return null;
  }
  const cleanupIntentIds = new Map<string, string>();
  const dispositions = await runBulkSessionAction(sessionIds, async (sessionId) => {
    const response = await api.setSessionDisposition(sessionId, { disposition });
    if (response.session.dispositionAt) {
      cleanupIntentIds.set(sessionId, response.session.dispositionAt);
    }
    return response;
  });
  const updatedIds = new Set(dispositions.succeeded);
  const safeTargets = cleanupTargets.filter((target) =>
    target.referencingSessionIds.every((sessionId) => updatedIds.has(sessionId)),
  );
  const result = await runBulkSessionAction(
    safeTargets.map((target) => target.contextId),
    (contextId) => {
      const target = safeTargets.find((candidate) => candidate.contextId === contextId)!;
      const cleanupIntentId =
        cleanupIntentIds.get(target.ownerSessionId) ??
        cleanupIntentIds.get(target.referencingSessionIds[0]!);
      return enqueueWorkspaceCleanup(controller, target, disposition, undefined, cleanupIntentId);
    },
  );
  const skipped = cleanupTargets.length - safeTargets.length;
  setBulkSessionNotice(
    controller,
    workspaceRemovalNotice(result, dispositions.failed.length, skipped),
  );
  await controller.store.load();
  return result;
}

export async function deleteBulkSessions(controller: FleetSessionController, sessionIds: string[]) {
  if (!sessionIds.length) return { succeeded: [], failed: [] };
  if (
    !(await platform.confirm(
      `Delete ${sessionIds.length} session record${sessionIds.length === 1 ? "" : "s"} from Agent Canvas? Any running selected sessions will be stopped. Workspaces on disk will be retained.`,
    ))
  ) {
    return null;
  }
  const result = await runBulkSessionAction(sessionIds, (sessionId) =>
    api.deleteSession(sessionId),
  );
  controller.store.removeSessions(result.succeeded);
  setBulkSessionNotice(controller, deletionNotice(result, false));
  await controller.store.load();
  return result;
}

export async function deleteAndCleanupBulkSessions(
  controller: FleetSessionController,
  sessionIds: string[],
  cleanupTargets: BulkCleanupTarget[],
) {
  if (!sessionIds.length) {
    return {
      deletion: { succeeded: [], failed: [] },
      cleanup: { succeeded: [], failed: [] },
      cleanupSkippedAfterDeleteFailure: 0,
    } satisfies DeleteAndCleanupResult;
  }
  if (!(await platform.confirm(deleteAndCleanupConfirmation(sessionIds.length, cleanupTargets)))) {
    return null;
  }
  const cleanupIntentId = crypto.randomUUID();
  const result = await runDeleteAndCleanup({
    sessionIds,
    cleanupTargets,
    deleteSession: (sessionId) => api.deleteSession(sessionId),
    cleanupContext: (contextId) =>
      enqueueWorkspaceCleanup(
        controller,
        cleanupTargets.find((target) => target.contextId === contextId)!,
        "delete",
        undefined,
        cleanupIntentId,
      ),
  });
  controller.store.removeSessions(result.deletion.succeeded);
  setBulkSessionNotice(controller, deleteAndCleanupNotice(result));
  await controller.store.load();
  return result;
}

export function deleteAndCleanupConfirmation(
  sessionCount: number,
  cleanupTargets: BulkCleanupTarget[],
) {
  const copyCount = cleanupTargets.length;
  const hostCount = new Set(cleanupTargets.map((target) => target.contextHint.hostId)).size;
  return `Delete ${sessionCount} session record${sessionCount === 1 ? "" : "s"} and permanently remove ${copyCount} eligible managed workspace ${copyCount === 1 ? "copy" : "copies"} across ${hostCount} host${hostCount === 1 ? "" : "s"}? Dirty files, staged or untracked changes, and local-only commits in every removed managed host copy will be permanently discarded. Any running selected sessions will be stopped. Shared and unmanaged workspaces will be retained.`;
}

// Narrower than `FleetSessionController`: workspace-cleanup enqueue/cancel/retry
// only ever touch `store`, so the bare-object test fixtures in
// session-controller-methods.cleanup-workspace.test.ts (which stub just
// `store`, with no cast) keep typechecking.
type WorkspaceCleanupController = {
  store: {
    loaded: boolean;
    snapshot: Pick<FleetSnapshot, "sessions" | "contexts" | "workspaceCleanups">;
    applyDelta: FleetStore["applyDelta"];
    load: FleetStore["load"];
  };
};

async function enqueueWorkspaceCleanup(
  controller: Pick<WorkspaceCleanupController, "store">,
  target: BulkCleanupTarget,
  cleanupIntent: "done" | "discarded" | "delete",
  supersedeOperationId?: string,
  cleanupIntentId?: string,
) {
  const { operation } = await api.enqueueWorkspaceCleanup(target.contextId, crypto.randomUUID(), {
    contextHint: target.contextHint,
    ownerSessionId: target.ownerSessionId,
    cleanupIntent,
    discardChanges: cleanupIntent === "discarded" || cleanupIntent === "delete",
    supersedeOperationId,
    cleanupIntentId,
  });
  controller.store.applyDelta({ kind: "workspace_cleanup", operation });
  return operation;
}

function setBulkSessionNotice(
  controller: FleetSessionController,
  notice: State["bulkSessionNotice"],
) {
  controller.setState({ bulkSessionNotice: notice });
}

function workspaceRemovalNotice(
  result: Awaited<ReturnType<typeof runBulkSessionAction>>,
  dispositionFailures: number,
  skipped: number,
) {
  const failures = result.failed.length + dispositionFailures;
  return failures || skipped
    ? {
        tone: "warning" as const,
        text: `Queued ${result.succeeded.length} workspace removal${result.succeeded.length === 1 ? "" : "s"}; ${failures} action${failures === 1 ? "" : "s"} failed${skipped ? ` and ${skipped} removal${skipped === 1 ? " was" : "s were"} skipped` : ""}.`,
      }
    : {
        tone: "success" as const,
        text: `Queued ${result.succeeded.length} workspace removal${result.succeeded.length === 1 ? "" : "s"}. Session history will be retained.`,
      };
}

function deletionNotice(
  result: Awaited<ReturnType<typeof runBulkSessionAction>>,
  cleanedWorkspaces: boolean,
) {
  return result.failed.length
    ? {
        tone: "warning" as const,
        text: `Deleted ${result.succeeded.length} session${result.succeeded.length === 1 ? "" : "s"}; ${result.failed.length} failed.`,
      }
    : {
        tone: "success" as const,
        text: `Deleted ${result.succeeded.length} session${result.succeeded.length === 1 ? "" : "s"}. ${cleanedWorkspaces ? "Eligible workspaces were cleaned up." : "Workspaces were retained."}`,
      };
}

function deleteAndCleanupNotice(result: DeleteAndCleanupResult) {
  const failureCount = result.deletion.failed.length + result.cleanup.failed.length;
  const skipped = result.cleanupSkippedAfterDeleteFailure;
  if (!failureCount && !skipped) {
    return {
      tone: "success" as const,
      text: `Deleted ${result.deletion.succeeded.length} session${result.deletion.succeeded.length === 1 ? "" : "s"} and queued ${result.cleanup.succeeded.length} workspace removal${result.cleanup.succeeded.length === 1 ? "" : "s"}.`,
    };
  }
  return {
    tone: "warning" as const,
    text: `Deleted ${result.deletion.succeeded.length} session${result.deletion.succeeded.length === 1 ? "" : "s"}; queued ${result.cleanup.succeeded.length} workspace removal${result.cleanup.succeeded.length === 1 ? "" : "s"}. ${failureCount} action${failureCount === 1 ? "" : "s"} failed${skipped ? ` and ${skipped} removal${skipped === 1 ? " was" : "s were"} skipped for safety` : ""}.`,
  };
}

export async function respondToApproval(
  controller: {
    store: Pick<
      FleetStore,
      "snapshot" | "approvalRecovery" | "fenceApproval" | "applyDelta" | "seedRuntimeEvents"
    >;
    state: { selectedId: string };
  },
  sessionId: string,
  requestId: string,
  decision: "allow" | "deny",
  note?: string,
  identity?: import("@agent-canvas/shared").ApprovalOccurrence & {
    actionId: string;
    choiceId?: string;
  },
) {
  const approval = controller.store.snapshot.approvalLifecycles?.[sessionId]?.find(
    (record) => record.approvalId === identity?.approvalId,
  );
  if (
    controller.state.selectedId !== sessionId ||
    !identity ||
    !approval ||
    approval.state !== "pending" ||
    approval.requestId !== requestId ||
    approval.bindingId !== identity.bindingId ||
    controller.store.approvalRecovery[sessionId]?.status !== "ready" ||
    controller.store.approvalRecovery[sessionId]?.blocked[approval.approvalId]
  )
    throw new Error("This approval is no longer current. Refresh the session.");
  controller.store.fenceApproval(sessionId, approval.approvalId, "sending");
  try {
    const response = await respondToApprovalAction({
      sessionId,
      requestId,
      decision,
      note,
      identity,
    });
    if (response.approval)
      controller.store.applyDelta({
        kind: "runtime_event",
        sequence: response.approval.sequence,
        event: {
          type: "approval_resolved",
          sessionId,
          providerInstanceId: response.approval.providerInstanceId,
          providerKind: response.approval.providerKind,
          timestamp: response.approval.resolvedAt!,
          approval: response.approval,
        },
      });
    if (!response.approval) throw new Error("Approval delivery could not be confirmed.");
    return response;
  } catch (reason) {
    controller.store.fenceApproval(sessionId, approval.approvalId, "uncertain");
    await controller.store.seedRuntimeEvents(sessionId);
    throw reason;
  }
}

export async function respondToUserInput(
  controller: FleetSessionController,
  sessionId: string,
  requestId: string,
  text: string,
) {
  return respondToUserInputAction({
    sessionId,
    requestId,
    text,
    markResolved: () => controller.store.markRequestResolved(sessionId, requestId),
  });
}

export async function stopSelectedSession(controller: FleetSessionController, sessionId: string) {
  return stopSelectedSessionAction({
    sessionId,
    storeLoaded: controller.store.loaded,
    reloadStore: () => controller.store.load(),
  });
}

export async function cleanupWorkspaceContext(
  controller: WorkspaceCleanupController,
  sessionId: string,
  _contextId: string,
) {
  const session = controller.store.snapshot.sessions.find(
    (candidate: { id: string }) => candidate.id === sessionId,
  );
  if (!session) return;
  const rawPlan = planSessionWorkspaceLineageCleanup({
    session,
    contexts: controller.store.snapshot.contexts,
  });
  const plan = buildBulkSessionCleanupPlan({
    selectedSessionIds: [session.id],
    sessions: controller.store.snapshot.sessions,
    contexts: controller.store.snapshot.contexts,
    workspaceCleanups: controller.store.snapshot.workspaceCleanups,
  });
  const disposition = session?.disposition === "discarded" ? "discarded" : "done";
  if (!controller.store.loaded || !plan.cleanupTargets.length) {
    await platform.alert("No Agent Canvas managed workspace copies are eligible for removal.");
    return;
  }
  const protectedCount = rawPlan.protectedCopies.filter(
    ({ reason }) => reason !== "already_removed",
  ).length;
  const terminalPhases = new Set(["cleaned", "failed", "canceled"]);
  const activeCleanupByContext = new Map<string, WorkspaceCleanupOperation>(
    controller.store.snapshot.workspaceCleanups
      .filter(
        (operation: WorkspaceCleanupOperation) =>
          !terminalPhases.has(operation.phase) &&
          plan.cleanupTargets.some((target) => target.contextId === operation.contextId),
      )
      .sort(
        (left: WorkspaceCleanupOperation, right: WorkspaceCleanupOperation) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
          right.id.localeCompare(left.id),
      )
      .map((operation: WorkspaceCleanupOperation) => [operation.contextId, operation] as const),
  );
  const staleBlockers = [...activeCleanupByContext.values()].filter(
    (operation) =>
      operation.cleanupIntent !== disposition ||
      operation.cleanupIntentId !== session.dispositionAt,
  );
  const nonSupersedableBlockers = staleBlockers.filter((operation) => operation.phase !== "queued");
  if (nonSupersedableBlockers.length) {
    await platform.alert(
      `${nonSupersedableBlockers.length} earlier workspace ${nonSupersedableBlockers.length === 1 ? "removal is" : "removals are"} already running. Cancel ${nonSupersedableBlockers.length === 1 ? "it" : "them"}, then retry with the new cleanup intent.`,
    );
    return;
  }
  const discardWarning =
    disposition === "discarded"
      ? " Local changes and local-only commits will be discarded."
      : " Copies with local changes or local-only commits will be protected and reported.";
  if (
    !(await platform.confirm(
      `Remove ${plan.cleanupTargets.length} managed workspace ${plan.cleanupTargets.length === 1 ? "copy" : "copies"} across the fleet?${staleBlockers.length ? ` This will supersede ${staleBlockers.length} queued removal ${staleBlockers.length === 1 ? "request" : "requests"} created under the previous cleanup intent.` : ""}${discardWarning}${protectedCount ? ` ${protectedCount} user-owned or unsupported ${protectedCount === 1 ? "copy is" : "copies are"} retained.` : ""} Session history and project identity will be retained.`,
    ))
  ) {
    return;
  }
  const targets = plan.cleanupTargets;
  const result = await runBulkSessionAction(
    targets.map((target) => target.contextId),
    (targetContextId) => {
      const blocker = activeCleanupByContext.get(targetContextId) as
        | { id: string; cleanupIntent?: string; cleanupIntentId?: string }
        | undefined;
      const blockerIsStale = Boolean(
        blocker &&
        (blocker.cleanupIntent !== disposition ||
          blocker.cleanupIntentId !== session.dispositionAt),
      );
      return enqueueWorkspaceCleanup(
        controller,
        targets.find((target) => target.contextId === targetContextId)!,
        disposition,
        blockerIsStale ? blocker?.id : undefined,
        session.dispositionAt,
      );
    },
  );
  if (result.failed.length) {
    await platform.alert(
      `Queued ${result.succeeded.length} workspace ${result.succeeded.length === 1 ? "copy" : "copies"}; ${result.failed.length} could not be queued.`,
    );
  }
  await controller.store.load();
  return result;
}

export async function cancelWorkspaceCleanup(
  controller: WorkspaceCleanupController,
  operationId: string,
) {
  const { operation } = await api.cancelWorkspaceCleanup(operationId);
  controller.store.applyDelta({ kind: "workspace_cleanup", operation });
}

export async function retryWorkspaceCleanup(
  controller: WorkspaceCleanupController,
  operationId: string,
) {
  const { operation } = await api.retryWorkspaceCleanup(operationId);
  controller.store.applyDelta({ kind: "workspace_cleanup", operation });
}

export async function restartSession(controller: FleetSessionController, sessionId: string) {
  return restartSessionAction({
    sessionId,
    storeLoaded: controller.store.loaded,
    sessions: controller.store.snapshot.sessions,
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
    alertUser: (message) => platform.alert(message),
    confirmUser: (message) => platform.confirm(message),
  });
}

export async function updateSessionLibraryOverlay(
  controller: FleetSessionController,
  sessionId: string,
  items: LibraryAssetRef[],
  apply: "restart" | "next-start",
) {
  return updateSessionLibraryOverlayAction({
    sessionId,
    items,
    apply,
    storeLoaded: controller.store.loaded,
    sessions: controller.store.snapshot.sessions,
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
    alertUser: (message) => platform.alert(message),
  });
}

export function openForkDialog(controller: FleetSessionController, sessionId: string) {
  const session = controller.store.snapshot.sessions.find((item) => item.id === sessionId);
  if (!session) return;
  controller.setState(openForkDialogState(session.id));
}

export function closeForkDialog(controller: FleetSessionController) {
  if (controller.state.forkBusy) return;
  controller.setState(closeForkDialogState);
}

export {
  closeSessionRelocation,
  openSessionRelocation,
  retrySessionRelocation,
  submitSessionRelocation,
};

export async function submitForkSession(controller: FleetSessionController) {
  return submitForkSessionAction({
    state: controller.state,
    storeLoaded: controller.store.loaded,
    sessions: controller.store.snapshot.sessions,
    setState: (update) => controller.setState(update as Pick<State, keyof State>),
    applySession: (session) => controller.store.applyDelta({ kind: "session_status", session }),
    reloadStore: () => controller.store.load(),
  });
}

export async function revealSessionWorktree(controller: FleetSessionController, sessionId: string) {
  return revealSessionWorktreeAction({
    sessionId,
    storeLoaded: controller.store.loaded,
    sessions: controller.store.snapshot.sessions,
    contexts: controller.store.snapshot.contexts,
    hosts: controller.store.snapshot.hosts,
    alertUser: (message) => platform.alert(message),
  });
}
