import {
  capabilitiesForTransport,
  type LibraryManagedSkill,
  type LibrarySetup,
  type LibrarySnapshotResponse,
  type SessionLaunchOperation,
} from "@agent-canvas/shared";
import * as api from "../data/client";
import type { LibMachine, Mcp, Plugin, Preset, Skill } from "../data/library";
import type { FleetStore } from "../data/store";
import type { CanvasNode, Session, SetFleetState, State } from "./types";
import {
  currentMachinesForStore,
  currentProjectsForStore,
  currentSessionsForStore,
  selectedSessionRecordForStore,
} from "./fleet-store-selectors";
import {
  retainedSessionLaunchComposerState,
  retainedSessionLaunchOperationIds,
  sessionComposerDraftSignature,
} from "./session-launch-composer-state";
import {
  type SessionRuntimeModePreference,
  writeSessionRuntimeModePreference,
} from "./session-composer-configuration";
import { openTerminalDrawer } from "./terminal-drawer-store";

/**
 * How many whole-fleet reloads one launch revision may trigger while its
 * session or context stays unresolvable. Two is the realistic ceiling for a
 * genuinely stale snapshot; the third is headroom for a partial fleet read.
 */
const MAX_LAUNCH_RELOAD_ATTEMPTS = 3;

type FleetStoreController = {
  state: State;
  setState: SetFleetState;
  store: FleetStore;
  currentCanvasId(): string;
  currentSessions(): Session[];
  syncCanvasFromStore(): void;
  loadSessionReview(sessionId: string): Promise<unknown>;
  loadCanvasAgentTaskReview(taskId: string): Promise<unknown>;
  sessionLaunchReloadRequestedIds: Set<string>;
  sessionLaunchReloadAttempts: Map<string, { revision: string; attempts: number }>;
  sessionLaunchFinalizedIds: Set<string>;
  nodes: CanvasNode[];
  applyLibrarySnapshot(library: LibrarySnapshotResponse): void;
  libraryLoadPromise?: Promise<unknown>;
  skills: Skill[];
  managedSkills: LibraryManagedSkill[];
  setups: LibrarySetup[];
  mcps: Mcp[];
  presets: Preset[];
  plugins: Plugin[];
  libMachines: LibMachine[];
  libNodes: string[];
};

// Pure selection reconciliation. `launchedSessionId` pins the freshly launched
// session so a ready launch cannot be undone by the generic "keep the current
// selection alive" rules below.
export function reconcileSessionSelection(
  state: Pick<
    State,
    "selectedSessionIds" | "selectedId" | "sessionSelectionAnchorId" | "detailMode"
  >,
  sessions: Session[],
  presentSessionIds: Set<string>,
  launchedSessionId: string,
) {
  const retained = state.selectedSessionIds.filter((id) => presentSessionIds.has(id));
  const selectedId = launchedSessionId
    ? launchedSessionId
    : presentSessionIds.has(state.selectedId) || sessions.length === 0
      ? state.selectedId
      : retained.at(-1) || sessions[0].id;
  return {
    selectedId,
    selectedSessionIds: launchedSessionId
      ? [launchedSessionId]
      : retained.length
        ? retained
        : selectedId
          ? [selectedId]
          : [],
    sessionSelectionAnchorId: launchedSessionId
      ? launchedSessionId
      : sessions.some((session) => session.id === state.sessionSelectionAnchorId)
        ? state.sessionSelectionAnchorId
        : selectedId,
    detailMode: launchedSessionId
      ? "session"
      : sessions.length === 0
        ? state.detailMode
        : !state.selectedId && selectedId
          ? "session"
          : state.detailMode,
  };
}

export function latestReadySessionRuntimeModePreference(
  launches: SessionLaunchOperation[],
): SessionRuntimeModePreference | undefined {
  return launches
    .flatMap((launch) => {
      if (launch.phase !== "ready" || !launch.effectiveRuntimeMode) return [];
      return [
        {
          runtimeMode: launch.effectiveRuntimeMode,
          completedAt: launch.completedAt ?? launch.updatedAt ?? launch.createdAt,
          operationId: launch.id,
        },
      ];
    })
    .sort(
      (left, right) =>
        right.completedAt.localeCompare(left.completedAt) ||
        right.operationId.localeCompare(left.operationId),
    )[0];
}

export function syncFromStore(controller: FleetStoreController) {
  const sessions = controller.currentSessions();
  const runtimeModePreference = latestReadySessionRuntimeModePreference(
    controller.store.snapshot.sessionLaunches,
  );
  if (runtimeModePreference) writeSessionRuntimeModePreference(runtimeModePreference);
  // `controller.setState` is React's, so `controller.state` still reflects the
  // last committed render while updates are batched. Everything a ready launch
  // implies therefore travels through these locals into the single reconciling
  // update below, instead of through a first update that a second one — built
  // from stale state — would immediately overwrite.
  let launchedSessionId = "";
  let clearAutoFocusOperationId = "";
  const autoFocus = controller.state.sessionLaunchAutoFocus;
  const reconciledLaunchIds = retainedSessionLaunchOperationIds(
    controller.store.snapshot.sessionLaunches,
    autoFocus ? [autoFocus.operationId] : [],
  );
  const reconciledLaunches = controller.store.snapshot.sessionLaunches.filter((operation) =>
    reconciledLaunchIds.has(operation.id),
  );
  const composerUntouched = autoFocus
    ? sessionComposerDraftSignature(controller.state) === autoFocus.composerSignature
    : false;
  for (const launch of reconciledLaunches) {
    if (launch?.phase === "ready" && launch.sessionId) {
      const launchedSession = sessions.find((session) => session.id === launch.sessionId);
      const launchedContext = launchedSession
        ? controller.store.snapshot.contexts.find(
            (context) => context.id === launchedSession.contextId,
          )
        : undefined;
      if (launchedSession && launchedContext) {
        controller.sessionLaunchReloadRequestedIds.delete(launch.id);
        const shouldFocus =
          autoFocus?.operationId === launch.id &&
          composerUntouched &&
          controller.state.detailMode === "compose";
        // Re-observations before React commits must keep pinning the same session
        // even though one-shot terminal-drawer work is already finalized.
        if (shouldFocus) {
          launchedSessionId = launchedSession.id;
          clearAutoFocusOperationId = launch.id;
        }
        if (!controller.sessionLaunchFinalizedIds.has(launch.id)) {
          controller.sessionLaunchFinalizedIds.add(launch.id);
          // `Session` (the fleet-control view model) does not carry `transport`
          // today — only the raw `SessionRecord` does (see toSessionVM in
          // data/view-models.ts) — so this has always read `undefined` here.
          // Preserved as-is; typing it precisely is outside this refactor.
          const launchedSessionTransport = (
            launchedSession as { transport?: import("@agent-canvas/shared").ProviderTransport }
          ).transport;
          if (
            shouldFocus &&
            launchedSessionTransport &&
            capabilitiesForTransport(launchedSessionTransport).terminalSurface
          ) {
            openTerminalDrawer(launchedSession.id);
          }
        }
      } else if (!controller.sessionLaunchReloadRequestedIds.has(launch.id)) {
        // A ready launch whose session or context is not in the snapshot yet is
        // usually one reload away. But the guard below is released in a
        // `finally` — deliberately, so a still-partial fleet snapshot does not
        // suppress a later attempt — which means a launch that NEVER resolves
        // re-arms itself on every observation. Measured: 102 whole-fleet
        // reloads in 330s from a single watching tab, each one a fan-out across
        // every host, indefinitely.
        //
        // The budget is keyed on the operation's own revision, so the two cases
        // stay distinct: a launch that is still changing earns fresh attempts,
        // while one frozen at "ready" with an unresolvable session gets a
        // bounded few and then stops. Stopping is the conservative end state —
        // the row simply never auto-focuses. Escalating it into a visible
        // failure is a product decision, not one to make here.
        const revision = launch.updatedAt ?? "";
        const budget = controller.sessionLaunchReloadAttempts.get(launch.id);
        const attempts = budget?.revision === revision ? budget.attempts : 0;
        if (attempts < MAX_LAUNCH_RELOAD_ATTEMPTS) {
          controller.sessionLaunchReloadAttempts.set(launch.id, {
            revision,
            attempts: attempts + 1,
          });
          controller.sessionLaunchReloadRequestedIds.add(launch.id);
          void controller.store
            .load("launch-reload")
            .catch(() => undefined)
            .finally(() => {
              controller.sessionLaunchReloadRequestedIds.delete(launch.id);
            });
        } else if (attempts === MAX_LAUNCH_RELOAD_ATTEMPTS && import.meta.env.DEV) {
          controller.sessionLaunchReloadAttempts.set(launch.id, {
            revision,
            attempts: attempts + 1,
          });
          console.warn(
            `[launch-reload] giving up resolving launch ${launch.id} after ` +
              `${MAX_LAUNCH_RELOAD_ATTEMPTS} fleet reloads; its session ` +
              `${launch.sessionId ?? "(none)"} or context is not in the snapshot. ` +
              `Retrying resumes if the launch record changes.`,
          );
        }
      }
    } else if (
      autoFocus?.operationId === launch?.id &&
      (launch.phase === "failed" || launch.phase === "canceled")
    ) {
      clearAutoFocusOperationId = launch.id;
    }
  }
  controller.syncCanvasFromStore();
  const detailedCanvasNode = controller.nodes.find(
    (node) => node.id === controller.state.detailId && node.type === "agent_task",
  );
  // `metadata` is an intentionally loose `Record<string, unknown>` bag (see
  // canvas-types.ts); the shape read here matches the daemon's agent-task
  // metadata contract (see canvasRunMetadata.ts's `aiRunMetadata`).
  const canvasRunState = (
    detailedCanvasNode?.metadata as { aiRun?: { state?: string } } | undefined
  )?.aiRun?.state;
  const expectedTaskStatus =
    canvasRunState === "finished"
      ? "completed"
      : ["running", "failed", "needs_attention"].includes(canvasRunState as string)
        ? canvasRunState
        : undefined;
  if (
    detailedCanvasNode &&
    expectedTaskStatus &&
    controller.state.canvasAskAiReview?.task.status !== expectedTaskStatus
  ) {
    void controller.loadCanvasAgentTaskReview(detailedCanvasNode.id);
  }
  const canvasId = controller.currentCanvasId();
  const presentSessionIds = new Set<string>(sessions.map((session) => session.id));
  controller.setState((state: State) => {
    const sessionLaunchAutoFocus =
      clearAutoFocusOperationId &&
      state.sessionLaunchAutoFocus?.operationId === clearAutoFocusOperationId
        ? null
        : state.sessionLaunchAutoFocus;
    const retainedLaunchState = retainedSessionLaunchComposerState(
      state,
      controller.store.snapshot.sessionLaunches,
      sessionLaunchAutoFocus ? [sessionLaunchAutoFocus.operationId] : [],
    );
    return {
      tick: state.tick + 1,
      ...reconcileSessionSelection(state, sessions, presentSessionIds, launchedSessionId),
      selectedCanvasId: canvasId,
      ...retainedLaunchState,
      sessionLaunchAutoFocus,
    };
  });
  const retainedLaunchIds = retainedSessionLaunchOperationIds(
    controller.store.snapshot.sessionLaunches,
    autoFocus && autoFocus.operationId !== clearAutoFocusOperationId ? [autoFocus.operationId] : [],
  );
  for (const operationId of controller.sessionLaunchFinalizedIds) {
    if (!retainedLaunchIds.has(operationId))
      controller.sessionLaunchFinalizedIds.delete(operationId);
  }
  for (const operationId of controller.sessionLaunchReloadRequestedIds) {
    if (!retainedLaunchIds.has(operationId)) {
      controller.sessionLaunchReloadRequestedIds.delete(operationId);
    }
  }
  for (const operationId of controller.sessionLaunchReloadAttempts.keys()) {
    if (!retainedLaunchIds.has(operationId)) {
      controller.sessionLaunchReloadAttempts.delete(operationId);
    }
  }
  const nextSelectedId = reconcileSessionSelection(
    controller.state,
    sessions,
    presentSessionIds,
    launchedSessionId,
  ).selectedId;
  const selectedSession = sessions.find((session) => session.id === nextSelectedId) ?? sessions[0];
  if (selectedSession?.status === "review") {
    void controller.loadSessionReview(selectedSession.id);
  } else if (controller.state.reviewSessionId) {
    controller.setState({
      reviewSessionId: null,
      reviewLoading: false,
      reviewError: null,
      review: null,
    });
  }
}

export function applyLibrarySnapshot(
  controller: FleetStoreController,
  library: LibrarySnapshotResponse,
) {
  controller.skills = library.skills;
  controller.managedSkills = library.managedSkills ?? [];
  controller.setups = library.setups ?? [];
  controller.mcps = library.mcps;
  controller.presets = library.presets;
  controller.plugins = library.plugins;
  controller.libMachines = library.machines;
  controller.libNodes = library.machines.map((machine) => machine.id);
}

/**
 * Load the Library snapshot once, for surfaces outside the Library view.
 *
 * The snapshot is fetched when the user navigates to the Library, which was
 * fine while it only fed that view. The session composer's attach picker and
 * the per-session MCP dialog also need `mcps`, and reached for it before
 * anything had fetched it — so both showed "nothing available" until the user
 * happened to visit the Library first.
 *
 * The in-flight promise is retained rather than a boolean so concurrent callers
 * share one request; it is cleared on failure so a transient error does not
 * leave the picker permanently empty.
 */
export async function ensureLibraryLoaded(controller: FleetStoreController) {
  if (controller.libraryLoadPromise) return controller.libraryLoadPromise;
  const pending = loadLibrary(controller).catch((error: unknown) => {
    controller.libraryLoadPromise = undefined;
    throw error;
  });
  controller.libraryLoadPromise = pending;
  return pending;
}

export async function loadLibrary(controller: FleetStoreController) {
  controller.setState({ libraryLoading: true, libraryError: "" });
  try {
    const library = await api.loadLibrary();
    controller.applyLibrarySnapshot(library);
    controller.setState((state: State) => ({ libraryLoading: false, tick: state.tick + 1 }));
  } catch (error) {
    controller.setState({
      libraryLoading: false,
      libraryError: error instanceof Error ? error.message : String(error),
    });
  }
}

export function currentSessions(controller: FleetStoreController) {
  return currentSessionsForStore(controller.store);
}

export function currentMachines(controller: FleetStoreController) {
  return currentMachinesForStore(controller.store);
}

export function currentProjects(controller: FleetStoreController) {
  return currentProjectsForStore(controller.store);
}

export function selectedSessionRecord(controller: FleetStoreController) {
  return selectedSessionRecordForStore(controller.store, controller.state.selectedId);
}
