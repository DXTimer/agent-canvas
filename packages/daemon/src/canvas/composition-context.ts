import type {
  CanvasLinkRecord,
  CanvasNodeRecord,
  ComposeCanvasContextRequest,
  ComposeCanvasContextResponse,
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { inferCanvasCompositionTargets } from "./composition-targets";
import { serializeCanvasComposition } from "./serialization";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type CanvasCompositionContextOptions = {
  canvasId: string;
  request: ComposeCanvasContextRequest;
  nodes: CanvasNodeRecord[];
  links: CanvasLinkRecord[];
  sessions: SessionRecord[];
  contexts: FilesystemContextRecord[];
  projectSet: ProjectSet;
  hosts: HostRecord[];
};

export function composeCanvasContextFromGraph({
  canvasId,
  request,
  nodes,
  links,
  sessions,
  contexts,
  projectSet,
  hosts,
}: CanvasCompositionContextOptions): ComposeCanvasContextResponse {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const source = nodeById.get(request.sourceNodeId);
  if (!source) throw httpError(404, `Unknown canvas node: ${request.sourceNodeId}`);

  const warnings: string[] = [];
  const visited = new Set<string>();
  const ordered: CanvasNodeRecord[] = [];

  const visit = (nodeId: string, recursive: boolean) => {
    const node = nodeById.get(nodeId);
    if (!node) {
      warnings.push(`Missing linked node: ${nodeId}`);
      return;
    }
    if (visited.has(nodeId)) return;
    visited.add(nodeId);

    if (recursive) {
      for (const link of links.filter((candidate) => candidate.to === nodeId)) {
        visit(link.from, link.port === "blue");
      }
    }
    ordered.push(node);
  };

  for (const link of links.filter((candidate) => candidate.to === source.id)) {
    visit(link.from, link.port === "blue");
  }
  visit(source.id, false);

  const inference = inferCanvasCompositionTargets({
    nodes: ordered,
    warnings,
    sessions,
    contexts,
    projectSet,
    hosts,
  });
  return {
    canvasId,
    sourceNodeId: source.id,
    composedNodeIds: ordered.map((node) => node.id),
    prompt: serializeCanvasComposition(ordered, source.id),
    ...inference,
    warnings,
  };
}
