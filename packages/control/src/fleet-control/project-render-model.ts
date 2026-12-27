/* eslint-disable @typescript-eslint/no-explicit-any */
import { machineStatusById, projectMachineStatus } from "./project-machine-status";
import { buildProjectOverviewModel } from "./project-overview-model";
import { projectOverviewState } from "./project-overview-state";

export function buildProjectRenderModel({
  controller,
  state,
  projects,
  sessions,
  machines,
  colors,
}: {
  controller: any;
  state: any;
  projects: any[];
  sessions: any[];
  machines: any[];
  colors: any;
}) {
  const machinesById = machineStatusById(machines);
  const machineStatus = (id: string) => projectMachineStatus(machinesById, colors, id);
  const { projectList, project, activeSessions, dirtyCount, deployments, unset, firstUnset } =
    buildProjectOverviewModel({
      state,
      projects,
      sessions,
      machines,
      machinesById,
      colors,
      statusMeta: controller.statusMeta,
      glyphStyleFor: (meta, size) => controller.glyphStyleFor(meta, size),
      canSetupProjectOn: (machine) => controller.canSetupProjectOn(machine),
      selectProject: (projectId) =>
        controller.setState({ selectedProject: projectId, projectSetupError: "" }),
      selectSession: (sessionId) => controller.selectSession(sessionId),
      startSessionForDeployment: (projectName, contextId, machineId) =>
        controller.setState({
          view: "sessions",
          detailMode: "compose",
          cProject: projectName,
          cContextId: contextId,
          cHost: machineId,
          cSourceCanvas: null,
        }),
      setupProjectOnMachine: (projectId, machineId) => controller.setupOn(projectId, machineId),
    });

  const overview = projectOverviewState({
    project,
    activeSessionCount: activeSessions.length,
    dirtyCount,
    deployments,
    unset,
    firstUnset,
    setupError: state.projectSetupError,
    setupBusy: state.projectSetupBusy,
    projectTab: state.projectTab,
    overviewTabStyle: controller.tabStyle(state.projectTab !== "secrets"),
    secretsTabStyle: controller.tabStyle(state.projectTab === "secrets"),
    discoveredSecretCount:
      controller.store.snapshot.secrets?.keys.filter(
        (key: { projectId: string }) => key.projectId === project.id,
      ).length ?? 0,
    setupProject: (projectId, machineId) => controller.setupOn(projectId, machineId),
    goOverview: () => controller.setState({ projectTab: "overview" }),
    goSecrets: () => controller.setState({ projectTab: "secrets" }),
  });

  return {
    projectList,
    ov: overview,
    sec: { projectId: project.id },
    machineStatus,
  };
}
