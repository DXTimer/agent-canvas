import type {
  CanvasFrameRecord,
  CanvasGraphNodeRecord,
  CanvasLinkRecord,
} from "@agent-canvas/shared";
import {
  sourceDerivedResourceContentUrl,
  sourceRevisionResourceContentUrl,
} from "../file-preview/resource-urls";
import type { CanvasContentFamily, CanvasNode, Frame, Link, Session, Status } from "./types";

type StatusMeta = Record<Status, { glyph: string; color: string }>;

export function indexSessionsById(sessions: Session[]): ReadonlyMap<string, Session> {
  return new Map(sessions.map((session) => [session.id, session]));
}

/**
 * True when `canvasNodeFromRecord` projects this record through its session
 * branch — i.e. when the card's glyph, colour, title and subtitle come from the
 * referenced session rather than from the record's own content. Shared with
 * `referencedSessionDigest` so the change-detection digest can never cover a
 * different set of nodes than the projection actually reads.
 */
export function usesSessionProjection(record: CanvasGraphNodeRecord): boolean {
  const content = (record.content ?? {}) as Partial<CanvasNode>;
  return record.nodeType === "session" || !content.title;
}

/**
 * Digest of exactly the session state the session branch of
 * `canvasNodeFromRecord` reads: presence of the referenced session (an absent
 * session falls back to the record's own content), plus `status` (glyph,
 * glyphColor and animGlyph), `tool`, `name`, `desc` and `host`.
 *
 * The canvas graph records carry none of this, so identity comparison on the
 * snapshot's canvas slices cannot see a session status flip on its own; this
 * digest is the other half of the change signal.
 */
export function referencedSessionDigest(
  nodesForCanvas: CanvasGraphNodeRecord[],
  sessionsById: ReadonlyMap<string, Session>,
): string {
  const parts: string[] = [];
  for (const record of nodesForCanvas) {
    if (!usesSessionProjection(record)) continue;
    const referencedId = record.referencedRecordId ?? "";
    const session = sessionsById.get(referencedId);
    parts.push(
      session
        ? [
            referencedId,
            session.status,
            session.tool,
            session.name,
            session.desc,
            session.host,
          ].join("\u0000")
        : `${referencedId}\u0000\u0000absent`,
    );
  }
  return parts.join("\u0001");
}

export function canvasNodeFromRecord(
  record: CanvasGraphNodeRecord,
  sessionsById: ReadonlyMap<string, Session>,
  statusMeta: StatusMeta,
): CanvasNode {
  const content = (record.content ?? {}) as Partial<CanvasNode>;
  // `content.title` is repeated from `usesSessionProjection` purely so the
  // compiler narrows it to `string` for the non-session branch below.
  if (!usesSessionProjection(record) && content.title) {
    const managedImageUrl = managedImageContentUrl(record.metadata);
    const presentationFamily = canvasContentFamily(record.metadata?.canvasPresentationFamily);
    const previewDataUrl = managedResourceContentUrl(record.metadata, "canvasPreview");
    const primaryDataUrl = managedResourceContentUrl(record.metadata, "canvasPrimary");
    const imagePreviewVariants = managedImagePreviewVariants(record.metadata);
    const contentType = managedImageUrl && content.type !== "image" ? "image" : content.type;
    return {
      id: record.id,
      height: record.height,
      referencedRecordId: record.referencedRecordId,
      type:
        contentType ??
        (record.nodeType === "report"
          ? "report"
          : record.nodeType === "data"
            ? "data"
            : record.nodeType === "image"
              ? "image"
              : record.nodeType === "task"
                ? "task"
                : record.nodeType === "agent_task"
                  ? "agent_task"
                  : "text"),
      kind: content.kind ?? record.nodeType,
      glyph: content.glyph ?? "◆",
      glyphColor: content.glyphColor ?? "#7aa7e0",
      tool: content.tool,
      title: content.title,
      sub: content.sub,
      port: content.port ?? "blue",
      dataMeta: content.dataMeta,
      imageDataUrl:
        typeof content.imageDataUrl === "string" ? content.imageDataUrl : managedImageUrl,
      imageMediaType:
        typeof content.imageMediaType === "string"
          ? content.imageMediaType
          : typeof record.metadata?.mediaType === "string"
            ? record.metadata.mediaType
            : undefined,
      presentationFamily,
      previewDataUrl,
      previewMediaType:
        typeof record.metadata?.canvasPreviewMediaType === "string"
          ? record.metadata.canvasPreviewMediaType
          : undefined,
      imagePreviewVariants,
      primaryDataUrl,
      primaryMediaType:
        typeof record.metadata?.canvasPrimaryMediaType === "string"
          ? record.metadata.canvasPrimaryMediaType
          : undefined,
      bars: content.bars,
      mentions: content.mentions,
      animGlyph: content.animGlyph,
      metadata: record.metadata,
      persistedContent: record.content,
      shapeType: record.shapeType,
      tldrawShapeId: record.tldrawShapeId,
    };
  }

  const session = record.referencedRecordId
    ? sessionsById.get(record.referencedRecordId)
    : undefined;
  const meta = statusMeta[session?.status ?? "unknown"];
  return {
    id: record.id,
    height: record.height,
    referencedRecordId: record.referencedRecordId,
    type: "text",
    kind: "session",
    glyph: meta.glyph,
    glyphColor: meta.color,
    tool: session?.tool ?? "agent",
    title: session?.name ?? content.title ?? "Session",
    sub: session ? `${session.desc} · ${session.host}` : (content.sub ?? "Session node"),
    port: "green",
    animGlyph: session?.status === "progress",
    metadata: record.metadata,
    persistedContent: record.content,
    shapeType: record.shapeType,
    tldrawShapeId: record.tldrawShapeId,
  };
}

function managedImagePreviewVariants(
  metadata: Record<string, unknown> | undefined,
): CanvasNode["imagePreviewVariants"] {
  const variants = metadata?.canvasImagePreviewVariants;
  if (!Array.isArray(variants)) return undefined;
  const projected = variants.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const resourceId = record.resourceId;
    const resourceKind = record.resourceKind;
    const mediaType = record.mediaType;
    const maximumDimension = record.maximumDimension;
    if (
      typeof resourceId !== "string" ||
      (resourceKind !== "revision" && resourceKind !== "derived") ||
      typeof mediaType !== "string" ||
      typeof maximumDimension !== "number" ||
      !Number.isFinite(maximumDimension) ||
      maximumDimension <= 0
    ) {
      return [];
    }
    try {
      return [
        {
          dataUrl:
            resourceKind === "derived"
              ? sourceDerivedResourceContentUrl(resourceId)
              : sourceRevisionResourceContentUrl(resourceId),
          mediaType,
          maximumDimension,
        },
      ];
    } catch {
      return [];
    }
  });
  return projected.length ? projected : undefined;
}

function managedImageContentUrl(metadata: Record<string, unknown> | undefined) {
  if (metadata?.canvasPresentationFamily === "image") {
    const preview = managedResourceContentUrl(metadata, "canvasPreview");
    if (preview) return preview;
  }
  const resourceId = metadata?.primaryResourceId;
  if (typeof resourceId !== "string") return undefined;
  try {
    return sourceRevisionResourceContentUrl(resourceId);
  } catch {
    return undefined;
  }
}

function managedResourceContentUrl(
  metadata: Record<string, unknown> | undefined,
  prefix: "canvasPreview" | "canvasPrimary",
) {
  const resourceId = metadata?.[`${prefix}ResourceId`];
  const resourceKind = metadata?.[`${prefix}ResourceKind`];
  if (typeof resourceId !== "string") return undefined;
  try {
    return resourceKind === "derived"
      ? sourceDerivedResourceContentUrl(resourceId)
      : sourceRevisionResourceContentUrl(resourceId);
  } catch {
    return undefined;
  }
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

function canvasContentFamily(value: unknown): CanvasContentFamily | undefined {
  return typeof value === "string" && CANVAS_CONTENT_FAMILIES.has(value as CanvasContentFamily)
    ? (value as CanvasContentFamily)
    : undefined;
}

export function localCanvasModelFromRecords(
  nodesForCanvas: CanvasGraphNodeRecord[],
  linksForCanvas: CanvasLinkRecord[],
  framesForCanvas: CanvasFrameRecord[],
  sessionsById: ReadonlyMap<string, Session>,
  statusMeta: StatusMeta,
): {
  nodes: CanvasNode[];
  nodePos: Record<string, { x: number; y: number }>;
  nodeSize: Record<string, number>;
  links: Link[];
  frames: Frame[];
} {
  return {
    nodes: nodesForCanvas.map((node) => canvasNodeFromRecord(node, sessionsById, statusMeta)),
    nodePos: Object.fromEntries(nodesForCanvas.map((node) => [node.id, { x: node.x, y: node.y }])),
    nodeSize: Object.fromEntries(nodesForCanvas.map((node) => [node.id, node.width])),
    links: linksForCanvas.map((link) => ({
      id: link.id,
      from: link.from,
      to: link.to,
      port: link.port,
      kind: link.kind,
      style: link.style,
      routing: link.routing,
      tldrawShapeId: link.tldrawShapeId,
    })),
    frames: framesForCanvas.map((frame) => ({
      id: frame.id,
      objectId: frame.objectId,
      x: frame.x,
      y: frame.y,
      w: frame.width,
      h: frame.height,
      title: frame.title,
      color: frame.color,
      tldrawShapeId: frame.tldrawShapeId,
    })),
  };
}
