import { expect, test } from "bun:test";
import type {
  CanvasEdgePresentationRecord,
  CanvasPresentationRecord,
  CanvasRelationRecord,
} from "@agent-canvas/shared";

import {
  tldrawCanvasArrowEndpointMutations,
  tldrawCanvasArrowReconcileAction,
} from "./tldraw-canvas-connector-lifecycle";

const timestamp = "2026-07-28T00:00:00.000Z";

function presentation(id: string, objectId: string): CanvasPresentationRecord {
  return {
    id,
    canvasId: "canvas-1",
    objectId,
    kind: "card",
    shapeType: "agent-canvas-card",
    x: 0,
    y: 0,
    width: 252,
    height: 166,
    rotation: 0,
    parentPresentationId: undefined,
    stackingIndex: "a1",
    title: undefined,
    color: undefined,
    metadata: {},
    status: "visible",
    createdBy: "user",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const edge: CanvasEdgePresentationRecord = {
  id: "edge-1",
  canvasId: "canvas-1",
  relationId: "relation-1",
  sourcePresentationId: "source-old",
  targetPresentationId: "target-old",
  port: "blue",
  style: "solid",
  routing: "arc",
  arrowProps: {},
  status: "visible",
  createdBy: "user",
  createdAt: timestamp,
  updatedAt: timestamp,
};

const relation: CanvasRelationRecord = {
  id: "relation-1",
  sourceObjectId: "source-object",
  targetObjectId: "old-target-object",
  kind: "depends_on",
  status: "confirmed",
  origin: "user",
  rationale: undefined,
  metadata: {},
  createdBy: "user",
  createdAt: timestamp,
  updatedAt: timestamp,
};

test("rerouting updates semantic and visual endpoints in one mutation batch", () => {
  expect(
    tldrawCanvasArrowEndpointMutations({
      edge,
      relation,
      sourcePresentation: presentation("source-new", "source-object"),
      targetPresentation: presentation("target-new", "new-target-object"),
      port: "green",
      style: "dashed",
      routing: "straight",
      arrowProps: { shapeId: "shape:arrow-1" },
    }),
  ).toEqual([
    {
      type: "updateRelation",
      id: "relation-1",
      patch: {
        sourceObjectId: "source-object",
        targetObjectId: "new-target-object",
      },
    },
    {
      type: "updateEdgePresentation",
      id: "edge-1",
      patch: {
        sourcePresentationId: "source-new",
        targetPresentationId: "target-new",
        port: "green",
        style: "dashed",
        routing: "straight",
        arrowProps: { shapeId: "shape:arrow-1" },
      },
    },
  ]);
});

test("moving between presentations of the same objects only updates the visual edge", () => {
  expect(
    tldrawCanvasArrowEndpointMutations({
      edge,
      relation: { ...relation, targetObjectId: "target-object" },
      sourcePresentation: presentation("source-new", "source-object"),
      targetPresentation: presentation("target-new", "target-object"),
      port: "blue",
      style: "solid",
      routing: "arc",
      arrowProps: { shapeId: "shape:arrow-1" },
    }),
  ).toEqual([
    {
      type: "updateEdgePresentation",
      id: "edge-1",
      patch: {
        sourcePresentationId: "source-new",
        targetPresentationId: "target-new",
        port: "blue",
        style: "solid",
        routing: "arc",
        arrowProps: { shapeId: "shape:arrow-1" },
      },
    },
  ]);
});

test("canonical reconciliation never resurrects an arrow with a pending deletion", () => {
  expect(
    tldrawCanvasArrowReconcileAction({
      deleting: true,
      exists: false,
      transient: false,
    }),
  ).toBe("delete");
  expect(
    tldrawCanvasArrowReconcileAction({
      deleting: true,
      exists: true,
      transient: true,
    }),
  ).toBe("delete");
  expect(
    tldrawCanvasArrowReconcileAction({
      deleting: false,
      exists: true,
      transient: true,
    }),
  ).toBe("preserve");
  expect(
    tldrawCanvasArrowReconcileAction({
      deleting: false,
      exists: false,
      transient: false,
    }),
  ).toBe("sync");
});
