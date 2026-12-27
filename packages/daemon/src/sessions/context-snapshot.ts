import type {
  FilesystemContextRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionContextSnapshot,
} from "@agent-canvas/shared";

export function buildSessionContextSnapshot(
  context: FilesystemContextRecord,
  projects: ProjectRecord[] = [],
  deployments: ProjectDeploymentRecord[] = [],
): SessionContextSnapshot {
  const deployment = deployments.find(
    (candidate) => candidate.contextId === context.id && candidate.hostId === context.hostId,
  );
  const project = deployment
    ? projects.find((candidate) => candidate.id === deployment.projectId)
    : undefined;

  return {
    contextId: context.id,
    label: context.label,
    path: context.path,
    type: context.type,
    projectId: project?.id,
    projectName: project?.name,
    repoRoot: context.repo?.root,
    repoRemote: context.repo?.remote,
    branch: deployment?.branch ?? context.repo?.branch,
    workspaceCopies: [
      {
        contextId: context.id,
        hostId: context.hostId,
        path: context.path,
        type: context.type,
        managedBy: context.managedBy,
        ownerSessionId: context.ownerSessionId,
        createdFromContextId: context.createdFromContextId,
        createdAt: context.createdAt,
      },
    ],
  };
}
