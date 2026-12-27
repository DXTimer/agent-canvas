import type { CanvasLinkKind, CanvasLinkRouting, CanvasLinkStyle } from "@agent-canvas/shared";
import type { CanvasImagePreviewVariant } from "./adaptive-image-preview";

export type { CanvasImagePreviewVariant } from "./adaptive-image-preview";

export interface Mention {
  label: string;
  port: "green" | "blue";
}

export type CanvasContentFamily =
  | "image"
  | "text"
  | "json"
  | "csv"
  | "pdf"
  | "office"
  | "audio"
  | "video"
  | "directory"
  | "archive"
  | "unknown";

export interface CanvasNode {
  id: string;
  height?: number;
  type: "text" | "image" | "data" | "report" | "task" | "agent_task";
  kind: string;
  referencedRecordId?: string;
  glyph: string;
  glyphColor: string;
  tool?: string;
  title: string;
  sub?: string;
  port: "green" | "blue";
  dataMeta?: string;
  imageDataUrl?: string;
  imageMediaType?: string;
  presentationFamily?: CanvasContentFamily;
  previewDataUrl?: string;
  previewMediaType?: string;
  imagePreviewVariants?: CanvasImagePreviewVariant[];
  primaryDataUrl?: string;
  primaryMediaType?: string;
  bars?: number[];
  mentions?: Mention[];
  animGlyph?: boolean;
  metadata?: Record<string, unknown>;
  persistedContent?: Record<string, unknown>;
  shapeType?: string;
  tldrawShapeId?: string;
}

export interface Frame {
  id: string;
  objectId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  color: string;
  tldrawShapeId?: string;
}

export interface Link {
  id?: string;
  from: string;
  to: string;
  port: "green" | "blue";
  kind?: CanvasLinkKind;
  style?: CanvasLinkStyle;
  routing?: CanvasLinkRouting;
  tldrawShapeId?: string;
}

export type CanvasSelection = { type: "node"; id: string } | null;
