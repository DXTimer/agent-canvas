import { describe, expect, test } from "bun:test";

import {
  buildCanonicalTldrawCanvasSnapshot,
  buildTldrawCanvasSnapshot,
  tldrawNodesInsideFrame,
  type TldrawCanvasNodeInput,
} from "./tldraw-canvas-model";

const node = (id: string): TldrawCanvasNodeInput => ({
  id,
  x: "120px",
  y: "80px",
  w: "252px",
  title: `Node ${id}`,
  sub: `Description ${id}`,
  glyph: "◆",
  kindLabel: "Session",
  accent: "#9bc0f0",
  accentSoft: "rgba(68,147,248,.12)",
  tool: "codex",
  toolDot: "#7aa7e0",
  runLabel: "",
  runFg: "#7a7a83",
  runBg: "#17171b",
  showRunState: false,
  isImage: false,
  imageDataUrl: "",
  presentationFamily: undefined,
  isVisualFirst: false,
});

describe("tldraw canvas snapshot", () => {
  test("projects only genuine links whose endpoints exist", () => {
    const snapshot = buildTldrawCanvasSnapshot(
      [node("a"), node("b"), node("c")],
      [
        { id: "real", from: "a", to: "b", port: "blue", kind: "spawned" },
        { id: "dangling", from: "b", to: "missing", port: "green", kind: "uses" },
      ],
    );

    expect(snapshot.links).toEqual([
      {
        id: "real",
        from: "a",
        to: "b",
        port: "blue",
        kind: "spawned",
        style: "solid",
        routing: "arc",
        label: "spawned",
      },
    ]);
    expect(snapshot.nodes.map(({ id, inCount, outCount }) => ({ id, inCount, outCount }))).toEqual([
      { id: "a", inCount: 0, outCount: 1 },
      { id: "b", inCount: 1, outCount: 0 },
      { id: "c", inCount: 0, outCount: 0 },
    ]);
  });

  test("does not infer relationships between unrelated cards", () => {
    const snapshot = buildTldrawCanvasSnapshot([node("a"), node("b")], []);

    expect(snapshot.links).toEqual([]);
    expect(snapshot.nodes.every((item) => item.inCount === 0 && item.outCount === 0)).toBe(true);
  });

  test("preserves connection color semantics and de-duplicates records", () => {
    const snapshot = buildTldrawCanvasSnapshot(
      [node("a"), node("a"), node("b")],
      [
        { from: "a", to: "b", port: "green", kind: "produced" },
        { from: "a", to: "b", port: "green", kind: "produced" },
      ],
    );

    expect(snapshot.nodes).toHaveLength(2);
    expect(snapshot.links).toHaveLength(1);
    expect(snapshot.links[0]?.label).toBe("produced");
    expect(snapshot.nodes[0]).toMatchObject({
      hasGreenOutput: true,
      hasBlueOutput: false,
      outCount: 1,
    });
    expect(snapshot.nodes[1]).toMatchObject({
      inputColor: "#3fb950",
      inCount: 1,
    });
  });

  test("preserves stable native tldraw identities and primitive shape types", () => {
    const nativeNote = {
      ...node("note-a"),
      shapeType: "note",
      tldrawShapeId: "shape:native-note",
    };
    const snapshot = buildTldrawCanvasSnapshot(
      [nativeNote, node("b")],
      [
        {
          id: "edge-a",
          from: "note-a",
          to: "b",
          port: "blue",
          tldrawShapeId: "shape:native-arrow",
        },
      ],
      [
        {
          id: "frame-a",
          x: 0,
          y: 0,
          w: 400,
          h: 300,
          title: "Native frame",
          color: "blue",
          tldrawShapeId: "shape:native-frame",
        },
      ],
    );

    expect(snapshot.nodes[0]).toMatchObject({
      shapeType: "note",
      tldrawShapeId: "shape:native-note",
    });
    expect(snapshot.links[0]?.tldrawShapeId).toBe("shape:native-arrow");
    expect(snapshot.frames[0]?.tldrawShapeId).toBe("shape:native-frame");
  });

  test("preserves content-first family identity and geometry behavior", () => {
    const snapshot = buildTldrawCanvasSnapshot(
      [
        {
          ...node("pdf"),
          w: "360px",
          h: "480px",
          presentationFamily: "pdf",
          isVisualFirst: true,
        },
      ],
      [],
    );

    expect(snapshot.nodes[0]).toMatchObject({
      id: "pdf",
      w: 360,
      h: 480,
      presentationFamily: "pdf",
      isVisualFirst: true,
    });
  });

  test("preserves visual frames and semantic workspace identity", () => {
    const snapshot = buildTldrawCanvasSnapshot(
      [node("a")],
      [],
      [
        {
          id: "frame-a",
          x: 20,
          y: 40,
          w: 400,
          h: 260,
          title: "Research",
          color: "#7fd4c8",
        },
        {
          id: "workspace-a",
          objectId: "workspace-object-a",
          x: 500,
          y: 40,
          w: 420,
          h: 300,
          title: "Launch workspace",
          color: "#7fd4c8",
        },
      ],
    );

    expect(snapshot.frames).toHaveLength(2);
    expect(snapshot.frames[0]?.objectId).toBeUndefined();
    expect(snapshot.frames[1]?.objectId).toBe("workspace-object-a");
  });

  test("uses the canonical document for identities, geometry, hierarchy, and edge appearance", () => {
    const rich = {
      ...node("presentation-a"),
      x: "999px",
      y: "999px",
      title: "Rich title",
      richCard: { isText: true, sub: "Rich body", collapsed: true },
    };
    const snapshot = buildCanonicalTldrawCanvasSnapshot(
      {
        canvas: {
          id: "canvas-a",
          title: "Canonical",
          createdAt: "2026-07-27T00:00:00.000Z",
          updatedAt: "2026-07-27T00:00:00.000Z",
          revision: 4,
        },
        revision: 4,
        objects: [
          {
            id: "object-a",
            kind: "text",
            title: "Canonical title",
            status: "active",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
          {
            id: "object-b",
            kind: "task",
            title: "Target",
            status: "active",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
        ],
        relations: [
          {
            id: "relation-a",
            sourceObjectId: "object-a",
            targetObjectId: "object-b",
            kind: "depends_on",
            status: "confirmed",
            origin: "user",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
        ],
        presentations: [
          {
            id: "frame-a",
            canvasId: "canvas-a",
            kind: "frame",
            shapeType: "frame",
            x: 10,
            y: 20,
            width: 800,
            height: 500,
            rotation: 0.1,
            stackingIndex: "a1",
            title: "Frame",
            color: "blue",
            metadata: { tldrawShapeId: "shape:frame-a" },
            status: "visible",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
          {
            id: "presentation-a",
            canvasId: "canvas-a",
            objectId: "object-a",
            kind: "card",
            shapeType: "note",
            x: 100,
            y: 140,
            width: 260,
            height: 180,
            rotation: 0.25,
            parentPresentationId: "frame-a",
            stackingIndex: "a2",
            color: "light-red",
            metadata: { tldrawShapeId: "shape:note-a" },
            status: "visible",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
          {
            id: "presentation-b",
            canvasId: "canvas-a",
            objectId: "object-b",
            kind: "card",
            x: 500,
            y: 140,
            width: 252,
            height: 166,
            rotation: 0,
            stackingIndex: "a3",
            status: "visible",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
        ],
        edgePresentations: [
          {
            id: "edge-a",
            canvasId: "canvas-a",
            relationId: "relation-a",
            sourcePresentationId: "presentation-a",
            targetPresentationId: "presentation-b",
            port: "blue",
            style: "dotted",
            routing: "arc",
            arrowProps: { shapeId: "shape:arrow-a", bend: 72 },
            status: "visible",
            createdBy: "user",
            createdAt: "2026-07-27T00:00:00.000Z",
            updatedAt: "2026-07-27T00:00:00.000Z",
          },
        ],
      },
      [rich],
    );

    expect(snapshot.nodes[0]).toMatchObject({
      id: "presentation-a",
      objectId: "object-a",
      x: 100,
      y: 140,
      w: 260,
      h: 180,
      title: "Rich title",
      shapeType: "note",
      noteColor: "light-red",
      tldrawShapeId: "shape:note-a",
      parentPresentationId: "frame-a",
      rotation: 0.25,
      stackingIndex: "a2",
    });
    expect(snapshot.frames[0]).toMatchObject({
      id: "frame-a",
      tldrawShapeId: "shape:frame-a",
      rotation: 0.1,
      stackingIndex: "a1",
    });
    expect(snapshot.links[0]).toMatchObject({
      id: "edge-a",
      from: "presentation-a",
      to: "presentation-b",
      tldrawShapeId: "shape:arrow-a",
      arrowProps: { shapeId: "shape:arrow-a", bend: 72 },
    });
  });

  test("uses the custom canvas top-left containment rule for frame dragging", () => {
    expect(
      tldrawNodesInsideFrame({ x: 100, y: 80, w: 300, h: 220 }, [
        { id: "inside", x: 120, y: 100 },
        { id: "on-edge", x: 400, y: 300 },
        { id: "outside-left", x: 99, y: 100 },
        { id: "outside-bottom", x: 120, y: 301 },
      ]),
    ).toEqual(["inside", "on-edge"]);
  });
});
