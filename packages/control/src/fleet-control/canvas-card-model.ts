import { aiRunState } from "./canvasRunMetadata";
import {
  CANVAS_KIND_META,
  CANVAS_TOOL_DOTS,
  canvasAiRunStyle,
  canvasKindLabel,
  canvasPortColor,
} from "./canvas-view-metadata";
import { canvasSourceDetail } from "./canvas-source-model";
import { harnessOutputView } from "./harness-output-model";
import { contentPresentationSize } from "./content-presentation-size";
import { imagePresentationSize } from "./image-presentation";
import type { CanvasNode, Link } from "./types";

type CanvasCardModelOptions = {
  nodes: CanvasNode[];
  links: Link[];
  nodePositions: Record<string, { x: number; y: number }>;
  nodeSizes: Record<string, number>;
  colors: Record<string, string>;
  advanced: boolean;
};

export type CanvasCardModel = ReturnType<typeof canvasCardModel>;

/**
 * The shape handed to the tldraw canvas: the card, plus a `richCard`
 * self-reference to the same content without the back-pointer. The reference
 * has to stay acyclic — tldraw-canvas-model.ts serializes it with
 * `JSON.stringify(node.richCard ?? {})`.
 */
export type CanvasCardModelWithRichCard = CanvasCardModel & { richCard: CanvasCardModel };

type CanvasCardModelCacheKey = {
  nodes: CanvasNode[];
  links: Link[];
  nodePositions: Record<string, { x: number; y: number }>;
  nodeSizes: Record<string, number>;
  colors: Record<string, string>;
  advanced: boolean;
  mutatedNodeFields: string;
};

export type CanvasCardModelCache = {
  key: CanvasCardModelCacheKey | null;
  models: CanvasCardModelWithRichCard[];
  /**
   * Last model built for each node id, so a rebuild of the array can hand an
   * untouched card back its previous object. See {@link sameCardModel}.
   */
  byNode: Map<string, CanvasCardModelWithRichCard>;
};

/**
 * Per-`FleetControl`-instance memo slot for {@link buildCanvasCardModels}. Held
 * as an instance field (fleet-control.tsx) rather than module state so parallel
 * instances — and tests — never share a cache.
 */
export function createCanvasCardModelCache(): CanvasCardModelCache {
  return { key: null, models: [], byNode: new Map() };
}

/**
 * Builds domain content for the versioned tldraw card shape. Geometry and all
 * interaction behavior remain owned by tldraw; this model contains display
 * metadata only.
 *
 * The result is memoized when a `cache` is supplied, so the array identity is
 * stable across renders that changed nothing on the canvas. That identity is
 * load-bearing: TldrawCanvasView.tsx memoizes its whole snapshot on
 * `[canvasDocument, frames, links, nodes]`, and a fresh array there makes
 * `reconcileCanvasSnapshot` sweep every shape on every render.
 *
 * When the array *is* rebuilt, each individual model that did not change keeps
 * its previous object identity (see {@link sameCardModel}). Card content is
 * read per node id off a signal (canvas-card-content-signal.ts), and a signal
 * read only skips a re-render when the selected value is reference-identical —
 * so without that per-node reuse a single changed card would re-render all of
 * them.
 */
export function buildCanvasCardModels(
  options: CanvasCardModelOptions,
  cache?: CanvasCardModelCache,
): CanvasCardModelWithRichCard[] {
  const key = cardModelCacheKey(options);
  if (cache?.key && sameCardModelInputs(cache.key, key)) return cache.models;

  const linkCounts = countLinksByNode(options.links);
  const previousByNode = cache?.byNode;
  // Rebuilt rather than mutated in place so nodes that left the canvas drop out
  // of the cache: a model embeds `imageDataUrl`/`previewDataUrl`/
  // `primaryDataUrl`, which for generated images are multi-megabyte data URLs.
  const nextByNode = cache ? new Map<string, CanvasCardModelWithRichCard>() : null;
  const models = options.nodes.map((node) => {
    const card = canvasCardModel(node, options, linkCounts);
    const previous = previousByNode?.get(node.id);
    // `richCard` points at the card *without* the back-pointer, never at the
    // returned object itself — a cycle here would throw in the
    // `JSON.stringify(node.richCard ?? {})` that builds the shape's richJson.
    // It is also the exact value to compare against: the previous model minus
    // that back-pointer.
    const model =
      previous && sameCardModel(previous.richCard, card) ? previous : { ...card, richCard: card };
    // First occurrence wins on a duplicate id, matching the dedupe in
    // `buildTldrawCanvasSnapshot` (tldraw-canvas-model.ts).
    if (nextByNode && !nextByNode.has(node.id)) nextByNode.set(node.id, model);
    return model;
  });

  if (cache) {
    cache.key = key;
    cache.models = models;
    if (nextByNode) cache.byNode = nextByNode;
  }
  return models;
}

/**
 * Value equality for one card model, used to decide whether a rebuilt card can
 * keep the previous model object.
 *
 * Input identity cannot answer that question. `syncCanvasFromStore`
 * (canvas-controller-actions.ts) rebuilds the whole `CanvasNode[]` from records
 * through `localCanvasModelFromRecords` on every accepted sync, so every node
 * object — and every array hanging off it — is fresh even when nothing about a
 * card changed. A status flip on one session rebuilds them all. Comparing the
 * built model by value is what lets the untouched cards keep their identity.
 *
 * The recursion is bounded by the model, which is acyclic by construction: the
 * `richCard` back-pointer is never part of the compared value, and the model is
 * JSON-serialized into the shape's `richJson`. The nested values it walks are
 * the mention chips, the bar heights, the image preview variants and the
 * harness output view.
 */
function sameCardModel(previous: CanvasCardModel, next: CanvasCardModel) {
  return sameCardValue(previous, next);
}

function sameCardValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameCardValue(value, b[index]));
  }
  if (!isCardObject(a) || !isCardObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => key in b && sameCardValue(a[key], b[key]));
}

function isCardObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function cardModelCacheKey({
  nodes,
  links,
  nodePositions,
  nodeSizes,
  colors,
  advanced,
}: CanvasCardModelOptions): CanvasCardModelCacheKey {
  return {
    nodes,
    links,
    nodePositions,
    nodeSizes,
    colors,
    advanced,
    mutatedNodeFields: mutatedNodeFields(nodes),
  };
}

function sameCardModelInputs(a: CanvasCardModelCacheKey, b: CanvasCardModelCacheKey) {
  return (
    a.nodes === b.nodes &&
    a.links === b.links &&
    a.nodePositions === b.nodePositions &&
    a.nodeSizes === b.nodeSizes &&
    a.colors === b.colors &&
    a.advanced === b.advanced &&
    a.mutatedNodeFields === b.mutatedNodeFields
  );
}

/**
 * Identity comparison alone is NOT enough for `nodes`. `syncCanvasFromStore`
 * (canvas-controller-actions.ts) replaces `nodes`/`links`/`nodePos`/`nodeSize`
 * wholesale whenever it accepts a new sync key, and nothing else reassigns
 * them — but `updateCanvasNodePrompt` in that same file edits `node.sub` and
 * `node.title` *in place* on the existing array and re-renders through a `tick`
 * bump, ~500ms before the debounced save resyncs the store. Identity is blind
 * to that, so those two fields are compared by value.
 *
 * If in-place node mutation is ever removed (the prompt edit rebuilding the
 * node instead), this signature can go and the key becomes pure identity.
 */
function mutatedNodeFields(nodes: CanvasNode[]) {
  let signature = "";
  for (const node of nodes) {
    // Escaped control characters as separators so no field value can forge a boundary.
    signature += `${node.id}\u0000${node.title}\u0000${node.sub ?? ""}\u0001`;
  }
  return signature;
}

/**
 * Per-node incoming/outgoing link counts, built once for the whole
 * `nodes` batch instead of re-scanning `links` inside every node's model
 * build (see {@link buildTldrawCanvasSnapshot} in tldraw-canvas-model.ts for
 * the same incoming/outgoing precompute over the full link list).
 */
type LinkCountsByNode = {
  incoming: Map<string, number>;
  outgoing: Map<string, number>;
};

function countLinksByNode(links: Link[]): LinkCountsByNode {
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const link of links) {
    incoming.set(link.to, (incoming.get(link.to) ?? 0) + 1);
    outgoing.set(link.from, (outgoing.get(link.from) ?? 0) + 1);
  }
  return { incoming, outgoing };
}

function canvasCardModel(
  node: CanvasNode,
  { nodePositions, nodeSizes, colors, advanced }: CanvasCardModelOptions,
  linkCounts: LinkCountsByNode,
) {
  const position = nodePositions[node.id] ?? { x: 0, y: 0 };
  const inCount = linkCounts.incoming.get(node.id) ?? 0;
  const outCount = linkCounts.outgoing.get(node.id) ?? 0;
  const source = canvasSourceDetail(node.metadata);
  const imageSize = imagePresentationSize(
    finiteNumber(node.metadata?.pixelWidth),
    finiteNumber(node.metadata?.pixelHeight),
  );
  const familySize = node.presentationFamily
    ? contentPresentationSize(node.presentationFamily)
    : undefined;
  const harnessOutput = harnessOutputView(node);
  const isText = node.type === "text" || node.type === "task";
  const runState = aiRunState(node);
  const runStyle = canvasAiRunStyle(colors, runState);
  const kindMeta = CANVAS_KIND_META[node.kind] || CANVAS_KIND_META.chat;
  const liveSourceInstanceIds = Array.isArray(node.metadata?.liveSourceInstanceIds)
    ? node.metadata.liveSourceInstanceIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];

  return {
    id: node.id,
    x: `${position.x}px`,
    y: `${position.y}px`,
    w: `${
      nodeSizes[node.id] || (node.type === "image" ? imageSize.width : (familySize?.width ?? 252))
    }px`,
    h: `${
      node.height || (node.type === "image" ? imageSize.height : (familySize?.height ?? 166))
    }px`,
    title: node.title,
    sub:
      source?.revisionPolicy === "pinned" && typeof node.metadata?.pinnedSourceSummary === "string"
        ? node.metadata.pinnedSourceSummary
        : node.sub || "",
    glyph: node.glyph,
    kindLabel: canvasKindLabel(node.kind),
    accent: kindMeta.fg,
    accentSoft: kindMeta.bg,
    tool: node.tool || "agent",
    toolDot: CANVAS_TOOL_DOTS[node.tool || ""] || "#7a7a83",
    runLabel: runStyle.label,
    runFg: runStyle.fg,
    runBg: runStyle.bg,
    showRunState: Boolean(runState),
    isImage: node.type === "image",
    presentationFamily: node.presentationFamily,
    isVisualFirst: Boolean(node.presentationFamily && node.presentationFamily !== "unknown"),
    imageDataUrl: node.imageDataUrl || "",
    previewDataUrl: node.previewDataUrl || "",
    previewMediaType: node.previewMediaType || "",
    imagePreviewVariants: node.imagePreviewVariants || [],
    primaryDataUrl: node.primaryDataUrl || "",
    primaryMediaType: node.primaryMediaType || "",
    imageAltText:
      typeof node.metadata?.imageAltText === "string" ? node.metadata.imageAltText : node.title,
    shapeType: node.shapeType,
    tldrawShapeId: node.tldrawShapeId,
    advanced,
    isReport: node.type === "report",
    isData: node.type === "data",
    isAgentTask: node.type === "agent_task",
    isSession: node.kind === "session",
    isSource: Boolean(source),
    harnessOutput,
    liveSourceCount: new Set(liveSourceInstanceIds).size,
    sourceRevisionLabel: source?.revisionId.slice(0, 8) ?? "",
    sourceRevisionPolicy: source?.revisionPolicy.replace("_", " ") ?? "",
    sourceRevisionPolicyValue: source?.revisionPolicy ?? "",
    sourceItemId: source?.sourceItemId ?? "",
    sourceRevisionId: source?.revisionId ?? "",
    sourceCurrentRevisionId: source?.currentRevisionId ?? "",
    sourcePrimaryResourceId:
      typeof node.metadata?.canvasPrimaryResourceId === "string"
        ? node.metadata.canvasPrimaryResourceId
        : "",
    sourceFileName: source?.fileName ?? "",
    sourceMediaType: source?.mediaType ?? "",
    sourceNewerRevisionAvailable: source?.newerRevisionAvailable ?? false,
    sourceConnectionLabel: source?.connectionLabel ?? "",
    sourceConnectionId: source?.connectionId ?? "",
    sourceFileFamily: source?.mediaType.split("/")[0] || source?.sourceKind || "file",
    sourceSensitivity: source?.sensitivity ?? "",
    sourceCaptureMode: (source?.captureMode ?? "").replaceAll("_", " "),
    sourceState: (source?.sourceState ?? "").replaceAll("_", " "),
    sourceOriginAvailability: (source?.originAvailability ?? "").replaceAll("_", " "),
    sourceProcessingState: (source?.processingState ?? "").replaceAll("_", " "),
    sourceFileCount: source?.representationCount ?? 0,
    isText,
    expanded: false,
    collapsed: true,
    isLong: false,
    moreLabel: "",
    hasMention: Boolean(node.mentions?.length),
    dataMeta: node.dataMeta || "connected",
    bars: (node.bars || []).map((bar) => ({ h: `${Math.round(bar * 44 + 4)}px` })),
    mentions: (node.mentions || []).map((mention) => {
      const color = canvasPortColor(colors, mention.port);
      return {
        label: mention.label,
        fg: color,
        bg: `${color}1f`,
        bd: `${color}55`,
      };
    }),
    inCount,
    outCount,
  };
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
