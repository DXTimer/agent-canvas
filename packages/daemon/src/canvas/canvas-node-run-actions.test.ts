import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { stableId } from "../system/ids";
import { createCanvasNodeRunActions } from "./canvas-node-run-actions";
import { listCanvasNodes } from "./canvas-store-queries";
import { buildContextPackage, resolveContextScope } from "./context-packages";
import { createGraphManager } from "./graph-manager";
import { patchCanvasNodeMetadata } from "./store";

function fixtureDb() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Image canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "image-prompt-1",
    kind: "image",
    title: "Image prompt",
    content: {
      type: "image",
      kind: "image",
      title: "Image prompt",
      sub: "A cinematic mountain landscape at sunset",
      imageModel: "bytedance-seed/seedream-4.5",
      resolution: "1K",
      aspectRatio: "16:9",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "image-prompt-1",
    canvasId: "canvas-1",
    objectId: "image-prompt-1",
    kind: "card",
    x: 100,
    y: 120,
    width: 252,
    height: 132,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  return db;
}

test("image canvas node run creates generated image artifact cards with provenance", async () => {
  const db = fixtureDb();
  let emittedCanvasId = "";
  const actions = createCanvasNodeRunActions({
    db,
    now: () => "2026-01-01T00:10:00.000Z",
    assertLocalWritable: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    composeCanvasContext: (canvas, request) => {
      const scope = resolveContextScope(db, { selectedObjectIds: [request.sourceNodeId] });
      const contextPackage = buildContextPackage(db, {
        id: "context-package-1",
        objective: "Generate image",
        scope,
        timestamp: "2026-01-01T00:10:00.000Z",
      });
      return {
        canvasId: canvas,
        sourceNodeId: request.sourceNodeId,
        composedNodeIds: [request.sourceNodeId],
        prompt: contextPackage.selectedObjects[0]?.content?.sub as string,
        warnings: [],
      };
    },
    persistCanvasNodeMetadata: (node, patch) =>
      patchCanvasNodeMetadata(db, node, patch, "2026-01-01T00:10:00.000Z")!,
    finalizeCanvasNodeRuns: () => undefined,
    createSession: async () => {
      throw new Error("image runs should not create sessions");
    },
    emitCanvasDelta: (canvasId) => {
      emittedCanvasId = canvasId;
    },
    generateImages: async (request) => {
      expect(request).toMatchObject({
        model: "bytedance-seed/seedream-4.5",
        prompt: "A cinematic mountain landscape at sunset",
        resolution: "2K",
        aspectRatio: "16:9",
        n: 1,
      });
      return {
        images: [{ b64Json: "iVBORw0KGgo=", mediaType: "image/png" }],
        usage: { cost: 0.05 },
      };
    },
  });

  const result = await actions.runCanvasNode("canvas-1", "image-prompt-1", {});
  const graph = createGraphManager(db);
  const outputObjectId = stableId("openrouter-image:image-prompt-1:2026-01-01T00:10:00.000Z:0");

  expect(emittedCanvasId).toBe("canvas-1");
  expect(result.session).toBeUndefined();
  expect(result.generatedNodes?.map((node) => node.nodeType)).toEqual(["image"]);
  expect(graph.getObject(outputObjectId)?.title).toBe("Generated image");
  expect(graph.getObject(outputObjectId)?.content?.imageDataUrl).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  expect(graph.getPresentation(result.generatedNodes![0].id)).toMatchObject({
    x: 420,
    y: 120,
  });
  expect(
    graph.getRelation(stableId(`openrouter-image-produced:image-prompt-1:${outputObjectId}`))?.kind,
  ).toBe("produced");
  expect(result.node.metadata?.aiRun).toMatchObject({
    state: "finished",
    runtimeAdapter: "openrouter-image",
    artifacts: [outputObjectId],
  });
});

test("image runs ignore graph reference relations unless explicit OpenRouter input references are set", async () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "generated-image-1",
    kind: "image",
    title: "Generated image",
    content: {
      type: "image",
      kind: "image",
      title: "Generated image",
      sub: "Original image",
      imageDataUrl: "data:image/png;base64,prior",
      imageMediaType: "image/png",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "generated-image-1",
    canvasId: "canvas-1",
    objectId: "generated-image-1",
    kind: "card",
    x: 400,
    y: 120,
    width: 280,
    height: 180,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createRelation({
    id: "generated-image-1:green:image-prompt-1",
    sourceObjectId: "generated-image-1",
    targetObjectId: "image-prompt-1",
    kind: "derived_from",
    status: "confirmed",
    origin: "user",
    metadata: { legacyKind: "follows_up", legacyPort: "green" },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  const actions = createCanvasNodeRunActions({
    db,
    now: () => "2026-01-01T00:10:00.000Z",
    assertLocalWritable: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    composeCanvasContext: (canvas, request) => ({
      canvasId: canvas,
      sourceNodeId: request.sourceNodeId,
      composedNodeIds: ["generated-image-1", request.sourceNodeId],
      prompt: "Refine the cabin image with warmer light",
      warnings: [],
    }),
    persistCanvasNodeMetadata: (node, patch) =>
      patchCanvasNodeMetadata(db, node, patch, "2026-01-01T00:10:00.000Z")!,
    finalizeCanvasNodeRuns: () => undefined,
    createSession: async () => {
      throw new Error("image runs should not create sessions");
    },
    emitCanvasDelta: () => undefined,
    generateImages: async (request) => {
      expect(request.inputReferences).toEqual([]);
      return {
        images: [{ b64Json: "refined", mediaType: "image/png" }],
        usage: { cost: 0.06 },
      };
    },
  });

  await actions.runCanvasNode("canvas-1", "image-prompt-1", {});
  const outputObjectId = stableId("openrouter-image:image-prompt-1:2026-01-01T00:10:00.000Z:0");
  expect(graph.getObject(outputObjectId)?.title).toBe("Generated image");
  expect(
    graph.getRelation(stableId(`openrouter-image-derived:generated-image-1:${outputObjectId}`)),
  ).toBeUndefined();
  expect(graph.getObject(outputObjectId)?.metadata?.imageGeneration).toMatchObject({
    inputReferenceObjectIds: [],
  });
});

test("explicit image input references are passed to OpenRouter for future visual-reference mode", async () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "generated-image-1",
    kind: "image",
    title: "Generated image",
    content: {
      type: "image",
      kind: "image",
      title: "Generated image",
      sub: "Original image",
      imageDataUrl: "data:image/png;base64,prior",
      imageMediaType: "image/png",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "generated-image-1",
    canvasId: "canvas-1",
    objectId: "generated-image-1",
    kind: "card",
    x: 420,
    y: 120,
    width: 280,
    height: 180,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.updateObject({
    id: "image-prompt-1",
    metadata: { inputReferenceNodeIds: ["generated-image-1"] },
    updatedBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  const actions = createCanvasNodeRunActions({
    db,
    now: () => "2026-01-01T00:10:00.000Z",
    assertLocalWritable: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    composeCanvasContext: (canvas, request) => ({
      canvasId: canvas,
      sourceNodeId: request.sourceNodeId,
      composedNodeIds: ["generated-image-1", request.sourceNodeId],
      prompt: "Use the prior cabin image as a visual reference",
      warnings: [],
    }),
    persistCanvasNodeMetadata: (node, patch) =>
      patchCanvasNodeMetadata(db, node, patch, "2026-01-01T00:10:00.000Z")!,
    finalizeCanvasNodeRuns: () => undefined,
    createSession: async () => {
      throw new Error("image runs should not create sessions");
    },
    emitCanvasDelta: () => undefined,
    generateImages: async (request) => {
      expect(request.inputReferences).toEqual([
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,prior" },
        },
      ]);
      return {
        images: [{ b64Json: "refined", mediaType: "image/png" }],
        usage: { cost: 0.06 },
      };
    },
  });

  await actions.runCanvasNode("canvas-1", "image-prompt-1", {});
  const outputObjectId = stableId("openrouter-image:image-prompt-1:2026-01-01T00:10:00.000Z:0");
  expect(graph.getObject(outputObjectId)?.title).toBe("Refined image");
  expect(
    graph.getRelation(stableId(`openrouter-image-derived:generated-image-1:${outputObjectId}`))
      ?.kind,
  ).toBe("derived_from");
  expect(graph.getObject(outputObjectId)?.metadata?.imageGeneration).toMatchObject({
    inputReferenceObjectIds: ["generated-image-1"],
  });
});

test("generated image result nodes cannot be run as image prompts", async () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "generated-image-1",
    kind: "image",
    title: "Generated image",
    content: {
      type: "image",
      kind: "image",
      title: "Generated image",
      sub: "A generated result",
      imageDataUrl: "data:image/png;base64,prior",
    },
    createdBy: "agent",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "generated-image-1",
    canvasId: "canvas-1",
    objectId: "generated-image-1",
    kind: "card",
    x: 420,
    y: 120,
    width: 280,
    height: 180,
    createdBy: "agent",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  const actions = createCanvasNodeRunActions({
    db,
    now: () => "2026-01-01T00:10:00.000Z",
    assertLocalWritable: () => undefined,
    listCanvasNodes: () => listCanvasNodes(db),
    composeCanvasContext: () => {
      throw new Error("generated image nodes should not compose");
    },
    persistCanvasNodeMetadata: (node, patch) =>
      patchCanvasNodeMetadata(db, node, patch, "2026-01-01T00:10:00.000Z")!,
    finalizeCanvasNodeRuns: () => undefined,
    createSession: async () => {
      throw new Error("generated image nodes should not create sessions");
    },
    emitCanvasDelta: () => undefined,
    generateImages: async () => {
      throw new Error("generated image nodes should not generate images");
    },
  });

  await expect(actions.runCanvasNode("canvas-1", "generated-image-1", {})).rejects.toThrow(
    "Generated image nodes cannot be run",
  );
});
