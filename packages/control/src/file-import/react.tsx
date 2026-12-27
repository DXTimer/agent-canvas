import {
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import {
  DEFAULT_BROWSER_DIRECTORY_LIMITS,
  acquireFromDirectoryPicker,
  acquireFromDrop,
  acquireFromPaste,
  acquireFromPicker,
} from "./acquisition";
import { placementFromClientPoint, placementFromViewportCenter } from "./placement";
import type { FileImportQueue } from "./queue";
import type {
  AcquiredFile,
  FileImportDestination,
  FileImportEnqueueOptions,
  FileImportFocusRequest,
  FileImportQueueSnapshot,
  PersistedFileImportJob,
} from "./types";
import type { CanvasPageCoordinateAdapter } from "./placement";

export function useFileImportQueue(queue: FileImportQueue) {
  const [snapshot, setSnapshot] = useState<FileImportQueueSnapshot>(() => queue.getSnapshot());
  useEffect(
    () =>
      queue.subscribe((event) => {
        if (event.type === "changed") setSnapshot(event.snapshot);
      }),
    [queue],
  );
  return snapshot;
}

export type UseFileImportAcquisitionOptions = {
  queue: FileImportQueue;
  destination?: FileImportDestination;
  coordinateAdapter?: CanvasPageCoordinateAdapter;
  autoStart?: boolean;
  directoryLimits?: FileImportEnqueueOptions["directoryLimits"];
};

export function useFileImportAcquisition(options: UseFileImportAcquisitionOptions) {
  const enqueue = useCallback(
    async (
      files: AcquiredFile[],
      channel: "picker" | "drop" | "paste" | "directory",
      position?: { x: number; y: number },
    ) => {
      if (files.length === 0) return undefined;
      const destination = options.destination ?? {};
      return options.queue.enqueue(files, {
        ...destination,
        position: position ?? destination.position,
        acquisitionChannel: channel,
        autoStart: options.autoStart,
        directoryLimits:
          channel === "directory"
            ? (options.directoryLimits ?? DEFAULT_BROWSER_DIRECTORY_LIMITS)
            : undefined,
      });
    },
    [options.autoStart, options.destination, options.directoryLimits, options.queue],
  );

  const onPickerChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const files = input.files;
      if (!files) return;
      const position =
        options.coordinateAdapter && options.destination?.canvasId
          ? placementFromViewportCenter(options.coordinateAdapter)
          : undefined;
      await enqueue(acquireFromPicker(files), "picker", position);
      input.value = "";
    },
    [enqueue, options.coordinateAdapter, options.destination?.canvasId],
  );

  const onDirectoryChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const files = input.files;
      if (!files) return;
      const position =
        options.coordinateAdapter && options.destination?.canvasId
          ? placementFromViewportCenter(options.coordinateAdapter)
          : undefined;
      await enqueue(
        acquireFromDirectoryPicker(
          files,
          options.directoryLimits ?? DEFAULT_BROWSER_DIRECTORY_LIMITS,
        ),
        "directory",
        position,
      );
      input.value = "";
    },
    [enqueue, options.coordinateAdapter, options.destination?.canvasId, options.directoryLimits],
  );

  const onDrop = useCallback(
    async (event: DragEvent<HTMLElement>) => {
      if (!event.defaultPrevented) claimCanvasFileImportEvent(event);
      const acquired = await acquireFromDrop(
        event.dataTransfer,
        options.directoryLimits ?? DEFAULT_BROWSER_DIRECTORY_LIMITS,
      );
      const position =
        options.coordinateAdapter && options.destination?.canvasId
          ? placementFromClientPoint(event, options.coordinateAdapter)
          : undefined;
      await enqueue(acquired.files, acquired.acquisitionChannel, position);
    },
    [enqueue, options.coordinateAdapter, options.destination?.canvasId, options.directoryLimits],
  );

  const onPaste = useCallback(
    async (event: ClipboardEvent<HTMLElement>) => {
      if (!event.defaultPrevented) {
        if (!canvasOwnsFilePaste(event)) return;
        claimCanvasFileImportEvent(event);
      }
      const files = acquireFromPaste(event.clipboardData);
      if (files.length === 0) return;
      const position =
        options.coordinateAdapter && options.destination?.canvasId
          ? placementFromViewportCenter(options.coordinateAdapter)
          : undefined;
      await enqueue(files, "paste", position);
    },
    [enqueue, options.coordinateAdapter, options.destination?.canvasId],
  );

  return { enqueue, onPickerChange, onDirectoryChange, onDrop, onPaste };
}

export function canvasOwnsFilePaste(
  event: Pick<ClipboardEvent<HTMLElement>, "defaultPrevented" | "target" | "clipboardData">,
) {
  if (event.defaultPrevented || !dataTransferContainsFiles(event.clipboardData)) return false;
  return !isEditableFileImportTarget(event.target);
}

export function canvasOwnsFileDrop(
  event: Pick<DragEvent<HTMLElement>, "defaultPrevented" | "target" | "dataTransfer">,
) {
  if (event.defaultPrevented || !dataTransferContainsFiles(event.dataTransfer)) return false;
  return !isEditableFileImportTarget(event.target);
}

export function dataTransferContainsFiles(
  dataTransfer: Pick<DataTransfer, "files" | "items" | "types">,
) {
  if (dataTransfer.files.length > 0) return true;
  if (Array.from(dataTransfer.items).some((item) => item.kind === "file")) return true;
  return Array.from(dataTransfer.types).some((type) => type.toLowerCase() === "files");
}

/**
 * Claims a file transfer before any asynchronous acquisition begins. Call this
 * from a capture-phase handler so nested canvas/editor listeners cannot handle
 * the same transfer.
 */
export function claimCanvasFileImportEvent(
  event: Pick<
    ClipboardEvent<HTMLElement> | DragEvent<HTMLElement>,
    "preventDefault" | "stopPropagation"
  >,
) {
  event.preventDefault();
  event.stopPropagation();
}

function isEditableFileImportTarget(target: EventTarget | null) {
  if (!target || typeof (target as Element).closest !== "function") return false;
  return Boolean(
    (target as Element).closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [data-file-paste-owner="self"]',
    ),
  );
}

export function FileImportAccessibilityBridge({
  queue,
  onFocusRequest,
}: {
  queue: FileImportQueue;
  onFocusRequest?: (request: FileImportFocusRequest) => void;
}) {
  const [politeMessage, setPoliteMessage] = useState("");
  const [assertiveMessage, setAssertiveMessage] = useState("");
  useEffect(
    () =>
      queue.subscribe((event) => {
        if (event.type === "focus") onFocusRequest?.(event.request);
        if (event.type !== "announcement") return;
        if (event.announcement.politeness === "assertive") {
          setAssertiveMessage(event.announcement.message);
        } else {
          setPoliteMessage(event.announcement.message);
        }
      }),
    [onFocusRequest, queue],
  );
  return (
    <>
      <div aria-atomic="true" aria-live="polite" role="status" style={visuallyHidden}>
        {politeMessage}
      </div>
      <div aria-atomic="true" aria-live="assertive" role="alert" style={visuallyHidden}>
        {assertiveMessage}
      </div>
    </>
  );
}

export function filePickerInputProps({
  accept,
  multiple = true,
}: {
  accept?: string;
  multiple?: boolean;
} = {}) {
  return {
    type: "file" as const,
    accept,
    multiple,
  };
}

export function directoryPickerInputProps() {
  return {
    type: "file" as const,
    multiple: true,
    webkitdirectory: "",
    directory: "",
  };
}

export function fileImportProgressProps(job: PersistedFileImportJob) {
  const confirmedBytes = job.progress.reduce(
    (total, progress) => total + progress.confirmedBytes,
    0,
  );
  const totalBytes = job.progress.reduce((total, progress) => total + progress.totalBytes, 0);
  return {
    role: "progressbar" as const,
    "aria-label": `${job.files.length} ${job.files.length === 1 ? "file" : "files"} upload`,
    "aria-valuemin": 0,
    "aria-valuemax": totalBytes,
    "aria-valuenow": confirmedBytes,
    "aria-valuetext":
      totalBytes === 0
        ? job.phase === "completed"
          ? "Complete"
          : "Waiting to finalize"
        : `${confirmedBytes} of ${totalBytes} bytes confirmed`,
  };
}

export function fileImportActionAvailability(job: PersistedFileImportJob) {
  return {
    canPause: ["queued", "creating", "uploading"].includes(job.phase),
    canResume: job.phase === "paused",
    canCancel: !["completed", "cancelled"].includes(job.phase),
    canRetry: ["failed", "cancelled", "missing_payload", "paused"].includes(job.phase),
    canRemove: ["completed", "cancelled", "failed", "missing_payload"].includes(job.phase),
  };
}

const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;
