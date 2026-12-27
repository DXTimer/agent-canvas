import { expect, test } from "bun:test";
import { indexSessionsById, localCanvasModelFromRecords } from "./canvas-records";
import type { Session } from "./types";

const noSessions = new Map<string, Session>();

function session(overrides: Partial<Session> & { id: string }): Session {
  return {
    hostId: "host-1",
    contextId: "context-1",
    name: "Session",
    desc: "desc",
    status: "idle",
    host: "host",
    project: "project",
    branch: "main",
    tool: "claude",
    time: "now",
    forked: false,
    lines: [],
    ...overrides,
  };
}

const statusMeta = {
  input: { glyph: "i", color: "#888" },
  review: { glyph: "r", color: "#888" },
  progress: { glyph: "p", color: "#888" },
  idle: { glyph: "o", color: "#888" },
  stopped: { glyph: "s", color: "#888" },
  done: { glyph: "✓", color: "#888" },
  down: { glyph: "d", color: "#888" },
  unknown: { glyph: "?", color: "#888" },
};

test("canonical graph projection preserves domain content and native shape identity", () => {
  const model = localCanvasModelFromRecords(
    [
      {
        id: "image-presentation",
        canvasId: "canvas-1",
        nodeType: "image",
        x: 20,
        y: 30,
        width: 280,
        height: 180,
        content: {
          type: "image",
          title: "Generated image",
          imageDataUrl: "data:image/png;base64,image",
        },
        metadata: { model: "provider/model" },
        shapeType: "agent-canvas-card",
        tldrawShapeId: "shape:image-presentation",
      },
    ],
    [],
    [],
    noSessions,
    statusMeta,
  );

  expect(model.nodes[0]).toMatchObject({
    id: "image-presentation",
    title: "Generated image",
    imageDataUrl: "data:image/png;base64,image",
    shapeType: "agent-canvas-card",
    tldrawShapeId: "shape:image-presentation",
  });
  expect(model.nodePos["image-presentation"]).toEqual({ x: 20, y: 30 });
  expect(model.nodeSize["image-presentation"]).toBe(280);
});

test("canonical graph projection renders a managed image resource as image content", () => {
  const model = localCanvasModelFromRecords(
    [
      {
        id: "managed-image-presentation",
        canvasId: "canvas-1",
        nodeType: "source",
        referencedRecordId: "source-item",
        x: 20,
        y: 30,
        width: 300,
        height: 180,
        content: {
          type: "data",
          title: "Uploaded photo",
        },
        metadata: {
          sourceItemId: "source-item",
          sourceKind: "image",
          mediaType: "image/png",
          primaryResourceId: "resource/image 1",
        },
      },
    ],
    [],
    [],
    noSessions,
    statusMeta,
  );

  expect(model.nodes[0]).toMatchObject({
    type: "image",
    imageDataUrl: "/api/source-revision-resources/resource%2Fimage%201/content",
    imageMediaType: "image/png",
  });
});

test("canonical graph projection preserves content family and derived preview addresses", () => {
  const model = localCanvasModelFromRecords(
    [
      {
        id: "pdf-presentation",
        canvasId: "canvas-1",
        nodeType: "source",
        referencedRecordId: "source-item",
        x: 20,
        y: 30,
        width: 360,
        height: 480,
        content: { type: "data", title: "Quarterly report" },
        metadata: {
          canvasPresentationFamily: "pdf",
          canvasPrimaryResourceId: "pdf/original",
          canvasPrimaryResourceKind: "revision",
          canvasPrimaryMediaType: "application/pdf",
          canvasPreviewResourceId: "page/preview",
          canvasPreviewResourceKind: "derived",
          canvasPreviewMediaType: "image/png",
          canvasImagePreviewVariants: [
            {
              resourceId: "thumbnail/640",
              resourceKind: "derived",
              mediaType: "image/png",
              maximumDimension: 640,
            },
            {
              resourceId: "thumbnail/1280",
              resourceKind: "derived",
              mediaType: "image/png",
              maximumDimension: 1280,
            },
          ],
        },
      },
    ],
    [],
    [],
    noSessions,
    statusMeta,
  );

  expect(model.nodes[0]).toMatchObject({
    presentationFamily: "pdf",
    primaryDataUrl: "/api/source-revision-resources/pdf%2Foriginal/content",
    primaryMediaType: "application/pdf",
    previewDataUrl: "/api/source-derived-resources/page%2Fpreview/content",
    previewMediaType: "image/png",
    imagePreviewVariants: [
      {
        dataUrl: "/api/source-derived-resources/thumbnail%2F640/content",
        mediaType: "image/png",
        maximumDimension: 640,
      },
      {
        dataUrl: "/api/source-derived-resources/thumbnail%2F1280/content",
        mediaType: "image/png",
        maximumDimension: 1280,
      },
    ],
  });
});

test("canonical graph projection preserves edge and frame presentation metadata", () => {
  const model = localCanvasModelFromRecords(
    [],
    [
      {
        id: "edge-1",
        canvasId: "canvas-1",
        from: "one",
        to: "two",
        port: "green",
        kind: "uses",
        style: "dashed",
        routing: "elbow",
        tldrawShapeId: "shape:edge-1",
      },
    ],
    [
      {
        id: "frame-1",
        canvasId: "canvas-1",
        objectId: "workspace-1",
        x: 1,
        y: 2,
        width: 420,
        height: 300,
        title: "Workspace",
        color: "blue",
        tldrawShapeId: "shape:frame-1",
      },
    ],
    noSessions,
    statusMeta,
  );

  expect(model.links[0]).toMatchObject({
    id: "edge-1",
    style: "dashed",
    routing: "elbow",
    tldrawShapeId: "shape:edge-1",
  });
  expect(model.frames[0]).toMatchObject({
    id: "frame-1",
    objectId: "workspace-1",
    tldrawShapeId: "shape:frame-1",
  });
});

test("session cards project glyph, title and subtitle from the indexed session", () => {
  const model = localCanvasModelFromRecords(
    [
      {
        id: "session-presentation",
        canvasId: "canvas-1",
        nodeType: "session",
        referencedRecordId: "session-1",
        x: 0,
        y: 0,
        width: 252,
        height: 132,
        content: { title: "stale persisted title" },
      },
    ],
    [],
    [],
    indexSessionsById([
      session({
        id: "session-1",
        name: "Fix login",
        desc: "auth",
        host: "mini",
        status: "progress",
      }),
    ]),
    statusMeta,
  );

  expect(model.nodes[0]).toMatchObject({
    kind: "session",
    glyph: "p",
    title: "Fix login",
    sub: "auth · mini",
    animGlyph: true,
  });
});
