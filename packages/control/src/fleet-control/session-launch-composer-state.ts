import type { SessionLaunchOperation, StartSessionRequest } from "@agent-canvas/shared";
import type { SessionComposerLaunch, State } from "./types";

export const SESSION_LAUNCH_TERMINAL_RETENTION = 5;

export function isTerminalSessionLaunch(operation: SessionLaunchOperation) {
  return (
    operation.phase === "ready" || operation.phase === "failed" || operation.phase === "canceled"
  );
}

/** Keep every actionable launch plus a small, newest-first terminal history. */
export function retainedSessionLaunchOperationIds(
  operations: SessionLaunchOperation[],
  requiredOperationIds: Iterable<string> = [],
) {
  const retained = new Set(requiredOperationIds);
  const terminal: SessionLaunchOperation[] = [];
  for (const operation of operations) {
    if (isTerminalSessionLaunch(operation)) terminal.push(operation);
    else retained.add(operation.id);
  }
  terminal
    .sort((left, right) => {
      const leftTimestamp = left.completedAt ?? left.updatedAt ?? left.createdAt ?? "";
      const rightTimestamp = right.completedAt ?? right.updatedAt ?? right.createdAt ?? "";
      return rightTimestamp.localeCompare(leftTimestamp) || right.id.localeCompare(left.id);
    })
    .slice(0, SESSION_LAUNCH_TERMINAL_RETENTION)
    .forEach((operation) => retained.add(operation.id));
  return retained;
}

export function retainedSessionLaunchComposerState(
  state: State,
  operations: SessionLaunchOperation[],
  requiredOperationIds: Iterable<string> = [],
): Pick<
  State,
  "sessionLaunchOperations" | "sessionLaunchActionPendingIds" | "sessionLaunchActionErrors"
> {
  const retained = retainedSessionLaunchOperationIds(operations, requiredOperationIds);
  return {
    sessionLaunchOperations: state.sessionLaunchOperations.filter((launch) =>
      retained.has(launch.operationId),
    ),
    sessionLaunchActionPendingIds: state.sessionLaunchActionPendingIds.filter((operationId) =>
      retained.has(operationId),
    ),
    sessionLaunchActionErrors: Object.fromEntries(
      Object.entries(state.sessionLaunchActionErrors).filter(([operationId]) =>
        retained.has(operationId),
      ),
    ),
  };
}

export type CapturedSessionLaunchSubmission = Readonly<{
  idempotencyKey: string;
  submissionSequence: number;
  request: Readonly<StartSessionRequest>;
  hostId: string;
  hostLabel: string;
  projectId: string;
  projectLabel: string;
  contextId?: string;
  prompt: string;
  composerSignature: string;
  preserveDraft: boolean;
}>;

/**
 * Covers every mutable composer value that can change the accepted request or
 * its routing. Comparing signatures protects edits made while the enqueue POST
 * is unresolved from being cleared when that older POST eventually succeeds.
 */
export function sessionComposerDraftSignature(state: State) {
  return JSON.stringify({
    prompt: state.cPrompt,
    initialInput: state.cInitialInput,
    initialDraftId: state.cInitialDraftId,
    project: state.cProject,
    contextId: state.cContextId,
    host: state.cHost,
    worktree: state.cWorktree,
    tool: state.cTool,
    providerInstanceId: state.cProviderInstanceId,
    runtimeMode: state.cRuntimeMode,
    claudeChrome: state.cClaudeChrome,
    libraryOverlay: state.cLibraryOverlay,
    liveSources: state.cLiveSources,
    sourceCanvas: state.cSourceCanvas,
  });
}

export function captureSessionLaunchSubmission({
  state,
  idempotencyKey,
  submissionSequence,
  request,
  hostId,
  hostLabel,
  projectId,
  projectLabel,
  contextId,
  prompt,
  preserveDraft,
}: {
  state: State;
  idempotencyKey: string;
  submissionSequence: number;
  request: StartSessionRequest;
  hostId: string;
  hostLabel: string;
  projectId: string;
  projectLabel: string;
  contextId?: string;
  prompt: string;
  preserveDraft: boolean;
}): CapturedSessionLaunchSubmission {
  return Object.freeze({
    idempotencyKey,
    submissionSequence,
    // startSessionRequestFromCompose deliberately retains a few nested state
    // values. Clone at the click boundary so later draft edits cannot mutate
    // the HTTP body or the operation metadata.
    request: structuredClone(request),
    hostId,
    hostLabel,
    projectId,
    projectLabel,
    contextId,
    prompt,
    composerSignature: sessionComposerDraftSignature(state),
    preserveDraft,
  });
}

function freshComposerState(runtimeMode: State["cRuntimeMode"]) {
  return {
    cPrompt: "",
    cInitialInput: undefined,
    cInitialDraftId: undefined,
    cLiveSources: [],
    cSourceCanvas: null,
    cRuntimeMode: runtimeMode,
    cLibraryOverlay: null,
  };
}

export function acceptedSessionLaunchState(
  state: State,
  submission: CapturedSessionLaunchSubmission,
  operation: SessionLaunchOperation,
): Partial<State> {
  const captured: SessionComposerLaunch = Object.freeze({
    operationId: operation.id,
    idempotencyKey: submission.idempotencyKey,
    submissionSequence: submission.submissionSequence,
    hostId: submission.hostId,
    hostLabel: submission.hostLabel,
    projectId: submission.projectId,
    projectLabel: submission.projectLabel,
    contextId: submission.contextId,
    prompt: submission.prompt,
  });
  const operations = state.sessionLaunchOperations.some(
    (candidate) => candidate.operationId === operation.id,
  )
    ? state.sessionLaunchOperations
    : [...state.sessionLaunchOperations, captured];
  const latestAcceptedSequence = state.sessionLaunchOperations.reduce(
    (latest, candidate) => Math.max(latest, candidate.submissionSequence ?? 0),
    0,
  );
  const isNewestSubmission = submission.submissionSequence >= latestAcceptedSequence;
  const draftUnchanged = sessionComposerDraftSignature(state) === submission.composerSignature;
  const shouldDetachDraft = isNewestSubmission && draftUnchanged && !submission.preserveDraft;
  const composerUpdate = shouldDetachDraft
    ? freshComposerState(submission.request.launchOptions?.runtimeMode ?? state.cRuntimeMode)
    : {};
  const nextState = { ...state, ...composerUpdate };
  const terminalWithoutSession = operation.phase === "failed" || operation.phase === "canceled";

  return {
    ...composerUpdate,
    sessionStartSubmitting: false,
    sessionStartError: "",
    sessionLaunchOperations: operations,
    sessionLaunchAutoFocus: isNewestSubmission
      ? shouldDetachDraft && !terminalWithoutSession
        ? {
            operationId: operation.id,
            composerSignature: sessionComposerDraftSignature(nextState),
          }
        : null
      : state.sessionLaunchAutoFocus,
  };
}
