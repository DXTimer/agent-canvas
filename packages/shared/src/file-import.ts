import type {
  FileImportAcquisitionChannel,
  FileImportMode,
  FileImportPartState,
  FileImportState,
  SourceSensitivity,
  SourceTrustLevel,
} from "./external-data";

export type FileImportFileDescriptor = {
  fileName: string;
  relativePath?: string;
  sizeBytes: number;
  declaredMediaType?: string;
  clientSha256?: string;
};

export type FileImportDirectoryLimits = {
  maxFiles?: number;
  maxBytes?: number;
  maxDepth?: number;
  maxFileNameBytes?: number;
};

export type CreateFileImportRequest = {
  idempotencyKey: string;
  acquisitionChannel: FileImportAcquisitionChannel;
  files: FileImportFileDescriptor[];
  trustLevel?: SourceTrustLevel;
  sensitivity?: SourceSensitivity;
  mode?: FileImportMode;
  targetSourceItemId?: string;
  distinctSource?: boolean;
  canvasId?: string;
  position?: { x: number; y: number };
  batchLayout?: "grid";
  directoryLimits?: FileImportDirectoryLimits;
  /** Private daemon intent used by the staged saved-image-edit protocol. */
  imageEdit?: {
    expectedParentRevisionId: string;
    documentBaseRevisionId: string;
    basePrimaryResourceId: string;
    saveMode: "update_source" | "create_copy";
  };
};

export type FileImportOutcome = {
  blob: "created" | "reused";
  source: "created" | "reused" | "revised";
  presentation: "created" | "already_on_canvas" | "not_requested";
  sourceItemId: string;
  sourceRevisionId: string;
  objectId: string;
  presentationId?: string;
  blobSha256: string;
};

export type FileImportPartView = {
  id: string;
  ordinal: number;
  state: FileImportPartState;
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  detectedMediaType?: string;
  expectedSizeBytes: number;
  receivedBytes: number;
  verifiedBytes: number;
  receivedRanges: Array<{ start: number; end: number }>;
  blobSha256?: string;
  failureCode?: string;
  failureDetail?: string;
  createdAt: string;
  updatedAt: string;
};

export type FileImportView = {
  id: string;
  correlationId: string;
  acquisitionChannel: FileImportAcquisitionChannel;
  mode: FileImportMode;
  state: FileImportState;
  trustLevel: SourceTrustLevel;
  sensitivity: SourceSensitivity;
  destinationCanvasId?: string;
  destinationX?: number;
  destinationY?: number;
  batchLayout?: string;
  targetSourceItemId?: string;
  partCount: number;
  totalBytes: number;
  receivedBytes: number;
  verifiedBytes: number;
  reservedBytes: number;
  sourceReady: boolean;
  outcomes?: FileImportOutcome[];
  failureCode?: string;
  failureDetail?: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
  updatedAt: string;
  parts: FileImportPartView[];
};

export type FileUploadCapability = {
  fileId: string;
  capability: string;
  expiresAt: string;
};

export type CreateFileImportResponse = {
  fileImport: FileImportView;
  uploads: FileUploadCapability[];
  idempotentReplay: boolean;
};

export type RetryFileImportResponse = {
  fileImport: FileImportView;
  uploads: FileUploadCapability[];
};

export type UploadFileImportContentResponse = {
  fileImportId: string;
  fileId: string;
  state: FileImportPartState;
  receivedBytes: number;
  expectedSizeBytes: number;
  receivedRanges: Array<{ start: number; end: number }>;
  complete: boolean;
  duplicateRange: boolean;
};

export type FinalizeFileImportResponse = {
  fileImport: FileImportView;
  outcomes: FileImportOutcome[];
};
