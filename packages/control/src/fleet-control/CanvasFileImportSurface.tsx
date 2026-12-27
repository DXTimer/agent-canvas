import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
} from "react";
import type { SourceRevisionContentView } from "@agent-canvas/shared";
import { UploadCloud, FolderUp, ListOrdered, X } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ProgressBar, type ProgressBarVariant } from "@astryxdesign/core/ProgressBar";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import {
  FileImportAccessibilityBridge,
  canvasOwnsFileDrop,
  canvasOwnsFilePaste,
  claimCanvasFileImportEvent,
  directoryPickerInputProps,
  fileImportActionAvailability,
  fileImportProgressProps,
  filePickerInputProps,
  useFileImportAcquisition,
  useFileImportQueue,
} from "../file-import/react";
import { createBrowserFileImportQueue } from "../file-import/platform";
import type { CanvasPageCoordinateAdapter } from "../file-import/placement";
import type { FileImportFocusRequest, PersistedFileImportJob } from "../file-import/types";

export type CanvasFileImportCanvasControl = {
  coordinates: CanvasPageCoordinateAdapter;
  pageToScreen(point: { x: number; y: number }): { x: number; y: number };
  focusPresentation(presentationId: string): boolean;
};

type CanvasFileImportSurfaceProps = {
  canvasId: string;
  canvasRevision: number;
  controlsHidden?: boolean;
  renderCanvas: (options: {
    fileImportControls: ReactNode;
    onFileImportCanvasControl: (control: CanvasFileImportCanvasControl | null) => void;
  }) => ReactNode;
};

type CanvasFileDropCaptureEvent = Pick<
  DragEvent<HTMLDivElement>,
  "dataTransfer" | "defaultPrevented" | "preventDefault" | "stopPropagation" | "target"
>;
type CanvasFilePasteCaptureEvent = Pick<
  ClipboardEvent<HTMLDivElement>,
  "clipboardData" | "defaultPrevented" | "preventDefault" | "stopPropagation" | "target"
>;

export function captureCanvasFileDrop(event: CanvasFileDropCaptureEvent) {
  if (!canvasOwnsFileDrop(event)) return false;
  claimCanvasFileImportEvent(event);
  return true;
}

export function captureCanvasFilePaste(event: CanvasFilePasteCaptureEvent) {
  if (!canvasOwnsFilePaste(event)) return false;
  claimCanvasFileImportEvent(event);
  return true;
}

export const browserFileImportQueue = createBrowserFileImportQueue({
  resolveContentViews: resolveImportedContentViews,
});

export function CanvasFileImportSurface({
  canvasId,
  canvasRevision,
  controlsHidden = false,
  renderCanvas,
}: CanvasFileImportSurfaceProps) {
  const queue = browserFileImportQueue;
  const snapshot = useFileImportQueue(queue);
  const [ready, setReady] = useState(false);
  const [initializationError, setInitializationError] = useState("");
  const [acquisitionError, setAcquisitionError] = useState("");
  const [canvasControl, setCanvasControl] = useState<CanvasFileImportCanvasControl | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const directoryInputRef = useRef<HTMLInputElement>(null);
  const queueItemRefs = useRef(new Map<string, HTMLDivElement>());
  const surfaceRef = useRef<HTMLDivElement>(null);
  const pendingPresentationFocusRef = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void queue
      .initialize()
      .then(() => {
        if (!cancelled) setReady(true);
      })
      .catch((error) => {
        if (!cancelled) {
          setInitializationError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [queue]);

  const acquisition = useFileImportAcquisition({
    queue,
    destination: { canvasId },
    coordinateAdapter: canvasControl?.coordinates,
  });

  const focusPresentation = useCallback(
    (presentationId: string) => {
      if (canvasControl?.focusPresentation(presentationId)) {
        pendingPresentationFocusRef.current = null;
        return;
      }
      pendingPresentationFocusRef.current = presentationId;
    },
    [canvasControl],
  );

  useEffect(() => {
    const presentationId = pendingPresentationFocusRef.current;
    if (!presentationId || !canvasControl) return;
    if (canvasControl.focusPresentation(presentationId)) {
      pendingPresentationFocusRef.current = null;
    }
  }, [canvasControl, canvasRevision]);

  useEffect(() => {
    if (controlsHidden) setQueueOpen(false);
  }, [controlsHidden]);

  const handleFocusRequest = useCallback(
    (request: FileImportFocusRequest) => {
      if (request.target === "queue-item") {
        setQueueOpen(true);
        globalThis.requestAnimationFrame(() => queueItemRefs.current.get(request.localId)?.focus());
        return;
      }
      if (request.target === "presentation") {
        focusPresentation(request.presentationId);
      }
    },
    [focusPresentation],
  );

  const activeCount = snapshot.jobs.filter(
    (job) => !["completed", "cancelled", "failed", "missing_payload"].includes(job.phase),
  ).length;
  const runAcquisition = (work: Promise<unknown>) => {
    setAcquisitionError("");
    void work.catch((error) => {
      setAcquisitionError(error instanceof Error ? error.message : String(error));
      setQueueOpen(true);
    });
  };

  const handleFileDropCapture = (event: DragEvent<HTMLDivElement>) => {
    if (!captureCanvasFileDrop(event)) return;
    event.dataTransfer.dropEffect = "copy";
    if (!ready) return;
    setQueueOpen(true);
    runAcquisition(acquisition.onDrop(event));
  };

  const handleFilePasteCapture = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!captureCanvasFilePaste(event)) return;
    if (!ready) return;
    setQueueOpen(true);
    runAcquisition(acquisition.onPaste(event));
  };

  const fileImportControls = !controlsHidden ? (
    <HStack aria-label="Canvas uploads" className="canvas-file-import-toolbar-astryx" gap={1}>
      <Button
        icon={<Icon icon={UploadCloud} size="sm" />}
        isDisabled={!ready}
        label="Upload"
        onClick={() => fileInputRef.current?.click()}
        size="sm"
        tooltip="Upload files to this canvas"
        variant="primary"
      />
      <Button
        icon={<Icon icon={FolderUp} size="sm" />}
        isDisabled={!ready}
        label="Folder"
        onClick={() => directoryInputRef.current?.click()}
        size="sm"
        tooltip="Upload a folder to this canvas"
        variant="secondary"
      />
      {snapshot.jobs.length > 0 && (
        <Button
          aria-expanded={queueOpen}
          aria-label={`${activeCount} active file imports. ${queueOpen ? "Hide" : "Show"} upload queue`}
          icon={<Icon icon={ListOrdered} size="sm" />}
          label={activeCount > 0 ? `Queue ${activeCount}` : "Queue"}
          onClick={() => setQueueOpen((open) => !open)}
          size="sm"
          variant="secondary"
        />
      )}
    </HStack>
  ) : null;
  const canvas = renderCanvas({
    fileImportControls,
    onFileImportCanvasControl: setCanvasControl,
  });

  return (
    <HStack
      className="canvas-file-import-surface-astryx"
      data-testid="canvas-file-import-surface"
      gap={0}
      onDragOverCapture={(event) => {
        if (captureCanvasFileDrop(event)) {
          event.dataTransfer.dropEffect = "copy";
        }
      }}
      onDropCapture={handleFileDropCapture}
      onPasteCapture={handleFilePasteCapture}
      ref={surfaceRef}
    >
      {canvas}
      <ImportPlaceholders
        canvasId={canvasId}
        jobs={snapshot.jobs}
        pageToSurface={(point) => {
          if (!canvasControl || !surfaceRef.current) return undefined;
          const screen = canvasControl.pageToScreen(point);
          const bounds = surfaceRef.current.getBoundingClientRect();
          return { x: screen.x - bounds.left, y: screen.y - bounds.top };
        }}
        queue={queue}
      />
      <FileImportAccessibilityBridge queue={queue} onFocusRequest={handleFocusRequest} />
      <input
        {...filePickerInputProps()}
        aria-label="Choose files to upload"
        disabled={!ready}
        onChange={(event) => {
          setQueueOpen(true);
          runAcquisition(acquisition.onPickerChange(event));
        }}
        ref={fileInputRef}
        className="canvas-file-import-input-astryx"
      />
      <input
        {...directoryPickerInputProps()}
        aria-label="Choose a folder to upload"
        disabled={!ready}
        onChange={(event) => {
          setQueueOpen(true);
          runAcquisition(acquisition.onDirectoryChange(event));
        }}
        ref={directoryInputRef}
        className="canvas-file-import-input-astryx"
      />
      {!controlsHidden &&
        (initializationError || acquisitionError || (queueOpen && snapshot.jobs.length > 0)) && (
          <aside aria-label="File upload queue" className="canvas-file-import-queue-astryx">
            <Card elevation="high" padding={0}>
              <HStack className="canvas-file-import-queue-header-astryx" gap={2} vAlign="center">
                <VStack gap={0}>
                  <Heading level={3}>Uploads</Heading>
                  <Text type="supporting" color="secondary">
                    {activeCount > 0
                      ? `${activeCount} active import${activeCount === 1 ? "" : "s"}`
                      : "Import history"}
                  </Text>
                </VStack>
                <StackItem size="fill" />
                <IconButton
                  icon={<Icon icon={X} size="sm" />}
                  label="Close upload queue"
                  onClick={() => setQueueOpen(false)}
                  tooltip="Close upload queue"
                  variant="ghost"
                />
              </HStack>
              {initializationError || acquisitionError ? (
                <VStack className="canvas-file-import-queue-error-astryx" gap={2}>
                  <Banner
                    status="error"
                    title={initializationError ? "Upload queue unavailable" : "Could not add files"}
                    description={initializationError || acquisitionError}
                  />
                </VStack>
              ) : (
                <VStack className="canvas-file-import-job-list-astryx" gap={2}>
                  {snapshot.jobs.map((job) => (
                    <ImportQueueItem
                      job={job}
                      key={job.localId}
                      queue={queue}
                      ref={(element) => {
                        if (element) queueItemRefs.current.set(job.localId, element);
                        else queueItemRefs.current.delete(job.localId);
                      }}
                    />
                  ))}
                </VStack>
              )}
            </Card>
          </aside>
        )}
    </HStack>
  );
}

import type { FileImportQueue } from "../file-import/queue";

const ImportQueueItem = forwardRef<
  HTMLDivElement,
  { job: PersistedFileImportJob; queue: FileImportQueue }
>(function ImportQueueItem({ job, queue }, ref) {
  const actions = fileImportActionAvailability(job);
  const progress = fileImportProgressProps(job);
  const name = job.files.length === 1 ? job.files[0]?.fileName : `${job.files.length} files`;
  const duplicateDetails = job.duplicateSummary
    ? [
        job.duplicateSummary.reusedBlobCount
          ? `${job.duplicateSummary.reusedBlobCount} blob reused`
          : "",
        job.duplicateSummary.reusedSourceCount
          ? `${job.duplicateSummary.reusedSourceCount} source linked`
          : "",
        job.duplicateSummary.alreadyOnCanvasCount
          ? `${job.duplicateSummary.alreadyOnCanvasCount} already here`
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <Card ref={ref} padding={3} tabIndex={-1} variant="muted">
      <VStack gap={2}>
        <HStack gap={2} vAlign="center">
          <Text className="canvas-file-import-job-name-astryx" type="body" weight="semibold">
            {name}
          </Text>
          <StackItem size="fill" />
          <Token
            color={fileImportPhaseColor(job.phase)}
            label={job.phase.replace("_", " ")}
            size="sm"
          />
        </HStack>
        <ProgressBar
          hasValueLabel
          label={`Overall progress for ${name}`}
          max={progress["aria-valuemax"]}
          value={progress["aria-valuenow"]}
          variant={fileImportProgressVariant(job.phase)}
        />
        {duplicateDetails && (
          <Text type="supporting" color="secondary">
            {duplicateDetails}
          </Text>
        )}
        <VStack aria-label={`Per-file progress for ${name}`} gap={1}>
          {job.files.map((file, index) => {
            const itemProgress = job.progress[index];
            const confirmed = itemProgress?.confirmedBytes ?? 0;
            const total = itemProgress?.totalBytes ?? file.sizeBytes;
            const rate = itemProgress?.rateBytesPerSecond ?? 0;
            const state =
              job.phase === "completed"
                ? "complete"
                : confirmed >= total && total > 0
                  ? "received"
                  : confirmed > 0
                    ? "uploading"
                    : "waiting";
            return (
              <HStack gap={2} key={file.localFileId} vAlign="center">
                <Text
                  className="canvas-file-import-file-name-astryx"
                  type="supporting"
                  color="secondary"
                >
                  {file.relativePath ?? file.fileName}
                </Text>
                <StackItem size="fill" />
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  {state} · {formatByteCount(confirmed)} / {formatByteCount(total)}
                  {rate > 0 ? ` · ${formatByteCount(rate)}/s` : ""}
                </Text>
              </HStack>
            );
          })}
        </VStack>
        {job.requestOptions.canvasId && (
          <Text type="supporting" color="secondary">
            Destination canvas {job.requestOptions.canvasId.slice(0, 12)}
            {job.requestOptions.position
              ? ` at ${Math.round(job.requestOptions.position.x)}, ${Math.round(job.requestOptions.position.y)}`
              : ""}
          </Text>
        )}
        {job.error && <Banner status="error" title="Upload failed" description={job.error} />}
        <HStack gap={1} wrap="wrap">
          {actions.canPause && (
            <QueueAction label="Pause" onClick={() => queue.pause(job.localId)} />
          )}
          {actions.canResume && (
            <QueueAction label="Resume" onClick={() => queue.resume(job.localId)} />
          )}
          {actions.canRetry && (
            <QueueAction label="Retry" onClick={() => queue.retry(job.localId)} />
          )}
          {actions.canCancel && (
            <QueueAction label="Cancel" onClick={() => queue.cancel(job.localId)} />
          )}
          {actions.canRemove && (
            <QueueAction label="Remove" onClick={() => queue.remove(job.localId)} />
          )}
        </HStack>
      </VStack>
    </Card>
  );
});

function fileImportPhaseColor(phase: PersistedFileImportJob["phase"]): TokenColor {
  if (phase === "completed") return "green";
  if (phase === "failed" || phase === "missing_payload") return "red";
  if (phase === "cancelled") return "gray";
  if (phase === "paused") return "yellow";
  return "blue";
}

function fileImportProgressVariant(phase: PersistedFileImportJob["phase"]): ProgressBarVariant {
  if (phase === "completed") return "success";
  if (phase === "failed" || phase === "missing_payload") return "error";
  if (phase === "paused") return "warning";
  return "accent";
}

function ImportPlaceholders({
  canvasId,
  jobs,
  pageToSurface,
  queue,
}: {
  canvasId: string;
  jobs: PersistedFileImportJob[];
  pageToSurface: (point: { x: number; y: number }) => { x: number; y: number } | undefined;
  queue: FileImportQueue;
}) {
  const placeholders = canvasImportPlaceholderJobs(jobs, canvasId).flatMap((job) => {
    if (["completed", "cancelled"].includes(job.phase) || !job.requestOptions.position) return [];
    const anchor = pageToSurface(job.requestOptions.position);
    if (!anchor) return [];
    const columns = Math.ceil(Math.sqrt(job.files.length));
    return job.files.map((file, index) => ({
      job,
      file,
      x: anchor.x + (index % columns) * 132 - ((columns - 1) * 132) / 2,
      y: anchor.y + Math.floor(index / columns) * 76,
    }));
  });
  if (placeholders.length === 0) return null;
  return (
    <VStack
      aria-label="Pending canvas file placements"
      className="canvas-file-import-placeholder-layer-astryx"
      gap={0}
    >
      {placeholders.map(({ job, file, x, y }) => {
        const failed = ["failed", "missing_payload"].includes(job.phase);
        return (
          <Card
            aria-label={`${file.fileName}: ${failed ? "upload failed" : job.phase.replace("_", " ")}`}
            className={`canvas-file-import-placeholder-astryx${failed ? " canvas-file-import-placeholder-failed-astryx" : ""}`}
            key={`${job.localId}:${file.localFileId}`}
            padding={2}
            role="status"
            style={{
              left: x,
              top: y,
            }}
            variant={failed ? "red" : "default"}
          >
            <VStack gap={1}>
              <Text
                className="canvas-file-import-placeholder-name-astryx"
                type="supporting"
                weight="semibold"
              >
                {file.fileName}
              </Text>
              <Token
                color={failed ? "red" : fileImportPhaseColor(job.phase)}
                label={failed ? "Needs attention" : job.phase.replace("_", " ")}
                size="sm"
              />
              {failed && (
                <HStack gap={1}>
                  <QueueAction label="Retry" onClick={() => queue.retry(job.localId)} />
                  <QueueAction label="Dismiss" onClick={() => queue.remove(job.localId)} />
                </HStack>
              )}
            </VStack>
          </Card>
        );
      })}
    </VStack>
  );
}

export function canvasImportPlaceholderJobs(
  jobs: PersistedFileImportJob[],
  canvasId: string,
): PersistedFileImportJob[] {
  return jobs.filter((job) => job.requestOptions.canvasId === canvasId);
}

function formatByteCount(value: number) {
  if (value < 1_024) return `${value} B`;
  if (value < 1_024 ** 2) return `${(value / 1_024).toFixed(1)} KiB`;
  return `${(value / 1_024 ** 2).toFixed(1)} MiB`;
}

function QueueAction({ label, onClick }: { label: string; onClick: () => Promise<void> }) {
  return <Button label={label} onClick={() => void onClick()} size="sm" variant="ghost" />;
}

async function resolveImportedContentViews(
  references: Array<{ sourceRevisionId: string }>,
  signal: AbortSignal,
): Promise<SourceRevisionContentView[]> {
  return Promise.all(
    references.map(async ({ sourceRevisionId }) => {
      const response = await fetch(
        `/api/source-revisions/${encodeURIComponent(sourceRevisionId)}/content`,
        { cache: "no-store", signal },
      );
      if (!response.ok) {
        throw new Error(`Could not load imported revision (${response.status}).`);
      }
      return (await response.json()) as SourceRevisionContentView;
    }),
  );
}
