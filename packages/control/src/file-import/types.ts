import type {
  CreateFileImportRequest,
  FileImportAcquisitionChannel,
  FileImportDirectoryLimits,
  FileImportOutcome,
  FileImportView,
  SourceRevisionContentView,
  SourceSensitivity,
  SourceTrustLevel,
} from "@agent-canvas/shared";

export type AcquiredFile = {
  blob: Blob;
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  lastModified?: number;
};

export type CanvasPagePoint = { x: number; y: number };

export type FileImportDestination = {
  canvasId?: string;
  position?: CanvasPagePoint;
  batchLayout?: "grid";
};

export type FileImportEnqueueOptions = FileImportDestination & {
  acquisitionChannel: FileImportAcquisitionChannel;
  trustLevel?: SourceTrustLevel;
  sensitivity?: SourceSensitivity;
  targetSourceItemId?: string;
  distinctSource?: boolean;
  directoryLimits?: FileImportDirectoryLimits;
  autoStart?: boolean;
};

export type PersistedFileImportPart = {
  localFileId: string;
  payloadId: string;
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  sizeBytes: number;
  lastModified?: number;
};

export type ConfirmedFileProgress = {
  localFileId: string;
  remoteFileId?: string;
  confirmedBytes: number;
  totalBytes: number;
  receivedRanges: Array<{ start: number; end: number }>;
  sampledAt?: string;
  rateBytesPerSecond?: number;
};

export type FileImportQueuePhase =
  | "queued"
  | "creating"
  | "uploading"
  | "paused"
  | "finalizing"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled"
  | "missing_payload";

export type FileImportDuplicateSummary = {
  reusedBlobCount: number;
  reusedSourceCount: number;
  revisedSourceCount: number;
  alreadyOnCanvasCount: number;
  createdBlobCount: number;
  createdSourceCount: number;
  createdPresentationCount: number;
};

export type PersistedFileImportJob = {
  localId: string;
  idempotencyKey: string;
  phase: FileImportQueuePhase;
  acquisitionChannel: FileImportAcquisitionChannel;
  files: PersistedFileImportPart[];
  requestOptions: Omit<
    CreateFileImportRequest,
    "idempotencyKey" | "acquisitionChannel" | "files" | "mode"
  >;
  remoteImportId?: string;
  remote?: FileImportView;
  progress: ConfirmedFileProgress[];
  outcomes?: FileImportOutcome[];
  duplicateSummary?: FileImportDuplicateSummary;
  error?: string;
  attempt: number;
  createdAt: string;
  updatedAt: string;
};

export type FileImportQueueSnapshot = {
  jobs: PersistedFileImportJob[];
  activeCount: number;
};

export type FileImportSourceRevisionRef = {
  sourceItemId: string;
  sourceRevisionId: string;
};

export type FileImportCompletion = {
  job: PersistedFileImportJob;
  outcomes: FileImportOutcome[];
  sourceRevisions: FileImportSourceRevisionRef[];
  contentViews?: SourceRevisionContentView[];
};

export type FileImportAnnouncement = {
  politeness: "polite" | "assertive";
  message: string;
};

export type FileImportFocusRequest =
  | { target: "queue-item"; localId: string }
  | { target: "presentation"; localId: string; presentationId: string }
  | { target: "canvas"; localId: string };

export type FileImportQueueEvent =
  | { type: "changed"; snapshot: FileImportQueueSnapshot }
  | { type: "announcement"; localId: string; announcement: FileImportAnnouncement }
  | { type: "focus"; request: FileImportFocusRequest }
  | { type: "completed"; completion: FileImportCompletion };

export type FileImportQueueListener = (event: FileImportQueueEvent) => void;

export type FileImportQueueStorage = {
  listJobs(): Promise<PersistedFileImportJob[]>;
  listPayloadIds(): Promise<string[]>;
  putJob(job: PersistedFileImportJob): Promise<void>;
  deleteJob(localId: string): Promise<void>;
  putPayload(payloadId: string, payload: Blob): Promise<void>;
  getPayload(payloadId: string): Promise<Blob | undefined>;
  deletePayload(payloadId: string): Promise<void>;
};
