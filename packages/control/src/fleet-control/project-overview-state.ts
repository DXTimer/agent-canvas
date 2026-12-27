import type { Machine, Project } from "./types";
import { projectDeploymentSetupKey } from "./add-project-actions";

type ProjectOverviewStateOptions = {
  project: Project;
  activeSessionCount: number;
  dirtyCount: number;
  deployments: unknown[];
  unset: unknown[];
  firstUnset?: Machine;
  setupError: string;
  setupBusy: Record<string, boolean>;
  projectTab: "overview" | "secrets";
  overviewTabStyle: string;
  secretsTabStyle: string;
  discoveredSecretCount: number;
  setupProject: (projectId: string, machineId: string) => void;
  goOverview: () => void;
  goSecrets: () => void;
};

export function projectOverviewState({
  project,
  activeSessionCount,
  dirtyCount,
  deployments,
  unset,
  firstUnset,
  setupError,
  setupBusy,
  projectTab,
  overviewTabStyle,
  secretsTabStyle,
  discoveredSecretCount,
  setupProject,
  goOverview,
  goSecrets,
}: ProjectOverviewStateOptions) {
  const firstSetupBusy = firstUnset
    ? Boolean(setupBusy[projectDeploymentSetupKey(project.id, firstUnset.id)])
    : false;
  return {
    name: project.name,
    repo: project.repo,
    branch: project.branch,
    statMachines: project.deps.length,
    statActive: activeSessionCount,
    activeColor: activeSessionCount ? "#7fb8ff" : "#54545d",
    statWorktrees: project.deps.reduce((total, deployment) => total + deployment.worktrees, 0),
    statSync: dirtyCount,
    syncLabel: "UNCOMMITTED",
    syncColor: dirtyCount ? "#e8c06a" : "#7ee29a",
    deployments,
    hasUnset: unset.length > 0,
    unset,
    setupBusy: firstSetupBusy,
    setupLabel: firstSetupBusy ? "Setting up…" : "Set up on machine",
    setupDisabled: !firstUnset || firstSetupBusy,
    setupCursor: firstUnset && !firstSetupBusy ? "pointer" : "not-allowed",
    setupOpacity: firstUnset && !firstSetupBusy ? "1" : ".5",
    setupTitle: firstSetupBusy
      ? `Setting up ${project.name} on ${firstUnset?.name}`
      : firstUnset
        ? `Set up ${project.name} on ${firstUnset.name}`
        : "No live machines are available for setup",
    setupError,
    onSetup: () => {
      if (firstUnset && !firstSetupBusy) setupProject(project.id, firstUnset.id);
    },
    tabOverview: projectTab !== "secrets",
    tabSecrets: projectTab === "secrets",
    ovTabStyle: overviewTabStyle,
    secTabStyle: secretsTabStyle,
    goOverview,
    goSecrets,
    secCount: discoveredSecretCount,
  };
}
