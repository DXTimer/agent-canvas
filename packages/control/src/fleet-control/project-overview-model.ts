import {
  isProjectActiveSession,
  sessionsForDeployment,
  sessionsForProject,
} from "../data/view-models";
import type { Machine, Project, Session, State, Status } from "./types";
import { projectMachineStatus } from "./project-machine-status";
import { projectDeploymentSetupKey } from "./add-project-actions";

type StatusMeta = Record<Status, { glyph: string; color: string }>;

type ProjectOverviewModelOptions = {
  state: State;
  projects: Project[];
  sessions: Session[];
  machines: Machine[];
  machinesById: Record<string, Machine>;
  colors: Record<string, string>;
  statusMeta: StatusMeta;
  glyphStyleFor: (meta: StatusMeta[Status], size: number) => string;
  canSetupProjectOn: (machine: Machine) => boolean;
  selectProject: (projectId: string) => void;
  selectSession: (sessionId: string) => void;
  startSessionForDeployment: (projectName: string, contextId: string, machineId: string) => void;
  setupProjectOnMachine: (projectId: string, machineId: string) => void;
};

export function buildProjectOverviewModel({
  state,
  projects,
  sessions,
  machines,
  machinesById,
  colors: C,
  statusMeta,
  glyphStyleFor,
  canSetupProjectOn,
  selectProject,
  selectSession,
  startSessionForDeployment,
  setupProjectOnMachine,
}: ProjectOverviewModelOptions) {
  const machStatus = (id: string) => projectMachineStatus(machinesById, C, id);
  const projectList = projects.map((p) => {
    const active = sessionsForProject(p, sessions).filter(isProjectActiveSession);
    const selp = p.id === state.selectedProject;
    return {
      id: p.id,
      name: p.name,
      repo: p.repo,
      selected: selp,
      titleColor: selp ? "#ECECEF" : "#cfcfd6",
      hasActive: active.length > 0,
      activeText: active.length + " active",
      dots: p.deps.slice(0, 5).map((d) => ({
        machine: d.machine,
        color: machStatus(d.machineId).dot,
        status: machinesById[d.machineId]?.status ?? "new",
      })),
      spread: p.deps.length + " machine" + (p.deps.length === 1 ? "" : "s"),
      wrap: `display:block; padding:11px 14px 12px; cursor:pointer; border-left:2px solid ${selp ? "#3fb950" : "transparent"}; background:${selp ? "#15151a" : "transparent"};`,
      onSelect: () => selectProject(p.id),
    };
  });
  const project = projects.find((p) => p.id === state.selectedProject) ||
    projects[0] || {
      id: "",
      name: "No projects",
      repo: "Add a project to begin",
      branch: "main",
      deps: [],
    };
  const depMachines = project.deps.map((d) => d.machineId);
  const activeSessions = sessionsForProject(project, sessions).filter(isProjectActiveSession);
  const dirtyCount = project.deps.filter((d) => d.dirty).length;
  const deployments = project.deps.map((d) => {
    const ms = machStatus(d.machineId);
    const sess2 = sessionsForDeployment(d, sessions);
    return {
      machine: d.machine,
      dot: ms.dot,
      glow: ms.dot + "66",
      dotAnim:
        machinesById[d.machineId] && machinesById[d.machineId].status === "live"
          ? "animation:dotLive 2s ease-in-out infinite;"
          : "",
      statusLabel: ms.label,
      machineStatus: machinesById[d.machineId]?.status ?? "new",
      statusFg: ms.fg,
      statusBg: ms.bg,
      border: sess2.length ? "#26262d" : "#1c1c20",
      path: d.path,
      branch: d.branch,
      commit: "#" + d.commit,
      synced: d.synced,
      dirtyLabel: d.dirty ? "uncommitted" : "clean",
      dirty: d.dirty,
      dirtyFg: d.dirty ? "#e8c06a" : "#7ee29a",
      dirtyBg: d.dirty ? "rgba(227,160,8,.12)" : "rgba(63,185,80,.1)",
      hasWorktrees: d.worktrees > 0,
      worktreeText: d.worktrees + " worktree" + (d.worktrees === 1 ? "" : "s"),
      hasSessions: sess2.length > 0,
      noSessions: sess2.length === 0,
      sessions: sess2.map((s2) => {
        const m = statusMeta[s2.status];
        return {
          name: s2.name,
          glyph: m.glyph,
          glyphStyle: glyphStyleFor(m, 11),
          onOpen: () => selectSession(s2.id),
        };
      }),
      onNew: () => startSessionForDeployment(project.name, d.contextId, d.machineId),
    };
  });
  const unsetMachines = machines.filter((m) => !depMachines.includes(m.id));
  const unset = unsetMachines.map((m) => {
    const setupBusy = Boolean(state.projectSetupBusy[projectDeploymentSetupKey(project.id, m.id)]);
    const setupCapable = canSetupProjectOn(m);
    return {
      machine: m.name,
      dot: machStatus(m.id).dot,
      setupBusy,
      setupLabel: setupBusy ? "Setting up…" : "set up here",
      setupDisabled: !setupCapable || setupBusy,
      setupTitle: setupBusy
        ? `Setting up ${project.name} on ${m.name}`
        : setupCapable
          ? `Set up ${project.name} on ${m.name}`
          : `${m.name} is ${m.status}; connect it before setup`,
      setupCursor: setupCapable && !setupBusy ? "pointer" : "not-allowed",
      setupOpacity: setupCapable && !setupBusy ? "1" : ".5",
      onSetup: () => {
        if (setupCapable && !setupBusy) setupProjectOnMachine(project.id, m.id);
      },
    };
  });
  const firstUnset = unsetMachines.find((m) => canSetupProjectOn(m));

  return {
    projectList,
    project,
    activeSessions,
    dirtyCount,
    deployments,
    unset,
    firstUnset,
  };
}
