import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderCanvasWorkspaceView } from "./CanvasWorkspaceView";

function canvasElement(canvasId: string, detailOpen = false) {
  const workspace = renderCanvasWorkspaceView({
    v: {
      canvas: {
        advanced: false,
        canvasId,
        canvasRevision: 1,
        detailOpen,
        frameRecords: [],
        nodes: [],
        storeLoaded: true,
      },
      tldrawLinks: [],
    },
    renderDetail: () => null,
  });
  const children = workspace.props.children as ReactElement[];
  return children[0] as ReactElement<{ controlsHidden?: boolean }>;
}

function workspaceElement(detailOpen = false) {
  return renderCanvasWorkspaceView({
    v: {
      canvas: {
        advanced: false,
        canvasId: "canvas-a",
        canvasRevision: 1,
        detailOpen,
        frameRecords: [],
        nodes: [],
        storeLoaded: true,
      },
      tldrawLinks: [],
    },
    renderDetail: () => null,
  });
}

test("remounts the canvas import and drawing surface when the active canvas changes", () => {
  expect(canvasElement("canvas-a").key).toBe("canvas-a");
  expect(canvasElement("canvas-b").key).toBe("canvas-b");
});

test("hides canvas import controls while the node inspector is open", () => {
  expect(canvasElement("canvas-a", false).props.controlsHidden).toBe(false);
  expect(canvasElement("canvas-a", true).props.controlsHidden).toBe(true);
});

test("exposes the docked detail layout state so canvas controls reserve its width", () => {
  expect(workspaceElement(false).props["data-detail-open"]).toBe("false");
  expect(workspaceElement(true).props["data-detail-open"]).toBe("true");
});

test("passes the memoized card models straight through to the canvas engine", () => {
  // The snapshot memo in TldrawCanvasView keys on the `nodes` identity; a
  // respread here would rebuild every shape on every render.
  const nodes = [{ id: "node-a", title: "Node A", richCard: { id: "node-a" } }];
  const workspace = renderCanvasWorkspaceView({
    v: {
      canvas: {
        advanced: false,
        canvasId: "canvas-a",
        canvasRevision: 1,
        detailOpen: false,
        frameRecords: [],
        nodes,
        storeLoaded: true,
      },
      tldrawLinks: [],
    },
    renderDetail: () => null,
  });
  const children = workspace.props.children as ReactElement[];
  const surface = children[0] as ReactElement<{
    renderCanvas: (controls: {
      fileImportControls: unknown;
      onFileImportCanvasControl: () => void;
    }) => ReactElement<{ children: ReactElement<{ nodes: unknown }> }>;
  }>;
  const suspense = surface.props.renderCanvas({
    fileImportControls: null,
    onFileImportCanvasControl: () => undefined,
  });

  expect(suspense.props.children.props.nodes).toBe(nodes);
});
