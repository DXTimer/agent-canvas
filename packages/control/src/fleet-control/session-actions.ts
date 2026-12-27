import {
  type LibraryAssetRef,
  type SessionLaunchOperation,
  type SessionDisposition,
  type SessionRecord,
  type WorkspaceCleanupOperation,
} from "@agent-canvas/shared";
import * as api from "../data/client";
import { jsonRequestStatus } from "../data/client-request";
import type { State } from "./types";
import { forkFailureState, forkSuccessState, submitForkDialogState } from "./fork-dialog-state";
import {
  acceptedSessionLaunchState,
  type CapturedSessionLaunchSubmission,
} from "./session-launch-composer-state";

type StateUpdate = Partial<State> | ((state: State) => Partial<State>);
type SetControlState = (update: StateUpdate) => void;
type ApplySession = (session: SessionRecord) => void;

function actionError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function enqueueCapturedSessionLaunch({
  state,
  storeLoaded,
  availability,
  submission,
  failurePrefix,
  setState,
  applyLaunch,
  reloadStore,
  alertUser,
  enqueueLaunch = api.enqueueSessionLaunch,
  throwOnFailure = false,
}: {
  state: State;
  storeLoaded: boolean;
  availability: { runnable: boolean; meta: string };
  submission: CapturedSessionLaunchSubmission;
  failurePrefix: string;
  setState: SetControlState;
  applyLaunch: (operation: SessionLaunchOperation) => void;
  reloadStore: () => Promise<unknown>;
  alertUser: (message: string) => void;
  enqueueLaunch?: typeof api.enqueueSessionLaunch;
  throwOnFailure?: boolean;
}) {
  if (!storeLoaded) return;
  if (!availability.runnable) {
    await alertUser(`${state.cTool} is not available: ${availability.meta}.`);
    return;
  }
  setState({
    sessionStartError: "",
    sessionStartSubmitting: true,
  });
  try {
    const response = await enqueueLaunch(submission.idempotencyKey, submission.request);
    setState((current) => acceptedSessionLaunchState(current, submission, response.operation));
    applyLaunch(response.operation);
    if (response.operation.phase === "ready") void reloadStore().catch(() => undefined);
    return response.operation;
  } catch (error) {
    setState({
      sessionStartSubmitting: false,
      sessionStartError: `${failurePrefix}: ${actionError(error)}`,
    });
    if (throwOnFailure) throw error;
  }
}

export async function startSessionAction(
  options: Omit<Parameters<typeof enqueueCapturedSessionLaunch>[0], "failurePrefix">,
) {
  return enqueueCapturedSessionLaunch({ ...options, failurePrefix: "start failed" });
}

export async function startWtProvisioningSessionAction(
  options: Omit<Parameters<typeof enqueueCapturedSessionLaunch>[0], "failurePrefix">,
) {
  return enqueueCapturedSessionLaunch({ ...options, failurePrefix: "wt setup failed to start" });
}

/*
 * Session follow-up and lifecycle actions below operate on already-created
 * sessions. Durable composer launch queuing is intentionally isolated above.
 */
export async function sendFollowUpAction({
  sessionId,
  text,
  applySession,
  applyEvent,
  reloadStore,
}: {
  sessionId: string;
  text: string;
  applySession: ApplySession;
  applyEvent: (event: Awaited<ReturnType<typeof api.followUp>>["event"]) => void;
  reloadStore: () => Promise<unknown>;
}) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const response = await api.followUp(sessionId, { text: trimmed });
  applySession(response.session);
  applyEvent(response.event);
  void reloadStore().catch(() => undefined);
}

export async function renameSessionAction({
  sessionId,
  title,
  applySession,
}: {
  sessionId: string;
  title: string;
  applySession: ApplySession;
}) {
  const normalized = title.replace(/\s+/gu, " ").trim();
  if (!normalized) return;
  const response = await api.renameSession(sessionId, { title: normalized });
  applySession(response.session);
  return response.session;
}

// Preserve the daemon receipt and rejection; never optimistically resolve an
// approval or retry an ambiguous provider delivery.
export async function respondToApprovalAction({
  sessionId,
  requestId,
  decision,
  note,
  identity,
}: {
  sessionId: string;
  requestId: string;
  decision: "allow" | "deny";
  note?: string;
  identity: import("@agent-canvas/shared").ApprovalOccurrence & {
    actionId: string;
    choiceId?: string;
  };
}) {
  if (!sessionId || !requestId) throw new Error("Approval identity is required.");
  return api.respondToApproval(sessionId, { requestId, decision, note, ...identity });
}

export async function respondToUserInputAction({
  sessionId,
  requestId,
  text,
  markResolved,
}: {
  sessionId: string;
  requestId: string;
  text: string;
  markResolved: () => void;
}) {
  if (!sessionId || !requestId || !text) return;
  markResolved();
  try {
    await api.respondToUserInput(sessionId, { requestId, text });
  } catch (error) {
    console.error("respondToUserInput failed", error);
  }
}

export async function stopSelectedSessionAction({
  sessionId,
  storeLoaded,
  reloadStore,
}: {
  sessionId: string;
  storeLoaded: boolean;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded || !sessionId) return;
  await api.stopSession(sessionId);
  await reloadStore();
}

export async function setSessionDispositionAction({
  sessionId,
  disposition,
  storeLoaded,
  applySession,
  reloadStore,
}: {
  sessionId: string;
  disposition: Exclude<SessionDisposition, "open">;
  storeLoaded: boolean;
  applySession: ApplySession;
  reloadStore: () => Promise<unknown>;
}) {
  if (!storeLoaded || !sessionId) return;
  const response = await api.setSessionDisposition(sessionId, { disposition });
  applySession(response.session);
  await reloadStore();
  return response.session;
}

export async function cleanupWorkspaceContextAction({
  contextId,
  storeLoaded,
  applyCleanup,
  confirmUser,
  alertUser,
  confirmation,
}: {
  contextId: string;
  storeLoaded: boolean;
  applyCleanup: (operation: WorkspaceCleanupOperation) => void;
  confirmUser: (message: string) => boolean | Promise<boolean>;
  alertUser: (message: string) => void;
  confirmation?: string;
}) {
  if (!storeLoaded || !contextId) return;
  if (
    !(await confirmUser(
      confirmation ??
        "Remove this Agent Canvas managed workspace from disk? Session history will be retained.",
    ))
  ) {
    return;
  }
  try {
    const { operation } = await api.enqueueWorkspaceCleanup(contextId, crypto.randomUUID());
    applyCleanup(operation);
  } catch (error) {
    await alertUser(`workspace removal failed: ${actionError(error)}`);
  }
}

export async function restartSessionAction({
  sessionId,
  storeLoaded,
  sessions,
  applySession,
  reloadStore,
  alertUser,
  confirmUser,
  resume = api.resumeSession,
  reprovisionWorkspace = api.reprovisionSessionWorkspace,
}: {
  sessionId: string;
  storeLoaded: boolean;
  sessions: SessionRecord[];
  applySession: ApplySession;
  reloadStore: () => Promise<unknown>;
  alertUser: (message: string) => void;
  confirmUser: (message: string) => boolean | Promise<boolean>;
  resume?: typeof api.resumeSession;
  reprovisionWorkspace?: typeof api.reprovisionSessionWorkspace;
}) {
  if (!storeLoaded || !sessionId) return;
  const session = sessions.find((item) => item.id === sessionId);
  if (!session) return;
  if (session.runtimeAttachment?.state !== "detached" || !session.runtimeAttachment.recoverable) {
    await alertUser("Only a recoverable detached session can be resumed in place.");
    return;
  }
  try {
    const response = await resume(session.id);
    applySession(response.session);
    await reloadStore();
  } catch (error) {
    // 410 is the daemon saying the workspace is gone but the session is other-
    // wise fine — the one resume failure that can be undone, by rebuilding the
    // worktree where it stood. Everything else is only reportable.
    if (jsonRequestStatus(error) !== 410) {
      await alertUser(`resuming the session failed: ${actionError(error)}`);
      return;
    }
    await reprovisionAndResume({
      session,
      missingWorkspace: actionError(error),
      applySession,
      reloadStore,
      alertUser,
      confirmUser,
      resume,
      reprovisionWorkspace,
    });
  }
}

async function reprovisionAndResume({
  session,
  missingWorkspace,
  applySession,
  reloadStore,
  alertUser,
  confirmUser,
  resume,
  reprovisionWorkspace,
}: {
  session: SessionRecord;
  missingWorkspace: string;
  applySession: ApplySession;
  reloadStore: () => Promise<unknown>;
  alertUser: (message: string) => void;
  confirmUser: (message: string) => boolean | Promise<boolean>;
  resume: typeof api.resumeSession;
  reprovisionWorkspace: typeof api.reprovisionSessionWorkspace;
}) {
  if (
    !(await confirmUser(
      `${missingWorkspace}\n\nRebuild the worktree at that path and resume? The session's branch is reattached if it still exists, and project setup runs again.`,
    ))
  ) {
    return;
  }
  try {
    const { workspace } = await reprovisionWorkspace(session.id);
    // Say which branch came back. "Rebuilt" alone would leave the user unable to
    // tell whether they are looking at their own commits or a branch recreated
    // from the default — the difference between recovered work and a fresh start.
    if (!workspace.reattached) {
      await alertUser(
        `The branch ${workspace.branch} no longer existed. It was recreated from ${workspace.branchedFrom ?? "the repository default"}, so the session resumes on an empty branch.`,
      );
    }
    if (workspace.setupWarnings?.length) {
      await alertUser(
        `Workspace rebuilt, but project setup did not finish:\n${workspace.setupWarnings.join("\n")}`,
      );
    }
    const response = await resume(session.id);
    applySession(response.session);
    await reloadStore();
  } catch (error) {
    await alertUser(`rebuilding the workspace failed: ${actionError(error)}`);
  }
}

export async function updateSessionLibraryOverlayAction({
  sessionId,
  items,
  apply,
  storeLoaded,
  sessions,
  applySession,
  reloadStore,
  alertUser,
  update = api.updateSessionLibraryOverlay,
}: {
  sessionId: string;
  items: LibraryAssetRef[];
  apply: "restart" | "next-start";
  storeLoaded: boolean;
  sessions: SessionRecord[];
  applySession: ApplySession;
  reloadStore: () => Promise<unknown>;
  alertUser: (message: string) => void;
  update?: typeof api.updateSessionLibraryOverlay;
}) {
  if (!storeLoaded || !sessionId) return;
  if (!sessions.some((item) => item.id === sessionId)) return;
  try {
    const response = await update(sessionId, { items, apply });
    applySession(response.session);
    await reloadStore();
    // Say which of the two things happened. "Saved" alone would leave the user
    // unable to tell whether the agent is running with the new servers now or
    // is still on the old set until it next starts — the whole point of the
    // choice they just made.
    if (!response.restarted && apply === "restart") {
      await alertUser("MCP servers saved. This session applies them the next time it starts.");
    }
  } catch (error) {
    await alertUser(`updating session MCP servers failed: ${actionError(error)}`);
  }
}

export async function submitForkSessionAction({
  state,
  storeLoaded,
  sessions,
  setState,
  applySession,
  reloadStore,
}: {
  state: State;
  storeLoaded: boolean;
  sessions: SessionRecord[];
  setState: SetControlState;
  applySession: ApplySession;
  reloadStore: () => Promise<unknown>;
}) {
  const parentId = state.forkSessionId;
  if (!storeLoaded || !parentId || state.forkBusy) return;
  const parent = sessions.find((item) => item.id === parentId);
  if (!parent) return;
  setState(submitForkDialogState);
  try {
    const response = await api.forkSession(parent.id, {
      prompt: state.forkPrompt,
      title: `${parent.title || "Untitled session"} fork`,
      worktree: { create: false },
    });
    applySession(response.session);
    await reloadStore();
    setState(forkSuccessState(response.session.id));
  } catch (error) {
    setState(forkFailureState(actionError(error)));
  }
}

export async function revealSessionWorktreeAction({
  sessionId,
  storeLoaded,
  sessions,
  contexts,
  hosts,
  alertUser,
}: {
  sessionId: string;
  storeLoaded: boolean;
  sessions: SessionRecord[];
  contexts: Array<{ id: string; path: string }>;
  hosts: Array<{ id: string; name?: string }>;
  alertUser: (message: string) => void;
}) {
  if (!storeLoaded || !sessionId) return;
  const session = sessions.find((item) => item.id === sessionId);
  const context = contexts.find((item) => item.id === session?.contextId);
  if (!session || !context) return;
  const host = hosts.find((item) => item.id === session.hostId);
  const target = `${host?.name ?? session.hostId}:${context.path}`;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(target);
      await alertUser(`Worktree path copied: ${target}`);
      return;
    } catch {
      // Fall through to revealing the path if clipboard access is denied.
    }
  }
  await alertUser(`Worktree path: ${target}`);
}
