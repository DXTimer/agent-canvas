import type {
  CanvasDocument,
  CanvasLinkKind,
  CanvasLinkRouting,
  CanvasLinkStyle,
  CanvasRelationKind,
} from "@agent-canvas/shared";

export type TldrawCanvasNodeInput = {
  id: string;
  x: string;
  y: string;
  w: string;
  h?: string;
  title: string;
  sub: string;
  glyph: string;
  kindLabel: string;
  accent: string;
  accentSoft: string;
  tool: string;
  toolDot: string;
  runLabel: string;
  runFg: string;
  runBg: string;
  showRunState: boolean;
  isImage: boolean;
  presentationFamily?: string;
  isVisualFirst?: boolean;
  imageDataUrl: string;
  shapeType?: string;
  noteColor?: string;
  tldrawShapeId?: string;
  richCard?: Record<string, unknown>;
};

export type TldrawCanvasLinkInput = {
  id?: string;
  from: string;
  to: string;
  port: "green" | "blue";
  kind?: CanvasLinkKind;
  style?: CanvasLinkStyle;
  routing?: CanvasLinkRouting;
  tldrawShapeId?: string;
};

export type TldrawCanvasFrameInput = {
  id: string;
  objectId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  color: string;
  tldrawShapeId?: string;
  rotation?: number;
  stackingIndex?: string;
  parentPresentationId?: string | null;
};

export type TldrawCanvasNodeSnapshot = {
  id: string;
  objectId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  description: string;
  glyph: string;
  kindLabel: string;
  accent: string;
  accentSoft: string;
  tool: string;
  toolDot: string;
  runLabel: string;
  runFg: string;
  runBg: string;
  showRunState: boolean;
  isImage: boolean;
  presentationFamily: string;
  isVisualFirst: boolean;
  imageDataUrl: string;
  inCount: number;
  outCount: number;
  inputColor: string;
  hasGreenOutput: boolean;
  hasBlueOutput: boolean;
  shapeType?: string;
  noteColor?: string;
  tldrawShapeId?: string;
  parentPresentationId?: string;
  rotation: number;
  stackingIndex?: string;
};

export type TldrawCanvasLinkSnapshot = {
  id: string;
  from: string;
  to: string;
  port: "green" | "blue";
  kind?: CanvasLinkKind;
  style: CanvasLinkStyle;
  routing: CanvasLinkRouting;
  label: string;
  tldrawShapeId?: string;
  arrowProps?: Record<string, unknown>;
};

export type TldrawCanvasSnapshot = {
  nodes: TldrawCanvasNodeSnapshot[];
  links: TldrawCanvasLinkSnapshot[];
  frames: TldrawCanvasFrameInput[];
};

export type TldrawPositionedNode = {
  id: string;
  x: number;
  y: number;
};

const GREEN = "#3fb950";
const BLUE = "#4493f8";

/**
 * Display-metadata fields shared by both snapshot builders: the plain
 * defaulting rules applied to a single node input, with none of the
 * cross-node bookkeeping (geometry, in/out link counts). Factored out so
 * {@link buildCanonicalTldrawCanvasSnapshot} can compute these directly per
 * presentation instead of round-tripping through {@link buildTldrawCanvasSnapshot}
 * — which would otherwise allocate a fresh set of dedup/link Maps per call.
 */
function tldrawCardDisplayFields(node: TldrawCanvasNodeInput) {
  return {
    id: node.id,
    title: node.title || "Untitled card",
    description: node.sub || "No preview available.",
    glyph: node.glyph || "◆",
    kindLabel: node.kindLabel || "Card",
    accent: node.accent || "#9b9ba6",
    accentSoft: node.accentSoft || "rgba(155,155,166,.12)",
    tool: node.tool || "agent",
    toolDot: node.toolDot || "#7a7a83",
    runLabel: node.runLabel || "",
    runFg: node.runFg || "#7a7a83",
    runBg: node.runBg || "#17171b",
    showRunState: Boolean(node.showRunState && node.runLabel),
    isImage: Boolean(node.isImage),
    presentationFamily: node.presentationFamily || "",
    isVisualFirst: Boolean(node.isVisualFirst || node.isImage),
    imageDataUrl: node.imageDataUrl || "",
    shapeType: node.shapeType,
    noteColor: node.noteColor,
    tldrawShapeId: node.tldrawShapeId,
  };
}

export function buildTldrawCanvasSnapshot(
  nodeInputs: TldrawCanvasNodeInput[],
  linkInputs: TldrawCanvasLinkInput[],
  frameInputs: TldrawCanvasFrameInput[] = [],
): TldrawCanvasSnapshot {
  const uniqueNodes = new Map<string, TldrawCanvasNodeInput>();
  for (const node of nodeInputs) {
    if (node.id && !uniqueNodes.has(node.id)) uniqueNodes.set(node.id, node);
  }

  const nodeIds = new Set(uniqueNodes.keys());
  const uniqueLinks = new Map<string, TldrawCanvasLinkSnapshot>();
  for (const link of linkInputs) {
    if (!nodeIds.has(link.from) || !nodeIds.has(link.to)) continue;
    const key = link.id || `${link.from}:${link.to}:${link.port}:${link.kind || ""}`;
    if (uniqueLinks.has(key)) continue;
    uniqueLinks.set(key, {
      id: key,
      from: link.from,
      to: link.to,
      port: link.port,
      kind: link.kind,
      style: link.style ?? "solid",
      routing: link.routing ?? "arc",
      label: relationshipLabel(link.kind, link.port),
      tldrawShapeId: link.tldrawShapeId,
    });
  }

  const links = [...uniqueLinks.values()];
  const incoming = new Map<string, TldrawCanvasLinkSnapshot[]>();
  const outgoing = new Map<string, TldrawCanvasLinkSnapshot[]>();
  for (const link of links) {
    incoming.set(link.to, [...(incoming.get(link.to) || []), link]);
    outgoing.set(link.from, [...(outgoing.get(link.from) || []), link]);
  }

  const nodes = [...uniqueNodes.values()].map((node) => {
    const nodeIncoming = incoming.get(node.id) || [];
    const nodeOutgoing = outgoing.get(node.id) || [];
    const lastIncoming = nodeIncoming[nodeIncoming.length - 1];
    return {
      ...tldrawCardDisplayFields(node),
      x: pixelNumber(node.x),
      y: pixelNumber(node.y),
      w: Math.max(228, pixelNumber(node.w, 252)),
      h: node.richCard?.expanded ? 300 : pixelNumber(node.h ?? "", node.isImage ? 300 : 166),
      inCount: nodeIncoming.length,
      outCount: nodeOutgoing.length,
      inputColor: lastIncoming ? (lastIncoming.port === "green" ? GREEN : BLUE) : "#5a5a63",
      hasGreenOutput: nodeOutgoing.some((link) => link.port === "green"),
      hasBlueOutput: nodeOutgoing.some((link) => link.port === "blue"),
      rotation: 0,
    };
  });

  const frames = [...new Map(frameInputs.map((frame) => [frame.id, frame])).values()];
  return { nodes, links, frames };
}

/**
 * Projects the revisioned canvas document into tldraw shape inputs.
 *
 * Domain card inputs are consulted only for presentation content. Shape
 * identity, geometry, hierarchy, stacking, relation endpoints, and arrow
 * appearance all come from the canonical document.
 */
export function buildCanonicalTldrawCanvasSnapshot(
  document: CanvasDocument,
  richNodeInputs: TldrawCanvasNodeInput[],
): TldrawCanvasSnapshot {
  const richByPresentationId = new Map(richNodeInputs.map((node) => [node.id, node] as const));
  const objectById = new Map(document.objects.map((object) => [object.id, object] as const));
  const relationById = new Map(
    document.relations.map((relation) => [relation.id, relation] as const),
  );

  const nodeInputs = document.presentations
    .filter(
      (presentation) =>
        presentation.status === "visible" &&
        presentation.kind !== "frame" &&
        Boolean(presentation.objectId),
    )
    .map((presentation) => {
      const rich = richByPresentationId.get(presentation.id);
      const object = presentation.objectId ? objectById.get(presentation.objectId) : undefined;
      const content = object?.content ?? {};
      const metadata = presentation.metadata ?? {};
      const title =
        rich?.title ??
        object?.title ??
        (typeof content.title === "string" ? content.title : "Untitled card");
      const description =
        rich?.sub ??
        (typeof content.sub === "string"
          ? content.sub
          : typeof content.text === "string"
            ? content.text
            : "No preview available.");
      // Built directly instead of round-tripping through
      // `buildTldrawCanvasSnapshot` (which is meant for a whole node/link
      // batch and would allocate a fresh set of dedup/link Maps per call
      // here, once per presentation). `tldrawCardDisplayFields` is the exact
      // per-node defaulting logic that function applies; x/y/w/h, in/out
      // counts, and rotation are recomputed below across all presentations
      // in one pass, same as that function does internally.
      const nodeInput: TldrawCanvasNodeInput = {
        id: presentation.id,
        x: String(presentation.x),
        y: String(presentation.y),
        w: String(presentation.width),
        title,
        sub: description,
        glyph: rich?.glyph ?? "◆",
        kindLabel: rich?.kindLabel ?? object?.kind ?? "Card",
        accent: rich?.accent ?? "#9b9ba6",
        accentSoft: rich?.accentSoft ?? "rgba(155,155,166,.12)",
        tool: rich?.tool ?? "agent",
        toolDot: rich?.toolDot ?? "#7a7a83",
        runLabel: rich?.runLabel ?? "",
        runFg: rich?.runFg ?? "#7a7a83",
        runBg: rich?.runBg ?? "#17171b",
        showRunState: rich?.showRunState ?? false,
        isImage: rich?.isImage ?? object?.kind === "image",
        presentationFamily: rich?.presentationFamily,
        isVisualFirst: rich?.isVisualFirst,
        imageDataUrl:
          rich?.imageDataUrl ??
          (typeof content.imageDataUrl === "string" ? content.imageDataUrl : ""),
        shapeType: presentation.shapeType,
        noteColor: presentation.color,
        tldrawShapeId:
          typeof metadata.tldrawShapeId === "string" ? metadata.tldrawShapeId : rich?.tldrawShapeId,
        richCard: rich?.richCard,
      };
      return {
        ...tldrawCardDisplayFields(nodeInput),
        x: pixelNumber(nodeInput.x),
        y: pixelNumber(nodeInput.y),
        objectId: presentation.objectId,
        w: presentation.width,
        h: presentation.height,
        parentPresentationId: presentation.parentPresentationId,
        rotation: presentation.rotation,
        stackingIndex: presentation.stackingIndex,
      };
    });

  const nodeByPresentationId = new Map(nodeInputs.map((node) => [node.id, node] as const));
  const links = document.edgePresentations
    .filter(
      (edge) =>
        edge.status === "visible" &&
        nodeByPresentationId.has(edge.sourcePresentationId) &&
        nodeByPresentationId.has(edge.targetPresentationId),
    )
    .map((edge): TldrawCanvasLinkSnapshot => {
      const relation = relationById.get(edge.relationId);
      return {
        id: edge.id,
        from: edge.sourcePresentationId,
        to: edge.targetPresentationId,
        port: edge.port,
        kind: relation ? canvasLinkKindFromRelation(relation.kind) : undefined,
        style: edge.style,
        routing: edge.routing,
        label: relation
          ? relation.kind.replaceAll("_", " ")
          : relationshipLabel(undefined, edge.port),
        tldrawShapeId:
          typeof edge.arrowProps?.shapeId === "string" ? edge.arrowProps.shapeId : undefined,
        arrowProps: edge.arrowProps,
      };
    });

  const incoming = new Map<string, TldrawCanvasLinkSnapshot[]>();
  const outgoing = new Map<string, TldrawCanvasLinkSnapshot[]>();
  for (const link of links) {
    incoming.set(link.to, [...(incoming.get(link.to) ?? []), link]);
    outgoing.set(link.from, [...(outgoing.get(link.from) ?? []), link]);
  }
  const nodes = nodeInputs.map((node) => {
    const nodeIncoming = incoming.get(node.id) ?? [];
    const nodeOutgoing = outgoing.get(node.id) ?? [];
    const lastIncoming = nodeIncoming.at(-1);
    return {
      ...node,
      inCount: nodeIncoming.length,
      outCount: nodeOutgoing.length,
      inputColor: lastIncoming ? (lastIncoming.port === "green" ? GREEN : BLUE) : "#5a5a63",
      hasGreenOutput: nodeOutgoing.some((link) => link.port === "green"),
      hasBlueOutput: nodeOutgoing.some((link) => link.port === "blue"),
    };
  });

  const frames = document.presentations
    .filter((presentation) => presentation.status === "visible" && presentation.kind === "frame")
    .map(
      (presentation): TldrawCanvasFrameInput => ({
        id: presentation.id,
        objectId: presentation.objectId,
        x: presentation.x,
        y: presentation.y,
        w: presentation.width,
        h: presentation.height,
        title: presentation.title ?? "Frame",
        color: presentation.color ?? "black",
        tldrawShapeId:
          typeof presentation.metadata?.tldrawShapeId === "string"
            ? presentation.metadata.tldrawShapeId
            : undefined,
        rotation: presentation.rotation,
        stackingIndex: presentation.stackingIndex,
        parentPresentationId: presentation.parentPresentationId ?? null,
      }),
    );

  return { nodes, links, frames };
}

function canvasLinkKindFromRelation(kind: CanvasRelationKind): CanvasLinkKind {
  switch (kind) {
    case "contains":
      return "belongs_to";
    case "derived_from":
      return "follows_up";
    case "assigned_to":
      return "spawned";
    default:
      return kind;
  }
}

export function relationshipLabel(
  kind: CanvasLinkKind | undefined,
  port: "green" | "blue",
): string {
  if (!kind) return port === "green" ? "shares output" : "shares full context";
  return kind.replaceAll("_", " ");
}

export function tldrawNodesInsideFrame(
  frame: Pick<TldrawCanvasFrameInput, "x" | "y" | "w" | "h">,
  nodes: TldrawPositionedNode[],
) {
  return nodes
    .filter(
      (node) =>
        node.x >= frame.x &&
        node.x <= frame.x + frame.w &&
        node.y >= frame.y &&
        node.y <= frame.y + frame.h,
    )
    .map((node) => node.id);
}

function pixelNumber(value: string, fallback = 0): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
