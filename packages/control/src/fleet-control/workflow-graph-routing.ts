import { Arc2d, Edge2d, Vec } from "tldraw";
import type { WorkflowGraphEdge, WorkflowGraphNode } from "./WorkflowGraphEditor";
import { WORKFLOW_NODE_HEIGHT, WORKFLOW_NODE_WIDTH } from "./WorkflowGraphNodeShape";

// These are page-space geometry distances, not CSS styling values.
const LANE_SPACING = 48;
const CLEARANCE = 20;

function center(node: WorkflowGraphNode) {
  return new Vec(
    node.position.x + WORKFLOW_NODE_WIDTH / 2,
    node.position.y + WORKFLOW_NODE_HEIGHT / 2,
  );
}

/** Use the same circular arc as tldraw, so clearance checks match the rendered connector. */
function routeGeometry(start: Vec, end: Vec, bend: number) {
  const distance = Vec.Dist(start, end);
  if (!bend || !distance) return new Edge2d({ start, end });
  const offset = distance ** 2 / (8 * bend) - bend / 2;
  return new Arc2d({
    start,
    end,
    center: Vec.Med(start, end).add(Vec.Sub(end, start).uni().per().mul(offset)),
    sweepFlag: bend < 0 ? 1 : 0,
    largeArcFlag: Math.abs(bend) > distance / 2 ? 1 : 0,
  });
}

function obstaclesFor(nodes: readonly WorkflowGraphNode[], sourceId: string, targetId: string) {
  return nodes
    .filter((node) => node.id !== sourceId && node.id !== targetId)
    .map((node) => {
      const left = node.position.x - CLEARANCE;
      const top = node.position.y - CLEARANCE;
      const right = left + WORKFLOW_NODE_WIDTH + CLEARANCE * 2;
      const bottom = top + WORKFLOW_NODE_HEIGHT + CLEARANCE * 2;
      return [
        new Vec(left, top),
        new Vec(right, top),
        new Vec(right, bottom),
        new Vec(left, bottom),
      ];
    });
}

/** Keep every binding independently selectable, with stable lanes for parallel and reverse edges. */
export function workflowGraphEdgeBends(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
) {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const occupied = new Map<string, Set<number>>();
  const bends = new Map<string, number>();
  for (const edge of [...edges].sort((a, b) => a.id.localeCompare(b.id))) {
    const source = nodesById.get(edge.sourceId);
    const target = nodesById.get(edge.targetId);
    if (!source || !target) continue;
    const forward = edge.sourceId < edge.targetId;
    const pair = JSON.stringify([edge.sourceId, edge.targetId].sort());
    const lanes = occupied.get(pair) ?? new Set<number>();
    occupied.set(pair, lanes);
    const start = center(source);
    const end = center(target);
    const obstacles = obstaclesFor(nodes, source.id, target.id);
    // Bound work even for invalid/overlapping authored layouts. Nodes can still be dragged apart.
    let bend = 0;
    for (let attempt = 0; attempt < 80; attempt++) {
      const lane = attempt === 0 ? 0 : Math.ceil(attempt / 2) * (attempt % 2 ? -1 : 1);
      if (lanes.has(lane)) continue;
      bend = lane * LANE_SPACING * (forward ? 1 : -1);
      const geometry = routeGeometry(start, end, bend);
      const blocked = obstacles.some((corners) =>
        corners.some((corner, index) =>
          geometry.hitTestLineSegment(corner, corners[(index + 1) % corners.length]),
        ),
      );
      if (!blocked || attempt === 79) {
        lanes.add(lane);
        break;
      }
    }
    bends.set(edge.id, bend);
  }
  return bends;
}
