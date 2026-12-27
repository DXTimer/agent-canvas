import type {
  CanvasNodeRecord,
  ComposeCanvasContextRequest,
  ComposeCanvasContextResponse,
  RunCanvasNodeRequest,
  RunCanvasNodeResponse,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import { firstString, objectRecord, stringFromRecord } from "../system/records";
import {
  canvasNodeRunPrompt,
  canvasNodeRunTitle,
  runtimeAdapterFromCanvasNode,
} from "./node-run-request";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { createGraphManager } from "./graph-manager";
import {
  generateOpenRouterImages,
  type OpenRouterImageReference,
  type OpenRouterImageRequest,
  type OpenRouterImageResult,
} from "./openrouter-images";

export function createCanvasNodeRunActions({
  db,
  now,
  assertLocalWritable,
  listCanvasNodes,
  composeCanvasContext,
  persistCanvasNodeMetadata,
  finalizeCanvasNodeRuns,
  createSession,
  emitCanvasDelta,
  generateImages = generateOpenRouterImages,
}: {
  db: CanvasStoreDatabase;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  listCanvasNodes: () => CanvasNodeRecord[];
  composeCanvasContext: (
    canvas: string,
    request: ComposeCanvasContextRequest,
  ) => ComposeCanvasContextResponse;
  persistCanvasNodeMetadata: (
    node: CanvasNodeRecord,
    patch: Record<string, unknown>,
  ) => CanvasNodeRecord;
  finalizeCanvasNodeRuns: (sessionId: string) => void;
  createSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  emitCanvasDelta: (canvasId: string) => void;
  generateImages?: (request: OpenRouterImageRequest) => Promise<OpenRouterImageResult>;
}) {
  const runCanvasNode = async (
    canvas: string,
    nodeId: string,
    request: RunCanvasNodeRequest,
  ): Promise<RunCanvasNodeResponse> => {
    assertLocalWritable("Canvas node run");
    const source = listCanvasNodes().find((node) => node.canvasId === canvas && node.id === nodeId);
    if (!source) throw httpError(404, `Unknown canvas node: ${nodeId}`);
    if (!["report", "data", "task", "image"].includes(source.nodeType)) {
      throw httpError(400, `Canvas node type cannot be run: ${source.nodeType}`);
    }

    const explicitRuntimeAdapter =
      request.runtimeAdapter || stringSetting(source, "runtimeAdapter");
    if (source.nodeType === "image" && !explicitRuntimeAdapter) {
      return runImageCanvasNode(canvas, source, request);
    }

    const composed = composeCanvasContext(canvas, { sourceNodeId: nodeId });
    const runtimeAdapter = runtimeAdapterFromCanvasNode(source, request);
    const startedAt = now();
    const startingNode = persistCanvasNodeMetadata(source, {
      aiRun: {
        state: "starting",
        startedAt,
        runtimeAdapter,
        composedNodeIds: composed.composedNodeIds,
        warnings: composed.warnings,
      },
    });

    try {
      const startRequest: StartSessionRequest = {
        hostId: request.hostId ?? composed.hostId,
        contextId: request.contextId ?? composed.contextId,
        projectId: request.projectId ?? composed.projectId,
        runtimeAdapter,
        title: canvasNodeRunTitle(source),
        prompt: canvasNodeRunPrompt(source, composed, request),
        mode: "batch",
        worktree: request.worktree ?? { create: false },
        sourceCanvas: {
          canvasId: canvas,
          sourceNodeId: nodeId,
          composedNodeIds: composed.composedNodeIds,
        },
        contextPackageId: composed.contextPackageId,
        contextMode: composed.contextPackageId ? "pinned" : undefined,
      };
      const response = await createSession(startRequest);
      const node = persistCanvasNodeMetadata(startingNode, {
        aiRun: {
          state: "running",
          startedAt,
          runtimeAdapter,
          sessionId: response.session.id,
          sessionNodeId: response.node.id,
          composedNodeIds: composed.composedNodeIds,
          warnings: composed.warnings,
        },
      });
      finalizeCanvasNodeRuns(response.session.id);
      return {
        node,
        session: response.session,
        sessionNode: response.node,
        composed,
        warnings: composed.warnings,
      };
    } catch (error) {
      persistCanvasNodeMetadata(startingNode, {
        aiRun: {
          state: "failed",
          startedAt,
          finishedAt: now(),
          runtimeAdapter,
          composedNodeIds: composed.composedNodeIds,
          warnings: composed.warnings,
          finalSummary: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  };

  const runImageCanvasNode = async (
    canvas: string,
    source: CanvasNodeRecord,
    request: RunCanvasNodeRequest,
  ): Promise<RunCanvasNodeResponse> => {
    const graph = createGraphManager(db);
    if (stringSetting(source, "imageDataUrl")) {
      throw httpError(400, "Generated image nodes cannot be run. Select an image prompt node.");
    }
    const presentation = graph.getPresentation(source.id);
    if (!presentation?.objectId) throw httpError(404, `Unknown image node: ${source.id}`);
    const sourceObjectId = presentation.objectId;
    const composed = composeCanvasContext(canvas, { sourceNodeId: source.id });
    const startedAt = now();
    const imagePrompt = promptForImageNode(source, composed, request);
    const model = stringSetting(source, "imageModel") || "bytedance-seed/seedream-4.5";
    const requestedResolution = enumSetting(source, "resolution", ["1K", "2K", "4K"]) ?? "2K";
    const resolution = imageResolutionForModel(model, requestedResolution);
    const aspectRatio =
      enumSetting(source, "aspectRatio", [
        "1:1",
        "1:2",
        "2:1",
        "2:3",
        "3:2",
        "3:4",
        "4:3",
        "4:5",
        "5:4",
        "9:16",
        "16:9",
        "9:19.5",
        "19.5:9",
        "9:20",
        "20:9",
        "9:21",
        "21:9",
        "auto",
      ]) ?? "1:1";
    const count = numberSetting(source, "n", 1);
    const inputReferences = imageInputReferencesForNode(graph, canvas, sourceObjectId, source);
    const startingNode = persistCanvasNodeMetadata(source, {
      aiRun: {
        state: "running",
        startedAt,
        runtimeAdapter: "openrouter-image",
        model,
        prompt: imagePrompt,
        composedNodeIds: composed.composedNodeIds,
        warnings: composed.warnings,
      },
    });

    try {
      const result = await generateImages({
        model,
        prompt: imagePrompt,
        resolution,
        aspectRatio,
        n: Math.max(1, Math.min(10, count)),
        inputReferences: inputReferences.map((reference) => reference.inputReference),
      });
      const generatedObjectIds: string[] = [];
      const generatedPresentationIds: string[] = [];
      result.images.forEach((image, index) => {
        const objectId = stableId(`openrouter-image:${source.id}:${startedAt}:${index}`);
        const presentationId = stableId(
          `openrouter-image-presentation:${source.id}:${startedAt}:${index}`,
        );
        const mediaType = image.mediaType || "image/png";
        const dataUrl = `data:${mediaType};base64,${image.b64Json}`;
        const imageTitle = inputReferences.length > 0 ? "Refined image" : "Generated image";
        const title = result.images.length === 1 ? imageTitle : `${imageTitle} ${index + 1}`;
        const outputX = presentation.x + 320 + index * 32;
        const outputY = nextAvailablePresentationY(
          graph.listPresentations(canvas),
          outputX,
          presentation.y + index * 152,
          280,
          180,
        );
        graph.createObject({
          id: objectId,
          kind: "image",
          title,
          content: {
            type: "image",
            kind: "image",
            glyph: "◆",
            glyphColor: "#e08aa7",
            tool: "image-gen",
            title,
            sub: imagePrompt,
            imageDataUrl: dataUrl,
            imageMediaType: mediaType,
            prompt: imagePrompt,
            model,
            provider: "openrouter",
            usage: result.usage,
          },
          metadata: {
            imageGeneration: {
              provider: "openrouter",
              model,
              resolution,
              aspectRatio,
              prompt: imagePrompt,
              inputReferenceObjectIds: inputReferences.map((reference) => reference.objectId),
              sourceNodeId: source.id,
              sourceObjectId,
              usage: result.usage,
            },
          },
          createdBy: "agent",
          timestamp: now(),
        });
        graph.createPresentation({
          id: presentationId,
          canvasId: canvas,
          objectId,
          kind: "card",
          x: outputX,
          y: outputY,
          width: 280,
          height: 180,
          createdBy: "agent",
          timestamp: now(),
        });
        graph.createRelation({
          id: stableId(`openrouter-image-produced:${source.id}:${objectId}`),
          sourceObjectId,
          targetObjectId: objectId,
          kind: "produced",
          status: "confirmed",
          origin: "agent",
          createdBy: "agent",
          timestamp: now(),
          rationale: "Generated from the selected image prompt node via OpenRouter.",
          metadata: { provider: "openrouter", model },
        });
        inputReferences.forEach((reference) => {
          graph.createRelation({
            id: stableId(`openrouter-image-derived:${reference.objectId}:${objectId}`),
            sourceObjectId: reference.objectId,
            targetObjectId: objectId,
            kind: "derived_from",
            status: "confirmed",
            origin: "agent",
            createdBy: "agent",
            timestamp: now(),
            rationale: "Generated image used this prior image as an OpenRouter reference.",
            metadata: { provider: "openrouter", model },
          });
        });
        generatedObjectIds.push(objectId);
        generatedPresentationIds.push(presentationId);
      });
      const finishedNode = persistCanvasNodeMetadata(startingNode, {
        aiRun: {
          state: "finished",
          startedAt,
          finishedAt: now(),
          runtimeAdapter: "openrouter-image",
          model,
          prompt: imagePrompt,
          composedNodeIds: composed.composedNodeIds,
          warnings: composed.warnings,
          finalSummary: `Generated ${result.images.length} image${result.images.length === 1 ? "" : "s"} with ${model}.`,
          artifacts: generatedObjectIds,
          usage: result.usage,
        },
      });
      emitCanvasDelta(canvas);
      return {
        node: finishedNode,
        generatedNodes: listCanvasNodes().filter((node) =>
          generatedPresentationIds.includes(node.id),
        ),
        composed,
        warnings: composed.warnings,
      };
    } catch (error) {
      persistCanvasNodeMetadata(startingNode, {
        aiRun: {
          state: "failed",
          startedAt,
          finishedAt: now(),
          runtimeAdapter: "openrouter-image",
          model,
          prompt: imagePrompt,
          composedNodeIds: composed.composedNodeIds,
          warnings: composed.warnings,
          finalSummary: error instanceof Error ? error.message : String(error),
        },
      });
      emitCanvasDelta(canvas);
      throw error;
    }
  };

  return { runCanvasNode };
}

function promptForImageNode(
  node: CanvasNodeRecord,
  composed: ComposeCanvasContextResponse,
  request: RunCanvasNodeRequest,
) {
  const content = objectRecord(node.content);
  const prompt =
    request.prompt?.trim() ||
    firstString(content, ["prompt", "sub", "body", "title"]) ||
    composed.prompt.trim();
  if (!prompt) throw httpError(400, "Image generation prompt is required.");
  return prompt;
}

function stringSetting(node: CanvasNodeRecord, key: string) {
  const metadata = objectRecord(node.metadata);
  const content = objectRecord(node.content);
  return stringFromRecord(metadata, key) || stringFromRecord(content, key);
}

function enumSetting<const T extends string>(node: CanvasNodeRecord, key: string, values: T[]) {
  const value = stringSetting(node, key);
  return values.includes(value as T) ? (value as T) : undefined;
}

function imageResolutionForModel(
  model: string,
  resolution: NonNullable<OpenRouterImageRequest["resolution"]>,
) {
  if (model === "bytedance-seed/seedream-4.5" && resolution === "1K") {
    return "2K";
  }
  return resolution;
}

function imageInputReferencesForNode(
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  _sourceObjectId: string,
  source: CanvasNodeRecord,
): { objectId: string; inputReference: OpenRouterImageReference }[] {
  const objectIds = new Set<string>();
  for (const presentationId of stringArraySetting(source, "inputReferenceNodeIds")) {
    const presentation = graph.getPresentation(presentationId);
    if (presentation?.canvasId === canvasId && presentation.objectId) {
      objectIds.add(presentation.objectId);
    }
  }

  const references: { objectId: string; inputReference: OpenRouterImageReference }[] = [];
  for (const objectId of objectIds) {
    const object = graph.getObject(objectId);
    const content = objectRecord(object?.content);
    const imageDataUrl = stringFromRecord(content, "imageDataUrl");
    if (!imageDataUrl) continue;
    references.push({
      objectId,
      inputReference: {
        type: "image_url",
        image_url: { url: imageDataUrl },
      },
    });
  }
  return references.slice(0, 16);
}

function stringArraySetting(node: CanvasNodeRecord, key: string) {
  const metadata = objectRecord(node.metadata);
  const content = objectRecord(node.content);
  const value = metadata[key] ?? content[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function numberSetting(node: CanvasNodeRecord, key: string, fallback: number) {
  const metadata = objectRecord(node.metadata);
  const content = objectRecord(node.content);
  const value = metadata[key] ?? content[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nextAvailablePresentationY(
  presentations: { x: number; y: number; width: number; height: number }[],
  x: number,
  desiredY: number,
  width: number,
  height: number,
) {
  const gap = 24;
  let y = desiredY;
  while (
    presentations.some((presentation) =>
      rectanglesOverlap(
        { x, y, width, height },
        {
          x: presentation.x,
          y: presentation.y,
          width: presentation.width,
          height: Math.max(presentation.height, 220),
        },
      ),
    )
  ) {
    y += height + gap;
  }
  return y;
}

function rectanglesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
