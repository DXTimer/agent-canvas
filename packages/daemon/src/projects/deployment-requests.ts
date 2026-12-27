import type { AddProjectRequest } from "@agent-canvas/shared";

type GitBackedProject = {
  name: string;
  repoUrl: string;
};

export function remoteDeploymentSetupRequest(
  project: GitBackedProject,
  hostId: string,
  path?: string,
): AddProjectRequest {
  return {
    name: project.name,
    source: { kind: "git", repoUrl: project.repoUrl },
    deployments: [{ hostId, ...(path ? { path } : {}) }],
  };
}
