import type {
  CanvasNodeRecord,
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { objectRecord, stringFromRecord } from "../system/records";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type CanvasCompositionTargetOptions = {
  nodes: CanvasNodeRecord[];
  warnings: string[];
  sessions: SessionRecord[];
  contexts: FilesystemContextRecord[];
  projectSet: ProjectSet;
  hosts: HostRecord[];
};

export function inferCanvasCompositionTargets({
  nodes,
  warnings,
  sessions,
  contexts,
  projectSet,
  hosts,
}: CanvasCompositionTargetOptions) {
  const hostIds = new Set<string>();
  const contextIds = new Set<string>();
  const projectIds = new Set<string>();

  for (const node of nodes) {
    const content = objectRecord(node.content);
    const metadata = objectRecord(node.metadata);
    addKnownId(
      hostIds,
      stringFromRecord(metadata, "hostId"),
      hosts.map((host) => host.id),
    );
    addKnownId(
      hostIds,
      stringFromRecord(content, "hostId"),
      hosts.map((host) => host.id),
    );
    addKnownId(
      contextIds,
      stringFromRecord(metadata, "contextId"),
      contexts.map((context) => context.id),
    );
    addKnownId(
      contextIds,
      stringFromRecord(content, "contextId"),
      contexts.map((context) => context.id),
    );
    addKnownId(
      projectIds,
      stringFromRecord(metadata, "projectId"),
      projectSet.projects.map((project) => project.id),
    );
    addKnownId(
      projectIds,
      stringFromRecord(content, "projectId"),
      projectSet.projects.map((project) => project.id),
    );

    const referenced = node.referencedRecordId;
    if (!referenced) continue;
    if (node.nodeType === "host")
      addKnownId(
        hostIds,
        referenced,
        hosts.map((host) => host.id),
      );
    if (node.nodeType === "context")
      addKnownId(
        contextIds,
        referenced,
        contexts.map((context) => context.id),
      );

    const session = sessions.find((candidate) => candidate.id === referenced);
    if (session) {
      hostIds.add(session.hostId);
      contextIds.add(session.contextId);
    }
    const context = contexts.find((candidate) => candidate.id === referenced);
    if (context) {
      hostIds.add(context.hostId);
      contextIds.add(context.id);
    }
  }

  for (const contextId of contextIds) {
    const deployment = projectSet.deployments.find(
      (candidate) => candidate.contextId === contextId,
    );
    if (deployment) projectIds.add(deployment.projectId);
  }

  return {
    hostId: uniqueOrWarn(hostIds, "host", warnings),
    contextId: uniqueOrWarn(contextIds, "context", warnings),
    projectId: uniqueOrWarn(projectIds, "project", warnings),
  };
}

function addKnownId(target: Set<string>, value: string, knownIds: string[]) {
  if (value && knownIds.includes(value)) target.add(value);
}

function uniqueOrWarn(values: Set<string>, label: string, warnings: string[]) {
  if (values.size === 0) return undefined;
  if (values.size === 1) return Array.from(values)[0];
  warnings.push(`Ambiguous ${label}: ${Array.from(values).join(", ")}`);
  return undefined;
}
