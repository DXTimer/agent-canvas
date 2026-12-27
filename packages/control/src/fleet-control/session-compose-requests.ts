import {
  defaultNewSessionInstanceIdForKind,
  type ComposeCanvasContextResponse,
  type RuntimeAdapter,
  type StartSessionRequest,
} from "@agent-canvas/shared";
import type { Project, State } from "./types";

export function startSessionRequestFromCompose({
  state,
  hostId,
  contextId,
  projectId,
  runtimeAdapter,
  prompt,
}: {
  state: State;
  hostId?: string;
  contextId?: string;
  projectId?: string;
  runtimeAdapter: RuntimeAdapter;
  prompt: string;
}): StartSessionRequest {
  const hasPinnedContext = Boolean(state.cSourceCanvas?.contextPackageId);
  const hasLiveSources = state.cLiveSources.length > 0;
  return {
    hostId,
    contextId,
    projectId,
    runtimeAdapter,
    // Thread the chosen provider INSTANCE so the daemon binds + routes the
    // session to that exact profile/transport. `runtimeAdapter` stays the
    // instance's kind (for the daemon's kind-based fallbacks). With no explicit
    // pick, fall back to the kind's SDK-first new-session default (claude-sdk for
    // Claude), NOT the daemon routing default — PTY is the explicit choice.
    providerInstanceId:
      state.cProviderInstanceId || defaultNewSessionInstanceIdForKind(runtimeAdapter),
    prompt,
    ...(state.cInitialInput
      ? {
          initialInput: { ...state.cInitialInput, text: prompt },
          initialDraftId: state.cInitialDraftId,
        }
      : {}),
    mode: "real",
    launchOptions:
      runtimeAdapter === "codex-cli" || runtimeAdapter === "claude-code" || state.cLibraryOverlay
        ? {
            runtimeMode: state.cRuntimeMode,
            // Mixed-version development and remote fleets can serve a newer
            // control bundle from a daemon that still understands only this
            // legacy bit. Keep it alongside the typed full-access mode until
            // every supported daemon generation parses runtimeMode.
            bypassPermissions: state.cRuntimeMode === "full-access" ? true : undefined,
            claudeChrome:
              runtimeAdapter === "claude-code" && state.cClaudeChrome ? true : undefined,
            libraryOverlay: state.cLibraryOverlay ?? undefined,
          }
        : undefined,
    worktree: { create: state.cWorktree },
    sourceCanvas: state.cSourceCanvas
      ? {
          canvasId: state.cSourceCanvas.canvasId,
          sourceNodeId: state.cSourceCanvas.sourceNodeId,
          composedNodeIds: state.cSourceCanvas.composedNodeIds,
        }
      : undefined,
    contextPackageId: state.cSourceCanvas?.contextPackageId,
    contextMode: hasPinnedContext
      ? hasLiveSources
        ? "hybrid"
        : "pinned"
      : hasLiveSources
        ? "live"
        : undefined,
    liveCapabilities: hasLiveSources ? state.cLiveSources : undefined,
  };
}

export function composedCanvasState(
  composed: ComposeCanvasContextResponse,
  projects: Project[],
): Partial<State> {
  const nextState: Partial<State> = {
    view: "sessions",
    detailMode: "compose",
    selectedCanvasId: composed.canvasId,
    cPrompt: composed.prompt,
    cLiveSources: [],
    cSourceCanvas: {
      canvasId: composed.canvasId,
      sourceNodeId: composed.sourceNodeId,
      composedNodeIds: composed.composedNodeIds,
      prompt: composed.prompt,
      warnings: composed.warnings,
      contextPackageId: composed.contextPackageId,
    },
    sessionStartError: "",
    canvasComposeError: "",
    menu: null,
    paletteOpen: false,
  };
  if (composed.hostId) nextState.cHost = composed.hostId;
  if (composed.contextId) nextState.cContextId = composed.contextId;
  if (composed.projectId) {
    const project = projects.find((candidate) => candidate.id === composed.projectId);
    nextState.cProject = project?.name ?? composed.projectId;
  }
  return nextState;
}
