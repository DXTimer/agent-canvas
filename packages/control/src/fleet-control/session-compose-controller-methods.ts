import { platform } from "../platform";
import type { RuntimeAdapter } from "@agent-canvas/shared";
import * as api from "../data/client";
import type { FleetStore } from "../data/store";
import type { Machine, Project, SetFleetState, State } from "./types";
import {
  canSetupProjectOnMachine,
  deriveSessionTitle,
  machineCandidatesForTool as machineCandidatesForToolHelper,
  projectsAvailableOnMachine,
  runtimeAdapterForTool,
  selectedContextIdForCompose,
  selectedHostIdForCompose,
  selectedProjectForCompose as selectedProjectForComposeHelper,
  selectedSessionHostId as selectedSessionHostIdHelper,
  startSessionRequestFromCompose,
  toolAvailabilityForMachines,
} from "./session-compose-helpers";
import { startSessionAction, startWtProvisioningSessionAction } from "./session-actions";
import { captureSessionLaunchSubmission } from "./session-launch-composer-state";
import { readLastSuccessfulSessionRuntimeMode } from "./session-composer-configuration";
import { WT_PROJECT_PROVISIONING_PROMPT } from "./wt-project-provisioning";

type FleetSessionController = {
  state: State;
  setState: SetFleetState;
  store: Pick<FleetStore, "loaded" | "snapshot" | "load" | "applyDelta">;
  currentMachines(): Machine[];
  currentProjects(): Project[];
  selectedHostId(): string | undefined;
  selectedProjectForCompose(): Project | undefined;
  selectedContextId(hostId?: string): string | undefined;
  runtimeAdapter(): RuntimeAdapter | undefined;
  toolAvailability(tool: string): { runnable: boolean; meta: string };
  sessionEnqueueInFlight: boolean;
  sessionEnqueueSequence: number;
  sessionLaunchActionInFlightIds: Set<string>;
  // Injected only by tests (session-compose-controller-methods.test.ts); production
  // relies on the `= api.*` defaults in session-actions.ts / falls back below.
  enqueueSessionLaunch?: typeof api.enqueueSessionLaunch;
  cancelSessionLaunchRequest?: typeof api.cancelSessionLaunch;
  retrySessionLaunchRequest?: typeof api.retrySessionLaunch;
  readSessionRuntimeMode?: typeof readLastSuccessfulSessionRuntimeMode;
};

function newSessionState(controller: FleetSessionController) {
  return {
    view: "sessions",
    detailMode: "compose",
    selectedSessionIds: [],
    sessionSelectionAnchorId: "",
    paletteOpen: false,
    menu: null,
    cContextId: "",
    cLiveSources: [],
    cSourceCanvas: null,
    cRuntimeMode: controller.readSessionRuntimeMode?.() ?? readLastSuccessfulSessionRuntimeMode(),
    canvasComposeError: "",
    sessionStartError: "",
    sessionStartSubmitting: controller.sessionEnqueueInFlight,
    sessionLaunchAutoFocus: null,
  } satisfies Partial<State>;
}

export function newSession(controller: FleetSessionController) {
  controller.setState(newSessionState(controller));
}

export function preferredComposerHostForProject(
  project: Project,
  machines: Machine[],
  currentHost: string,
  tool: string,
) {
  const deployedMachineIds = new Set(project.deps.map((deployment) => deployment.machineId));
  const deployedMachines = machines.filter((machine) => deployedMachineIds.has(machine.id));
  const currentMachine = deployedMachines.find(
    (machine) => machine.id === currentHost || machine.name === currentHost,
  );
  if (currentMachine) return currentMachine;
  return (
    deployedMachines.find(
      (machine) =>
        (machine.status === "live" || machine.status === "flaky") &&
        !machine.readOnly &&
        machine.tools.includes(tool) &&
        machine.allowedTools.includes(tool),
    ) ?? deployedMachines[0]
  );
}

/** Open an editable composer for one canonical current project without launching it. */
export function newSessionForProject(controller: FleetSessionController, projectId: string) {
  const project = controller.currentProjects().find((candidate) => candidate.id === projectId);
  if (!project) return false;
  const host = preferredComposerHostForProject(
    project,
    controller.currentMachines(),
    controller.state.cHost,
    controller.state.cTool,
  );
  if (!host) return false;
  controller.setState({
    ...newSessionState(controller),
    cProject: project.id,
    cHost: host.id,
    cContextId: "",
  });
  return true;
}

export function deriveName(prompt: string) {
  return deriveSessionTitle(prompt);
}

export function runtimeAdapter(controller: FleetSessionController): RuntimeAdapter | undefined {
  return runtimeAdapterForTool(controller.state.cTool);
}

export function selectedProjectForCompose(controller: FleetSessionController) {
  return selectedProjectForComposeHelper(
    projectsAvailableOnMachine(
      controller.currentProjects(),
      controller.currentMachines(),
      controller.state.cHost,
    ),
    controller.state.cProject,
  );
}

export function selectedContextId(controller: FleetSessionController, hostId?: string) {
  return selectedContextIdForCompose({
    contexts: controller.store.snapshot.contexts,
    selectedContextId: controller.state.cContextId,
    selectedProjectName: controller.state.cProject,
    selectedProject: controller.selectedProjectForCompose(),
    hostId,
  });
}

export function machineCandidatesForTool(controller: FleetSessionController, tool: string) {
  return machineCandidatesForToolHelper(controller.currentMachines(), controller.state.cHost, tool);
}

export function canSetupProjectOn(machine: Machine) {
  return canSetupProjectOnMachine(machine);
}

export function toolAvailability(controller: FleetSessionController, tool: string) {
  return toolAvailabilityForMachines({
    tool,
    machines: controller.currentMachines(),
    selectedHost: controller.state.cHost,
    loaded: controller.store.loaded,
  });
}

export function selectedHostId(controller: FleetSessionController) {
  return selectedHostIdForCompose({
    hosts: controller.store.snapshot.hosts,
    machines: controller.currentMachines(),
    selectedHost: controller.state.cHost,
    tool: controller.state.cTool,
  });
}

export function selectedSessionHostId(controller: FleetSessionController) {
  return selectedSessionHostIdHelper(controller.store.snapshot.hosts, controller.state.cHost);
}

function captureComposerSubmission(
  controller: FleetSessionController,
  {
    prompt,
    preserveDraft,
    requestState = controller.state,
  }: { prompt: string; preserveDraft: boolean; requestState?: State },
) {
  const hostId = controller.selectedHostId();
  const project = controller.selectedProjectForCompose();
  const runtimeAdapter = controller.runtimeAdapter();
  if (!hostId || !project || !runtimeAdapter) return undefined;
  const contextId = controller.selectedContextId(hostId);
  const machine = controller
    .currentMachines()
    .find((candidate: Machine) => candidate.id === hostId || candidate.name === hostId);
  const request = startSessionRequestFromCompose({
    state: requestState,
    hostId,
    contextId,
    projectId: project.id,
    runtimeAdapter,
    prompt,
  });
  return captureSessionLaunchSubmission({
    state: controller.state,
    idempotencyKey: crypto.randomUUID(),
    submissionSequence: (controller.sessionEnqueueSequence ?? 0) + 1,
    request,
    hostId,
    hostLabel: machine?.name ?? hostId,
    projectId: project.id,
    projectLabel: project.name,
    contextId,
    prompt,
    preserveDraft,
  });
}

export async function startSession(
  controller: FleetSessionController,
  options?: { throwOnFailure?: boolean },
) {
  if (controller.sessionEnqueueInFlight) return;
  const prompt = controller.state.cPrompt.trim();
  if (!prompt && !controller.state.cInitialInput?.attachments?.length) return;
  const submission = captureComposerSubmission(controller, { prompt, preserveDraft: false });
  if (!submission) {
    if (!controller.runtimeAdapter()) {
      await platform.alert(`${controller.state.cTool} is not wired to a runtime adapter yet.`);
    }
    return;
  }
  controller.sessionEnqueueSequence = submission.submissionSequence;
  controller.sessionEnqueueInFlight = true;
  try {
    return await startSessionAction({
      throwOnFailure: options?.throwOnFailure,
      state: controller.state,
      storeLoaded: controller.store.loaded,
      availability: controller.toolAvailability(controller.state.cTool),
      submission,
      setState: (update) => controller.setState(update as Pick<State, keyof State>),
      applyLaunch: (operation) =>
        controller.store.applyDelta({ kind: "session_launch", operation }),
      reloadStore: () => controller.store.load(),
      alertUser: (message) => platform.alert(message),
      enqueueLaunch: controller.enqueueSessionLaunch,
    });
  } finally {
    controller.sessionEnqueueInFlight = false;
  }
}

export async function startWtProvisioningSession(controller: FleetSessionController) {
  if (controller.sessionEnqueueInFlight) return;
  const submission = captureComposerSubmission(controller, {
    prompt: WT_PROJECT_PROVISIONING_PROMPT,
    preserveDraft: true,
    requestState: {
      ...controller.state,
      cPrompt: WT_PROJECT_PROVISIONING_PROMPT,
      cInitialInput: undefined,
      cInitialDraftId: undefined,
      cWorktree: false,
      cLiveSources: [],
      cSourceCanvas: null,
      cLibraryOverlay: null,
    },
  });
  if (!submission) return;
  controller.sessionEnqueueSequence = submission.submissionSequence;
  controller.sessionEnqueueInFlight = true;
  try {
    return await startWtProvisioningSessionAction({
      state: controller.state,
      storeLoaded: controller.store.loaded,
      availability: controller.toolAvailability(controller.state.cTool),
      submission,
      setState: (update) => controller.setState(update as Pick<State, keyof State>),
      applyLaunch: (operation) =>
        controller.store.applyDelta({ kind: "session_launch", operation }),
      reloadStore: () => controller.store.load(),
      alertUser: (message) => platform.alert(message),
      enqueueLaunch: controller.enqueueSessionLaunch,
    });
  } finally {
    controller.sessionEnqueueInFlight = false;
  }
}

function setLaunchActionPending(
  controller: FleetSessionController,
  operationId: string,
  pending: boolean,
  error?: string,
) {
  controller.setState((state: State) => ({
    sessionLaunchActionPendingIds: pending
      ? state.sessionLaunchActionPendingIds.includes(operationId)
        ? state.sessionLaunchActionPendingIds
        : [...state.sessionLaunchActionPendingIds, operationId]
      : state.sessionLaunchActionPendingIds.filter((id) => id !== operationId),
    sessionLaunchActionErrors: {
      ...state.sessionLaunchActionErrors,
      [operationId]: error ?? "",
    },
  }));
}

export async function cancelSessionLaunch(controller: FleetSessionController, operationId: string) {
  if (controller.sessionLaunchActionInFlightIds.has(operationId)) return;
  controller.sessionLaunchActionInFlightIds.add(operationId);
  setLaunchActionPending(controller, operationId, true);
  try {
    const cancelLaunch = controller.cancelSessionLaunchRequest ?? api.cancelSessionLaunch;
    const { operation } = await cancelLaunch(operationId);
    controller.store.applyDelta({ kind: "session_launch", operation });
  } catch (error) {
    setLaunchActionPending(
      controller,
      operationId,
      false,
      `cancel failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  } finally {
    controller.sessionLaunchActionInFlightIds.delete(operationId);
  }
  setLaunchActionPending(controller, operationId, false);
}

export async function retrySessionLaunch(controller: FleetSessionController, operationId: string) {
  if (controller.sessionLaunchActionInFlightIds.has(operationId)) return;
  controller.sessionLaunchActionInFlightIds.add(operationId);
  setLaunchActionPending(controller, operationId, true);
  try {
    const retryLaunch = controller.retrySessionLaunchRequest ?? api.retrySessionLaunch;
    const { operation } = await retryLaunch(operationId);
    controller.store.applyDelta({ kind: "session_launch", operation });
  } catch (error) {
    setLaunchActionPending(
      controller,
      operationId,
      false,
      `retry failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  } finally {
    controller.sessionLaunchActionInFlightIds.delete(operationId);
  }
  setLaunchActionPending(controller, operationId, false);
}
