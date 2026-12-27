import type {
  FileImportOutcome,
  FileImportPartView,
  FileImportView,
  FileUploadCapability,
} from "./file-import";
import type { SourceRevisionContentView } from "./external-data";

export const IMAGE_EDIT_DOCUMENT_MEDIA_TYPE =
  "application/vnd.agent-canvas.image-edit+json" as const;
export const IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION = 1 as const;

export type ImageEditFileDescriptor = {
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  sha256?: string;
};

export type CreateSavedImageEditRequest = {
  idempotencyKey: string;
  sourceItemId: string;
  expectedParentRevisionId: string;
  documentBaseRevisionId: string;
  basePrimaryResourceId: string;
  saveMode?: "update_source" | "create_copy";
  rendered: ImageEditFileDescriptor;
  editDocument: ImageEditFileDescriptor;
};

export type ImageEditUploadCapability = FileUploadCapability & {
  role: "rendered" | "edit_document";
};

export type CreateSavedImageEditResponse = {
  imageEditId: string;
  fileImport: FileImportView;
  uploads: ImageEditUploadCapability[];
  idempotentReplay: boolean;
};

export type SavedImageEditRecord = {
  sourceRevisionId: string;
  sourceItemId: string;
  parentRevisionId: string;
  saveMode: "update_source" | "create_copy";
  documentBaseRevisionId: string;
  baseResourceId: string;
  flattenedResourceId: string;
  editDocumentBlobSha256: string;
  editDocumentMediaType: typeof IMAGE_EDIT_DOCUMENT_MEDIA_TYPE;
  editDocumentSchemaVersion: typeof IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION;
  editorVersion: string;
  actorKind: "user" | "daemon" | "session" | "system";
  actorId: string;
  correlationId: string;
  createdAt: string;
};

export type FinalizeSavedImageEditResponse = {
  imageEdit: SavedImageEditRecord;
  content: SourceRevisionContentView;
  outcome: FileImportOutcome;
};

export type SavedImageEditDocumentMetadataResponse = {
  imageEdit: SavedImageEditRecord;
  contentUrl: string;
};

export type SavedImageEditStagingView = FileImportView & {
  parts: [FileImportPartView, FileImportPartView];
};

export type ImageEditBaseTransformV1 = {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  crop: null | { left: number; top: number; right: number; bottom: number };
};

export type ImageEditSolidStyleV1 = {
  kind: "solid";
  color: string;
  fillColor: string | null;
  opacity: number;
  strokeWidth: number;
};

export type ImageEditFreehandStyleV1 = {
  kind: "draw" | "highlight";
  color: string;
  opacity: number;
  strokeWidth: number;
};

export type ImageEditTextStyleV1 = {
  kind: "text";
  color: string;
  opacity: number;
};

export type ImageEditLineStyleV1 = {
  kind: "line";
  color: string;
  opacity: number;
  strokeWidth: number;
  dash: "solid" | "dashed" | "dotted";
};

export type ImageEditGeoShapeV1 = {
  id: string;
  type: "geo";
  geo: "rectangle" | "ellipse";
  purpose: "annotation" | "redaction";
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  groupId?: string;
  style: ImageEditSolidStyleV1;
};

export type ImageEditFreehandShapeV1 = {
  id: string;
  type: "freehand";
  x: number;
  y: number;
  points: Array<{ x: number; y: number; pressure?: number }>;
  closed: boolean;
  groupId?: string;
  style: ImageEditFreehandStyleV1;
};

export type ImageEditTextShapeV1 = {
  id: string;
  type: "text";
  x: number;
  y: number;
  width: number;
  rotation: number;
  text: string;
  fontSize: number;
  fontFamily: "sans" | "serif" | "mono";
  fontWeight: "normal" | "bold";
  align: "left" | "center" | "right";
  groupId?: string;
  style: ImageEditTextStyleV1;
};

export type ImageEditLineShapeV1 = {
  id: string;
  type: "line";
  x: number;
  y: number;
  points: Array<{ x: number; y: number }>;
  groupId?: string;
  style: ImageEditLineStyleV1;
};

export type ImageEditArrowShapeV1 = {
  id: string;
  type: "arrow";
  x: number;
  y: number;
  points: [{ x: number; y: number }, { x: number; y: number }];
  arrowheadStart: "none" | "arrow" | "triangle" | "diamond";
  arrowheadEnd: "none" | "arrow" | "triangle" | "diamond";
  bindings: { startShapeId?: string; endShapeId?: string };
  groupId?: string;
  style: ImageEditLineStyleV1;
};

export type ImageEditShapeV1 =
  | ImageEditGeoShapeV1
  | ImageEditFreehandShapeV1
  | ImageEditTextShapeV1
  | ImageEditLineShapeV1
  | ImageEditArrowShapeV1;

export type ImageEditDocumentV1 = {
  schemaVersion: typeof IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION;
  editorVersion: string;
  base: {
    sourceRevisionId: string;
    resourceId: string;
    transform: ImageEditBaseTransformV1;
  };
  canvas: { width: number; height: number };
  shapes: ImageEditShapeV1[];
};
