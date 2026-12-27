import { getIndexAbove, type IndexKey } from "@tldraw/utils";
import { createShapeId, type TLArrowShape, type TLFrameShape, type TLShapeId } from "tldraw";
import type { CanvasDocument, CanvasDocumentMutation, CanvasLinkStyle } from "@agent-canvas/shared";

import type {
  TldrawCanvasFrameInput,
  TldrawCanvasLinkSnapshot,
  TldrawCanvasNodeSnapshot,
  TldrawCanvasSnapshot,
} from "./tldraw-canvas-model";
import { tldrawPostItText } from "./tldraw-post-it";
import type { CanvasCardShape } from "./TldrawCanvasCardShape";
import type { CanvasContentFamily } from "./types";
import { contentPresentationIsVisualFirst } from "./content-presentation-size";
import { tldrawCanvasOutputCapabilities } from "./tldraw-canvas-ports";
import type { CanvasCardPresentation } from "./canvas-card-presentation-signal";

export function canvasShapeIds(snapshot: TldrawCanvasSnapshot) {
  return new Set<TLShapeId>([
    ...snapshot.frames.map(frameShapeId),
    ...snapshot.nodes.map(nodeShapeId),
    ...snapshot.links.map(arrowShapeId),
  ]);
}

export function nativeNoteText(node: Pick<TldrawCanvasNodeSnapshot, "title" | "description">) {
  return tldrawPostItText(node.title, node.description);
}

export function nodeShapeId(
  node: Pick<TldrawCanvasNodeSnapshot, "id" | "tldrawShapeId">,
): TLShapeId {
  return node.tldrawShapeId?.startsWith("shape:")
    ? (node.tldrawShapeId as TLShapeId)
    : createShapeId(`canvas-${node.id}`);
}

export function frameShapeId(
  frame: Pick<TldrawCanvasFrameInput, "id" | "tldrawShapeId">,
): TLShapeId {
  return frame.tldrawShapeId?.startsWith("shape:")
    ? (frame.tldrawShapeId as TLShapeId)
    : createShapeId(`canvas-frame-${frame.id}`);
}

export function arrowShapeId(
  link: Pick<TldrawCanvasLinkSnapshot, "id" | "tldrawShapeId">,
): TLShapeId {
  return link.tldrawShapeId?.startsWith("shape:")
    ? (link.tldrawShapeId as TLShapeId)
    : createShapeId(`canvas-link-${link.id}`);
}

export function tldrawShapeIndex(
  stackingIndex?: string,
): { index: IndexKey } | Record<string, never> {
  if (!stackingIndex) return {};
  try {
    getIndexAbove(stackingIndex as IndexKey);
    return { index: stackingIndex as IndexKey };
  } catch {
    return {};
  }
}

export function tldrawFrameColor(color: string): TLFrameShape["props"]["color"] {
  const normalized = color.toLowerCase();
  if (
    normalized === "grey" ||
    normalized === "light-violet" ||
    normalized === "violet" ||
    normalized === "blue" ||
    normalized === "light-blue" ||
    normalized === "yellow" ||
    normalized === "orange" ||
    normalized === "green" ||
    normalized === "light-green" ||
    normalized === "light-red" ||
    normalized === "red" ||
    normalized === "white"
  ) {
    return normalized;
  }
  if (normalized === "black") return "grey";
  if (normalized.includes("ef4444") || normalized.includes("f87171")) return "red";
  if (normalized.includes("f59e0b") || normalized.includes("fbbf24")) return "orange";
  if (normalized.includes("eab308") || normalized.includes("fde047")) return "yellow";
  if (normalized.includes("22c55e") || normalized.includes("4ade80")) return "green";
  if (normalized.includes("14b8a6") || normalized.includes("7fd4c8")) return "light-green";
  if (normalized.includes("3b82f6") || normalized.includes("60a5fa")) return "blue";
  if (normalized.includes("8b5cf6") || normalized.includes("a78bfa")) return "violet";
  if (normalized.includes("ec4899") || normalized.includes("f472b6")) return "light-red";
  return "grey";
}

export function arrowAppearanceProps(
  link: Pick<TldrawCanvasLinkSnapshot, "style" | "routing" | "arrowProps">,
) {
  const persisted = link.arrowProps as Partial<TLArrowShape["props"]> | undefined;
  return {
    dash: link.style,
    kind: link.routing === "elbow" ? ("elbow" as const) : ("arc" as const),
    bend: typeof persisted?.bend === "number" ? persisted.bend : link.routing === "arc" ? 44 : 0,
    ...(isArrowPoint(persisted?.start) ? { start: persisted.start } : {}),
    ...(isArrowPoint(persisted?.end) ? { end: persisted.end } : {}),
    ...(typeof persisted?.arrowheadStart === "string"
      ? { arrowheadStart: persisted.arrowheadStart }
      : {}),
    ...(typeof persisted?.arrowheadEnd === "string"
      ? { arrowheadEnd: persisted.arrowheadEnd }
      : {}),
  };
}

export function isArrowPoint(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== "object") return false;
  const point = value as { x?: unknown; y?: unknown };
  return typeof point.x === "number" && typeof point.y === "number";
}

export function persistedBindingProps(
  link: Pick<TldrawCanvasLinkSnapshot, "arrowProps">,
  terminal: "start" | "end",
) {
  const bindings = link.arrowProps?.bindings;
  if (!Array.isArray(bindings)) return {};
  const binding = bindings.find((candidate) => {
    if (!candidate || typeof candidate !== "object") return false;
    const props = (candidate as { props?: unknown }).props;
    return (
      Boolean(props) &&
      typeof props === "object" &&
      (props as { terminal?: unknown }).terminal === terminal
    );
  });
  if (!binding || typeof binding !== "object") return {};
  const props = (binding as { props?: unknown }).props;
  return props && typeof props === "object" ? props : {};
}

export function canvasLinkStyleFromDash(value: TLArrowShape["props"]["dash"]): CanvasLinkStyle {
  if (value === "dashed" || value === "dotted") return value;
  return "solid";
}

export function canvasMutationKey(mutation: CanvasDocumentMutation): string | undefined {
  switch (mutation.type) {
    case "createPresentation":
      return `presentation:${mutation.presentation.id}`;
    case "updatePresentation":
    case "deletePresentation":
      return `presentation:${mutation.id}`;
    case "createEdgePresentation":
      return `edge:${mutation.edgePresentation.id}`;
    case "updateEdgePresentation":
    case "deleteEdgePresentation":
      return `edge:${mutation.id}`;
    case "createObject":
      return `object:${mutation.object.id}`;
    case "updateObject":
    case "archiveObject":
      return `object:${mutation.id}`;
    case "createRelation":
      return `relation:${mutation.relation.id}`;
    case "updateRelation":
    case "archiveRelation":
      return `relation:${mutation.id}`;
  }
}

export function canonicalMutationTargetExists(
  document: CanvasDocument | null,
  mutation: CanvasDocumentMutation,
) {
  if (!document) return false;
  if (mutation.type === "createPresentation") {
    return document.presentations.some(
      (presentation) => presentation.id === mutation.presentation.id,
    );
  }
  if (mutation.type === "createEdgePresentation") {
    return document.edgePresentations.some((edge) => edge.id === mutation.edgePresentation.id);
  }
  return false;
}

export function hasRichCardBody(card: Record<string, unknown>) {
  return Boolean(
    card.isReport ||
    card.isSource ||
    card.isData ||
    card.isImage ||
    card.isAgentTask ||
    card.isText ||
    card.harnessOutput ||
    (card.isSession && Number(card.liveSourceCount) > 0),
  );
}

const CANVAS_CONTENT_FAMILIES = new Set<CanvasContentFamily>([
  "image",
  "text",
  "json",
  "csv",
  "pdf",
  "office",
  "audio",
  "video",
  "directory",
  "archive",
  "unknown",
]);

export function canvasContentFamily(value: string): CanvasContentFamily | undefined {
  return CANVAS_CONTENT_FAMILIES.has(value as CanvasContentFamily)
    ? (value as CanvasContentFamily)
    : undefined;
}

export function shapeIsVisualFirst(shape: CanvasCardShape) {
  const family = canvasContentFamily(shape.props.presentationFamily);
  return (
    shape.props.isImage || shape.props.isVisualFirst || contentPresentationIsVisualFirst(family)
  );
}

/**
 * The card shape record: document fact and geometry only.
 *
 * Nothing here depends on this client's UI mode or on its live daemon connection, which is
 * why it takes no `advanced` argument — everything that did moved to
 * {@link cardPresentation}.
 */
export function cardProps(node: TldrawCanvasNodeSnapshot): CanvasCardShape["props"] {
  return {
    w: node.w,
    h: node.h,
    nodeId: node.id,
    title: node.title,
    description: node.description,
    isImage: node.isImage,
    presentationFamily: node.presentationFamily,
    isVisualFirst: node.isVisualFirst,
  };
}

/**
 * The per-client half of a card: derived counts, styling, run state, and the port
 * capabilities implied by this client's `advanced` toggle. Published to the presentation
 * signal instead of written into the shape record.
 */
export function cardPresentation(
  node: TldrawCanvasNodeSnapshot,
  advanced: boolean,
): CanvasCardPresentation {
  const outputCapabilities = tldrawCanvasOutputCapabilities(advanced);
  return {
    glyph: node.glyph,
    kindLabel: node.kindLabel,
    accent: node.accent,
    accentSoft: node.accentSoft,
    tool: node.tool,
    toolDot: node.toolDot,
    runLabel: node.runLabel,
    runFg: node.runFg,
    runBg: node.runBg,
    showRunState: node.showRunState,
    imageDataUrl: node.imageDataUrl,
    inCount: advanced ? node.inCount : 0,
    outCount: advanced ? node.outCount : 0,
    inputColor: advanced ? node.inputColor : "#5a5a63",
    hasGreenOutput: outputCapabilities.hasGreenOutput,
    hasBlueOutput: outputCapabilities.hasBlueOutput,
  };
}
