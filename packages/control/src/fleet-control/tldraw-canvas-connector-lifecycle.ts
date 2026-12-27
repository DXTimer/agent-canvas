import type {
  CanvasDocumentMutation,
  CanvasEdgePresentationRecord,
  CanvasPresentationRecord,
  CanvasRelationRecord,
} from "@agent-canvas/shared";

type ArrowEndpointMutationOptions = {
  edge: CanvasEdgePresentationRecord;
  relation: CanvasRelationRecord;
  sourcePresentation: CanvasPresentationRecord;
  targetPresentation: CanvasPresentationRecord;
  port: CanvasEdgePresentationRecord["port"];
  style: CanvasEdgePresentationRecord["style"];
  routing: CanvasEdgePresentationRecord["routing"];
  arrowProps: Record<string, unknown>;
};

export function tldrawCanvasArrowReconcileAction({
  deleting,
  exists,
  transient,
}: {
  deleting: boolean;
  exists: boolean;
  transient: boolean;
}): "delete" | "preserve" | "sync" {
  if (deleting) return "delete";
  if (exists && transient) return "preserve";
  return "sync";
}

/**
 * A native tldraw reroute changes both the visual edge endpoints and the
 * canonical semantic relation. Persist them atomically so reconciliation never
 * restores the arrow to its previous target.
 */
export function tldrawCanvasArrowEndpointMutations({
  edge,
  relation,
  sourcePresentation,
  targetPresentation,
  port,
  style,
  routing,
  arrowProps,
}: ArrowEndpointMutationOptions): CanvasDocumentMutation[] {
  const mutations: CanvasDocumentMutation[] = [];
  if (
    relation.sourceObjectId !== sourcePresentation.objectId ||
    relation.targetObjectId !== targetPresentation.objectId
  ) {
    mutations.push({
      type: "updateRelation",
      id: relation.id,
      patch: {
        sourceObjectId: sourcePresentation.objectId!,
        targetObjectId: targetPresentation.objectId!,
      },
    });
  }
  mutations.push({
    type: "updateEdgePresentation",
    id: edge.id,
    patch: {
      sourcePresentationId: sourcePresentation.id,
      targetPresentationId: targetPresentation.id,
      port,
      style,
      routing,
      arrowProps,
    },
  });
  return mutations;
}
