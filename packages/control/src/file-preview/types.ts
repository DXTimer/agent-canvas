import type {
  RequestSourceDerivationRequest,
  SourceDerivationView,
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";

export type FilePreviewFamily =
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

export type FilePreviewResource = {
  id: string;
  kind: "revision" | "derived";
  role: string;
  fileName: string;
  relativePath?: string;
  mediaType: string;
  declaredMediaType?: string;
  detectedMediaType?: string;
  mediaTypeMismatch: boolean;
  sizeBytes: number;
  ordinal: number;
  sourceDerivationId?: string;
  processor?: string;
  processorVersion?: string;
  contentUrl: string;
  inlineSafe: boolean;
  fetchSafe: boolean;
};

export type FilePreviewSource = {
  sourceRevisionId: string;
  sourceKind?: string;
  title?: string;
  resources: SourceRevisionResourceRecord[];
  derivations?: SourceDerivationView[];
};

export type FilePreviewOperation = "load" | "regenerate";

export type FilePreviewEnhancement =
  | {
      phase: "ready";
      message: string;
      canRegenerate: boolean;
      errorCode?: undefined;
    }
  | {
      phase: "loading" | "regenerating";
      message: string;
      canRegenerate: false;
      errorCode?: undefined;
    }
  | {
      phase: "unavailable" | "failed";
      message: string;
      canRegenerate: boolean;
      errorCode?: string;
    };

export type FilePreviewAccessibility = {
  regionLabel: string;
  downloadLabel: string;
  regenerateLabel: string;
  statusLabel: string;
};

export type FileDownloadFallback = {
  enabled: boolean;
  href?: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  ariaLabel: string;
  reason?: string;
};

type CommonFilePreviewModel = {
  family: FilePreviewFamily;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  primary?: FilePreviewResource;
  download: FileDownloadFallback;
  accessibility: FilePreviewAccessibility;
  enhancement: FilePreviewEnhancement;
  recommendedDerivation?: RequestSourceDerivationRequest;
  recommendedDerivations: RequestSourceDerivationRequest[];
};

export type ImagePreviewModel = CommonFilePreviewModel & {
  family: "image";
  image?: FilePreviewResource;
  alt: string;
  requiresSanitizedDerivative: boolean;
  metadata?: FilePreviewResource;
};

export type TextPreviewModel = CommonFilePreviewModel & {
  family: "text";
  text?: FilePreviewResource;
  syntaxHint?: string;
  markdown: boolean;
};

export type JsonPreviewModel = CommonFilePreviewModel & {
  family: "json";
  data?: FilePreviewResource;
};

export type CsvPreviewModel = CommonFilePreviewModel & {
  family: "csv";
  data?: FilePreviewResource;
  delimiter: "," | "\t";
};

export type PdfPreviewModel = CommonFilePreviewModel & {
  family: "pdf";
  pages: FilePreviewResource[];
  extractedText?: FilePreviewResource;
  metadata?: FilePreviewResource;
  isolatedViewerRequired: true;
};

export type OfficePreviewModel = CommonFilePreviewModel & {
  family: "office";
  officeKind: "document" | "spreadsheet" | "presentation";
  pdfPreview?: FilePreviewResource;
  extractedText?: FilePreviewResource;
  grid?: FilePreviewResource;
  isolatedViewerRequired: true;
};

export type AudioPreviewModel = CommonFilePreviewModel & {
  family: "audio";
  audio?: FilePreviewResource;
  metadata?: FilePreviewResource;
  waveform?: FilePreviewResource;
  transcript?: FilePreviewResource;
};

export type VideoPreviewModel = CommonFilePreviewModel & {
  family: "video";
  video?: FilePreviewResource;
  metadata?: FilePreviewResource;
  poster?: FilePreviewResource;
  transcript?: FilePreviewResource;
};

export type DirectoryPreviewEntry = {
  path: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  resource: FilePreviewResource;
};

export type DirectoryPreviewModel = CommonFilePreviewModel & {
  family: "directory";
  manifest?: FilePreviewResource;
  entries: DirectoryPreviewEntry[];
};

export type ArchivePreviewModel = CommonFilePreviewModel & {
  family: "archive";
  inventory?: FilePreviewResource;
  automaticExtractionAllowed: false;
};

export type UnknownPreviewModel = CommonFilePreviewModel & {
  family: "unknown";
  metadata?: FilePreviewResource;
  reason: string;
};

export type FilePreviewModel =
  | ImagePreviewModel
  | TextPreviewModel
  | JsonPreviewModel
  | CsvPreviewModel
  | PdfPreviewModel
  | OfficePreviewModel
  | AudioPreviewModel
  | VideoPreviewModel
  | DirectoryPreviewModel
  | ArchivePreviewModel
  | UnknownPreviewModel;

export type FilePreviewBuildOptions = {
  operation?: FilePreviewOperation;
};

export type PreviewResourceRecord = SourceRevisionResourceRecord | SourceDerivedResourceRecord;
